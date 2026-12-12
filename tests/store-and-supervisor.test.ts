import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FactoryStore,
  ProcessSupervisor,
  isProcessAlive,
} from '../packages/daemon/src/index.ts';
import { MemoryCardSchema, TaskSpecSchema } from '../packages/schemas/src/index.ts';

test('FactoryStore persists monotonic task events and enforces project-isolated active FTS5 memory', () => {
  const store = new FactoryStore(':memory:');
  const now = new Date().toISOString();

  const ev1 = store.appendEvent({
    seq: 0,
    eventId: 'ev-1',
    ts: now,
    taskId: 'SF-1',
    stageId: 'build',
    attemptId: 'att-1',
    laneId: 'main',
    actor: { kind: 'agent', driver: 'claude-native' },
    payload: { type: 'message.assistant.delta', turnId: 't1', text: 'Hello ' },
  });
  const ev2 = store.appendEvent({
    seq: 0,
    eventId: 'ev-2',
    ts: now,
    taskId: 'SF-1',
    stageId: 'build',
    attemptId: 'att-1',
    laneId: 'main',
    actor: { kind: 'agent', driver: 'claude-native' },
    payload: { type: 'message.assistant.delta', turnId: 't1', text: 'world' },
  });

  assert.ok(ev2.seq > ev1.seq);
  assert.equal(store.listEvents('SF-1', ev1.seq).length, 1);
  assert.equal(store.listEvents('SF-1', 0).length, 2);

  // Project A active vs superseded + Project B isolation
  store.upsertMemoryCard(
    MemoryCardSchema.parse({
      id: 'M-old',
      projectId: 'proj-a',
      tier: 'product',
      text: 'Checkout must support Apple Pay on Safari',
      status: 'superseded',
      validFrom: now,
      validTo: now,
      supersededById: 'M-new',
      createdAt: now,
      updatedAt: now,
    }),
  );
  store.upsertMemoryCard(
    MemoryCardSchema.parse({
      id: 'M-new',
      projectId: 'proj-a',
      tier: 'product',
      text: 'Checkout uses Stripe Link express payment',
      status: 'active',
      validFrom: now,
      createdAt: now,
      updatedAt: now,
    }),
  );
  store.upsertMemoryCard(
    MemoryCardSchema.parse({
      id: 'M-other-proj',
      projectId: 'proj-b',
      tier: 'product',
      text: 'Mobile checkout uses Stripe Link beta',
      status: 'active',
      validFrom: now,
      createdAt: now,
      updatedAt: now,
    }),
  );

  const hitsA = store.searchActiveMemories('Stripe Link', 'proj-a');
  assert.deepEqual(
    hitsA.map((m) => m.id),
    ['M-new'],
    'Must return only active proj-a memory, zero proj-b leakage',
  );

  const staleHits = store.searchActiveMemories('Apple Pay', 'proj-a');
  assert.equal(staleHits.length, 0, 'Superseded Apple Pay memory must never surface in active search');

  store.close();
});

test('ProcessSupervisor kills nested grandchild process trees (-pgid) and reconciles crash orphans on boot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-sup-test-'));
  const dbPath = path.join(tmpDir, 'factory.db');
  const grandchildPidFile = path.join(tmpDir, 'grandchild.pid');
  const store = new FactoryStore(dbPath);
  const supervisor = new ProcessSupervisor(store);
  const now = new Date().toISOString();

  store.upsertTask(
    TaskSpecSchema.parse({
      id: 'SF-CRASH',
      title: 'Crash test',
      goal: 'Verify zero orphan PIDs',
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }),
  );

  // Spawn a shell that forks a background grandchild `sleep 60` and records its PID
  const managed = supervisor.spawnManaged({
    command: 'sh',
    args: ['-c', `sleep 60 & echo $! > "${grandchildPidFile}"; wait`],
    cwd: tmpDir,
    taskId: 'SF-CRASH',
    attemptId: 'att-crash-1',
    driver: 'claude-native',
  });

  // Wait for grandchild PID file to appear
  let grandchildPid = 0;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(grandchildPidFile)) {
      const txt = fs.readFileSync(grandchildPidFile, 'utf8').trim();
      if (txt) {
        grandchildPid = Number(txt);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(grandchildPid > 0, 'Grandchild PID should be captured');
  assert.equal(isProcessAlive(grandchildPid), true, 'Grandchild should be alive before crash recovery');

  // Simulate daemon crash (close DB without stopping children) and boot a brand-new supervisor!
  store.close();

  const rebootStore = new FactoryStore(dbPath);
  const rebootSupervisor = new ProcessSupervisor(rebootStore);
  const report = await rebootSupervisor.reconcileOrphansOnBoot();

  assert.ok(report.reapedPids.includes(managed.pid), 'Orphan parent PGID should be reaped');
  assert.ok(report.pausedTaskIds.includes('SF-CRASH'), 'Task should transition to paused_recoverable');
  assert.equal(rebootStore.getTask('SF-CRASH')?.status, 'paused_recoverable');

  // Verify BOTH parent AND grandchild were reaped cleanly (0 orphan PIDs!)
  assert.equal(isProcessAlive(managed.pid), false, 'Parent PID must be dead');
  assert.equal(isProcessAlive(grandchildPid), false, 'Grandchild PID must be dead (0 orphans)');

  rebootStore.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
