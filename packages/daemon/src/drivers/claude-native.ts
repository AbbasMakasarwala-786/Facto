import readline from 'node:readline';
import type { CanonicalEventEnvelope, EventActor } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { ProcessSupervisor, type ManagedProcess } from '../process/supervisor.ts';
import { resolvePermissionWithTimeout } from './policy.ts';
import { parseClaudeRateLimits, parseResetTimeFromText } from '../usage/quota-monitor.ts';
import {
  buildEnvelope,
  extractCandidatePaths,
  makeId,
  type AgentDriver,
  type DriverSessionConfig,
  type PermissionDecision,
  type SendTurnOptions,
} from './types.ts';

/**
 * Tier-1 Native Driver for Claude Code (`stream-json` bidirectional NDJSON + Control Channel).
 * Handles:
 *  - `system` init, `stream_event` deltas, `assistant` text/tool_use, `user` tool_result
 *  - Bidirectional `control_request` (can_use_tool) <-> `control_response` with SLA timeout guard
 *  - Mid-turn queue/interrupt safety (never writes a second prompt mid-turn to Claude stdin)
 *  - Rich `result` telemetry (`total_cost_usd`, token/cache usage, `api_error_status: 429`)
 */
export class ClaudeNativeDriver implements AgentDriver {
  public readonly driverKind = 'claude-native' as const;
  private readonly supervisor: ProcessSupervisor;
  private readonly store: FactoryStore;
  private readonly listeners = new Set<(event: CanonicalEventEnvelope) => void>();

  private config: DriverSessionConfig | null = null;
  private proc: ManagedProcess | null = null;
  private rl: readline.Interface | null = null;
  private vendorSessionId: string | undefined;
  private turnActive = false;
  private turnResolver: (() => void) | null = null;
  private currentTurnId = makeId('turn');
  private pendingApprovals = new Map<string, (decision: PermissionDecision) => void>();

  constructor(supervisor: ProcessSupervisor, store: FactoryStore) {
    this.supervisor = supervisor;
    this.store = store;
  }

