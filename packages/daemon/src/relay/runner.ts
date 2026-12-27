import type {
  AgentBenchEntry,
  CanonicalEventEnvelope,
  HandoffPacket,
  TaskSpec,
} from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { createDriverForBenchEntry } from '../drivers/registry.ts';
import {
  buildEnvelope,
  makeId,
  type AgentDriver,
  type PermissionDecision,
  type PermissionRequestContext,
} from '../drivers/types.ts';
import type { ProcessSupervisor } from '../process/supervisor.ts';
import type { WorktreeInfo, WorktreeManager } from '../worktree/manager.ts';
import { RateLimitClassifier } from './classifier.ts';
import { HandoffSerializer } from './handoff.ts';
import { TaskExecutionLedger } from './ledger.ts';

export interface QuotaRelayRunOptions {
  task: TaskSpec;
  stageId: string;
  bench: AgentBenchEntry[];
  initialPrompt: string;
  baseBranch?: string;
  activeMemoryRules?: string[];
  permissionTimeoutMs?: number;
  onPermissionRequest?: (req: PermissionRequestContext) => Promise<PermissionDecision>;
  onEvent?: (event: CanonicalEventEnvelope) => void;
  driverFactory?: (entry: AgentBenchEntry) => AgentDriver;
}

export interface QuotaRelayRunResult {
  status: 'completed' | 'exhausted' | 'failed';
  worktree: WorktreeInfo;
  attemptsRun: Array<{ attemptId: string; agentId: string; driver: string }>;
  handoffs: HandoffPacket[];
  finalCommit: string;
  lastError?: string;
}

/**
 * QuotaRelayRunner:
 * Executes a task across an ordered Agent Bench inside an isolated git worktree.
 * On hard 429 quota exhaustion, repeated identical error doom-loop, or manual swap,
 * freezes the worktree atomically, writes deterministic HANDOFF.md ("Tried & Failed"),
 * and seamlessly resumes on the next bench driver in the same unified Task Session.
 */
export class QuotaRelayRunner {
  private readonly store: FactoryStore;
  private readonly supervisor: ProcessSupervisor;
  private readonly worktrees: WorktreeManager;
  private readonly serializer: HandoffSerializer;
  private readonly cooldownUntil = new Map<string, number>();

  private activeDriver: AgentDriver | null = null;
  private manualSwapRequested = false;

  constructor(
    store: FactoryStore,
    supervisor: ProcessSupervisor,
    worktrees: WorktreeManager,
  ) {
    this.store = store;
    this.supervisor = supervisor;
    this.worktrees = worktrees;
    this.serializer = new HandoffSerializer(worktrees.repoRoot, worktrees, store);
  }

  public async requestManualSwap(): Promise<void> {
    this.manualSwapRequested = true;
    if (this.activeDriver) {
      await this.activeDriver.abort();
    }
  }

