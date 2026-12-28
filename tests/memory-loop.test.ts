import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FactoryStore,
  exportBrainVault,
  meditateProjectMemory,
  reflectProjectMemory,
  ruminateProjectHistory,
  startDaemonServer,
} from '../packages/daemon/src/index.ts';
import { MemoryCardSchema, TaskSpecSchema } from '../packages/schemas/src/index.ts';

function initTempGitRepo(prefix = 'facto-memloop-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@facto.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Facto Test'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function makeCard(
  overrides: Partial<{
    id: string;
    projectId: string | null;
    tier: 'taste' | 'product' | 'architecture' | 'incident';
    text: string;
    status: 'active' | 'needs_review' | 'superseded' | 'archived';
    validFrom: string;
    validTo: string | null;
    pinned: boolean;
    confidence: number;
    createdAt: string;
    updatedAt: string;
  }> & { id: string; text: string },
) {
  const now = new Date().toISOString();
  return MemoryCardSchema.parse({
    projectId: 'proj-alpha',
    tier: 'architecture',
    scopeGlobs: ['**'],
    citations: [{ path: 'test', commitSha: 'HEAD', status: 'verified' }],
    confidence: 0.9,
    pinned: false,
    status: 'active',
    sourceTrust: 'human_feedback',
    validFrom: now,
    validTo: null,
    supersededById: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

test('Built-in memory-loop skills are seeded idempotently even when DB already has skills', () => {
  const store = new FactoryStore(':memory:');
  try {
    const now = new Date().toISOString();
    // Pre-seed a custom skill before re-running ensureBuiltinCatalogs
    store.upsertSkill({
      id: 'existing-custom-skill',
      name: 'Existing Custom Skill',
      description: 'Pre-existing user skill',
      instructions: 'Keep this skill intact.',
      tags: ['custom'],
      enabled: true,
      builtIn: false,
      createdAt: now,
      updatedAt: now,
    });

    store.ensureBuiltinCatalogs();
    store.ensureBuiltinCatalogs();

    const ids = new Set(store.listSkills().map((s) => s.id));
    for (const required of ['reflect', 'meditate', 'ruminate', 'engineering-principles']) {
      assert.ok(ids.has(required), `Expected built-in skill "${required}" to be seeded`);
    }
    assert.ok(ids.has('existing-custom-skill'), 'Pre-existing custom skill must be preserved');

    const firstCount = store.listSkills().length;
    store.ensureBuiltinCatalogs();
    assert.equal(store.listSkills().length, firstCount, 'Re-seeding must be strictly idempotent');
  } finally {
    store.close();
  }
});

test('reflectProjectMemory extracts durable lessons from failed pre-gate and human steer events, skips duplicates, and saves', () => {
  const store = new FactoryStore(':memory:');
  try {
    const now = new Date().toISOString();
    store.upsertProject({
      id: 'proj-reflect',
      slug: 'proj-reflect',
      name: 'Reflect Repo',
      repoPath: '/tmp/proj-reflect',
    });

    store.upsertTask(
      TaskSpecSchema.parse({
        id: 'TASK-REF-1',
        projectId: 'proj-reflect',
        title: 'Harden checkout retries',
        goal: 'Fix retry loop and pre-gate checks',
        status: 'shipped',
        createdAt: now,
        updatedAt: now,
      }),
    );

    // Failed pre-gate tool event
    store.appendEvent({
      seq: 0,
      eventId: 'ev-gate-fail-1',
      ts: now,
      taskId: 'TASK-REF-1',
      stageId: 'gate',
      attemptId: 'att-1',
      laneId: 'main',
      actor: { kind: 'system' },
      payload: {
        type: 'tool.completed',
        toolCallId: 'tc-gate-1',
        status: 'error',
        exitCode: 1,
        outputSummary: 'Pre-gate failed: npm test exited with code 1 because DATABASE_URL was missing in test harness.',
      },
    });

    // Human steer correction event
    store.appendEvent({
      seq: 0,
      eventId: 'ev-steer-1',
      ts: now,
      taskId: 'TASK-REF-1',
      stageId: 'build',
      attemptId: 'att-1',
      laneId: 'main',
      actor: { kind: 'user' },
      payload: {
        type: 'message.user',
        steeringMode: 'live_steer',
        text: 'Always use parameterized SQL queries when filtering user input in store helpers.',
      },
    });

    // Dry run first (save: false)
    const dryRun = reflectProjectMemory(store, { projectId: 'proj-reflect', taskId: 'TASK-REF-1', save: false });
    assert.equal(dryRun.tasksScanned, 1);
    assert.ok(dryRun.candidates.length >= 2, `Expected >=2 candidates from failed gate + human steer, got ${dryRun.candidates.length}`);
    assert.equal(dryRun.savedCards.length, 0);
    assert.equal(store.listMemoryCards('proj-reflect').length, 0);

    // Save run (save: true)
    const savedRun = reflectProjectMemory(store, { projectId: 'proj-reflect', taskId: 'TASK-REF-1', save: true });
    assert.equal(savedRun.tasksScanned, 1);
    assert.ok(savedRun.savedCards.length >= 2, 'Expected durable lessons saved to SQLite');
    const persisted = store.listMemoryCards('proj-reflect');
    assert.equal(persisted.length, savedRun.savedCards.length);

    // Second run must skip duplicates already saved
    const secondRun = reflectProjectMemory(store, { projectId: 'proj-reflect', taskId: 'TASK-REF-1', save: true });
    assert.equal(secondRun.savedCards.length, 0, 'Duplicate lessons should be skipped on second reflect run');
    assert.equal(store.listMemoryCards('proj-reflect').length, persisted.length);
  } finally {
    store.close();
  }
});

test('meditateProjectMemory detects duplicates, polarity contradictions, stale cards, and applies only duplicate pruning', () => {
  const store = new FactoryStore(':memory:');
  try {
    store.upsertProject({
      id: 'proj-med',
      slug: 'proj-med',
      name: 'Meditate Repo',
      repoPath: '/tmp/proj-med',
    });

    const older = '2026-01-01T00:00:00.000Z';
    const newer = '2026-06-01T00:00:00.000Z';
    const past = '2025-01-01T00:00:00.000Z';

    // Near-duplicate pair
    store.upsertMemoryCard(
      makeCard({
        id: 'M-DUP-1',
        projectId: 'proj-med',
        text: 'Always run strict typecheck before opening a pull request',
        confidence: 0.95,
        pinned: true,
        createdAt: older,
        updatedAt: older,
      }),
    );
    store.upsertMemoryCard(
      makeCard({
        id: 'M-DUP-2',
        projectId: 'proj-med',
        text: 'Always run strict typecheck before opening a pull request.',
        confidence: 0.7,
        pinned: false,
        createdAt: newer,
        updatedAt: newer,
      }),
    );

    // Polarity contradiction pair (always vs never)
    store.upsertMemoryCard(
      makeCard({
        id: 'M-CON-1',
        projectId: 'proj-med',
        text: 'Always mock the SQLite database layer in daemon integration tests',
        createdAt: older,
        updatedAt: older,
      }),
    );
    store.upsertMemoryCard(
      makeCard({
        id: 'M-CON-2',
        projectId: 'proj-med',
        text: 'Never mock the SQLite database layer in daemon integration tests',
        createdAt: newer,
        updatedAt: newer,
      }),
    );

    // Stale card (validTo in the past)
    store.upsertMemoryCard(
      makeCard({
        id: 'M-STALE-1',
        projectId: 'proj-med',
        text: 'Use legacy Node 18 compatibility flags for build scripts',
        validFrom: '2024-01-01T00:00:00.000Z',
        validTo: past,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      }),
    );

    // Unique active card
    store.upsertMemoryCard(
      makeCard({
        id: 'M-UNIQUE-1',
        projectId: 'proj-med',
        text: 'Keep HTTP route handlers thin and validate bodies with schemas',
        createdAt: newer,
        updatedAt: newer,
      }),
    );

    const preview = meditateProjectMemory(store, { projectId: 'proj-med', apply: false });
    assert.equal(preview.totalActive, 5);
    assert.ok(preview.duplicates.length >= 1, 'Expected near-duplicate detection');
    assert.ok(preview.contradictions.length >= 1, 'Expected polarity contradiction detection');
    assert.ok(preview.stale.length >= 1, 'Expected stale card detection');
    assert.equal(preview.prunedCount, 0, 'Dry-run meditate must not prune cards');

    const applied = meditateProjectMemory(store, { projectId: 'proj-med', apply: true });
    assert.equal(applied.prunedCount, 1, 'Expected exactly 1 duplicate card to be superseded');

    const allCards = new Map(store.listMemoryCards('proj-med', true).map((c) => [c.id, c]));
    assert.equal(allCards.get('M-UNIQUE-1')?.status, 'active', 'Unique card must remain active');
    assert.equal(allCards.get('M-CON-1')?.status, 'active', 'Contradicting card 1 must be preserved for human review');
    assert.equal(allCards.get('M-CON-2')?.status, 'active', 'Contradicting card 2 must be preserved for human review');

    const dupStatuses = [allCards.get('M-DUP-1')?.status, allCards.get('M-DUP-2')?.status];
    assert.equal(dupStatuses.filter((s) => s === 'superseded').length, 1, 'Exactly one duplicate must be superseded');
    assert.equal(dupStatuses.filter((s) => s === 'active').length, 1, 'Canonical duplicate must remain active');
  } finally {
    store.close();
  }
});

test('ruminateProjectHistory finds repeated patterns across PM messages and task events while skipping existing rules', () => {
  const store = new FactoryStore(':memory:');
  try {
    const now = new Date().toISOString();
    store.upsertProject({
      id: 'proj-rum',
      slug: 'proj-rum',
      name: 'Ruminate Repo',
      repoPath: '/tmp/proj-rum',
    });

    // Existing rule already stored in memory_cards (should be ignored)
    store.upsertMemoryCard(
      makeCard({
        id: 'M-EXISTING-1',
        projectId: 'proj-rum',
        text: 'Always return structured JSON error responses from HTTP endpoints',
      }),
    );

    // Repeated already-captured rule in PM chat (should be skipped)
    store.appendPmMessage({
      id: 'pm-dup-1',
      projectId: 'proj-rum',
      role: 'user',
      content: 'Always return structured JSON error responses from HTTP endpoints.',
      createdAt: now,
    });
    store.appendPmMessage({
      id: 'pm-dup-2',
      projectId: 'proj-rum',
      role: 'user',
      content: 'Always return structured JSON error responses from HTTP endpoints.',
      createdAt: now,
    });

    // Repeated NEW rule across PM message + task event
    store.appendPmMessage({
      id: 'pm-new-1',
      projectId: 'proj-rum',
      role: 'user',
      content: 'Never bypass schema validation on incoming webhook payloads.',
      createdAt: now,
    });

    store.upsertTask(
      TaskSpecSchema.parse({
        id: 'TASK-RUM-1',
        projectId: 'proj-rum',
        title: 'Webhook handler',
        goal: 'Add webhook signature and schema validation',
        status: 'shipped',
        createdAt: now,
        updatedAt: now,
      }),
    );

    store.appendEvent({
      seq: 0,
      eventId: 'ev-rum-1',
      ts: now,
      taskId: 'TASK-RUM-1',
      stageId: 'build',
      attemptId: 'att-1',
      laneId: 'main',
      actor: { kind: 'user' },
      payload: {
        type: 'message.user',
        steeringMode: 'live_steer',
        text: 'Never bypass schema validation on incoming webhook payloads.',
      },
    });

    const dry = ruminateProjectHistory(store, { projectId: 'proj-rum', save: false });
    assert.ok(dry.messagesScanned >= 3);
    assert.ok(dry.eventsScanned >= 1);
    assert.ok(dry.patterns.length >= 1, 'Expected at least 1 repeated novel pattern');
    assert.equal(dry.savedCards.length, 0);

    const patternTextJoined = JSON.stringify(dry.patterns).toLowerCase();
    assert.ok(
      patternTextJoined.includes('webhook') || patternTextJoined.includes('schema validation'),
      'Expected repeated webhook schema validation pattern to be detected',
    );
    assert.ok(
      !patternTextJoined.includes('structured json error responses'),
      'Already-captured memory card rule must be excluded from new rumination patterns',
    );

    const saved = ruminateProjectHistory(store, { projectId: 'proj-rum', save: true });
    assert.ok(saved.savedCards.length >= 1, 'Expected novel repeated pattern to be saved');
  } finally {
    store.close();
  }
});

test('exportBrainVault writes project + global taste cards and principles with wikilinks, cleans orphans, and rejects traversal', () => {
  const tmpRepo = initTempGitRepo('facto-brain-');
  const store = new FactoryStore(':memory:');
  try {
    store.upsertProject({
      id: 'proj-brain',
      slug: 'proj-brain',
      name: 'Brain Repo',
      repoPath: tmpRepo,
    });
    store.ensureBuiltinCatalogs();

    // Project active card
    store.upsertMemoryCard(
      makeCard({
        id: 'M-PROJ-1',
        projectId: 'proj-brain',
        tier: 'architecture',
        text: 'Keep daemon SQLite writes synchronous inside transactions',
      }),
    );
    // Global taste card
    store.upsertMemoryCard(
      makeCard({
        id: 'M-TASTE-1',
        projectId: null,
        tier: 'taste',
        text: 'Prefer small focused diffs over broad refactors',
      }),
    );
    // Superseded card (should NOT be exported as active)
    store.upsertMemoryCard(
      makeCard({
        id: 'M-OLD-1',
        projectId: 'proj-brain',
        tier: 'incident',
        status: 'superseded',
        text: 'Obsolete superseded rule that should never appear in active vault',
      }),
    );

    // Pre-create an orphaned markdown file inside a managed subdir + an unmanaged user note in root
    const exportDir = path.join(tmpRepo, '.factory', 'brain');
    const managedProductDir = path.join(exportDir, 'product');
    fs.mkdirSync(managedProductDir, { recursive: true });
    const orphanPath = path.join(managedProductDir, 'orphan-stale-note.md');
    fs.writeFileSync(orphanPath, '# Orphan\n', 'utf8');
    const userNotePath = path.join(exportDir, 'custom-user-note.md');
    fs.writeFileSync(userNotePath, '# Keep Me\n', 'utf8');

    const res = exportBrainVault(store, {
      projectId: 'proj-brain',
      repoRoot: tmpRepo,
      includePrinciples: true,
    });

    assert.equal(res.outputDir, exportDir);
    assert.ok(fs.existsSync(res.indexPath), 'index.md must exist');
    assert.ok(res.fileCount >= 3, 'Expected index + active cards + principles exported');
    assert.equal(fs.existsSync(orphanPath), false, 'Orphaned .md file inside managed subdir must be cleaned up');
    assert.equal(fs.existsSync(userNotePath), true, 'Unmanaged user .md note outside tier subdirs must be preserved');

    const indexContent = fs.readFileSync(res.indexPath, 'utf8');
    const wikilinks = [...indexContent.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!);
    assert.ok(wikilinks.length >= 2, 'index.md should contain [[wikilinks]]');

    for (const rawLink of wikilinks) {
      const target = rawLink.split('|')[0]!.trim();
      const candidate = path.join(res.outputDir, target.endsWith('.md') ? target : `${target}.md`);
      assert.ok(fs.existsSync(candidate), `Wikilink [[${rawLink}]] should resolve to ${candidate}`);
    }

    const allExportedText = res.files
      .map((f) => fs.readFileSync(path.isAbsolute(f) ? f : path.join(res.outputDir, f), 'utf8'))
      .join('\n');
    assert.ok(allExportedText.includes('synchronous inside transactions'), 'Project memory card must be exported');
    assert.ok(allExportedText.includes('small focused diffs'), 'Global taste card must be exported');
    assert.ok(!allExportedText.includes('Obsolete superseded rule'), 'Superseded card must not be exported');

    assert.throws(
      () =>
        exportBrainVault(store, {
          projectId: 'proj-brain',
          repoRoot: tmpRepo,
          subdir: '../escape',
        }),
      'subdir traversal with ../ must be rejected',
    );
  } finally {
    store.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('HTTP API smoke test for /api/memory/{reflect,meditate,ruminate,export-brain}', async () => {
  const repoDir = initTempGitRepo('facto-memloop-api-');
  const dbPath = path.join(repoDir, '.factory', 'factory.db');
  const running = await startDaemonServer({ repoRoot: repoDir, dbPath, host: '127.0.0.1', port: 0 });

  try {
    const boot = (await fetch(`${running.url}/api/bootstrap`).then((r) => r.json())) as {
      projects: Array<{ id: string }>;
    };
    const projectId = boot.projects[0]!.id;

    // Seed one memory card + duplicate + task event so endpoints have data
    const now = new Date().toISOString();
    running.store.upsertMemoryCard(
      makeCard({ id: 'M-API-1', projectId, text: 'Always validate request payloads with schemas' }),
    );
    running.store.upsertMemoryCard(
      makeCard({ id: 'M-API-2', projectId, text: 'Always validate request payloads with schemas.' }),
    );
    running.store.upsertTask(
      TaskSpecSchema.parse({
        id: 'TASK-API-1',
        projectId,
        title: 'API Smoke Task',
        goal: 'Test reflect endpoint',
        status: 'shipped',
        createdAt: now,
        updatedAt: now,
      }),
    );
    running.store.appendEvent({
      seq: 0,
      eventId: 'ev-api-steer',
      ts: now,
      taskId: 'TASK-API-1',
      stageId: 'build',
      attemptId: 'att-1',
      laneId: 'main',
      actor: { kind: 'user' },
      payload: {
        type: 'message.user',
        steeringMode: 'live_steer',
        text: 'Never commit secret keys or tokens into git history.',
      },
    });

    // POST /api/memory/reflect
    const reflectRes = await fetch(`${running.url}/api/memory/reflect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, taskId: 'TASK-API-1', save: true }),
    });
    assert.equal(reflectRes.status, 200);
    const reflectBody = (await reflectRes.json()) as { tasksScanned: number; savedCards: unknown[]; candidates: unknown[] };
    assert.equal(reflectBody.tasksScanned, 1);
    assert.ok(Array.isArray(reflectBody.candidates));
    assert.ok(Array.isArray(reflectBody.savedCards));

    // POST /api/memory/meditate
    const meditateRes = await fetch(`${running.url}/api/memory/meditate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, apply: true }),
    });
    assert.equal(meditateRes.status, 200);
    const meditateBody = (await meditateRes.json()) as { totalActive: number; duplicates: unknown[]; prunedCount: number };
    assert.ok(meditateBody.totalActive >= 2);
    assert.ok(Array.isArray(meditateBody.duplicates));
    assert.ok(meditateBody.prunedCount >= 1);

    // POST /api/memory/ruminate
    const ruminateRes = await fetch(`${running.url}/api/memory/ruminate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, save: false }),
    });
    assert.equal(ruminateRes.status, 200);
    const ruminateBody = (await ruminateRes.json()) as { patterns: unknown[]; messagesScanned: number; eventsScanned: number };
    assert.ok(Array.isArray(ruminateBody.patterns));
    assert.equal(typeof ruminateBody.messagesScanned, 'number');
    assert.equal(typeof ruminateBody.eventsScanned, 'number');

    // POST /api/memory/export-brain
    const exportRes = await fetch(`${running.url}/api/memory/export-brain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, includePrinciples: true }),
    });
    assert.equal(exportRes.status, 200);
    const exportBody = (await exportRes.json()) as { outputDir: string; indexPath: string; fileCount: number; files: string[] };
    assert.ok(fs.existsSync(exportBody.indexPath));
    assert.ok(exportBody.fileCount >= 1);
    assert.ok(Array.isArray(exportBody.files));

    // Error paths: invalid projectId -> 400 (or 404)
    for (const ep of ['reflect', 'meditate', 'ruminate', 'export-brain']) {
      const badRes = await fetch(`${running.url}/api/memory/${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'does-not-exist' }),
      });
      assert.ok(badRes.status === 400 || badRes.status === 404, `Expected 400/404 for unknown projectId on ${ep}, got ${badRes.status}`);
    }

    // Error path: unknown taskId on reflect -> 404
    const badTaskRes = await fetch(`${running.url}/api/memory/reflect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, taskId: 'NO-SUCH-TASK' }),
    });
    assert.equal(badTaskRes.status, 404);

    // Error path: subdir traversal on export-brain -> 400
    const badSubdirRes = await fetch(`${running.url}/api/memory/export-brain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, subdir: '../escape' }),
    });
    assert.equal(badSubdirRes.status, 400);
  } finally {
    await running.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
