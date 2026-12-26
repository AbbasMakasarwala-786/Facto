import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FactoryStore } from '../db/store.ts';
import { isProtectedControlPath } from '../drivers/policy.ts';
import { RuntimePortAllocator, type AllocatedRuntimePorts } from './ports.ts';

const SECRET_FILE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[^/]+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)id_rsa(\.[^/]+)?$/i,
  /(^|\/)id_ed25519(\.[^/]+)?$/i,
];

/**
 * Hardened git invocation flags that prevent poisoned repo hooks/fsmonitor from
 * executing host commands during daemon worktree/checkpoint/diff operations.
 */
export const HARDENED_GIT_FLAGS = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
] as const;

export interface WorktreeInfo {
  taskId: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  runtime: AllocatedRuntimePorts;
}

export interface CheckpointResult {
  commitSha: string;
  createdNewCommit: boolean;
  changedFiles: string[];
  diffStat: string;
}

export interface OrphanWorktree {
  taskId: string;
  worktreePath: string;
  branch: string | null;
}

function isSecretPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const lower = clean.toLowerCase();
  if (lower.endsWith('.env.example') || lower.endsWith('.env.template')) return false;
  return SECRET_FILE_PATTERNS.some((rx) => rx.test(clean));
}

function sanitizeWorktreeId(taskId: string): string {
  const trimmed = String(taskId ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[/\\]/.test(trimmed)) {
    throw new Error(`Invalid taskId for worktree path: "${taskId}"`);
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!safe || safe === '.' || safe === '..' || safe.includes('..')) {
    throw new Error(`Invalid taskId for worktree path: "${taskId}"`);
  }
  return safe;
}

export class WorktreeManager {
  public readonly repoRoot: string;
  public readonly worktreesDir: string;
  private readonly store: FactoryStore;
  private readonly portAllocator: RuntimePortAllocator;