  public async run(opts: QuotaRelayRunOptions): Promise<QuotaRelayRunResult> {
    if (opts.bench.length === 0) {
      throw new Error('QuotaRelayRunner requires at least 1 entry in Agent Bench.');
    }

    const worktree = await this.worktrees.create(opts.task.id, opts.baseBranch);
    this.store.upsertTask(
      { ...opts.task, status: 'running', currentStageId: opts.stageId, updatedAt: new Date().toISOString() },
      { path: worktree.worktreePath, branch: worktree.branch },
    );

    const ledger = new TaskExecutionLedger();
    const classifier = new RateLimitClassifier();
    const attemptsRun: QuotaRelayRunResult['attemptsRun'] = [];
    const handoffs: HandoffPacket[] = [];

    let currentPrompt = opts.initialPrompt;
    let lastHandoffId: string | undefined;
    let lastError: string | undefined;

    for (let i = 0; i < opts.bench.length; i++) {
      const benchEntry = opts.bench[i]!;
      const cooldown = this.cooldownUntil.get(benchEntry.id);
      if (cooldown && Date.now() < cooldown) {
        continue;
      }

      let transientBackoffSec: number | null = null;
      let transientAttempts = 0;

      while (true) {
        const attemptId = makeId('att');
        attemptsRun.push({ attemptId, agentId: benchEntry.id, driver: benchEntry.driver });
        if (transientAttempts === 0) classifier.resetAttemptCounters();
        this.manualSwapRequested = false;

        const driver = opts.driverFactory
          ? opts.driverFactory(benchEntry)
          : createDriverForBenchEntry(benchEntry, this.supervisor, this.store);
        this.activeDriver = driver;

        let relayReason: string | null = null;
        let relayCooldownSec = 900;
        let skipReason: string | null = null;
        let fatalError: string | null = null;
        let sawCompletion = false;
        let abortingForRelay = false;
        transientBackoffSec = null;

        const unsubscribe = driver.onEvent((ev) => {
          opts.onEvent?.(ev);
          const ledgerRes = ledger.recordEvent(ev);
          const action = classifier.classifyEvent(ev, ledgerRes.consecutiveError);

          if (action.kind === 'quota_relay' || action.kind === 'doom_loop_break') {
            relayReason = action.reason;
            relayCooldownSec = action.kind === 'quota_relay' ? action.cooldownSec : 0;
            if (!abortingForRelay) {
              abortingForRelay = true;
              void driver.abort().catch(() => {});
            }
          } else if (action.kind === 'transient_backoff') {
            transientBackoffSec = action.retryAfterSec;
          } else if (action.kind === 'auth_skip') {
            skipReason = action.reason;
          } else if (ev.payload.type === 'attempt.ended' && ev.payload.reason === 'error') {
            fatalError = ev.payload.error?.message ?? 'Agent attempt failed';
          } else if (
            ev.payload.type === 'attempt.ended' &&
            ev.payload.reason === 'completed'
          ) {
            sawCompletion = true;
          } else if (
            ev.payload.type === 'message.assistant.completed' &&
            ev.payload.stopReason !== 'error' &&
            ev.payload.stopReason !== 'cancelled'
          ) {
            sawCompletion = true;
          } else if (ev.payload.type === 'telemetry.usage') {
            sawCompletion = true;
          }
        });

        try {
          await driver.startSession({
            taskId: opts.task.id,
            stageId: opts.stageId,
            attemptId,
            cwd: worktree.worktreePath,
            baseCommit: worktree.baseCommit,
            binary: benchEntry.binary,
            args: benchEntry.args,
            agentName: benchEntry.id,
            model: benchEntry.model,
            allowedPaths: opts.task.allowedPaths,
            forbiddenPaths: opts.task.forbiddenPaths,
            extraEnv: worktree.runtime.env,
            resumedFromHandoffId: lastHandoffId,
            permissionTimeoutMs: opts.permissionTimeoutMs,
            onPermissionRequest: opts.onPermissionRequest,
          });

          await driver.sendTurn(currentPrompt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!relayReason) {
            if (/\b(http\s*429|too\s+many\s+requests|rate[_\s-]*limit|quota[_\s-]*(?:exceeded|exhausted)|resource[_\s-]*exhausted)\b/i.test(msg)) {
              relayReason = msg;
            } else if (/\b(ENOENT|unauthorized|unauthenticated)\b/i.test(msg)) {
              skipReason = msg;
            } else {
              fatalError = msg;
            }
          }
        } finally {
          unsubscribe();
          await driver.stop();
          this.activeDriver = null;
        }

        if (this.manualSwapRequested && !relayReason) {
          relayReason = 'Manual user agent swap';
          relayCooldownSec = 0;
        }

        if (
          transientBackoffSec !== null &&
          !relayReason &&
          !fatalError &&
          !skipReason &&
          transientAttempts < 2
        ) {
          transientAttempts++;
          const waitMs = Math.min(30_000, Math.max(250, Math.round(transientBackoffSec * 1000)));
          await new Promise((resolve) => {
            const t = setTimeout(resolve, waitMs);
            if (typeof t.unref === 'function') t.unref();
          });
          continue;
        }

        if (skipReason) {
          lastError = skipReason;
          break;
        }

        if (!relayReason && !fatalError && !sawCompletion) {
          fatalError = `Agent "${benchEntry.id}" exited without emitting a completion or result event`;
        }

        if (!relayReason && !fatalError) {
          // Success! Checkpoint final clean state
          const finalCkpt = this.worktrees.checkpoint(
            opts.task.id,
            `feat(factory): complete ${opts.stageId} (${benchEntry.id})`,
            worktree.baseCommit,
          );
          this.store.updateTaskStatus(opts.task.id, 'watching', opts.stageId);
          return {
            status: 'completed',
            worktree,
            attemptsRun,
            handoffs,
            finalCommit: finalCkpt.commitSha,
          };
        }

        // Failover / Quota Relay path
        const effectiveReason = relayReason ?? fatalError ?? 'Agent failed';
        lastError = effectiveReason;
        if (relayCooldownSec > 0) {
          this.cooldownUntil.set(benchEntry.id, Date.now() + relayCooldownSec * 1000);
        }

        const nextBench = opts.bench[i + 1];
        const serialized = this.serializer.createHandoff({
          task: opts.task,
          stageId: opts.stageId,
          fromAttemptId: attemptId,
          fromAgent: benchEntry.id,
          reason: effectiveReason,
          baseCommit: worktree.baseCommit,
          worktreeBranch: worktree.branch,
          ledger,
          activeMemoryRules: opts.activeMemoryRules,
        });
        handoffs.push(serialized.packet);
        lastHandoffId = serialized.packet.handoffId;

        const handoffEvent = this.store.appendEvent(
          buildEnvelope(
            { taskId: opts.task.id, stageId: opts.stageId, attemptId },
            { kind: 'system' },
            {
              type: 'handoff.created',
              handoffId: serialized.packet.handoffId,
              fromAttemptId: attemptId,
              toDriver: nextBench?.id ?? 'human_escalation',
              checkpointCommit: serialized.packet.checkpointCommit,
              reason: effectiveReason,
              summary: serialized.packet.nextSafeStep,
              handoffPath: serialized.markdownPath,
            },
          ),
        );
        opts.onEvent?.(handoffEvent);

        if (!nextBench) break;

        // Deterministic resume prompt for Agent B
        currentPrompt = [
          `You are resuming Facto task ${opts.task.id} seamlessly after a Quota Relay handoff.`,
          `All prior partial work is committed in this worktree at commit ${serialized.packet.checkpointCommit.slice(0, 8)}.`,
          `Follow the Handoff Packet below strictly — do NOT repeat failed attempts listed in Section 4.`,
          '',
          serialized.markdown,
        ].join('\n');
        break;
      }
    }

    this.store.updateTaskStatus(opts.task.id, 'waiting_human', opts.stageId);
    const headCommit = this.worktrees.getHeadCommit(worktree.worktreePath);
    return {
      status: 'exhausted',
      worktree,
      attemptsRun,
      handoffs,
      finalCommit: headCommit,
      lastError,
    };
  }
}