  public onEvent(listener: (event: CanonicalEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private actor(): EventActor {
    return {
      kind: 'agent',
      driver: this.driverKind,
      agentName: this.config?.agentName ?? 'claude-code',
      model: this.config?.model,
    };
  }

  private emit(payload: CanonicalEventEnvelope['payload']): void {
    if (!this.config) return;
    const raw = buildEnvelope(this.config, this.actor(), payload);
    const saved = this.store.appendEvent(raw);
    for (const fn of this.listeners) fn(saved);
  }

  private writeLine(obj: Record<string, unknown>): void {
    if (!this.proc?.child.stdin || this.proc.child.stdin.destroyed || this.proc.child.stdin.writableEnded) return;
    try {
      this.proc.child.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Child stdin closed (EPIPE) — handled by error/exit listeners
    }
  }

  public async startSession(config: DriverSessionConfig): Promise<{ vendorSessionId?: string }> {
    this.config = config;
    const customArgs = config.args ?? [];
    const isMockScript = customArgs.some((a) => /\.(mjs|cjs|js|ts)$/.test(a));

    let args: string[];
    if (isMockScript) {
      args = [...customArgs];
    } else {
      args = [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-prompt-tool',
        'stdio',
      ];
      if (config.model && !customArgs.includes('--model')) {
        args.push('--model', config.model);
      }
      // Preserve protocol-required flags when extra custom args are supplied
      for (let i = 0; i < customArgs.length; i++) {
        const flag = customArgs[i]!;
        if (
          flag === '-p' ||
          flag === '--verbose' ||
          flag === '--include-partial-messages'
        ) {
          continue;
        }
        if (
          flag === '--input-format' ||
          flag === '--output-format' ||
          flag === '--permission-prompt-tool'
        ) {
          i++; // skip protocol flag value already pinned above
          continue;
        }
        args.push(flag);
      }
    }

    this.proc = this.supervisor.spawnManaged({
      command: config.binary,
      args,
      cwd: config.cwd,
      taskId: config.taskId,
      attemptId: config.attemptId,
      driver: this.driverKind,
      extraEnv: config.extraEnv,
    });
    this.proc.child.stdin?.on('error', () => {});

    let spawnError: NodeJS.ErrnoException | null = null;
    this.proc.child.once('error', (err: NodeJS.ErrnoException) => {
      spawnError = err;
      this.emit({
        type: 'attempt.ended',
        reason: 'error',
        headCommit: config.baseCommit,
        error: {
          code: err.code ?? 'SPAWN_ERROR',
          message: err.message || `Failed to spawn Claude CLI "${config.binary}"`,
        },
      });
      if (this.turnResolver) {
        this.turnActive = false;
        const resolve = this.turnResolver;
        this.turnResolver = null;
        resolve();
      }
    });

    if (this.proc.child.stdout) {
      this.rl = readline.createInterface({ input: this.proc.child.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => {
        this.handleStdoutLine(line).catch((err) => {
          this.emit({
            type: 'attempt.ended',
            reason: 'error',
            headCommit: config.baseCommit,
            error: {
              code: 'DRIVER_LINE_ERROR',
              message: err instanceof Error ? err.message : String(err),
            },
          });
          if (this.turnResolver) {
            this.turnActive = false;
            const resolve = this.turnResolver;
            this.turnResolver = null;
            resolve();
          }
        });
      });
    }

    if (this.proc.child.stderr) {
      this.proc.child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (!text) return;
        if (/429|rate.?limit|overloaded/i.test(text)) {
          this.emit({
            type: 'rate_limit.signal',
            severity: /retry-after/i.test(text) ? 'transient' : 'hard_quota',
            rawMessage: text.slice(0, 400),
          });
        }
      });
    }

    this.proc.child.once('exit', (code, signal) => {
      if (this.turnActive && this.turnResolver) {
        this.turnActive = false;
        const resolve = this.turnResolver;
        this.turnResolver = null;
        if (!spawnError && code !== 0) {
          this.emit({
            type: 'attempt.ended',
            reason: 'error',
            headCommit: config.baseCommit,
            error: {
              code: 'PROCESS_EXIT',
              message: `Claude CLI exited with code ${code ?? 'null'} (signal ${signal ?? 'none'})`,
            },
          });
        }
        resolve();
      }
    });

    this.emit({
      type: 'attempt.started',
      vendorSessionId: this.vendorSessionId,
      resumedFromHandoffId: config.resumedFromHandoffId,
      baseCommit: config.baseCommit,
    });

    return { vendorSessionId: this.vendorSessionId };
  }

  public async sendTurn(prompt: string, opts?: SendTurnOptions): Promise<void> {
    if (!this.config || !this.proc) throw new Error('ClaudeNativeDriver session not started');

    // Guard against Claude CLI mid-turn stdin crash: interrupt or await prior turn without leaking resolver
    if (this.turnActive || this.turnResolver) {
      if (opts?.liveSteer) {
        await this.abort();
      }
      if (this.turnResolver) {
        await new Promise<void>((resolve) => {
          const prev = this.turnResolver;
          this.turnResolver = () => {
            prev?.();
            resolve();
          };
        });
      }
    }

    this.currentTurnId = makeId('turn');
    this.turnActive = true;

    const userEvent = buildEnvelope(
      this.config,
      { kind: 'user' },
      { type: 'message.user', text: prompt, steeringMode: opts?.liveSteer ? 'live_steer' : 'new_turn' },
    );
    const saved = this.store.appendEvent(userEvent);
    for (const fn of this.listeners) fn(saved);

    const donePromise = new Promise<void>((resolve) => {
      this.turnResolver = resolve;
    });

    this.writeLine({
      type: 'user',
      message: {
        role: 'user',
        content: prompt,
      },
    });

    await donePromise;
  }

  public async approvePermission(approvalId: string, decision: PermissionDecision): Promise<void> {
    const resolver = this.pendingApprovals.get(approvalId);
    if (resolver) {
      this.pendingApprovals.delete(approvalId);
      resolver(decision);
    }
  }

  public async abort(): Promise<void> {
    if (!this.proc) return;
    this.writeLine({
      type: 'control_request',
      request_id: makeId('ctrl'),
      request: { subtype: 'interrupt' },
    });
  }

  public async stop(): Promise<void> {
    this.rl?.close();
    this.rl = null;
    if (this.proc) {
      await this.proc.killTree();
      this.proc = null;
    }
    if (this.turnResolver) {
      this.turnActive = false;
      const resolve = this.turnResolver;
      this.turnResolver = null;
      resolve();
    }
  }

  private async handleStdoutLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return; // Tolerate stray non-JSON diagnostic lines
    }