  constructor(
    repoRoot: string,
    store: FactoryStore,
    portAllocator?: RuntimePortAllocator,
  ) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktreesDir = path.join(this.repoRoot, '.factory', 'worktrees');
    this.store = store;
    this.portAllocator = portAllocator ?? new RuntimePortAllocator(store);
  }

  private git(args: string[], cwd: string = this.repoRoot, trim = true): string {
    const out = execFileSync('git', [...HARDENED_GIT_FLAGS, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_PAGER: 'cat',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return trim ? out.trim() : out.replace(/\r?\n$/, '');
  }

  public getCurrentBranch(): string {
    return this.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  }

  public getHeadCommit(cwd: string = this.repoRoot): string {
    return this.git(['rev-parse', 'HEAD'], cwd);
  }

  public getWorktreePath(taskId: string): string {
    const safeId = sanitizeWorktreeId(taskId);
    const root = path.resolve(this.worktreesDir);
    const target = path.resolve(root, safeId);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Invalid worktree path for taskId: "${taskId}"`);
    }
    return target;
  }

  public getBranchName(taskId: string): string {
    const safeId = sanitizeWorktreeId(taskId).toLowerCase();
    return `factory/${safeId}`;
  }

  public async create(taskId: string, baseBranch?: string): Promise<WorktreeInfo> {
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    const resolvedBase = baseBranch || this.getCurrentBranch();
    const baseCommit = this.git(['rev-parse', resolvedBase]);
    const worktreePath = this.getWorktreePath(taskId);
    const branch = this.getBranchName(taskId);

    const createdNow = !fs.existsSync(worktreePath);
    if (createdNow) {
      // Check if branch already exists (e.g., resuming a previous run)
      let branchExists = false;
      try {
        this.git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
        branchExists = true;
      } catch {
        branchExists = false;
      }

      if (branchExists) {
        this.git(['worktree', 'add', worktreePath, branch]);
      } else {
        this.git(['worktree', 'add', '-b', branch, worktreePath, resolvedBase]);
      }
    }

    let runtime: AllocatedRuntimePorts;
    try {
      runtime = await this.portAllocator.allocate(taskId, worktreePath, branch);
    } catch (err) {
      // Roll back newly created worktree/lease state cleanly if allocation fails
      this.portAllocator.release(taskId);
      if (createdNow && fs.existsSync(worktreePath)) {
        try {
          this.git(['worktree', 'remove', '--force', worktreePath]);
          this.git(['worktree', 'prune']);
        } catch {
          // Best-effort cleanup
        }
      }
      throw err;
    }

    return {
      taskId,
      worktreePath,
      branch,
      baseBranch: resolvedBase,
      baseCommit,
      runtime,
    };
  }

  /**
   * Atomically stages & commits WIP work in the task worktree while strictly
   * refusing to commit protected control files (.git/hooks, .mcp.json, workflows)
   * or secret files (.env, *.key, *.pem, .npmrc, .netrc, credentials.json, *.p12, *.pfx).
   */
  public checkpoint(taskId: string, message: string, baseCommit?: string): CheckpointResult {
    const worktreePath = this.getWorktreePath(taskId);
    if (!fs.existsSync(worktreePath)) {
      throw new Error(`Worktree does not exist for task "${taskId}": ${worktreePath}`);
    }

    // Use -z so filenames with spaces, quotes, or unicode are never mangled
    const porcelain = this.git(['status', '--porcelain=v1', '-z', '-uall'], worktreePath, false);
    const records = porcelain ? porcelain.split('\0').filter(Boolean) : [];
    const safeToStage: string[] = [];

    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx]!;
      const xy = rec.slice(0, 2);
      const file = rec.slice(3);
      // In porcelain -z, rename/copy records emit `XY new\0old\0` — skip the source path entry
      if (xy.includes('R') || xy.includes('C')) {
        idx++;
      }
      if (!file || file.startsWith('.factory/')) continue;
      if (isProtectedControlPath(file)) {
        throw new Error(`Security violation: refused to checkpoint protected control file "${file}"`);
      }
      if (isSecretPath(file)) continue;
      safeToStage.push(file);
    }

    let createdNewCommit = false;
    if (safeToStage.length > 0) {
      // Batch `git add` to avoid Linux/macOS E2BIG argv limits on large diffs
      const MAX_BATCH_FILES = 200;
      const MAX_BATCH_BYTES = 64 * 1024;
      let batch: string[] = [];
      let batchBytes = 0;
      for (const file of safeToStage) {
        const bytes = Buffer.byteLength(file, 'utf8') + 1;
        if (batch.length > 0 && (batch.length >= MAX_BATCH_FILES || batchBytes + bytes > MAX_BATCH_BYTES)) {
          this.git(['add', '--', ...batch], worktreePath);
          batch = [];
          batchBytes = 0;
        }
        batch.push(file);
        batchBytes += bytes;
      }
      if (batch.length > 0) {
        this.git(['add', '--', ...batch], worktreePath);
      }
      const staged = this.git(['diff', '--cached', '--name-only'], worktreePath);
      if (staged.length > 0) {
        this.git(
          [
            '-c',
            'user.name=Facto',
            '-c',
            'user.email=facto@local',
            'commit',
            '--no-verify',
            '-m',
            message,
          ],
          worktreePath,
        );
        createdNewCommit = true;
      }
    }

    const commitSha = this.getHeadCommit(worktreePath);
    const refBase = baseCommit || `${commitSha}~1`;
    let diffStat = '';
    let changedFiles: string[] = [];
    try {
      diffStat = this.git(['diff', '--stat', `${refBase}..${commitSha}`], worktreePath);
      const names = this.git(['diff', '--name-only', `${refBase}..${commitSha}`], worktreePath);
      changedFiles = names ? names.split('\n').filter(Boolean) : [];
    } catch {
      changedFiles = safeToStage;
    }

    return { commitSha, createdNewCommit, changedFiles, diffStat };
  }

  public getDiffStat(taskId: string, baseCommit: string): string {
    const worktreePath = this.getWorktreePath(taskId);
    if (!fs.existsSync(worktreePath)) return '';
    try {
      return this.git(['diff', '--stat', `${baseCommit}..HEAD`], worktreePath);
    } catch {
      return '';
    }
  }

  public cleanup(taskId: string, opts?: { force?: boolean; baseBranch?: string }): void {
    const force = Boolean(opts?.force);
    const worktreePath = this.getWorktreePath(taskId);
    const branch = this.getBranchName(taskId);

    if (fs.existsSync(worktreePath)) {
      if (!force) {
        const dirty = this.git(['status', '--porcelain'], worktreePath);
        if (dirty.length > 0) {
          throw new Error(
            `Refusing to cleanup worktree "${taskId}" with uncommitted changes (pass force: true to override).`,
          );
        }
        const targetBase = opts?.baseBranch || this.getCurrentBranch();
        const unmerged = this.git(['rev-list', `${targetBase}..${branch}`]);
        if (unmerged.length > 0) {
          throw new Error(
            `Refusing to cleanup worktree "${taskId}" with unmerged commits on "${branch}" (pass force: true to override).`,
          );
        }
      }

      this.git(['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]);
    }

    this.git(['worktree', 'prune']);

    try {
      this.git(['branch', force ? '-D' : '-d', branch]);
    } catch {
      // Branch already removed or unmerged when !force
    }

    this.portAllocator.release(taskId);
  }

  public listOrphans(): OrphanWorktree[] {
    if (!fs.existsSync(this.worktreesDir)) return [];
    const activeLeases = new Map(this.store.listWorktreeLeases().map((l) => [path.resolve(l.worktreePath), l]));
    const entries = fs.readdirSync(this.worktreesDir, { withFileTypes: true });
    const orphans: OrphanWorktree[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.resolve(this.worktreesDir, entry.name);
      const lease = activeLeases.get(fullPath);
      const task = this.store.getTask(lease?.taskId ?? entry.name);
      const isTrackedActive =
        lease !== undefined &&
        task !== null &&
        (task.status === 'running' || task.status === 'waiting_human' || task.status === 'queued' || task.status === 'waiting_quota_reset');

      if (!isTrackedActive) {
        let branch: string | null = null;
        try {
          branch = this.git(['rev-parse', '--abbrev-ref', 'HEAD'], fullPath);
        } catch {
          branch = null;
        }
        orphans.push({ taskId: entry.name, worktreePath: fullPath, branch });
      }
    }
    return orphans;
  }
}
