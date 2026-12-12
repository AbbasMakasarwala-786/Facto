import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CliUsageMonitor,
  FactoryStore,
  HandoffSerializer,
  QuotaResumeScheduler,
  TaskExecutionLedger,
  WorktreeManager,
  parseAgyUsageOutput,
  parseClaudeRateLimits,
  parseCodexRateLimits,
  parseResetTimeFromText,
  startDaemonServer,
} from '../packages/daemon/src/index.ts';
import { TaskSpecSchema } from '../packages/schemas/src/index.ts';

test('Usage parsers accurately decode Claude Code, Codex, and Antigravity (agy) quota windows and reset timestamps', () => {
  const futureEpoch = Math.floor((Date.now() + 3600_000) / 1000);

  // 1. Claude Code stream-json / statusLine rate_limits
  const claudeWindows = parseClaudeRateLimits({
    rate_limits: {
      five_hour: { used_percentage: 72.4, resets_at: futureEpoch },
      seven_day: { used_percentage: 41.2, resets_at: futureEpoch + 86400 },
    },
  });
  assert.equal(claudeWindows.length, 2);
  assert.equal(claudeWindows[0]!.id, 'five_hour');
  assert.equal(claudeWindows[0]!.usedPercent, 72.4);
  assert.equal(claudeWindows[0]!.remainingPercent, 27.6);
  assert.ok(claudeWindows[0]!.resetsAt?.startsWith('20'));

  // 2. Codex account/rateLimits/read primary & secondary windows
  const codexWindows = parseCodexRateLimits({
    primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: futureEpoch },
    secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: futureEpoch + 86400 * 3 },
  });
  assert.equal(codexWindows.length, 2);
  assert.equal(codexWindows[0]!.label, '5h Session');
  assert.equal(codexWindows[0]!.remainingPercent, 12);
  assert.equal(codexWindows[1]!.label, '7-Day Weekly');

  // 3. Antigravity (agy usage --json): subscription buckets AND API-key mode
  const agySub = parseAgyUsageOutput(
    JSON.stringify({
      buckets: [
        { id: 'flash', label: 'Gemini Flash', remainingPercent: 65, resetAt: new Date(futureEpoch * 1000).toISOString() },
      ],
    }),
    '',
  );
  assert.equal(agySub.authMode, 'subscription');
  assert.equal(agySub.status, 'ready');
  assert.equal(agySub.windows[0]!.usedPercent, 35);
  assert.equal(agySub.windows[0]!.remainingPercent, 65);

  const agyApiKey = parseAgyUsageOutput(
    '',
    'error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage for the key\'s usage',
  );
  assert.equal(agyApiKey.authMode, 'api_key');
  assert.equal(agyApiKey.status, 'ready');
  assert.equal(agyApiKey.windows.length, 0);

  // 4. Natural-language / header reset timestamp parsing
  const baseNow = Date.parse('2026-12-10T16:00:00.000Z');
  const fromIso = parseResetTimeFromText('Quota exceeded, resets at 2026-12-10T17:30:00Z.', baseNow);
  assert.equal(fromIso.resetsAt, '2026-12-10T17:30:00.000Z');
  assert.equal(fromIso.retryAfterSec, 5400);

  const fromRetry = parseResetTimeFromText('HTTP 429 Too Many Requests. Retry-After: 180', baseNow);
  assert.equal(fromRetry.retryAfterSec, 180);

  const fromCompound = parseResetTimeFromText('Daily limit reached. Try again in 1h 30m.', baseNow);
  assert.equal(fromCompound.retryAfterSec, 5400);
});

