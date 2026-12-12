import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgyNativeDriver,
  FactoryMcpServer,
  FactoryStore,
  PmRouter,
  ProcessSupervisor,
  SdlcEngine,
  SerializedMergeQueue,
  WorktreeManager,
  buildRepoMap,
  findPathOwnershipConflict,
  packKvCachePrompt,
  startDaemonServer,
} from '../packages/daemon/src/index.ts';
import { MemoryCardSchema, TaskSpecSchema } from '../packages/schemas/src/index.ts';

test('RepoMap caches symbols in SQLite by mtime and KV Prompt Packer keeps staticPrefix byte-identical across turns', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-rmap-'));
  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'src', 'auth.ts'), 'export function verifyToken(t: string) { return Boolean(t); }\n');
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'checkout.ts'),
    "import { verifyToken } from './auth.ts';\nexport function checkout(t: string) { return verifyToken(t); }\n",
  );

  const store = new FactoryStore(':memory:');
  const first = buildRepoMap(tmpRepo, store, { maxTokens: 1800 });
  assert.equal(first.totalFilesIndexed, 2);
  assert.equal(first.cacheHits, 0);
  assert.ok(first.tokenEstimate <= 1800);
  assert.ok(first.rendered.includes('verifyToken'));

  const second = buildRepoMap(tmpRepo, store, { maxTokens: 1800 });
  assert.equal(second.cacheHits, 2, 'Second call should achieve 100% SQLite mtime cache hit');

  const now = new Date().toISOString();
  const taste = MemoryCardSchema.parse({
    id: 'M-T1',
    projectId: null,
    tier: 'taste',
    text: 'Keep route handlers thin',
    validFrom: now,
    createdAt: now,
    updatedAt: now,
  });
  const task = TaskSpecSchema.parse({
    id: 'SF-KV-1',
    title: 'KV cache test',
    goal: 'Prove static prefix stays byte-exact',
    createdAt: now,
    updatedAt: now,
  });

  const hashes = new Set<string>();
  for (let turn = 1; turn <= 5; turn++) {
    const packed = packKvCachePrompt({
      roleSystemPrompt: 'You are a Builder agent.',
      staticTools: [
        { name: 'repo_map', description: 'Get repo map' },
        { name: 'ask_pm', description: 'Ask PM' },
      ],
      repoMapRendered: second.rendered,
      baseCommit: 'abc123456789',
      pinnedTasteRules: [taste],
      scopedRules: [],
      task,
      handoffMarkdown: turn > 2 ? `Dynamic handoff for turn ${turn}` : undefined,
      turnInstruction: `Execute step ${turn} at ${Date.now()}`,
    });
    hashes.add(packed.prefixHash);
  }
  assert.equal(hashes.size, 1, 'Static prefix must stay byte-identical across turns 1..5 for KV caching');

  store.close();
  fs.rmSync(tmpRepo, { recursive: true, force: true });
});

