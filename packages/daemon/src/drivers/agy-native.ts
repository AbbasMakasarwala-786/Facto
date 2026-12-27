import readline from 'node:readline';
import type { CanonicalEventEnvelope, EventActor } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { ProcessSupervisor, type ManagedProcess } from '../process/supervisor.ts';
import { parseResetTimeFromText } from '../usage/quota-monitor.ts';
import {
  buildEnvelope,
  makeId,
  type AgentDriver,
  type DriverSessionConfig,
  type PermissionDecision,
  type SendTurnOptions,
} from './types.ts';

export interface AgySessionOptions extends DriverSessionConfig {
  /** Execution mode passed to `agy --mode`: 'plan' | 'accept-edits' | 'auto' */
  agyMode?: 'plan' | 'accept-edits' | 'auto';
  /** Auto-approve tool permissions inside isolated worktrees (`--dangerously-skip-permissions`) */
  skipPermissions?: boolean;
  /** Existing agy conversation_id to resume seamlessly */
  resumeConversationId?: string;
  /** Optional JSON schema string for structured output */
  jsonSchema?: string;
}

/**
 * Tier-1 Native Driver for Google Antigravity CLI (`agy --output-format stream-json`).
 * Parses the exact live NDJSON wire protocol:
 *  - `{"event":"init","conversation_id":"...","init":{"model":...}}`
 *  - `{"event":"step_update","step_update":{"step_type":...,"text_delta":...,"usage":...}}`
 *  - `{"event":"result","result":{"status":"SUCCESS","response":...,"usage":...}}`
 * Supports multi-turn continuity via `--conversation <id>` and real OS process-group isolation.
 */
const MAX_SAFE_ARGV_PROMPT_BYTES = 100 * 1024; // Stay safely under Linux MAX_ARG_STRLEN (~128 KB)

export class AgyNativeDriver implements AgentDriver {
  public readonly driverKind = 'agy-native' as const;
  private readonly supervisor: ProcessSupervisor;
  private readonly store: FactoryStore;
  private readonly listeners = new Set<(event: CanonicalEventEnvelope) => void>();

  private config: AgySessionOptions | null = null;
  private resolvedModel: string | undefined;
  private activeProc: ManagedProcess | null = null;
  private conversationId: string | undefined;
  private aborted = false;

  constructor(supervisor: ProcessSupervisor, store: FactoryStore) {
    this.supervisor = supervisor;
    this.store = store;
  }

  public getConversationId(): string | undefined {
    return this.conversationId;
  }

