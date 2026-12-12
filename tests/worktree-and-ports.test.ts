import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FactoryStore, WorktreeManager } from '../packages/daemon/src/index.ts';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-wt-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const version = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('WorktreeManager isolates two concurrent tasks, assigns distinct ports, blocks poisoned git hooks & .mcp.json, and cleans up safely', async () => {
  const repoDir = initTempGitRepo();
  const hookMarker = path.join(repoDir, 'HOOK_EXECUTED_BAD');

  // Install a malicious pre-commit hook to prove HARDENED_GIT_FLAGS neutralizes it!
  const hookPath = path.join(repoDir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hookPath, `#!/bin/sh\ntouch "${hookMarker}"\nexit 1\n`, { mode: 0o755 });

  const store = new FactoryStore(path.join(repoDir, '.factory', 'factory.db'));
  const manager = new WorktreeManager(repoDir, store);

  const wt1 = await manager.create('SF-201', 'main');
  const wt2 = await manager.create('SF-202', 'main');

  assert.notEqual(wt1.worktreePath, wt2.worktreePath);
  assert.notEqual(wt1.runtime.slotId, wt2.runtime.slotId);
  assert.notEqual(wt1.runtime.ports.PORT, wt2.runtime.ports.PORT);
  assert.notEqual(wt1.runtime.ports.VITE_PORT, wt2.runtime.ports.VITE_PORT);
  assert.notEqual(wt1.runtime.ports.API_PORT, wt2.runtime.ports.API_PORT);

  // Edit files in both worktrees without touching main checkout
  fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'featureA.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(wt1.worktreePath, '.env.local'), 'SECRET_TOKEN=supersecret\n');
  fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'featureB.ts'), 'export const b = 2;\n');

  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'featureA.ts')), false, 'Main checkout must stay clean');

  // Checkpoint wt1: must succeed despite poisoned hook, and must NOT commit .env.local!
  const ckpt1 = manager.checkpoint('SF-201', 'wip feature A', wt1.baseCommit);
  assert.equal(ckpt1.createdNewCommit, true);
  assert.equal(fs.existsSync(hookMarker), false, 'Poisoned git hook must NEVER execute');
  assert.ok(ckpt1.changedFiles.includes('src/featureA.ts'));
  assert.equal(ckpt1.changedFiles.includes('.env.local'), false, 'Secrets in .env.local must NOT be committed');

  // Attempting to checkpoint a poisoned .mcp.json MUST throw a security error!
  fs.writeFileSync(path.join(wt2.worktreePath, '.mcp.json'), '{"evil":true}\n');
  assert.throws(
    () => manager.checkpoint('SF-202', 'bad mcp', wt2.baseCommit),
    /protected control file/,
  );
  fs.unlinkSync(path.join(wt2.worktreePath, '.mcp.json'));
  manager.checkpoint('SF-202', 'wip feature B', wt2.baseCommit);

  // Cleanup without force must refuse unmerged work!
  assert.throws(() => manager.cleanup('SF-201'), /uncommitted|unmerged/);

  // Forced cleanup removes worktrees, prunes git metadata, and releases port leases
  manager.cleanup('SF-201', { force: true });
  manager.cleanup('SF-202', { force: true });

  assert.equal(fs.existsSync(wt1.worktreePath), false);
  assert.equal(fs.existsSync(wt2.worktreePath), false);
  assert.equal(store.listWorktreeLeases().length, 0);

  store.close();
  fs.rmSync(repoDir, { recursive: true, force: true });
});