test('PmRouter & FactoryMcpServer enforce Architecture Firewall, dedup cache, async suspend-on-escalate, and closed-loop memory write-back', async () => {
  const store = new FactoryStore(':memory:');
  const now = new Date().toISOString();
  store.upsertTask(
    TaskSpecSchema.parse({
      id: 'SF-PM-1',
      projectId: 'checkout-core',
      title: 'Checkout retries',
      goal: 'Handle 504 retries',
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }),
  );
  store.upsertMemoryCard(
    MemoryCardSchema.parse({
      id: 'M-PROD-1',
      projectId: 'checkout-core',
      tier: 'product',
      text: 'Preserve promo coupons when customer dismisses Apple Pay sheet.',
      validFrom: now,
      createdAt: now,
      updatedAt: now,
    }),
  );

  const router = new PmRouter(store);

  // 1. Architecture Firewall rejects technical code question
  const archRes = await router.askPm({
    taskId: 'SF-PM-1',
    projectId: 'checkout-core',
    stageId: 'build',
    question: 'Should we store checkout cart state in Zustand or Redux?',
  });
  assert.equal(archRes.outcome, 'rejected_arch_question');

  // 2. Grounded product question auto-answers with citation
  const autoRes = await router.askPm({
    taskId: 'SF-PM-1',
    projectId: 'checkout-core',
    stageId: 'build',
    question: 'Should checkout preserve promo coupons when Apple Pay sheet is dismissed?',
  });
  assert.equal(autoRes.outcome, 'auto_answered');
  assert.deepEqual(autoRes.citations, ['M-PROD-1']);

  // 3. Repeated question hits 0-token dedup cache
  const cachedRes = await router.askPm({
    taskId: 'SF-PM-1',
    projectId: 'checkout-core',
    stageId: 'build',
    question: 'Should checkout preserve promo coupons when Apple Pay sheet is dismissed?',
  });
  assert.equal(cachedRes.outcome, 'cached_answer');

  // 4. Unknown billing question escalates to human AND triggers async Builder suspension!
  let suspendedTaskId: string | null = null;
  const escRes = await router.askPm(
    {
      taskId: 'SF-PM-1',
      projectId: 'checkout-core',
      stageId: 'build',
      question: 'For partial EU VAT refunds with a 1-cent remainder, should we round in customer favor or prorate?',
      reversibility: 'costly_to_reverse',
    },
    {
      async onSuspendForHuman(tid) {
        suspendedTaskId = tid;
      },
    },
  );
  assert.equal(escRes.outcome, 'escalated_human');
  assert.equal(escRes.suspendedBuilder, true);
  assert.equal(suspendedTaskId, 'SF-PM-1');
  assert.equal(store.getTask('SF-PM-1')?.status, 'waiting_human');

  // 5. Resolve escalation -> writes active Product Memory so next agent auto-answers!
  router.resolveEscalation({
    escalationId: escRes.escalationId,
    taskId: 'SF-PM-1',
    projectId: 'checkout-core',
    question: 'EU VAT partial refund 1-cent remainder',
    answer: 'For partial EU VAT refunds with a 1-cent remainder, always round in the customer favor.',
  });

  const nextTaskAnswer = await router.askPm({
    taskId: 'SF-PM-2',
    projectId: 'checkout-core',
    stageId: 'build',
    question: 'For partial EU VAT refunds with a 1-cent remainder, should we round in customer favor?',
  });
  assert.equal(nextTaskAnswer.outcome, 'auto_answered');

  // 6. Verify local FactoryMcpServer JSON-RPC responses
  const mcp = new FactoryMcpServer({
    repoRoot: process.cwd(),
    projectId: 'checkout-core',
    taskId: 'SF-PM-2',
    stageId: 'build',
    store,
  });
  const listRes = await mcp.handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = ((listRes?.result as Record<string, unknown>)?.tools as Array<{ name: string }>) ?? [];
  assert.deepEqual(tools.map((t) => t.name).sort(), ['ask_pm', 'memory_query', 'repo_map']);

  store.close();
});

test('0-Token Pre-Gate bounces failing builds with 0 Reviewer LLM tokens, and SerializedMergeQueue catches real semantic merge conflicts', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-merge-sem-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'auth.mjs'),
    'export function verifyWebhook(req) { return Boolean(req); }\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'check.mjs'),
    "import { verifyWebhook } from './auth.mjs';\nif (!verifyWebhook('ok')) process.exit(1);\n",
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const store = new FactoryStore(path.join(repoDir, '.factory', 'factory.db'));
  const worktrees = new WorktreeManager(repoDir, store);
  const sdlc = new SdlcEngine(store);
  const mergeQueue = new SerializedMergeQueue(repoDir, worktrees, store);

  // Path ownership overlap detection
  const conflict = findPathOwnershipConflict(['src/auth.mjs'], [{ id: 'SF-A', allowedPaths: ['src/**'] }]);
  assert.equal(conflict?.conflictingTaskId, 'SF-A');

  // Create two concurrent worktrees branched from identical base commit
  const wtA = await worktrees.create('SF-SEM-A', 'main');
  const wtB = await worktrees.create('SF-SEM-B', 'main');

  const now = new Date().toISOString();
  const taskA = TaskSpecSchema.parse({
    id: 'SF-SEM-A',
    projectId: 'checkout-core',
    title: 'Require secret param in verifyWebhook',
    goal: 'Update auth signature',
    allowedPaths: ['src/**'],
    createdAt: now,
    updatedAt: now,
  });
  const taskB = TaskSpecSchema.parse({
    id: 'SF-SEM-B',
    projectId: 'checkout-core',
    title: 'Call verifyWebhook from billing',
    goal: 'Add billing caller',
    allowedPaths: ['src/**'],
    createdAt: now,
    updatedAt: now,
  });
  store.upsertTask(taskA);
  store.upsertTask(taskB);

  // First test 0-Token Pre-Gate bounce when a check fails!
  let reviewerInvoked = 0;
  const bounced = await sdlc.runReviewFunnel({
    task: taskA,
    worktreePath: wtA.worktreePath,
    baseCommit: wtA.baseCommit,
    preGateCommands: [{ name: 'Failing Lint', command: 'echo "lint error" >&2; exit 1' }],
    async runSubAgentReviewer() {
      reviewerInvoked++;
      return { findings: [], tokensUsed: 999 };
    },
  });
  assert.equal(bounced.outcome, 'bounced_pre_gate');
  assert.equal(bounced.reviewerLlmCalls, 0, 'Failing pre-gate must consume 0 Reviewer LLM calls');
  assert.equal(bounced.reviewerTokensUsed, 0, 'Failing pre-gate must consume 0 Reviewer LLM tokens');
  assert.equal(reviewerInvoked, 0);

  // Task A updates verifyWebhook(req, secret) to REQUIRE secret + updates check.mjs
  fs.writeFileSync(
    path.join(wtA.worktreePath, 'src', 'auth.mjs'),
    'export function verifyWebhook(req, secret) { if (!secret) throw new Error("secret required"); return Boolean(req); }\n',
  );
  fs.writeFileSync(
    path.join(wtA.worktreePath, 'src', 'check.mjs'),
    "import { verifyWebhook } from './auth.mjs';\nif (!verifyWebhook('ok', 's3cr3t')) process.exit(1);\n",
  );
  worktrees.checkpoint('SF-SEM-A', 'require secret in verifyWebhook', wtA.baseCommit);

  // Task B adds src/billing.mjs calling OLD 1-arg signature verifyWebhook('req') (0 git text conflict with Task A!)
  fs.writeFileSync(
    path.join(wtB.worktreePath, 'src', 'billing.mjs'),
    "import { verifyWebhook } from './auth.mjs';\nexport function handleBill() { return verifyWebhook('req'); }\n",
  );
  worktrees.checkpoint('SF-SEM-B', 'add billing caller', wtB.baseCommit);

  const combinedTestCmd = {
    name: 'Combined Tree Runtime Check',
    command: `"${process.execPath}" -e "import('./src/check.mjs'); import('./src/billing.mjs').then(m => m.handleBill()).catch(e => { if (e.code !== 'ERR_MODULE_NOT_FOUND') { console.error(e.message); process.exit(1); } });"`,
  };

  // Task A merges cleanly into main!
  const resA = await mergeQueue.enqueue({
    taskId: 'SF-SEM-A',
    baseBranch: 'main',
    verificationCommands: [combinedTestCmd],
  });
  assert.equal(resA.status, 'merged');

  // Task B has 0 git text conflicts, YET semantic conflict check MUST catch missing secret arg!
  const resB = await mergeQueue.enqueue({
    taskId: 'SF-SEM-B',
    baseBranch: 'main',
    verificationCommands: [combinedTestCmd],
  });
  assert.equal(resB.status, 'semantic_conflict', 'SerializedMergeQueue must catch semantic conflict on combined tree');
  assert.ok(resB.reason.includes('secret required'));

  worktrees.cleanup('SF-SEM-B', { force: true });
  store.close();
  fs.rmSync(repoDir, { recursive: true, force: true });
});