  public onEvent(listener: (event: CanonicalEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private actor(): EventActor {
    return {
      kind: 'agent',
      driver: this.driverKind,
      agentName: this.config?.agentName ?? 'Antigravity (agy)',
      model: this.resolvedModel ?? this.config?.model,
    };
  }

  private emit(payload: CanonicalEventEnvelope['payload']): void {
    if (!this.config) return;
    const raw = buildEnvelope(this.config, this.actor(), payload);
    const saved = this.store.appendEvent(raw);
    for (const fn of this.listeners) fn(saved);
  }

  public async startSession(config: AgySessionOptions): Promise<{ vendorSessionId?: string }> {
    this.config = config;
    this.resolvedModel = config.model;
    this.conversationId = config.resumeConversationId;
    this.aborted = false;

    this.emit({
      type: 'attempt.started',
      vendorSessionId: this.conversationId,
      resumedFromHandoffId: config.resumedFromHandoffId,
      baseCommit: config.baseCommit,
    });

    return { vendorSessionId: this.conversationId };
  }

  public async sendTurn(prompt: string, opts?: SendTurnOptions): Promise<void> {
    if (!this.config) throw new Error('AgyNativeDriver session not started');
    this.aborted = false;

    const cfg = this.config;
    const turnId = makeId('turn');

    const userEvent = buildEnvelope(
      cfg,
      { kind: 'user' },
      { type: 'message.user', text: prompt, steeringMode: opts?.liveSteer ? 'live_steer' : 'new_turn' },
    );
    const savedUser = this.store.appendEvent(userEvent);
    for (const fn of this.listeners) fn(savedUser);

    const promptBytes = Buffer.byteLength(prompt, 'utf8');
    if (promptBytes > MAX_SAFE_ARGV_PROMPT_BYTES) {
      this.emit({
        type: 'attempt.ended',
        reason: 'error',
        headCommit: cfg.baseCommit,
        error: {
          code: 'PROMPT_TOO_LARGE',
          message: `Prompt size (${promptBytes} bytes) exceeds safe argv limit (${MAX_SAFE_ARGV_PROMPT_BYTES} bytes) — reduce prompt/context size to prevent E2BIG.`,
        },
      });
      return;
    }

    // Build exact agy CLI arguments (note: --print=<prompt> avoids -p eating adjacent flags!)
    const args: string[] = [];
    if (cfg.args && cfg.args.length > 0 && cfg.args[0]?.endsWith('.mjs')) {
      // Allow test mock scripts while still passing standard flags
      args.push(...cfg.args);
    }
    args.push('--output-format', 'stream-json');
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.skipPermissions) {
      args.push('--dangerously-skip-permissions');
    } else if (cfg.agyMode) {
      args.push('--mode', cfg.agyMode);
    }
    if (this.conversationId) args.push('--conversation', this.conversationId);
    if (cfg.jsonSchema) args.push('--json-schema', cfg.jsonSchema);
    args.push(`--print=${prompt}`);

    const proc = this.supervisor.spawnManaged({
      command: cfg.binary,
      args,
      cwd: cfg.cwd,
      taskId: cfg.taskId,
      attemptId: cfg.attemptId,
      driver: this.driverKind,
      extraEnv: cfg.extraEnv,
    });
    this.activeProc = proc;
    proc.child.stdin?.on('error', () => {});

    let assembledText = '';
    const stepTextByIndex = new Map<number, string>();
    let emittedAnyCompletedStep = false;
    let stderrBuf = '';
    let gotFinalResult = false;

    const rl = proc.child.stdout
      ? readline.createInterface({ input: proc.child.stdout, crlfDelay: Infinity })
      : null;

    rl?.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const eventKind = String(frame.event ?? '');
      if (typeof frame.conversation_id === 'string' && frame.conversation_id) {
        this.conversationId = frame.conversation_id;
      }

      if (eventKind === 'init') {
        const initObj = (frame.init ?? {}) as Record<string, unknown>;
        if (typeof initObj.model === 'string' && initObj.model) {
          this.resolvedModel = initObj.model;
        }
        return;
      }

      if (eventKind === 'step_update') {
        const su = (frame.step_update ?? {}) as Record<string, unknown>;
        if (typeof su.conversation_id === 'string' && su.conversation_id) {
          this.conversationId = su.conversation_id;
        }
        const stepType = String(su.step_type ?? '');
        const state = String(su.state ?? '');
        const stepIdx = typeof su.step_index === 'number' ? su.step_index : 0;
        const stepTurnId = `${turnId}-s${stepIdx}`;

        if (typeof su.thinking_delta === 'string' && su.thinking_delta) {
          this.emit({ type: 'thinking.delta', turnId: stepTurnId, text: su.thinking_delta });
        }

        if (stepType === 'agent_response') {
          if (typeof su.text_delta === 'string' && su.text_delta) {
            const prev = stepTextByIndex.get(stepIdx) ?? '';
            stepTextByIndex.set(stepIdx, prev + su.text_delta);
            assembledText += su.text_delta;
            this.emit({ type: 'message.assistant.delta', turnId: stepTurnId, text: su.text_delta });
          }
          if (state === 'DONE') {
            const stepBody = (stepTextByIndex.get(stepIdx) ?? '').trim();
            if (stepBody) {
              emittedAnyCompletedStep = true;
              this.emit({
                type: 'message.assistant.completed',
                turnId: stepTurnId,
                text: stepBody,
                stopReason: 'end_turn',
              });
            }
          }
          return;
        }

        if (stepType === 'tool') {
          const toolInfo = (su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {}) as Record<
            string,
            unknown
          >;
          const toolName = String(su.tool_name ?? toolInfo.name ?? stepType);
          const params = (
            toolInfo.parameters && typeof toolInfo.parameters === 'object'
              ? toolInfo.parameters
              : su.tool_input && typeof su.tool_input === 'object'
                ? su.tool_input
                : {}
          ) as Record<string, unknown>;
          const callId = `step-${String(su.step_index ?? makeId('tc'))}`;
          const durationMs =
            typeof su.duration_seconds === 'number' ? Math.round(su.duration_seconds * 1000) : undefined;

          if (state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING') {
            this.emit({
              type: 'tool.started',
              toolCallId: callId,
              name: toolName,
              kind: classifyAgyTool(toolName),
              input: params,
            });
          } else if (state === 'DONE' || state === 'ERROR') {
            const rawOut = String(toolInfo.output ?? su.output ?? su.summary ?? '').trim();
            const exitMatch = rawOut.match(/Command exited with code (\d+)/i);
            const parsedExit = exitMatch ? Number(exitMatch[1]) : state === 'ERROR' ? 1 : 0;
            this.emit({
              type: 'tool.completed',
              toolCallId: callId,
              status: state === 'ERROR' || parsedExit !== 0 ? 'error' : 'success',
              outputSummary: (rawOut || `${toolName} (${state})`).slice(0, 1800),
              exitCode: parsedExit,
              durationMs,
            });
          }
        }
        return;
      }

      if (eventKind === 'result') {
        gotFinalResult = true;
        const res = (frame.result ?? {}) as Record<string, unknown>;
        if (typeof res.conversation_id === 'string' && res.conversation_id) {
          this.conversationId = res.conversation_id;
        }
        const status = String(res.status ?? 'SUCCESS');
        const responseText =
          typeof res.response === 'string' && res.response.trim() ? res.response.trim() : assembledText.trim();

        if (responseText && !emittedAnyCompletedStep) {
          this.emit({
            type: 'message.assistant.completed',
            turnId,
            text: responseText,
            stopReason: status === 'SUCCESS' ? 'end_turn' : 'error',
          });
        }

        const usage = (res.usage ?? {}) as Record<string, unknown>;
        if (usage.input_tokens !== undefined || usage.output_tokens !== undefined) {
          this.emit({
            type: 'telemetry.usage',
            inputTokens: Number(usage.input_tokens ?? 0),
            outputTokens: Number(usage.output_tokens ?? 0),
            cacheReadTokens: usage.cache_read_tokens !== undefined ? Number(usage.cache_read_tokens) : undefined,
          });
        }

        if (status !== 'SUCCESS') {
          const errMsg = String(res.error ?? res.message ?? `agy returned status ${status}`);
          if (/429|rate.?limit|quota|resource_exhausted/i.test(errMsg)) {
            const parsedReset = parseResetTimeFromText(errMsg);
            this.emit({
              type: 'rate_limit.signal',
              severity: 'hard_quota',
              retryAfterSec: parsedReset.retryAfterSec ?? undefined,
              resetsAt: parsedReset.resetsAt ?? undefined,
              rawCode: '429',
              rawMessage: errMsg,
            });
            this.emit({
              type: 'attempt.ended',
              reason: 'quota_exhausted',
              headCommit: cfg.baseCommit,
              error: { code: 'RATE_LIMIT', message: errMsg, httpStatus: 429 },
            });
          } else {
            this.emit({
              type: 'attempt.ended',
              reason: 'error',
              headCommit: cfg.baseCommit,
              error: { code: status, message: errMsg },
            });
          }
        }
      }
    });

