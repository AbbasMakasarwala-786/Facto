import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FactoryStore } from '../db/store.ts';
import { isProtectedControlPath } from '../drivers/policy.ts';
import { RuntimePortAllocator, type AllocatedRuntimePorts } from './ports.ts';

const SECRET_FILE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[^/]+)?$/,
  /\.pem$/,
  /\.key$/,
  /id_rsa/,
  /id_ed25519/,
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
  if (clean.endsWith('.env.example') || clean.endsWith('.env.template')) return false;
  return SECRET_FILE_PATTERNS.some((rx) => rx.test(clean));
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
    const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, '-');
    return path.join(this.worktreesDir, safeId);
  }

  public getBranchName(taskId: string): string {
    const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
    return `factory/${safeId}`;
  }

  public async create(taskId: string, baseBranch?: string): Promise<WorktreeInfo> {
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    const resolvedBase = baseBranch || this.getCurrentBranch();
    const baseCommit = this.git(['rev-parse', resolvedBase]);
    const worktreePath = this.getWorktreePath(taskId);
    const branch = this.getBranchName(taskId);

    if (!fs.existsSync(worktreePath)) {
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

    const runtime = await this.portAllocator.allocate(taskId, worktreePath, branch);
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
   * or secret files (.env, *.key, *.pem).
   */
  public checkpoint(taskId: string, message: string, baseCommit?: string): CheckpointResult {
    const worktreePath = this.getWorktreePath(taskId);
    if (!fs.existsSync(worktreePath)) {
      throw new Error(`Worktree does not exist for task "${taskId}": ${worktreePath}`);
    }

    const porcelain = this.git(['status', '--porcelain', '-uall'], worktreePath, false);
    const lines = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
    const safeToStage: string[] = [];

    for (const line of lines) {
      const rawFile = line.slice(3).trim();
      const file = rawFile.includes(' -> ') ? rawFile.split(' -> ').pop()!.trim() : rawFile;
      if (!file || file.startsWith('.factory/')) continue;
      if (isProtectedControlPath(file)) {
        throw new Error(`Security violation: refused to checkpoint protected control file "${file}"`);
      }
      if (isSecretPath(file)) continue;
      safeToStage.push(file);
    }

    let createdNewCommit = false;
    if (safeToStage.length > 0) {
      this.git(['add', '--', ...safeToStage], worktreePath);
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
    const activeLeases = new Set(this.store.listWorktreeLeases().map((l) => path.resolve(l.worktreePath)));
    const entries = fs.readdirSync(this.worktreesDir, { withFileTypes: true });
    const orphans: OrphanWorktree[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.resolve(this.worktreesDir, entry.name);
      const task = this.store.getTask(entry.name);
      const isTrackedActive =
        activeLeases.has(fullPath) &&
        task !== null &&
        (task.status === 'running' || task.status === 'waiting_human' || task.status === 'queued');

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
