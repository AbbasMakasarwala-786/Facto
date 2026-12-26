import readline from 'node:readline';
import type { CanonicalEventEnvelope, EventActor } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { ProcessSupervisor, type ManagedProcess } from '../process/supervisor.ts';
import { resolvePermissionWithTimeout } from './policy.ts';
import { parseCodexRateLimits, parseResetTimeFromText } from '../usage/quota-monitor.ts';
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

/**
 * Tier-1 Native Driver for OpenAI Codex CLI (`codex app-server --listen stdio://`).
 * Handles:
 *  - Codex's wire quirk (omits `"jsonrpc": "2.0"` header on frames)
 *  - Native live mid-turn steering (`turn/steer` without aborting active turn!)
 *  - Live diffs (`turn/diff/updated`), structured quota signals (`account/rateLimits/updated` + `codexErrorInfo`)
 *  - Server-initiated approvals (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`)
 */
export class CodexNativeDriver implements AgentDriver {
  public readonly driverKind = 'codex-native' as const;
  private readonly supervisor: ProcessSupervisor;
  private readonly store: FactoryStore;
  private readonly listeners = new Set<(event: CanonicalEventEnvelope) => void>();

  private config: DriverSessionConfig | null = null;
  private proc: ManagedProcess | null = null;
  private rl: readline.Interface | null = null;
  private nextRpcId = 1;
  private pendingRpc = new Map<number, PendingRpc>();
  private threadId: string | undefined;
  private activeTurnId: string | null = null;
  private turnResolver: (() => void) | null = null;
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
      agentName: this.config?.agentName ?? 'codex',
      model: this.config?.model,
    };
  }

  private emit(payload: CanonicalEventEnvelope['payload']): void {
    if (!this.config) return;
    const raw = buildEnvelope(this.config, this.actor(), payload);
    const saved = this.store.appendEvent(raw);
    for (const fn of this.listeners) fn(saved);
  }

  private writeFrame(obj: Record<string, unknown>): void {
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
        pending.reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
      this.writeFrame({ id, method, params });
    });
  }

  public async startSession(config: DriverSessionConfig): Promise<{ vendorSessionId?: string }> {
    this.config = config;
    const customArgs = config.args ?? [];
    const isMockScript = customArgs.some((a) => /\.(mjs|cjs|js|ts)$/.test(a));

    let args: string[];
    if (isMockScript) {
      args = [...customArgs];
    } else {
      args = ['app-server', '--listen', 'stdio://'];
      for (let i = 0; i < customArgs.length; i++) {
        const flag = customArgs[i]!;
        if (flag === 'app-server') continue;
        if (flag === '--listen') {
          i++; // skip duplicate --listen value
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
          message: err.message || `Failed to spawn Codex binary "${config.binary}"`,
        },
      });
      this.finishTurn();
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
          this.finishTurn();
        });
      });
    }

    this.proc.child.once('exit', (code) => {
      this.rejectAllPending(new Error(`Codex app-server exited with code ${code ?? 'null'}`));
      if (this.turnResolver) {
        if (code !== 0) {
          this.emit({
            type: 'attempt.ended',
            reason: 'error',
            headCommit: config.baseCommit,
            error: {
              code: 'PROCESS_EXIT',
              message: `Codex app-server exited with code ${code ?? 'null'}`,
            },
          });
        }
        this.finishTurn();
      }
    });

    await this.sendRequest('initialize', {
      clientInfo: { name: 'software-factory', version: '0.1.0' },
    });

    const threadRes = (await this.sendRequest('thread/start', {
      cwd: config.cwd,
      model: config.model,
    })) as Record<string, unknown>;

    const threadObj = (threadRes.thread ?? threadRes) as Record<string, unknown>;
    this.threadId = String(threadObj.id ?? threadRes.threadId ?? makeId('thr'));

    this.emit({
      type: 'attempt.started',
      vendorSessionId: this.threadId,
      resumedFromHandoffId: config.resumedFromHandoffId,
      baseCommit: config.baseCommit,
    });

    return { vendorSessionId: this.threadId };
  }

  public async sendTurn(prompt: string, opts?: SendTurnOptions): Promise<void> {
    if (!this.config || !this.threadId) throw new Error('CodexNativeDriver session not started');

    const userEvent = buildEnvelope(
      this.config,
      { kind: 'user' },
      { type: 'message.user', text: prompt, steeringMode: opts?.liveSteer ? 'live_steer' : 'new_turn' },
    );
    const saved = this.store.appendEvent(userEvent);
    for (const fn of this.listeners) fn(saved);

    // Native Codex live mid-turn steering!
    if (this.activeTurnId && opts?.liveSteer) {
      await this.sendRequest('turn/steer', {
        threadId: this.threadId,
        turnId: this.activeTurnId,
        input: [{ type: 'text', text: prompt }],
      });
      return;
    }

    // Guard against silently overwriting a prior unresolved turnResolver
    if (this.turnResolver) {
      await new Promise<void>((resolve) => {
        const prev = this.turnResolver;
        this.turnResolver = () => {
          prev?.();
          resolve();
        };
      });
    }

    this.turnTextBuffer = '';
    const turnDone = new Promise<void>((resolve) => {
      this.turnResolver = resolve;
    });

    try {
      const startRes = (await this.sendRequest('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: prompt }],
      })) as Record<string, unknown>;
      const turnObj = (startRes.turn ?? startRes) as Record<string, unknown>;
      this.activeTurnId = String(turnObj.id ?? makeId('turn'));
    } catch (err) {
      this.finishTurn();
      throw err;
    }

    await turnDone;
  }

  public async approvePermission(_approvalId: string, _decision: PermissionDecision): Promise<void> {
    // Handled synchronously via onPermissionRequest callback during server-initiated RPC
  }

  public async abort(): Promise<void> {
    if (!this.threadId || !this.activeTurnId) return;
    try {
      await this.sendRequest('turn/interrupt', {
        threadId: this.threadId,
        turnId: this.activeTurnId,
      });
    } catch {
      // Process may already be shutting down
    }
  }

  public async stop(): Promise<void> {
    this.rl?.close();
    this.rl = null;
    this.rejectAllPending(new Error('CodexNativeDriver stopped'));
    if (this.proc) {
      await this.proc.killTree();
      this.proc = null;
    }
    this.finishTurn();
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

    // RPC response (tolerates omitted "jsonrpc": "2.0")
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

    const method = String(msg.method ?? '');
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // Server-initiated approval RPCs
    if (
      msg.id !== undefined &&
      (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')
    ) {
      await this.handleApprovalRpc(msg.id, method, params);
      return;
    }

    const turnId = this.activeTurnId ?? 'turn';

    if (method === 'item/reasoning/summaryTextDelta') {
      const text = String(params.delta ?? '');
      if (text) this.emit({ type: 'thinking.delta', turnId, text });
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const text = String(params.delta ?? '');
      if (text) {
        this.turnTextBuffer += text;
        this.emit({ type: 'message.assistant.delta', turnId, text });
      }
      return;
    }

    if (method === 'item/started') {
      const item = (params.item ?? params) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'commandExecution' || itemType === 'fileChange') {
        const paths = extractCandidatePaths(item);
        this.emit({
          type: 'tool.started',
          toolCallId: String(item.id ?? makeId('tc')),
          name: itemType === 'commandExecution' ? 'Bash' : 'fileChange',
          kind: itemType === 'commandExecution' ? 'shell' : 'edit',
          input: item,
          paths,
        });
      }
      return;
    }

    if (method === 'item/completed') {
      const item = (params.item ?? params) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'commandExecution' || itemType === 'fileChange') {
        const exitCode = item.exitCode !== undefined ? Number(item.exitCode) : 0;
        this.emit({
          type: 'tool.completed',
          toolCallId: String(item.id ?? 'unknown'),
          status: exitCode === 0 ? 'success' : 'error',
          outputSummary: String(item.aggregatedOutput ?? item.output ?? '').slice(0, 600),
          exitCode,
        });
      }
      return;
    }

    if (method === 'turn/diff/updated') {
      const unifiedDiff = String(params.diff ?? '');
      if (unifiedDiff) {
        this.emit({
          type: 'diff.updated',
          baseCommit: this.config?.baseCommit ?? 'HEAD',
          files: [
            {
              path: String(params.path ?? 'worktree'),
              status: 'modified',
              additions: 0,
              deletions: 0,
              unifiedDiff,
            },
          ],
        });
      }
      return;
    }

    if (method === 'account/rateLimits/updated') {
      const windows = parseCodexRateLimits(params);
      if (windows.length > 0) {
        const maxUsed = Math.max(...windows.map((w) => w.usedPercent));
        const nextReset = windows.map((w) => w.resetsAt).find(Boolean) ?? undefined;
        this.emit({
          type: 'rate_limit.signal',
          severity: maxUsed >= 100 ? 'hard_quota' : 'warning',
          usedPercent: maxUsed,
          resetsAt: nextReset,
          windows,
          rawMessage: `Codex account rate limit at ${maxUsed}%`,
        } as Parameters<CodexNativeDriver['emit']>[0]);
      }
      return;
    }

    if (method === 'error') {
      const errObj = (params.error ?? params) as Record<string, unknown>;
      const codexInfo = String(errObj.codexErrorInfo ?? 'CODEX_ERROR');
      const willRetry = Boolean(params.willRetry ?? errObj.willRetry);
      const isQuota = /rateLimit|usageLimit|insufficientQuota/i.test(codexInfo);

      if (isQuota) {
        const msgText = String(errObj.message ?? codexInfo);
        const parsedReset = parseResetTimeFromText(msgText);
        this.emit({
          type: 'rate_limit.signal',
          severity: willRetry ? 'transient' : 'hard_quota',
          retryAfterSec: parsedReset.retryAfterSec ?? undefined,
          resetsAt: parsedReset.resetsAt ?? undefined,
          rawCode: codexInfo,
          rawMessage: msgText,
        });
      }
      if (!willRetry) {
        this.emit({
          type: 'attempt.ended',
          reason: isQuota ? 'quota_exhausted' : 'error',
          headCommit: this.config?.baseCommit ?? '',
          error: {
            code: codexInfo,
            message: String(errObj.message ?? codexInfo),
            httpStatus: isQuota ? 429 : undefined,
            willRetry: false,
          },
        });
        this.finishTurn();
      }
      return;
    }

    if (method === 'turn/completed') {
      if (this.turnTextBuffer.length > 0) {
        this.emit({
          type: 'message.assistant.completed',
          turnId,
          text: this.turnTextBuffer,
          stopReason: 'end_turn',
        });
      }
      const usage = (params.usage ?? {}) as Record<string, unknown>;
      if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
        this.emit({
          type: 'telemetry.usage',
          inputTokens: Number(usage.inputTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? 0),
          costUsd: usage.costUsd !== undefined ? Number(usage.costUsd) : undefined,
        });
      }
      this.finishTurn();
    }
  }

  private finishTurn(): void {
    this.activeTurnId = null;
    if (this.turnResolver) {
      const resolve = this.turnResolver;
      this.turnResolver = null;
      resolve();
    }
  }

  private async handleApprovalRpc(
    rpcId: unknown,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (!this.config) return;
    const toolName = method.includes('commandExecution') ? 'Bash' : 'fileChange';
    const paths = extractCandidatePaths(params);
    const approvalId = makeId('apr');
    const summary =
      toolName === 'Bash'
        ? `Run command: ${String(params.command ?? '')}`
        : `Modify file: ${paths.join(', ') || 'worktree'}`;

    this.store.recordPendingApproval({
      approvalId,
      taskId: this.config.taskId,
      vendorRequestId: String(rpcId),
      toolName,
      summary,
      input: params,
      createdAt: new Date().toISOString(),
    });

    this.emit({
      type: 'permission.requested',
      approvalId,
      vendorRequestId: String(rpcId),
      toolName,
      riskLevel: 'medium',
      summary,
      input: params,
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
          input: params,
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
    this.writeFrame({
      id: rpcId,
      result: {
        decision: allowed ? 'accept' : 'decline',
        reason: decision.feedback,
      },
    });
  }
}