    proc.child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    let spawnError: NodeJS.ErrnoException | null = null;
    const exitCode = await new Promise<number | null>((resolve) => {
      let settled = false;
      const done = (code: number | null) => {
        if (settled) return;
        settled = true;
        resolve(code);
      };
      proc.child.once('error', (err: NodeJS.ErrnoException) => {
        spawnError = err;
        done(null);
      });
      proc.child.once('close', (code) => done(code));
    });

    rl?.close();
    this.activeProc = null;

    if (this.aborted) {
      this.emit({
        type: 'attempt.ended',
        reason: 'interrupted',
        headCommit: cfg.baseCommit,
      });
      return;
    }

    if (spawnError) {
      const errObj = spawnError as NodeJS.ErrnoException;
      const code = errObj.code ?? 'SPAWN_ERROR';
      const msg = errObj.message || `Failed to spawn agy binary "${cfg.binary}"`;
      this.emit({
        type: 'attempt.ended',
        reason: 'error',
        headCommit: cfg.baseCommit,
        error: { code, message: msg.slice(0, 400) },
      });
      return;
    }

    if (!gotFinalResult) {
      if (assembledText.trim()) {
        this.emit({
          type: 'message.assistant.completed',
          turnId,
          text: assembledText.trim(),
          stopReason: exitCode === 0 ? 'end_turn' : 'error',
        });
      }
      if (exitCode !== 0) {
        const msg = stderrBuf.trim() || `agy exited with code ${exitCode}`;
        const isQuota = /429|rate.?limit|quota|resource_exhausted/i.test(msg);
        if (isQuota) {
          const parsedReset = parseResetTimeFromText(msg);
          this.emit({
            type: 'rate_limit.signal',
            severity: 'hard_quota',
            retryAfterSec: parsedReset.retryAfterSec ?? undefined,
            resetsAt: parsedReset.resetsAt ?? undefined,
            rawCode: '429',
            rawMessage: msg.slice(0, 400),
          });
        }
        this.emit({
          type: 'attempt.ended',
          reason: isQuota ? 'quota_exhausted' : 'error',
          headCommit: cfg.baseCommit,
          error: { code: isQuota ? 'RATE_LIMIT' : 'AGY_EXIT', message: msg.slice(0, 400), httpStatus: isQuota ? 429 : undefined },
        });
      }
    }
  }

  public async approvePermission(_approvalId: string, _decision: PermissionDecision): Promise<void> {
    // Non-interactive agy print turns use explicit --mode (plan / accept-edits / auto)
  }

  public async abort(): Promise<void> {
    this.aborted = true;
    if (this.activeProc) {
      await this.activeProc.killTree(1000);
      this.activeProc = null;
    }
  }

  public async stop(): Promise<void> {
    await this.abort();
  }
}

function classifyAgyTool(name: string): 'read' | 'edit' | 'shell' | 'search' | 'mcp' | 'other' {
  const lower = name.toLowerCase();
  if (lower.includes('view') || lower.includes('read') || lower.includes('list')) return 'read';
  if (lower.includes('write') || lower.includes('replace') || lower.includes('edit')) return 'edit';
  if (lower.includes('command') || lower.includes('shell')) return 'shell';
  if (lower.includes('grep') || lower.includes('find') || lower.includes('search')) return 'search';
  if (lower.includes('mcp')) return 'mcp';
  return 'other';
}
