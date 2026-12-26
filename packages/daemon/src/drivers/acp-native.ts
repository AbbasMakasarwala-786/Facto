import readline from 'node:readline';
import type { CanonicalEventEnvelope, EventActor } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { ProcessSupervisor, type ManagedProcess } from '../process/supervisor.ts';
import { resolvePermissionWithTimeout } from './policy.ts';
import {
  buildEnvelope,
  extractCandidatePaths,
  makeId,
  type AgentDriver,
  type DriverSessionConfig,
  type PermissionDecision,
  type SendTurnOptions,
} from './types.ts';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 10 * 60_000;

/**
 * Tier-1 Universal ACP Native Driver (JSON-RPC 2.0 over stdio).
 * Covers `opencode acp`, `gemini --acp`, `agy acp`, `@agentclientprotocol/claude-agent-acp`,
 * and any future Agent Client Protocol compliant CLI.
 */
export class AcpNativeDriver implements AgentDriver {
  public readonly driverKind = 'acp-native' as const;
  private readonly supervisor: ProcessSupervisor;
  private readonly store: FactoryStore;
  private readonly listeners = new Set<(event: CanonicalEventEnvelope) => void>();

  private config: DriverSessionConfig | null = null;
  private proc: ManagedProcess | null = null;
  private rl: readline.Interface | null = null;
  private nextRpcId = 1;
  private pendingRpc = new Map<number, PendingRpc>();
  private vendorSessionId: string | undefined;
  private currentTurnId = makeId('turn');
  private turnTextBuffer = '';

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
      agentName: this.config?.agentName ?? 'acp-agent',
      model: this.config?.model,
    };
  }

  private emit(payload: CanonicalEventEnvelope['payload']): void {
    if (!this.config) return;
    const raw = buildEnvelope(this.config, this.actor(), payload);
    const saved = this.store.appendEvent(raw);
    for (const fn of this.listeners) fn(saved);
  }

  private writeJson(obj: Record<string, unknown>): void {
    if (!this.proc?.child.stdin || this.proc.child.stdin.destroyed || this.proc.child.stdin.writableEnded) return;
    try {
      this.proc.child.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Child stdin closed (EPIPE) — handled by error/exit listeners
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pendingRpc.clear();
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingRpc.get(id);
        if (!pending) return;
        this.pendingRpc.delete(id);
        pending.reject(new Error(`ACP RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
      this.writeJson({ jsonrpc: '2.0', id, method, params });
    });
  }

  public async startSession(config: DriverSessionConfig): Promise<{ vendorSessionId?: string }> {
    this.config = config;
    const customArgs = config.args ?? [];
    const isMockScript = customArgs.some((a) => /\.(mjs|cjs|js|ts)$/.test(a));
    let args: string[];
    if (isMockScript) {
      args = [...customArgs];
    } else if (customArgs.length === 0) {
      args = ['acp'];
    } else if (customArgs.some((a) => a === 'acp' || a === '--acp')) {
      args = [...customArgs];
    } else {
      args = ['acp', ...customArgs];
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
    this.proc.child.stderr?.on('data', () => {
      // Drain stderr so pipe buffer never stalls child process
    });

    this.proc.child.once('error', (err: NodeJS.ErrnoException) => {
      this.rejectAllPending(err);
      this.emit({
        type: 'attempt.ended',
        reason: 'error',
        headCommit: config.baseCommit,
        error: {
          code: err.code ?? 'SPAWN_ERROR',
          message: err.message || `Failed to spawn ACP binary "${config.binary}"`,
        },
      });
    });

    if (this.proc.child.stdout) {
      this.rl = readline.createInterface({ input: this.proc.child.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => {
        this.handleLine(line).catch((err) => {
          this.emit({
            type: 'attempt.ended',
            reason: 'error',
            headCommit: config.baseCommit,
            error: {
              code: 'DRIVER_LINE_ERROR',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
      });
    }

    this.proc.child.once('exit', (code) => {
      this.rejectAllPending(new Error(`ACP process exited prematurely with code ${code ?? 'null'}`));
    });

    // 1. ACP initialize handshake — truthfully advertise only implemented capabilities
    await this.sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'software-factory', version: '0.1.0' },
    });

    // 2. ACP session/new with scoped MCP injection
    const sessionRes = (await this.sendRequest('session/new', {
      cwd: config.cwd,
      mcpServers: (config.mcpServers ?? []).map((m) => ({
        name: m.name,
        command: m.command,
        args: m.args,
        env: Object.entries(m.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
    })) as Record<string, unknown>;

    this.vendorSessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : makeId('acp');

    // 3. Only call session/set_model if the agent explicitly advertises model selection
    if (config.model && sessionRes.models && typeof sessionRes.models === 'object') {
      try {
        await this.sendRequest(
          'session/set_model',
          { sessionId: this.vendorSessionId, modelId: config.model },
          5_000,
        );
      } catch {
        // Agent rejected or timed out on model switch — do not crash session start
        console.warn(`[acp-native] Agent did not apply requested model "${config.model}"`);
      }
    } else if (config.model) {
      console.warn(
        `[acp-native] Requested model "${config.model}" was not applied because ACP agent did not advertise model selection.`,
      );
    }

    this.emit({
      type: 'attempt.started',
      vendorSessionId: this.vendorSessionId,
      resumedFromHandoffId: config.resumedFromHandoffId,
      baseCommit: config.baseCommit,
    });

    return { vendorSessionId: this.vendorSessionId };
  }

  public async sendTurn(prompt: string, opts?: SendTurnOptions): Promise<void> {
    if (!this.config || !this.vendorSessionId) throw new Error('AcpNativeDriver session not started');

    this.currentTurnId = makeId('turn');
    this.turnTextBuffer = '';

    const userEvent = buildEnvelope(
      this.config,
      { kind: 'user' },
      { type: 'message.user', text: prompt, steeringMode: opts?.liveSteer ? 'live_steer' : 'new_turn' },
    );
    const saved = this.store.appendEvent(userEvent);
    for (const fn of this.listeners) fn(saved);

    try {
      const res = (await this.sendRequest(
        'session/prompt',
        {
          sessionId: this.vendorSessionId,
          prompt: [{ type: 'text', text: prompt }],
        },
        DEFAULT_PROMPT_TIMEOUT_MS,
      )) as Record<string, unknown>;

      if (this.turnTextBuffer.length > 0) {
        this.emit({
          type: 'message.assistant.completed',
          turnId: this.currentTurnId,
          text: this.turnTextBuffer,
          stopReason: mapAcpStopReason(res.stopReason),
        });
      }

      const meta = (res._meta ?? {}) as Record<string, unknown>;
      const usage = (meta.usage ?? res.usage) as Record<string, unknown> | undefined;
      if (usage) {
        this.emit({
          type: 'telemetry.usage',
          inputTokens: Number(usage.inputTokens ?? usage.input_tokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? usage.output_tokens ?? 0),
          costUsd: usage.costUsd !== undefined ? Number(usage.costUsd) : undefined,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/429|rate.?limit|quota/i.test(msg)) {
        this.emit({
          type: 'rate_limit.signal',
          severity: 'hard_quota',
          rawCode: '429',
          rawMessage: msg,
        });
        this.emit({
          type: 'attempt.ended',
          reason: 'quota_exhausted',
          headCommit: this.config.baseCommit,
          error: { code: 'RATE_LIMIT', message: msg, httpStatus: 429 },
        });
      } else {
        this.emit({
          type: 'attempt.ended',
          reason: 'error',
          headCommit: this.config.baseCommit,
          error: { code: 'ACP_ERROR', message: msg },
        });
      }
    }
  }

  public async approvePermission(_approvalId: string, _decision: PermissionDecision): Promise<void> {
    // Handled synchronously via onPermissionRequest callback during reverse RPC
  }

  public async abort(): Promise<void> {
    if (!this.vendorSessionId) return;
    this.writeJson({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: this.vendorSessionId },
    });
  }

  public async stop(): Promise<void> {
    this.rl?.close();
    this.rl = null;
    this.rejectAllPending(new Error('AcpNativeDriver stopped'));
    if (this.proc) {
      await this.proc.killTree();
      this.proc = null;
    }
  }

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to an outbound request
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRpc.get(Number(msg.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(Number(msg.id));
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject(new Error(String(errObj.message ?? JSON.stringify(errObj))));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    // Inbound notification: session/update
    if (msg.method === 'session/update') {
      this.handleSessionUpdate((msg.params ?? {}) as Record<string, unknown>);
      return;
    }

    // Reverse RPC: session/request_permission
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      await this.handlePermissionRpc(msg.id, (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? update.type ?? '');

    if (kind === 'agent_thought_chunk') {
      const content = (update.content ?? {}) as Record<string, unknown>;
      const text = typeof content.text === 'string' ? content.text : String(update.text ?? '');
      if (text) this.emit({ type: 'thinking.delta', turnId: this.currentTurnId, text });
      return;
    }

    if (kind === 'agent_message_chunk') {
      const content = (update.content ?? {}) as Record<string, unknown>;
      const text = typeof content.text === 'string' ? content.text : String(update.text ?? '');
      if (text) {
        this.turnTextBuffer += text;
        this.emit({ type: 'message.assistant.delta', turnId: this.currentTurnId, text });
      }
      return;
    }

    if (kind === 'tool_call') {
      const rawInput =
        update.rawInput && typeof update.rawInput === 'object'
          ? (update.rawInput as Record<string, unknown>)
          : {};
      const toolName = String(update.title ?? update.toolName ?? 'tool');
      this.emit({
        type: 'tool.started',
        toolCallId: String(update.toolCallId ?? makeId('tc')),
        name: toolName,
        kind: mapAcpToolKind(update.kind),
        input: rawInput,
        paths: extractCandidatePaths(rawInput),
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const status = String(update.status ?? '');
      if (status === 'completed' || status === 'failed') {
        const output =
          typeof update.rawOutput === 'string'
            ? update.rawOutput
            : JSON.stringify(update.rawOutput ?? '');
        this.emit({
          type: 'tool.completed',
          toolCallId: String(update.toolCallId ?? 'unknown'),
          status: status === 'completed' ? 'success' : 'error',
          outputSummary: output.slice(0, 600),
          exitCode: status === 'completed' ? 0 : 1,
        });
      }
      if (Array.isArray(update.content)) {
        for (const item of update.content) {
          const obj = (item ?? {}) as Record<string, unknown>;
          if (obj.type === 'diff' && typeof obj.path === 'string') {
            this.emit({
              type: 'diff.updated',
              baseCommit: this.config?.baseCommit ?? 'HEAD',
              files: [
                {
                  path: obj.path,
                  status: 'modified',
                  additions: 0,
                  deletions: 0,
                  unifiedDiff: String(obj.newText ?? ''),
                },
              ],
            });
          }
        }
      }
    }
  }

  private async handlePermissionRpc(rpcId: unknown, params: Record<string, unknown>): Promise<void> {
    if (!this.config) return;
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const toolName = String(toolCall.title ?? toolCall.toolName ?? 'tool');
    const rawInput =
      toolCall.rawInput && typeof toolCall.rawInput === 'object'
        ? (toolCall.rawInput as Record<string, unknown>)
        : {};
    const paths = extractCandidatePaths(rawInput);
    const options = Array.isArray(params.options)
      ? (params.options as Array<Record<string, unknown>>)
      : [];

    const approvalId = makeId('apr');
    const summary = paths.length > 0 ? `${toolName} on ${paths.join(', ')}` : `Execute ${toolName}`;

    this.store.recordPendingApproval({
      approvalId,
      taskId: this.config.taskId,
      vendorRequestId: String(rpcId),
      toolName,
      summary,
      input: rawInput,
      createdAt: new Date().toISOString(),
    });

    this.emit({
      type: 'permission.requested',
      approvalId,
      vendorRequestId: String(rpcId),
      toolName,
      riskLevel: 'medium',
      summary,
      input: rawInput,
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
          vendorRequestId: String(rpcId),
          toolName,
          summary,
          input: rawInput,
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
    const allowOpt = options.find((o) => {
      const val = String(o.kind ?? o.optionId ?? '').toLowerCase();
      return /^allow($|[_-])/.test(val);
    });
    const denyOpt = options.find((o) => {
      const val = String(o.kind ?? o.optionId ?? '').toLowerCase();
      return /^(reject|deny|disallow)($|[_-])/.test(val);
    });

    this.writeJson({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        outcome: allowed
          ? { outcome: 'selected', optionId: String(allowOpt?.optionId ?? 'allow_once') }
          : denyOpt
            ? { outcome: 'selected', optionId: String(denyOpt.optionId) }
            : { outcome: 'cancelled' },
      },
    });
  }
}

function mapAcpToolKind(kind: unknown): 'read' | 'edit' | 'shell' | 'search' | 'mcp' | 'other' {
  const s = String(kind ?? '').toLowerCase();
  if (s === 'read') return 'read';
  if (s === 'edit' || s === 'delete' || s === 'move') return 'edit';
  if (s === 'execute') return 'shell';
  if (s === 'search') return 'search';
  return 'other';
}

function mapAcpStopReason(reason: unknown): 'end_turn' | 'tool_use' | 'max_tokens' | 'cancelled' | 'error' {
  const s = String(reason ?? 'end_turn');
  if (s === 'cancelled' || s === 'max_tokens' || s === 'tool_use') return s;
  return 'end_turn';
}
