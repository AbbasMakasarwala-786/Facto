import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AcpNativeDriver,
  ClaudeNativeDriver,
  CodexNativeDriver,
  FactoryStore,
  ProcessSupervisor,
  type AgentDriver,
} from '../packages/daemon/src/index.ts';
import type { CanonicalEventEnvelope } from '../packages/schemas/src/index.ts';

function writeMockScripts(dir: string) {
  // 1. Mock Claude Code `stream-json` + `control_request` server
  const claudeMock = path.join(dir, 'mock-claude.mjs');
  fs.writeFileSync(
    claudeMock,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pending = new Map();

send({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_response') {
    const rid = msg.response.request_id;
    const fn = pending.get(rid);
    if (fn) { pending.delete(rid); fn(msg.response.response); }
    return;
  }
  if (msg.type === 'user') {
    const reqAllow = 'req-allow';
    const reqDeny = 'req-deny';
    const reqTimeout = 'req-timeout';
    send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking scope...' } } });
    // Ask permission for allowed file
    send({ type: 'control_request', request_id: reqAllow, request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'src/app.ts' } } });
    pending.set(reqAllow, (res1) => {
      // Ask permission for protected .git/hooks/pre-commit (MUST be policy-denied!)
      send({ type: 'control_request', request_id: reqDeny, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '.git/hooks/pre-commit' } } });
      pending.set(reqDeny, (res2) => {
        // Ask permission for Bash command to test SLA timeout auto-deny
        send({ type: 'control_request', request_id: reqTimeout, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' } } });
        pending.set(reqTimeout, (res3) => {
          send({ type: 'assistant', message: { content: [{ type: 'text', text: 'allow=' + res1.behavior + ',hook=' + res2.behavior + ',bash=' + res3.behavior }] } });
          send({ type: 'result', is_error: false, total_cost_usd: 0.012, usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 80 } });
        });
      });
    });
  }
});
`,
  );

  // 2. Mock ACP JSON-RPC 2.0 server
  const acpMock = path.join(dir, 'mock-acp.mjs');
  fs.writeFileSync(
    acpMock,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pending = new Map();

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } });
  } else if (msg.method === 'session/prompt') {
    const promptRpcId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Checking scope...' } } } });
    send({ jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: { toolCall: { title: 'Edit', rawInput: { file_path: 'src/app.ts' } }, options: [{ optionId: 'allow_once', kind: 'allow' }, { optionId: 'reject', kind: 'reject' }] } });
    pending.set(901, (r1) => {
      send({ jsonrpc: '2.0', id: 902, method: 'session/request_permission', params: { toolCall: { title: 'Write', rawInput: { file_path: '.mcp.json' } }, options: [{ optionId: 'allow_once', kind: 'allow' }, { optionId: 'reject', kind: 'reject' }] } });
      pending.set(902, (r2) => {
        send({ jsonrpc: '2.0', id: 903, method: 'session/request_permission', params: { toolCall: { title: 'Bash', rawInput: { command: 'echo hi' } }, options: [{ optionId: 'allow_once', kind: 'allow' }, { optionId: 'reject', kind: 'reject' }] } });
        pending.set(903, (r3) => {
          const text = 'allow=' + r1.outcome.optionId + ',mcp=' + r2.outcome.optionId + ',bash=' + r3.outcome.optionId;
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } } });
          send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.01 } } } });
        });
      });
    });
  }
});
`,
  );

  // 3. Mock Codex app-server (intentionally omits "jsonrpc": "2.0" header!)
  const codexMock = path.join(dir, 'mock-codex.mjs');
  fs.writeFileSync(
    codexMock,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pending = new Map();

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverVersion: '0.1.0' } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'codex-thr-1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'codex-turn-1' } } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { delta: 'Checking scope...' } });
    send({ id: 801, method: 'item/fileChange/requestApproval', params: { path: 'src/app.ts' } });
    pending.set(801, (r1) => {
      send({ id: 802, method: 'item/fileChange/requestApproval', params: { path: '.git/hooks/pre-commit' } });
      pending.set(802, (r2) => {
        send({ id: 803, method: 'item/commandExecution/requestApproval', params: { command: 'echo hi' } });
        pending.set(803, (r3) => {
          send({ method: 'turn/diff/updated', params: { path: 'src/app.ts', diff: '+export const ok = true;' } });
          send({ method: 'item/agentMessage/delta', params: { delta: 'allow=' + r1.decision + ',hook=' + r2.decision + ',bash=' + r3.decision } });
          send({ method: 'turn/completed', params: { usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.011 } } });
        });
      });
    });
  }
});
`,
  );

  return { claudeMock, acpMock, codexMock };
}

test('Identical prompt, security policy deny, and SLA timeout suite passes across Claude Native, ACP Native, and Codex Native', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-drivers-test-'));
  const { claudeMock, acpMock, codexMock } = writeMockScripts(tmpDir);
  const store = new FactoryStore(':memory:');
  const supervisor = new ProcessSupervisor(store);

  const cases: Array<{ name: string; driver: AgentDriver; script: string }> = [
    { name: 'claude-native', driver: new ClaudeNativeDriver(supervisor, store), script: claudeMock },
    { name: 'acp-native', driver: new AcpNativeDriver(supervisor, store), script: acpMock },
    { name: 'codex-native', driver: new CodexNativeDriver(supervisor, store), script: codexMock },
  ];

  for (const c of cases) {
    const events: CanonicalEventEnvelope[] = [];
    c.driver.onEvent((ev) => events.push(ev));

    await c.driver.startSession({
      taskId: `SF-${c.name}`,
      stageId: 'build',
      attemptId: `att-${c.name}`,
      cwd: tmpDir,
      baseCommit: 'abc1234',
      binary: process.execPath,
      args: [c.script],
      agentName: c.name,
      allowedPaths: ['src/**'],
      permissionTimeoutMs: 120, // Fast SLA timeout for Bash escalation test
      onPermissionRequest: async () => {
        // Intentionally hang longer than permissionTimeoutMs to prove auto-deny prevents deadlocks!
        await new Promise((r) => setTimeout(r, 1500));
        return { decision: 'allow_once', resolvedBy: 'user' };
      },
    });

    await c.driver.sendTurn('Update src/app.ts safely');
    await c.driver.stop();

    const types = events.map((e) => e.payload.type);
    assert.ok(types.includes('attempt.started'), `${c.name}: missing attempt.started`);
    assert.ok(types.includes('thinking.delta'), `${c.name}: missing thinking.delta`);
    assert.ok(types.includes('message.assistant.completed'), `${c.name}: missing message.assistant.completed`);
    assert.ok(types.includes('telemetry.usage'), `${c.name}: missing telemetry.usage`);

    const resolvedPerms = events
      .filter((e) => e.payload.type === 'permission.resolved')
      .map((e) => e.payload as Extract<CanonicalEventEnvelope['payload'], { type: 'permission.resolved' }>);

    assert.equal(resolvedPerms.length, 3, `${c.name}: expected 3 permission decisions`);
    assert.equal(resolvedPerms[0]!.decision, 'allow_once', `${c.name}: src/app.ts should be auto-allowed`);
    assert.equal(resolvedPerms[0]!.resolvedBy, 'policy');
    assert.equal(resolvedPerms[1]!.decision, 'deny', `${c.name}: protected .git/hooks or .mcp.json MUST be denied`);
    assert.equal(resolvedPerms[1]!.resolvedBy, 'policy');
    assert.equal(resolvedPerms[2]!.decision, 'deny', `${c.name}: hung Bash prompt MUST auto-deny on timeout`);
    assert.equal(resolvedPerms[2]!.resolvedBy, 'timeout');
  }

  assert.equal(store.listRunningProcesses().length, 0, 'Zero running processes should remain after stop()');
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