test('QuotaResumeScheduler checkpoints work, survives daemon restart, and auto-resumes from HANDOFF.md after credit refresh', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-quota-autoresume-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const dbPath = path.join(repoDir, '.factory', 'factory.db');
  const store1 = new FactoryStore(dbPath);
  const worktrees = new WorktreeManager(repoDir, store1);
  const wt = await worktrees.create('SF-QUOTA-1', 'main');

  const now = new Date().toISOString();
  const task = TaskSpecSchema.parse({
    id: 'SF-QUOTA-1',
    projectId: 'demo',
    title: 'Complete API after credit refresh',
    goal: 'Finish writing endpoint and tests',
    allowedPaths: ['**'],
    status: 'running',
    currentStageId: 'build',
    createdAt: now,
    updatedAt: now,
  });
  store1.upsertTask(task, { path: wt.worktreePath, branch: wt.branch });

  // Simulate partial work inside the worktree before credits run out
  fs.writeFileSync(path.join(wt.worktreePath, 'app.js'), 'export const v = 2; // partial work\n');

  const serializer = new HandoffSerializer(repoDir, worktrees, store1);
  const ho = serializer.createHandoff({
    task,
    stageId: 'build',
    fromAttemptId: 'att-before-429',
    fromAgent: 'claude',
    reason: 'Claude 5-hour credits exhausted (429)',
    baseCommit: wt.baseCommit,
    worktreeBranch: wt.branch,
    ledger: new TaskExecutionLedger(),
  });

  const monitor1 = new CliUsageMonitor(store1);
  const scheduler1 = new QuotaResumeScheduler(store1, monitor1, {
    safetyBufferMs: 50,
    async onResumeTask() {
      // Scheduler #1 will be stopped to simulate daemon restart before wakeup!
    },
  });

  const resetsAt = new Date(Date.now() + 450).toISOString();
  const sched = scheduler1.scheduleTaskResume({
    taskId: task.id,
    projectId: task.projectId,
    stageId: 'build',
    cliId: 'claude',
    handoffId: ho.packet.handoffId,
    handoffPath: ho.markdownPath,
    checkpointCommit: ho.packet.checkpointCommit,
    reason: 'Claude 5-hour credits exhausted',
    resetsAt,
  });

  assert.equal(sched.status, 'scheduled');
  assert.equal(store1.getTask(task.id)?.status, 'waiting_quota_reset');
  assert.equal(store1.getCliQuotaSnapshot('claude')?.status, 'exhausted');
  assert.equal(store1.listOpenEscalations(task.id).length, 1);

  // Simulate daemon crash/restart while task is sleeping for quota refresh!
  scheduler1.stop();
  store1.close();

  const store2 = new FactoryStore(dbPath);
  const monitor2 = new CliUsageMonitor(store2);
  let resumedPayload: { taskId: string; stageId: string; handoff?: string } | null = null;
  let resolveResumed!: () => void;
  const resumedDone = new Promise<void>((r) => {
    resolveResumed = r;
  });

  const scheduler2 = new QuotaResumeScheduler(store2, monitor2, {
    safetyBufferMs: 50,
    async onResumeTask(s, handoffMd) {
      resumedPayload = { taskId: s.taskId, stageId: s.stageId, handoff: handoffMd };
      store2.updateTaskStatus(s.taskId, 'shipped', 'deploy');
      resolveResumed();
    },
  });

  const recovered = scheduler2.recoverOnBoot();
  assert.equal(recovered.length, 1, 'Restarted daemon must recover pending quota-refresh schedule from SQLite');

  await Promise.race([
    resumedDone,
    new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for auto-resume after refresh')), 4000)),
  ]);

  assert.ok(resumedPayload, 'Scheduler must automatically resume task after credit refresh');
  assert.equal(resumedPayload!.taskId, 'SF-QUOTA-1');
  assert.equal(resumedPayload!.stageId, 'build');
  assert.ok(resumedPayload!.handoff?.includes('Tried & Failed'), 'Auto-resume must pass persisted HANDOFF.md');
  assert.equal(store2.getQuotaResumeSchedule('SF-QUOTA-1')?.status, 'resumed');
  assert.equal(store2.getCliQuotaSnapshot('claude')?.status, 'ready');
  assert.equal(store2.listOpenEscalations('SF-QUOTA-1').length, 0);
  assert.equal(store2.getTask('SF-QUOTA-1')?.status, 'shipped');

  scheduler2.stop();
  store2.close();
  fs.rmSync(repoDir, { recursive: true, force: true });
});

test('Live HTTP Daemon serves /api/usage, records CLI ledger usage, and supports schedule resume/cancel APIs', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-usage-http-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: tmpRepo });
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Usage Test\n');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

  const running = await startDaemonServer({
    repoRoot: tmpRepo,
    dbPath: path.join(tmpRepo, '.factory', 'factory.db'),
    host: '127.0.0.1',
    port: 0,
  });

  try {
    // Record real usage telemetry + wire rate limit signal and verify /api/usage exposes both
    running.usageMonitor.recordUsageTelemetry({
      cliId: 'codex',
      model: 'gpt-5.2-codex',
      taskId: 'SF-U1',
      stageId: 'build',
      inputTokens: 12_000,
      outputTokens: 3_500,
      cacheReadTokens: 6_000,
      costUsd: 0.12,
    });
    running.usageMonitor.recordWireRateLimitSignal('codex', {
      severity: 'warning',
      usedPercent: 84,
      resetsAt: new Date(Date.now() + 7200_000).toISOString(),
      windows: [
        {
          id: 'primary',
          label: '5h Session',
          usedPercent: 84,
          remainingPercent: 16,
          windowMins: 300,
          resetsAt: new Date(Date.now() + 7200_000).toISOString(),
        },
      ],
    });

    const usageRes = await fetch(`${running.url}/api/usage`).then((r) => r.json());
    assert.ok(Array.isArray(usageRes.clis));
    const codex = usageRes.clis.find((c: { id: string }) => c.id === 'codex');
    assert.ok(codex);
    assert.equal(codex.ledger.totalTokens, 15_500);
    assert.equal(codex.windows[0].usedPercent, 84);
    assert.equal(codex.windows[0].remainingPercent, 16);

    // Schedule a far-future quota resume and cancel it cleanly via HTTP API
    const now = new Date().toISOString();
    running.store.upsertTask(
      TaskSpecSchema.parse({
        id: 'SF-CANCEL-1',
        projectId: 'demo',
        title: 'Waiting task',
        goal: 'Test cancel',
        createdAt: now,
        updatedAt: now,
      }),
    );
    running.resumeScheduler.scheduleTaskResume({
      taskId: 'SF-CANCEL-1',
      projectId: 'demo',
      stageId: 'build',
      cliId: 'codex',
      handoffId: 'ho-1',
      handoffPath: '',
      checkpointCommit: 'abcdef123456',
      reason: 'Codex 5h limit reached',
      resetsAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const cancelRes = await fetch(`${running.url}/api/quota/schedules/SF-CANCEL-1/cancel`, {
      method: 'POST',
    }).then((r) => r.json());
    assert.equal(cancelRes.ok, true);
    assert.equal(running.store.getQuotaResumeSchedule('SF-CANCEL-1')?.status, 'cancelled');
  } finally {
    await running.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
