import fs from 'node:fs';
import type { FactoryStore, QuotaResumeScheduleRecord } from '../db/store.ts';
import { buildEnvelope, makeId } from '../drivers/types.ts';
import type { CliUsageMonitor } from './quota-monitor.ts';

const MAX_TIMER_SLICE_MS = 60_000; // Safe 1-minute slice handles laptop sleep/wake & multi-day waits cleanly
const MAX_RESUME_ATTEMPTS = 5; // Cap automatic retry loops to avoid infinite spinning

export interface QuotaResumeSchedulerHooks {
  onResumeTask: (schedule: QuotaResumeScheduleRecord, handoffMarkdown?: string) => Promise<void>;
  broadcast?: (event: string, data: unknown) => void;
  /** Optional safety buffer added after provider reset timestamp (default 15_000ms) */
  safetyBufferMs?: number;
}

/**
 * Persistent Auto-Resume-After-Quota-Refresh Scheduler:
 * When all CLIs on a stage bench exhaust credits (hard 429 / quota_exhausted),
 * parks the task cleanly with a git checkpoint + HANDOFF.md, tracks the exact
 * reset timestamp in SQLite (surviving daemon restarts), verifies credits refreshed
 * at reset time, and automatically restarts the Factory stage to complete the work.
 */
export class QuotaResumeScheduler {
  private readonly store: FactoryStore;
  private readonly usageMonitor: CliUsageMonitor;
  private readonly hooks: QuotaResumeSchedulerHooks;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private stopped = false;

  constructor(store: FactoryStore, usageMonitor: CliUsageMonitor, hooks: QuotaResumeSchedulerHooks) {
    this.store = store;
    this.usageMonitor = usageMonitor;
    this.hooks = hooks;
  }

  public isAutoResumeEnabled(): boolean {
    const settings = this.store.getGlobalSettings<{ autoResumeOnQuotaRefresh?: boolean }>();
    return settings?.autoResumeOnQuotaRefresh !== false; // Enabled by default
  }

  public getDefaultCooldownSec(): number {
    const settings = this.store.getGlobalSettings<{ defaultQuotaCooldownSec?: number }>();
    const val = Number(settings?.defaultQuotaCooldownSec ?? 900); // 15 min fallback if provider gives no reset hint
    return Number.isFinite(val) && val >= 1 ? val : 900;
  }

  /**
   * Computes exact resumeAt ISO timestamp from (1) live CLI quota window reset,
   * (2) wire 429 signal reset/retryAfter, or (3) configurable cooldown fallback.
   */
  public computeResumeAt(
    cliId: string,
    hint?: { resetsAt?: string | null; retryAfterSec?: number | null },
  ): string {
    const bufferMs = this.hooks.safetyBufferMs ?? 15_000;
    const nowMs = Date.now();

    const candidates: number[] = [];
    if (hint?.resetsAt) {
      const parsed = Date.parse(hint.resetsAt);
      if (!Number.isNaN(parsed) && parsed > nowMs) candidates.push(parsed + bufferMs);
    }
    if (hint?.retryAfterSec !== undefined && hint.retryAfterSec !== null && hint.retryAfterSec > 0) {
      candidates.push(nowMs + hint.retryAfterSec * 1000 + bufferMs);
    }
    const monitorReset = this.usageMonitor.resolveNextResetAt(cliId);
    if (monitorReset) {
      const parsed = Date.parse(monitorReset);
      if (!Number.isNaN(parsed) && parsed > nowMs) candidates.push(parsed + bufferMs);
    }

    if (candidates.length > 0) {
      // Wait for ALL exhausted reset windows (latest reset) rather than waking up into another 429
      return new Date(Math.max(...candidates)).toISOString();
    }

    return new Date(nowMs + this.getDefaultCooldownSec() * 1000).toISOString();
  }

