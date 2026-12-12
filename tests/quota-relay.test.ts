import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FactoryStore,
  ProcessSupervisor,
  QuotaRelayRunner,
  WorktreeManager,
} from '../packages/daemon/src/index.ts';
import { TaskSpecSchema, type AgentBenchEntry } from '../packages/schemas/src/index.ts';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-relay-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'charge.ts'), 'export function charge() { return 0; }\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('QuotaRelayRunner checkpoints partial work + Tried & Failed on hard 429 and resumes seamlessly on Agent B', async () => {
  const repoDir = initTempGitRepo();
  const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-relay-mocks-'));
  const receivedPromptPath = path.join(scriptsDir, 'agent-b-prompt.txt');

  // Agent A (Claude Native): writes partial file, runs a failing test command, then hits hard 429!
  const agentAScript = path.join(scriptsDir, 'agent-a-429.mjs');
  fs.writeFileSync(
    agentAScript,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
send({ type: 'system', subtype: 'init', session_id: 'claude-429-sess' });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  fs.writeFileSync(path.join(process.cwd(), 'src', 'charge.ts'), 'export function charge(key) { /* partial wip */ return key; }\\n');
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc-1', name: 'Edit', input: { file_path: 'src/charge.ts' } }] } });
  send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc-1', is_error: false, content: 'updated src/charge.ts' }] } });
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc-2', name: 'Bash', input: { command: 'npm test' } }] } });
  send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc-2', is_error: true, content: 'FAIL: missing Idempotency-Key header validation' }] } });
  send({ type: 'result', is_error: true, api_error_status: 429, result: 'Hard quota limit reached on Claude subscription', total_cost_usd: 0.08, usage: { input_tokens: 400, output_tokens: 150 } });
});
`,
  );

  // Agent B (Codex Native): captures its resume prompt, verifies partial file exists, completes work!
  const agentBScript = path.join(scriptsDir, 'agent-b-resume.mjs');
  fs.writeFileSync(
    agentBScript,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { ok: true } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'codex-resume-thr' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'codex-turn-1' } } });
    const prompt = msg.params.input[0].text;
    fs.writeFileSync(${JSON.stringify(receivedPromptPath)}, prompt, 'utf8');
    const existing = fs.readFileSync(path.join(process.cwd(), 'src', 'charge.ts'), 'utf8');
    if (!existing.includes('partial wip')) {
      throw new Error('Agent B did not see Agent A partial work in worktree!');
    }
    fs.writeFileSync(path.join(process.cwd(), 'src', 'charge.ts'), 'export function charge(key) { if (!key) throw new Error("missing key"); return key; }\\n');
    send({ method: 'item/agentMessage/delta', params: { delta: 'Resumed from checkpoint and completed Idempotency-Key guard.' } });
    send({ method: 'turn/completed', params: { usage: { inputTokens: 320, outputTokens: 90, costUsd: 0.03 } } });
  }
});
`,
  );

  const store = new FactoryStore(path.join(repoDir, '.factory', 'factory.db'));
  const supervisor = new ProcessSupervisor(store);
  const worktrees = new WorktreeManager(repoDir, store);
  const runner = new QuotaRelayRunner(store, supervisor, worktrees);

  const now = new Date().toISOString();
  const task = TaskSpecSchema.parse({
    id: 'SF-RELAY-1',
    projectId: 'checkout-core',
    title: 'Add Idempotency-Key guard to charge()',
    goal: 'Validate Idempotency-Key before executing charge()',
    allowedPaths: ['src/**'],
    createdAt: now,
    updatedAt: now,
  });

  const bench: AgentBenchEntry[] = [
    { id: 'claude-mock', driver: 'claude-native', binary: process.execPath, args: [agentAScript], failoverOn: ['hard_429'] },
    { id: 'codex-mock', driver: 'codex-native', binary: process.execPath, args: [agentBScript], failoverOn: ['hard_429'] },
  ];

  const result = await runner.run({
    task,
    stageId: 'build',
    bench,
    initialPrompt: 'Implement Idempotency-Key validation in src/charge.ts',
    baseBranch: 'main',
    activeMemoryRules: ['Always validate Idempotency-Key before dispatching charges (M-1)'],
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.attemptsRun.length, 2);
  assert.equal(result.attemptsRun[0]!.agentId, 'claude-mock');
  assert.equal(result.attemptsRun[1]!.agentId, 'codex-mock');
  assert.equal(result.handoffs.length, 1);

  const handoff = result.handoffs[0]!;
  assert.equal(handoff.fromAgent, 'claude-mock');
  assert.ok(handoff.triedAndFailed.length >= 1, 'Tried & Failed must capture Agent A failing command');
  assert.ok(
    handoff.triedAndFailed[0]!.errorExcerpt.includes('missing Idempotency-Key'),
    'Tried & Failed excerpt must preserve exact failing stderr',
  );

  // Verify Agent B received HANDOFF.md containing exact checkpoint commit & Tried & Failed!
  const promptB = fs.readFileSync(receivedPromptPath, 'utf8');
  assert.ok(promptB.includes(handoff.checkpointCommit.slice(0, 8)), 'Agent B prompt must include checkpoint SHA');
  assert.ok(promptB.includes('Tried & Failed (DO NOT REPEAT)'), 'Agent B prompt must include Tried & Failed section');
  assert.ok(promptB.includes('missing Idempotency-Key'), 'Agent B prompt must include Agent A error details');

  // Verify unified SQLite event stream preserves monotonic ordering across both attempts
  const timeline = store.listEvents('SF-RELAY-1');
  const eventTypes = timeline.map((e) => e.payload.type);
  assert.ok(eventTypes.includes('rate_limit.signal'));
  assert.ok(eventTypes.includes('handoff.created'));
  assert.ok(eventTypes.includes('message.assistant.completed'));
  for (let i = 1; i < timeline.length; i++) {
    assert.ok(timeline[i]!.seq > timeline[i - 1]!.seq, 'Event seq must be strictly monotonic');
  }

  // Verify final worktree file contains Agent B's completed code
  const finalCode = fs.readFileSync(path.join(result.worktree.worktreePath, 'src', 'charge.ts'), 'utf8');
  assert.ok(finalCode.includes('throw new Error("missing key")'));

  worktrees.cleanup('SF-RELAY-1', { force: true });
  store.close();
  fs.rmSync(repoDir, { recursive: true, force: true });
  fs.rmSync(scriptsDir, { recursive: true, force: true });
});