test('AgyNativeDriver parses real agy stream-json NDJSON wire frames and preserves conversation_id', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-agy-wire-'));
  const mockAgy = path.join(tmpDir, 'mock-agy.mjs');
  fs.writeFileSync(
    mockAgy,
    `
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
send({ event: 'init', conversation_id: 'agy-conv-99', init: { model: 'gemini-3.8-flash-low', cwd: process.cwd() } });
send({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/tmp/app.ts' } } } });
send({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.42, tool_info: { name: 'read_file', parameters: { Path: '/tmp/app.ts' }, output: '12 lines, 240 bytes' } } });
send({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'REAL_AGY_' } });
send({ event: 'step_update', step_update: { conversation_id: 'agy-conv-99', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'OK' } });
send({ event: 'result', result: { conversation_id: 'agy-conv-99', status: 'SUCCESS', response: 'REAL_AGY_OK', usage: { input_tokens: 512, output_tokens: 14, cache_read_tokens: 200 } } });
`,
  );

  const store = new FactoryStore(':memory:');
  const supervisor = new ProcessSupervisor(store);
  const driver = new AgyNativeDriver(supervisor, store);

  await driver.startSession({
    taskId: 'SF-AGY-1',
    stageId: 'plan',
    attemptId: 'att-agy-1',
    cwd: tmpDir,
    baseCommit: 'HEAD',
    binary: process.execPath,
    args: [mockAgy],
    agentName: 'agy',
    model: 'gemini-3.8-flash-low',
    allowedPaths: ['**'],
    agyMode: 'plan',
  });
  await driver.sendTurn('Check wire format');
  await driver.stop();

  assert.equal(driver.getConversationId(), 'agy-conv-99');
  const events = store.listEvents('SF-AGY-1');
  const toolStart = events.find((e) => e.payload.type === 'tool.started');
  assert.ok(toolStart && toolStart.payload.type === 'tool.started');
  assert.equal(toolStart.payload.name, 'read_file');
  assert.equal(toolStart.payload.input.Path, '/tmp/app.ts');
  const toolDone = events.find((e) => e.payload.type === 'tool.completed');
  assert.ok(toolDone && toolDone.payload.type === 'tool.completed');
  assert.equal(toolDone.payload.status, 'success');
  assert.equal(toolDone.payload.outputSummary, '12 lines, 240 bytes');
  const completed = events.filter((e) => e.payload.type === 'message.assistant.completed');
  assert.equal(completed.length, 1, 'Interleaved step response must not be duplicated by final result frame');
  assert.equal(completed[0]!.payload.type === 'message.assistant.completed' && completed[0]!.payload.text, 'REAL_AGY_OK');
  const usage = events.find((e) => e.payload.type === 'telemetry.usage');
  assert.ok(usage && usage.payload.type === 'telemetry.usage' && usage.payload.inputTokens === 512);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Live HTTP Daemon boots with ZERO dummy data on a real git repo, serves real diff/idempotency/pipeline undo', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-http-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: tmpRepo });
  fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Real Repo\n');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

  const running = await startDaemonServer({
    repoRoot: tmpRepo,
    dbPath: path.join(tmpRepo, '.factory', 'factory.db'),
    host: '127.0.0.1',
    port: 0,
  });

  try {
    const health = await fetch(`${running.url}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'real');

    const boot = await fetch(`${running.url}/api/bootstrap`).then((r) => r.json());
    assert.equal(boot.projects.length, 1, 'Should auto-register only the real repo');
    assert.equal(boot.tasks.length, 0, 'Must boot with ZERO dummy seeded tasks');
    assert.equal(boot.memories.length, 0, 'Must boot with ZERO dummy seeded memories');
    assert.equal(boot.projects[0].git.isGitRepo, true);
    assert.equal(boot.projects[0].git.branch, 'main');
    const projId = boot.projects[0].id;

    // Create a real task (autoStart: false to test worktree + live diff deterministically)
    const created = await fetch(`${running.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: projId,
        title: 'Add health file',
        goal: 'Create health.txt',
        autoStart: false,
      }),
    }).then((r) => r.json());
    assert.ok(created.task.id);

    // Edit real file inside the task's worktree -> verify /diff reads live git diff from disk!
    const wtPath = path.join(tmpRepo, '.factory', 'worktrees', created.task.id);
    fs.writeFileSync(path.join(wtPath, 'health.txt'), 'ok\n');
    const diffRes = await fetch(`${running.url}/api/tasks/${created.task.id}/diff`).then((r) => r.json());
    assert.equal(diffRes.files.length, 1);
    assert.equal(diffRes.files[0].path, 'health.txt');

    // Verify idempotent ask_pm decision deduplication
    const idemKey = 'idem-real-123';
    const d1 = await fetch(`${running.url}/api/tasks/${created.task.id}/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: idemKey, action: 'ask_pm', question: 'Should we use Zustand?' }),
    }).then((r) => r.json());
    assert.equal(d1.pmResult.outcome, 'rejected_arch_question');

    const d2 = await fetch(`${running.url}/api/tasks/${created.task.id}/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: idemKey, action: 'ask_pm', question: 'Should we use Zustand?' }),
    }).then((r) => r.json());
    assert.equal(d2.deduplicated, true);

    // Verify Zero-YAML Visual Pipeline Snapshot Save (including diagrammatic x/y positions) + live Validate + O(1) Undo
    const cfg = structuredClone(boot.pipelines[projId].config);
    cfg.stages[0].name = 'Deep Plan';
    cfg.stages[0].position = { x: 240, y: 144 };

    const valOk = await fetch(`${running.url}/api/pipeline/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: cfg }),
    }).then((r) => r.json());
    assert.equal(valOk.ok, true);

    const brokenCfg = structuredClone(cfg);
    brokenCfg.edges = brokenCfg.edges.filter((e: { condition: string }) => e.condition !== 'on_exhausted');
    const valBad = await fetch(`${running.url}/api/pipeline/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: brokenCfg }),
    }).then((r) => r.json());
    assert.equal(valBad.ok, false);
    assert.ok(valBad.errors.some((e: { code: string }) => e.code === 'UNGUARDED_CYCLE'));

    const saveRes = await fetch(`${running.url}/api/pipeline/${projId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: cfg, changeSummary: 'Renamed Plan stage and persisted canvas position' }),
    }).then((r) => r.json());
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.versionNum, 2);

    const fetchedPipe = await fetch(`${running.url}/api/pipeline/${projId}`).then((r) => r.json());
    assert.deepEqual(fetchedPipe.config.stages[0].position, { x: 240, y: 144 });

    const undoRes = await fetch(`${running.url}/api/pipeline/${projId}/undo`, { method: 'POST' }).then((r) => r.json());
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.active.versionNum, 1);

    // Cleanly delete task & prune worktree
    await fetch(`${running.url}/api/tasks/${created.task.id}`, { method: 'DELETE' });
    assert.equal(fs.existsSync(wtPath), false, 'Deleting task must prune its real git worktree');
  } finally {
    await running.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
