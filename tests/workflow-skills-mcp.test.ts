import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateWorkflowGraph, type WorkflowConfig } from '../packages/schemas/src/index.ts';
import {
  FactoryStore,
  createDefaultPipelineConfig,
  startDaemonServer,
} from '../packages/daemon/src/index.ts';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facto-wf-skills-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@facto.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Facto Test'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

test('Software Factory (zazen_factory) 6-stage preset compiles cleanly with Tarjan DAG guard', () => {
  const cfg = createDefaultPipelineConfig('zazen_factory');
  assert.equal(cfg.preset, 'zazen_factory');
  assert.equal(cfg.entryStageId, 'intake');
  assert.deepEqual(
    cfg.stages.map((s) => s.id),
    ['intake', 'spec', 'build', 'gate', 'review', 'approve'],
  );

  const gate = cfg.stages.find((s) => s.id === 'gate')!;
  assert.ok((gate.preGateCommands?.length ?? 0) >= 1, 'Gate stage includes deterministic pre-gate checks');

  const review = cfg.stages.find((s) => s.id === 'review')!;
  assert.equal(review.executionMode, 'parallel_subagents');
  assert.equal(review.subagents.length, 3);

  const errors = validateWorkflowGraph(cfg);
  assert.deepEqual(errors, [], 'zazen_factory 6-stage graph must pass static Tarjan validation');
});

test('Skills & MCP Connectors CRUD and custom workflow edits persist losslessly across daemon restart', async () => {
  const repoDir = initTempGitRepo();
  const dbPath = path.join(repoDir, '.factory', 'factory.db');
  const running = await startDaemonServer({ repoRoot: repoDir, dbPath, host: '127.0.0.1', port: 0 });

  try {
    // 1. Bootstrap seeds built-in Skills & MCP Connectors
    const boot = await fetch(`${running.url}/api/bootstrap`).then((r) => r.json()) as {
      projects: Array<{ id: string }>;
      skills: Array<{ id: string; enabled: boolean }>;
      mcpConnectors: Array<{ id: string; enabled: boolean }>;
    };
    const projectId = boot.projects[0]!.id;
    assert.ok(boot.skills.length >= 8, 'Built-in skills seeded on boot');
    assert.ok(boot.mcpConnectors.length >= 4, 'Built-in MCP connectors seeded on boot');

    // 2. Add custom Skill & custom MCP Connector via HTTP API
    const skillRes = await fetch(`${running.url}/api/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Strict API Contract',
        description: 'Validate every API response against schema',
        instructions: 'Always validate request and response payloads with runtime schemas.',
        tags: 'api, review',
      }),
    }).then((r) => r.json()) as { skill: { id: string; name: string } };
    assert.equal(skillRes.skill.id, 'strict-api-contract');

    const mcpRes = await fetch(`${running.url}/api/mcp-connectors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Linear MCP',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        envKeys: 'LINEAR_API_KEY',
        description: 'Sync Linear issues and status updates',
      }),
    }).then((r) => r.json()) as { mcpConnector: { id: string; transport: string } };
    assert.equal(mcpRes.mcpConnector.id, 'linear-mcp');
    assert.equal(mcpRes.mcpConnector.transport, 'http');

    // 3. Apply zazen_factory preset via API
    const presetRes = await fetch(`${running.url}/api/pipeline/${encodeURIComponent(projectId)}/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'zazen_factory' }),
    }).then((r) => r.json()) as { ok: boolean; versionNum: number; config: WorkflowConfig };
    assert.equal(presetRes.ok, true);
    assert.equal(presetRes.config.stages.length, 6);

    // 4. Customize stage prompt, model, custom skill/MCP, sub-agent model/skills/MCPs, and canvas position
    const edited = structuredClone(presetRes.config);
    const reviewStage = edited.stages.find((s) => s.id === 'review')!;
    reviewStage.instructions = 'Custom review prompt with strict API contract check.';
    reviewStage.agentBench[0]!.model = 'claude-opus-4-6';
    reviewStage.skillIds = [...reviewStage.skillIds, 'strict-api-contract'];
    reviewStage.mcpConnectorIds = [...reviewStage.mcpConnectorIds, 'linear-mcp'];
    reviewStage.position = { x: 999, y: 245 };
    reviewStage.subagents[0]!.name = 'API Contract Auditor';
    reviewStage.subagents[0]!.model = 'gemini-4-neon-high';
    reviewStage.subagents[0]!.skillIds = ['strict-api-contract'];
    reviewStage.subagents[0]!.mcpConnectorIds = ['linear-mcp'];

    const saveRes = await fetch(`${running.url}/api/pipeline/${encodeURIComponent(projectId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: edited, changeSummary: 'Customized review stage & subagent' }),
    }).then((r) => r.json()) as { ok: boolean; versionNum: number };
    assert.equal(saveRes.ok, true);
    assert.ok(saveRes.versionNum > presetRes.versionNum);

    // 5. Verify via HTTP GET
    const fetched = await fetch(`${running.url}/api/pipeline/${encodeURIComponent(projectId)}`).then((r) => r.json()) as {
      versionNum: number;
      config: WorkflowConfig;
    };
    const fetchedReview = fetched.config.stages.find((s) => s.id === 'review')!;
    assert.equal(fetchedReview.instructions, 'Custom review prompt with strict API contract check.');
    assert.equal(fetchedReview.agentBench[0]!.model, 'claude-opus-4-6');
    assert.ok(fetchedReview.skillIds.includes('strict-api-contract'));
    assert.ok(fetchedReview.mcpConnectorIds.includes('linear-mcp'));
    assert.deepEqual(fetchedReview.position, { x: 999, y: 245 });
    assert.equal(fetchedReview.subagents[0]!.name, 'API Contract Auditor');
    assert.equal(fetchedReview.subagents[0]!.model, 'gemini-4-neon-high');
    assert.deepEqual(fetchedReview.subagents[0]!.skillIds, ['strict-api-contract']);
    assert.deepEqual(fetchedReview.subagents[0]!.mcpConnectorIds, ['linear-mcp']);
  } finally {
    await running.close();
  }

  // 6. Reopen SQLite cold from disk to prove restart-safe persistence
  const coldStore = new FactoryStore(dbPath);
  try {
    assert.ok(coldStore.getSkill('strict-api-contract'), 'Custom skill persists after cold restart');
    assert.ok(coldStore.getMcpConnector('linear-mcp'), 'Custom MCP connector persists after cold restart');
    const projId = coldStore.listProjects()[0]!.id;
    const active = coldStore.getActivePipelineVersion<WorkflowConfig>(projId)!;
    const rev = active.config.stages.find((s) => s.id === 'review')!;
    assert.equal(rev.agentBench[0]!.model, 'claude-opus-4-6');
    assert.equal(rev.subagents[0]!.model, 'gemini-4-neon-high');
    assert.deepEqual(rev.position, { x: 999, y: 245 });
  } finally {
    coldStore.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