  /**
   * Parks a quota-exhausted task, persists its schedule in SQLite, opens an Amber status strip,
   * and arms the background wakeup timer if auto-resume is enabled.
   */
  public scheduleTaskResume(input: {
    taskId: string;
    projectId: string;
    stageId: string;
    cliId: string;
    handoffId: string;
    handoffPath: string;
    checkpointCommit: string;
    reason: string;
    resetsAt?: string | null;
    retryAfterSec?: number | null;
  }): QuotaResumeScheduleRecord {
    const cliId = this.usageMonitor.normalizeCliId(input.cliId);
    const resumeAt = this.computeResumeAt(cliId, {
      resetsAt: input.resetsAt,
      retryAfterSec: input.retryAfterSec,
    });
    const nowIso = new Date().toISOString();
    const autoEnabled = this.isAutoResumeEnabled();

    const existing = this.store.getQuotaResumeSchedule(input.taskId);
    const record: QuotaResumeScheduleRecord = {
      taskId: input.taskId,
      projectId: input.projectId,
      stageId: input.stageId,
      cliId,
      handoffId: input.handoffId,
      handoffPath: input.handoffPath,
      checkpointCommit: input.checkpointCommit,
      reason: input.reason,
      resumeAt,
      status: autoEnabled ? 'scheduled' : 'cancelled',
      attempts: existing ? existing.attempts : 0,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.store.upsertQuotaResumeSchedule(record);
    this.usageMonitor.markCliExhausted(cliId, resumeAt, input.reason);
    this.store.updateTaskStatus(input.taskId, 'waiting_quota_reset', input.stageId);

    const shortSha = input.checkpointCommit.slice(0, 8);
    const ev = this.store.appendEvent(
      buildEnvelope(
        { taskId: input.taskId, stageId: input.stageId, attemptId: makeId('quota') },
        { kind: 'system' },
        {
          type: 'message.assistant.completed',
          turnId: makeId('turn'),
          stopReason: 'end_turn',
          text: autoEnabled
            ? `Paused for ${cliId} credit refresh (${input.reason}). Checkpointed worktree at ${shortSha} with HANDOFF.md. Facto will automatically resume ${input.stageId} at ${resumeAt}.`
            : `Paused for ${cliId} credit refresh (${input.reason}). Checkpointed worktree at ${shortSha}. Auto-resume is disabled — click "Resume Now" once credits refresh.`,
        },
      ),
    );
    this.hooks.broadcast?.('task.event', { taskId: input.taskId, event: ev });

    // Resolve stale escalations before opening the fresh quota countdown strip
    for (const esc of this.store.listOpenEscalations(input.taskId)) {
      this.store.resolveEscalation(esc.id, { supersededBy: 'quota_reset' });
    }
    this.store.openEscalation({
      id: makeId('esc'),
      taskId: input.taskId,
      stageId: input.stageId,
      kind: 'quota_reset',
      glowKind: 'amber_decision',
      title: autoEnabled
        ? `Waiting for ${cliId} Credit Refresh (Auto-Resume Armed)`
        : `Paused — ${cliId} Credits Exhausted`,
      promptMd: `Checkpoint ${shortSha} & HANDOFF.md saved safely. ${
        autoEnabled ? `Factory will automatically wake up and finish this stage at ${resumeAt}.` : `Expected refresh: ${resumeAt}.`
      }`,
      options: [
        { id: 'resume_quota_now', label: 'Resume Now', recommended: !autoEnabled },
        ...(autoEnabled ? [{ id: 'cancel_auto_resume', label: 'Cancel Auto-Resume' }] : []),
      ],
    });

    if (autoEnabled) {
      this.armTimer(record.taskId);
    }

    this.hooks.broadcast?.('quota.scheduled', { schedule: record });
    this.hooks.broadcast?.('state.changed', { reason: 'quota.scheduled', taskId: input.taskId });
    return record;
  }

  /**
   * Re-arms all persisted `'scheduled'` and interrupted `'verifying'` quota resumes on daemon startup
   * so overnight waits survive restarts cleanly.
   */
  public recoverOnBoot(): QuotaResumeScheduleRecord[] {
    const scheduled = this.store.listQuotaResumeSchedules('scheduled');
    const verifying = this.store.listQuotaResumeSchedules('verifying');
    for (const sched of verifying) {
      this.store.updateQuotaResumeScheduleStatus(sched.taskId, 'scheduled', {
        reason: 'Recovered interrupted verification after daemon restart',
      });
    }
    const all = [...scheduled, ...verifying];
    for (const sched of all) {
      this.armTimer(sched.taskId);
    }
    return all;
  }

  public listSchedules(): QuotaResumeScheduleRecord[] {
    return this.store.listQuotaResumeSchedules();
  }

  private armTimer(taskId: string): void {
    if (this.stopped) return;
    const prev = this.timers.get(taskId);
    if (prev) clearTimeout(prev);

    const sched = this.store.getQuotaResumeSchedule(taskId);
    if (!sched || sched.status !== 'scheduled') return;

    const remainingMs = Math.max(0, Date.parse(sched.resumeAt) - Date.now());
    const delayMs = Math.min(remainingMs, MAX_TIMER_SLICE_MS);

    const handle = setTimeout(() => {
      this.timers.delete(taskId);
      if (this.stopped) return;
      const latest = this.store.getQuotaResumeSchedule(taskId);
      if (!latest || latest.status !== 'scheduled') return;
      if (Date.now() + 250 < Date.parse(latest.resumeAt)) {
        // Long sleep window: re-slice cleanly until wall-clock reaches resumeAt
        this.armTimer(taskId);
        return;
      }
      void this.triggerResume(taskId, { force: false, reason: 'Credit refresh window reached' });
    }, delayMs);

    if (typeof handle.unref === 'function') handle.unref();
    this.timers.set(taskId, handle);
  }

  public async triggerResume(
    taskId: string,
    opts?: { force?: boolean; reason?: string },
  ): Promise<{ resumed: boolean; status: string; nextResumeAt?: string }> {
    if (this.inFlight.has(taskId)) {
      return { resumed: false, status: 'already_resuming' };
    }

    const sched = this.store.getQuotaResumeSchedule(taskId);
    if (!sched) return { resumed: false, status: 'not_found' };
    if (!opts?.force && sched.status !== 'scheduled') {
      return { resumed: false, status: sched.status };
    }
    if (!opts?.force && sched.attempts >= MAX_RESUME_ATTEMPTS) {
      this.store.updateQuotaResumeScheduleStatus(taskId, 'failed', {
        reason: `Exceeded max auto-resume attempts (${MAX_RESUME_ATTEMPTS})`,
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', sched.stageId);
      this.hooks.broadcast?.('state.changed', { reason: 'quota.failed', taskId });
      return { resumed: false, status: 'failed' };
    }

    const prevTimer = this.timers.get(taskId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.timers.delete(taskId);
    }

    this.inFlight.add(taskId);
    try {
      this.store.updateQuotaResumeScheduleStatus(taskId, 'verifying', { incrementAttempts: true });
      const currentAttempts = sched.attempts + 1;

      // Unless user clicked "Resume Now", probe live CLI usage to confirm credits actually refreshed
      if (!opts?.force) {
        let probeError: string | null = null;
        const refreshed = await this.usageMonitor.refreshCli(sched.cliId).catch((err) => {
          probeError = err instanceof Error ? err.message : String(err);
          return null;
        });

        // Never blindly mark CLI ready if the probe actually errored or timed out
        if (probeError || (refreshed && (refreshed.lastError || refreshed.status === 'unavailable'))) {
          if (currentAttempts >= MAX_RESUME_ATTEMPTS) {
            this.store.updateQuotaResumeScheduleStatus(taskId, 'failed', {
              reason: `Quota probe failed after ${currentAttempts} attempts: ${probeError ?? refreshed?.lastError ?? 'unavailable'}`,
            });
            this.store.updateTaskStatus(taskId, 'waiting_human', sched.stageId);
            this.hooks.broadcast?.('state.changed', { reason: 'quota.failed', taskId });
            return { resumed: false, status: 'failed' };
          }
          const backoffMs = Math.min(300_000, 30_000 * Math.pow(2, Math.max(0, currentAttempts - 1)));
          const nextIso = new Date(Date.now() + backoffMs).toISOString();
          this.store.updateQuotaResumeScheduleStatus(taskId, 'scheduled', {
            resumeAt: nextIso,
            reason: `Quota refresh probe failed (${probeError ?? refreshed?.lastError ?? 'unavailable'}); retrying at ${nextIso}`,
          });
          this.armTimer(taskId);
          this.hooks.broadcast?.('state.changed', { reason: 'quota.rescheduled', taskId });
          return { resumed: false, status: 'rescheduled', nextResumeAt: nextIso };
        }

        if (refreshed && refreshed.status === 'exhausted') {
          if (currentAttempts >= MAX_RESUME_ATTEMPTS) {
            this.store.updateQuotaResumeScheduleStatus(taskId, 'failed', {
              reason: `Provider still exhausted after ${currentAttempts} auto-resume attempts`,
            });
            this.store.updateTaskStatus(taskId, 'waiting_human', sched.stageId);
            this.hooks.broadcast?.('state.changed', { reason: 'quota.failed', taskId });
            return { resumed: false, status: 'failed' };
          }
          const newerReset = refreshed.windows
            .map((w) => w.resetsAt)
            .filter((r): r is string => Boolean(r) && Date.parse(r!) > Date.now() + 5_000)
            .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
          const nextIso = newerReset
            ? new Date(Date.parse(newerReset) + (this.hooks.safetyBufferMs ?? 15_000)).toISOString()
            : new Date(Date.now() + Math.min(300_000, 30_000 * Math.pow(2, Math.max(0, currentAttempts - 1)))).toISOString();
          this.store.updateQuotaResumeScheduleStatus(taskId, 'scheduled', {
            resumeAt: nextIso,
            reason: `Provider still exhausted; re-scheduled for ${nextIso}`,
          });
          this.armTimer(taskId);
          this.hooks.broadcast?.('state.changed', { reason: 'quota.rescheduled', taskId });
          return { resumed: false, status: 'rescheduled', nextResumeAt: nextIso };
        }
      }

      this.usageMonitor.markCliReady(sched.cliId, `${sched.cliId} credits refreshed — factory resumed`);
      this.store.updateQuotaResumeScheduleStatus(taskId, 'resumed', {
        reason: opts?.reason ?? (opts?.force ? 'Manual resume requested' : 'Credits refreshed — auto-resumed'),
      });

      for (const esc of this.store.listOpenEscalations(taskId)) {
        this.store.resolveEscalation(esc.id, { resumedAfterQuotaReset: true, force: Boolean(opts?.force) });
      }

      const ev = this.store.appendEvent(
        buildEnvelope(
          { taskId, stageId: sched.stageId, attemptId: makeId('resume') },
          { kind: 'system' },
          {
            type: 'message.assistant.completed',
            turnId: makeId('turn'),
            stopReason: 'end_turn',
            text: opts?.force
              ? `Manual resume triggered for ${sched.cliId} — restarting ${sched.stageId} from checkpoint ${sched.checkpointCommit.slice(0, 8)} (HANDOFF.md).`
              : `Credits refreshed for ${sched.cliId} — automatically restarting ${sched.stageId} from checkpoint ${sched.checkpointCommit.slice(0, 8)} (HANDOFF.md) to finish the work.`,
          },
        ),
      );
      this.hooks.broadcast?.('task.event', { taskId, event: ev });
      this.hooks.broadcast?.('quota.resumed', { taskId, cliId: sched.cliId, stageId: sched.stageId });

      let handoffMarkdown: string | undefined;
      if (sched.handoffPath && fs.existsSync(sched.handoffPath)) {
        try {
          handoffMarkdown = fs.readFileSync(sched.handoffPath, 'utf8');
        } catch {
          handoffMarkdown = undefined;
        }
      }

      await this.hooks.onResumeTask(sched, handoffMarkdown);
      return { resumed: true, status: 'resumed' };
    } catch (err) {
      this.store.updateQuotaResumeScheduleStatus(taskId, 'failed', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return { resumed: false, status: 'failed' };
    } finally {
      this.inFlight.delete(taskId);
    }
  }

  public cancelSchedule(taskId: string): boolean {
    const prev = this.timers.get(taskId);
    if (prev) {
      clearTimeout(prev);
      this.timers.delete(taskId);
    }
    const sched = this.store.getQuotaResumeSchedule(taskId);
    if (!sched) return false;
    this.store.updateQuotaResumeScheduleStatus(taskId, 'cancelled', { reason: 'Cancelled by user' });
    for (const esc of this.store.listOpenEscalations(taskId)) {
      if (esc.kind === 'quota_reset') {
        this.store.resolveEscalation(esc.id, { cancelled: true });
      }
    }
    const task = this.store.getTask(taskId);
    if (task && task.status === 'waiting_quota_reset') {
      this.store.updateTaskStatus(taskId, 'paused_recoverable', task.currentStageId);
    }
    this.hooks.broadcast?.('state.changed', { reason: 'quota.cancelled', taskId });
    return true;
  }

  public stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