    const type = String(msg.type ?? '');

    if (type === 'system' && msg.subtype === 'init') {
      if (typeof msg.session_id === 'string') {
        this.vendorSessionId = msg.session_id;
      }
      return;
    }

    if (type === 'stream_event') {
      const ev = (msg.event ?? {}) as Record<string, unknown>;
      if (ev.type === 'content_block_delta') {
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          this.emit({ type: 'thinking.delta', turnId: this.currentTurnId, text: delta.thinking });
        } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          this.emit({ type: 'message.assistant.delta', turnId: this.currentTurnId, text: delta.text });
        }
      }
      return;
    }

    if (type === 'assistant') {
      const message = (msg.message ?? {}) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? message.content : [];
      const textParts: string[] = [];

      for (const rawBlock of blocks) {
        const block = (rawBlock ?? {}) as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          const toolName = String(block.name ?? 'tool');
          const toolInput =
            block.input && typeof block.input === 'object'
              ? (block.input as Record<string, unknown>)
              : {};
          this.emit({
            type: 'tool.started',
            toolCallId: String(block.id ?? makeId('tc')),
            name: toolName,
            kind: classifyToolKind(toolName),
            input: toolInput,
            paths: extractCandidatePaths(toolInput),
          });
        }
      }

      if (textParts.length > 0) {
        this.emit({
          type: 'message.assistant.completed',
          turnId: this.currentTurnId,
          text: textParts.join('\n'),
          stopReason: 'end_turn',
        });
      }
      return;
    }

    if (type === 'user') {
      const message = (msg.message ?? {}) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const rawBlock of blocks) {
        const block = (rawBlock ?? {}) as Record<string, unknown>;
        if (block.type === 'tool_result') {
          const isErr = Boolean(block.is_error);
          const contentText =
            typeof block.content === 'string'
              ? block.content
              : JSON.stringify(block.content ?? '');
          this.emit({
            type: 'tool.completed',
            toolCallId: String(block.tool_use_id ?? 'unknown'),
            status: isErr ? 'error' : 'success',
            outputSummary: contentText.slice(0, 600),
            exitCode: isErr ? 1 : 0,
          });
        }
      }
      return;
    }

    if (type === 'control_request') {
      await this.handleControlRequest(msg);
      return;
    }

    if (type === 'rate_limit_event' || msg.rate_limits) {
      const windows = parseClaudeRateLimits(msg);
      if (windows.length > 0) {
        const maxUsed = Math.max(...windows.map((w) => w.usedPercent));
        const nextReset = windows.map((w) => w.resetsAt).find(Boolean) ?? undefined;
        this.emit({
          type: 'rate_limit.signal',
          severity: maxUsed >= 99.5 ? 'hard_quota' : 'warning',
          usedPercent: maxUsed,
          resetsAt: nextReset,
          windows,
          rawMessage: `Claude Code usage at ${maxUsed}%`,
        } as Parameters<ClaudeNativeDriver['emit']>[0]);
      }
      if (type === 'rate_limit_event') return;
    }

    if (type === 'result') {
      const usage = (msg.usage ?? {}) as Record<string, unknown>;
      this.emit({
        type: 'telemetry.usage',
        inputTokens: Number(usage.input_tokens ?? 0),
        outputTokens: Number(usage.output_tokens ?? 0),
        cacheReadTokens: usage.cache_read_input_tokens !== undefined ? Number(usage.cache_read_input_tokens) : undefined,
        cacheWriteTokens: usage.cache_creation_input_tokens !== undefined ? Number(usage.cache_creation_input_tokens) : undefined,
        costUsd: msg.total_cost_usd !== undefined ? Number(msg.total_cost_usd) : undefined,
      });

      const isError = Boolean(msg.is_error);
      const apiStatus = msg.api_error_status !== undefined ? Number(msg.api_error_status) : undefined;
      const resultText = typeof msg.result === 'string' ? msg.result : '';

      if (isError && (apiStatus === 429 || /rate.?limit|quota|429/i.test(resultText))) {
        const parsedReset = parseResetTimeFromText(resultText);
        const retryAfter =
          msg.retry_after_sec !== undefined ? Number(msg.retry_after_sec) : (parsedReset.retryAfterSec ?? undefined);
        const resetsAt =
          parsedReset.resetsAt ??
          (retryAfter !== undefined ? new Date(Date.now() + retryAfter * 1000).toISOString() : undefined);
        this.emit({
          type: 'rate_limit.signal',
          severity: retryAfter !== undefined && retryAfter <= 60 ? 'transient' : 'hard_quota',
          retryAfterSec: retryAfter,
          resetsAt,
          rawCode: String(apiStatus ?? '429'),
          rawMessage: resultText || 'Claude Code rate limit exceeded',
        });
        this.emit({
          type: 'attempt.ended',
          reason: retryAfter !== undefined && retryAfter <= 60 ? 'rate_limited' : 'quota_exhausted',
          headCommit: this.config?.baseCommit ?? '',
          error: {
            code: 'RATE_LIMIT',
            message: resultText || 'Claude Code 429',
            httpStatus: apiStatus ?? 429,
            retryAfterSec: retryAfter,
          },
        });
      } else if (isError) {
        this.emit({
          type: 'attempt.ended',
          reason: 'error',
          headCommit: this.config?.baseCommit ?? '',
          error: {
            code: String(msg.subtype ?? 'CLAUDE_ERROR'),
            message: resultText || 'Claude turn failed',
            httpStatus: apiStatus,
          },
        });
      }

      if (this.turnResolver) {
        this.turnActive = false;
        const resolve = this.turnResolver;
        this.turnResolver = null;
        resolve();
      }
    }
  }

  private async handleControlRequest(msg: Record<string, unknown>): Promise<void> {
    if (!this.config) return;
    const requestId = String(msg.request_id ?? makeId('req'));
    const req = (msg.request ?? {}) as Record<string, unknown>;
    const subtype = String(req.subtype ?? '');

    if (subtype !== 'can_use_tool') {
      // Never leave an unknown control_request dangling!
      this.writeLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: { behavior: 'deny', message: `Unsupported control_request subtype: ${subtype}` },
        },
      });
      return;
    }

    const toolName = String(req.tool_name ?? 'unknown');
    const toolInput =
      req.input && typeof req.input === 'object' ? (req.input as Record<string, unknown>) : {};
    const paths = extractCandidatePaths(toolInput);
    const approvalId = makeId('apr');
    const summary = paths.length > 0 ? `${toolName} on ${paths.join(', ')}` : `Execute ${toolName}`;

    this.store.recordPendingApproval({
      approvalId,
      taskId: this.config.taskId,
      vendorRequestId: requestId,
      toolName,
      summary,
      input: toolInput,
      createdAt: new Date().toISOString(),
    });

    this.emit({
      type: 'permission.requested',
      approvalId,
      vendorRequestId: requestId,
      toolName,
      riskLevel: 'medium',
      summary,
      input: toolInput,
      options: [
        { id: 'allow_once', label: 'Allow once', scope: 'once' },
        { id: 'deny', label: 'Deny', scope: 'deny' },
      ],
    });

    const decision = await resolvePermissionWithTimeout(
      {
        worktreeRoot: this.config.cwd,
        allowedPaths: this.config.allowedPaths,
        forbiddenPaths: this.config.forbiddenPaths,
        request: {
          approvalId,
          vendorRequestId: requestId,
          toolName,
          summary,
          input: toolInput,
          paths,
          riskLevel: 'medium',
        },
      },
      this.config.permissionTimeoutMs ?? 30_000,
      this.config.onPermissionRequest,
    );

    this.store.resolvePendingApproval(approvalId, decision.decision);
    this.emit({
      type: 'permission.resolved',
      approvalId,
      decision: decision.decision,
      resolvedBy: decision.resolvedBy,
      feedback: decision.feedback,
    });

    const allowed = decision.decision === 'allow_once' || decision.decision === 'allow_task';
    this.writeLine({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: allowed
          ? { behavior: 'allow', updatedInput: toolInput }
          : { behavior: 'deny', message: decision.feedback ?? 'Denied by Facto policy' },
      },
    });
  }
}

function classifyToolKind(name: string): 'read' | 'edit' | 'shell' | 'search' | 'mcp' | 'other' {
  const lower = name.toLowerCase();
  if (lower.includes('read') || lower === 'ls') return 'read';
  if (lower.includes('edit') || lower.includes('write')) return 'edit';
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('command')) return 'shell';
  if (lower.includes('grep') || lower.includes('glob') || lower.includes('search')) return 'search';
  if (lower.startsWith('mcp__')) return 'mcp';
  return 'other';
}
