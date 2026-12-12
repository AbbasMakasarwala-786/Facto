import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CanonicalEventEnvelopeSchema,
  HandoffPacketSchema,
  MemoryCardSchema,
  TaskSpecSchema,
  WorkflowConfigSchema,
  validateWorkflowGraph,
} from '../packages/schemas/src/index.ts';

test('TaskSpecSchema validates and applies defaults + passthrough tolerance', () => {
  const now = new Date().toISOString();
  const parsed = TaskSpecSchema.parse({
    id: 'SF-101',
    title: 'Add webhook idempotency',
    goal: 'Prevent duplicate charges on Stripe retries',
    allowedPaths: ['src/webhooks/**'],
    createdAt: now,
    updatedAt: now,
    futureFieldFromCliUpdate: 'tolerated',
  });

  assert.equal(parsed.id, 'SF-101');
  assert.equal(parsed.status, 'queued');
  assert.equal(parsed.budget.maxLoops, 3);
  assert.equal((parsed as Record<string, unknown>).futureFieldFromCliUpdate, 'tolerated');
});

test('CanonicalEventEnvelopeSchema validates all event variants and rejects unknown discriminator', () => {
  const ev = CanonicalEventEnvelopeSchema.parse({
    eventId: 'ev-1',
    ts: new Date().toISOString(),
    taskId: 'SF-101',
    stageId: 'build',
    attemptId: 'att-1',
    actor: { kind: 'agent', driver: 'claude-native', agentName: 'claude-code' },
    payload: {
      type: 'rate_limit.signal',
      severity: 'hard_quota',
      rawCode: '429',
      rawMessage: 'Quota exceeded',
    },
  });
  assert.equal(ev.payload.type, 'rate_limit.signal');

  const bad = CanonicalEventEnvelopeSchema.safeParse({
    eventId: 'ev-2',
    ts: new Date().toISOString(),
    taskId: 'SF-101',
    stageId: 'build',
    attemptId: 'att-1',
    actor: { kind: 'agent' },
    payload: { type: 'nonexistent.event' },
  });
  assert.equal(bad.success, false);
});

test('HandoffPacketSchema & MemoryCardSchema enforce invariants', () => {
  const now = new Date().toISOString();
  const handoff = HandoffPacketSchema.parse({
    handoffId: 'ho-1',
    taskId: 'SF-101',
    stageId: 'build',
    fromAttemptId: 'att-1',
    fromAgent: 'claude-code',
    reason: 'hard_quota 429',
    worktreeBranch: 'factory/sf-101',
    baseCommit: 'aaaa1111',
    checkpointCommit: 'bbbb2222',
    taskTitle: 'Idempotency',
    taskGoal: 'Deduplicate retries',
    nextSafeStep: 'Fix refresh.test.ts',
    createdAt: now,
  });
  assert.equal(handoff.checkpointCommit, 'bbbb2222');

  const mem = MemoryCardSchema.parse({
    id: 'M-1',
    projectId: 'checkout-core',
    tier: 'product',
    text: 'Use Stripe Link instead of Apple Pay',
    validFrom: now,
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(mem.validTo, null);
  assert.equal(mem.status, 'active');
});

test('Tarjan Static Graph Compiler validates bounded Review<->Build cycles and rejects unguarded cycles', () => {
  const bench = [{ id: 'claude', driver: 'claude-native' as const, binary: 'claude' }];
  const validConfig = WorkflowConfigSchema.parse({
    id: 'wf-prod',
    name: 'Production Team',
    entryStageId: 'plan',
    stages: [
      { id: 'plan', name: 'Plan', kind: 'plan', order: 0, agentBench: bench, maxLoops: 2 },
      { id: 'build', name: 'Build', kind: 'build', order: 1, agentBench: bench, maxLoops: 3 },
      { id: 'review', name: 'Review', kind: 'review', order: 2, agentBench: bench, maxLoops: 3 },
    ],
    edges: [
      { id: 'e1', fromStageId: 'plan', toStageId: 'build', condition: 'on_pass' },
      { id: 'e2', fromStageId: 'build', toStageId: 'review', condition: 'on_pass' },
      { id: 'e3', fromStageId: 'review', toStageId: 'build', condition: 'on_fail_retryable' },
      { id: 'e4', fromStageId: 'review', toStageId: '__escalate__', condition: 'on_exhausted' },
      { id: 'e5', fromStageId: 'review', toStageId: '__complete__', condition: 'on_pass' },
    ],
  });
  assert.deepEqual(validateWorkflowGraph(validConfig), []);

  // Remove the on_exhausted exit edge -> must fail with UNGUARDED_CYCLE!
  const unguarded = {
    ...validConfig,
    edges: validConfig.edges.filter((e) => e.id !== 'e4'),
  };
  const errors = validateWorkflowGraph(unguarded);
  assert.ok(errors.some((e) => e.code === 'UNGUARDED_CYCLE'), 'Expected UNGUARDED_CYCLE error');

  // Add an unreachable stage -> must fail with UNREACHABLE_STAGE!
  const withOrphan = WorkflowConfigSchema.parse({
    ...validConfig,
    stages: [
      ...validConfig.stages,
      { id: 'orphan', name: 'Orphan', kind: 'custom', order: 3, agentBench: bench, maxLoops: 2 },
    ],
  });
  const orphanErrors = validateWorkflowGraph(withOrphan);
  assert.ok(orphanErrors.some((e) => e.code === 'UNREACHABLE_STAGE'));
});
