import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CheckResult } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { buildSanitizedEnv } from '../process/supervisor.ts';
import { HARDENED_GIT_FLAGS, type WorktreeManager } from '../worktree/manager.ts';
import type { PreGateCommand } from './pre-gate.ts';

export interface MergeRequest {
  taskId: string;
  baseBranch?: string;
  verificationCommands: PreGateCommand[];
}

export type MergeQueueResult =
  | {
      status: 'merged';
      taskId: string;
      mergedCommit: string;
      checks: CheckResult[];
    }
  | {
      status: 'git_conflict' | 'semantic_conflict';
      taskId: string;
      reason: string;
      checks: CheckResult[];
    };

/**
 * Serialized Rebase-and-Verify Merge Queue:
 * Guarantees only one task lands onto `baseBranch` at a time.
 * Replays the task branch onto current HEAD of `baseBranch` in a clean integration worktree
 * and executes Layer-1 verification on the COMBINED tree before advancing `baseBranch`.
 * Catches semantic merge conflicts where `git merge` reports 0 text conflicts yet combined code fails!
 */
export class SerializedMergeQueue {
  private readonly repoRoot: string;
  private readonly worktrees: WorktreeManager;
  private readonly store: FactoryStore;
  private queueChain: Promise<unknown> = Promise.resolve();

  constructor(repoRoot: string, worktrees: WorktreeManager, store: FactoryStore) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktrees = worktrees;
    this.store = store;
  }

  public enqueue(req: MergeRequest): Promise<MergeQueueResult> {
    const next = this.queueChain.then(
      () => this.processMerge(req),
      () => this.processMerge(req),
    );
    this.queueChain = next.catch(() => undefined);
    return next;
  }

  private git(args: string[], cwd: string = this.repoRoot): string {
    return execFileSync('git', [...HARDENED_GIT_FLAGS, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  private async processMerge(req: MergeRequest): Promise<MergeQueueResult> {
    const baseBranch = req.baseBranch || this.worktrees.getCurrentBranch();
    const taskBranch = this.worktrees.getBranchName(req.taskId);
    const integrationDir = fs.mkdtempSync(path.join(os.tmpdir(), `sf-merge-${req.taskId}-`));
    const integrationBranch = `factory-merge/${req.taskId.toLowerCase()}-${Date.now().toString(36)}`;
    const checks: CheckResult[] = [];

    try {
      // 1. Checkout clean integration worktree at latest HEAD of baseBranch
      this.git(['worktree', 'add', '-b', integrationBranch, integrationDir, baseBranch]);

      // 2. Merge task branch cleanly onto latest baseBranch inside integration worktree
      try {
        this.git(
          [
            '-c',
            'user.name=Facto',
            '-c',
            'user.email=facto@local',
            'merge',
            '--no-ff',
            '--no-edit',
            taskBranch,
          ],
          integrationDir,
        );
      } catch (err) {
        try {
          this.git(['merge', '--abort'], integrationDir);
        } catch {
          // ignore
        }
        return {
          status: 'git_conflict',
          taskId: req.taskId,
          reason: `Git textual conflict merging ${taskBranch} onto ${baseBranch}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          checks,
        };
      }

      // 3. Run deterministic verification on the COMBINED tree (catches semantic merge conflicts!)
      const env = buildSanitizedEnv({});
      for (const cmd of req.verificationCommands) {
        const started = Date.now();
        const res = spawnSync('sh', ['-c', cmd.command], {
          cwd: integrationDir,
          env,
          encoding: 'utf8',
          timeout: cmd.timeoutMs ?? 120_000,
        });
        const exitCode = res.status ?? 1;
        const stderr = [res.stderr || '', res.stdout || ''].filter(Boolean).join('\n').trim().slice(-3000);
        checks.push({
          name: cmd.name,
          command: cmd.command,
          passed: exitCode === 0 && !res.error,
          exitCode,
          stderrExcerpt: exitCode === 0 && !res.error ? '' : stderr,
          durationMs: Date.now() - started,
        });

        if (exitCode !== 0 || res.error) {
          this.store.updateTaskStatus(req.taskId, 'running', 'build');
          return {
            status: 'semantic_conflict',
            taskId: req.taskId,
            reason: `Semantic conflict caught in merge queue: "${cmd.name}" failed on combined tree (exit ${exitCode}): ${stderr}`,
            checks,
          };
        }
      }

      // 4. All combined-tree checks passed! Land onto baseBranch cleanly.
      const verifiedCommit = this.git(['rev-parse', 'HEAD'], integrationDir);
      const currentRepoBranch = this.git(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoRoot);

      if (currentRepoBranch === baseBranch) {
        this.git(['merge', '--ff-only', verifiedCommit], this.repoRoot);
      } else {
        this.git(['branch', '-f', baseBranch, verifiedCommit], this.repoRoot);
      }

      // 5. Clean up task worktree & release leased ports
      this.worktrees.cleanup(req.taskId, { force: true, baseBranch });
      this.store.updateTaskStatus(req.taskId, 'shipped', 'deploy');

      return {
        status: 'merged',
        taskId: req.taskId,
        mergedCommit: verifiedCommit,
        checks,
      };
    } finally {
      try {
        this.git(['worktree', 'remove', '--force', integrationDir]);
      } catch {
        fs.rmSync(integrationDir, { recursive: true, force: true });
      }
      try {
        this.git(['worktree', 'prune']);
        this.git(['branch', '-D', integrationBranch]);
      } catch {
        // ignore cleanup error
      }
    }
  }
}
