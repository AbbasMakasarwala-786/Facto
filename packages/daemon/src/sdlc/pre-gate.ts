import { execFileSync, spawnSync } from 'node:child_process';
import type { CheckResult } from '../../../schemas/src/index.ts';
import { isProtectedControlPath, matchesAnyGlob } from '../drivers/policy.ts';
import { buildSanitizedEnv } from '../process/supervisor.ts';
import { HARDENED_GIT_FLAGS } from '../worktree/manager.ts';

export interface PreGateCommand {
  name: string;
  command: string;
  timeoutMs?: number;
}

export interface PreGateInput {
  worktreePath: string;
  baseCommit: string;
  allowedPaths: string[];
  commands: PreGateCommand[];
  extraEnv?: Record<string, string>;
  stderrMaxChars?: number;
}

export interface PreGateReport {
  allPassed: boolean;
  llmTokensUsed: 0;
  checks: CheckResult[];
  failedSummary: string;
}

function boundStderr(raw: string, maxChars: number): string {
  const lines = raw.trim().split(/\r?\n/);
  const tail = lines.slice(-120).join('\n');
  if (tail.length <= maxChars) return tail;
  return tail.slice(-maxChars);
}

/**
 * Layer-1 Deterministic 0-Token Pre-Gate:
 * Runs path-policy git diff audit + configured shell commands (lint, typecheck, tests, SAST)
 * inside the isolated worktree BEFORE any LLM Reviewer is invoked.
 * Failure bounces directly back to Builder with 0 reviewer LLM tokens spent.
 */
export function runDeterministicPreGate(input: PreGateInput): PreGateReport {
  const maxChars = input.stderrMaxChars ?? 4000;
  const checks: CheckResult[] = [];

  // 1. Deterministic Allowed-Paths & Control-File Audit (0 tokens)
  const auditStart = Date.now();
  try {
    const namesRaw = execFileSync(
      'git',
      [...HARDENED_GIT_FLAGS, 'diff', '--name-only', `${input.baseCommit}..HEAD`],
      {
        cwd: input.worktreePath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();
    const touched = namesRaw ? namesRaw.split(/\r?\n/).filter(Boolean) : [];
    const violations: string[] = [];

    for (const file of touched) {
      if (isProtectedControlPath(file)) {
        violations.push(`Protected control file modified: ${file}`);
      } else if (!matchesAnyGlob(file, input.allowedPaths)) {
        violations.push(`Out-of-scope file modified: ${file} (allowed: ${input.allowedPaths.join(', ')})`);
      }
    }

    checks.push({
      name: 'Allowed Paths & Control-File Audit',
      command: `git diff --name-only ${input.baseCommit.slice(0, 8)}..HEAD`,
      passed: violations.length === 0,
      exitCode: violations.length === 0 ? 0 : 1,
      stderrExcerpt: violations.join('\n'),
      durationMs: Date.now() - auditStart,
    });
  } catch (err) {
    checks.push({
      name: 'Allowed Paths & Control-File Audit',
      command: 'git diff --name-only',
      passed: false,
      exitCode: 1,
      stderrExcerpt: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - auditStart,
    });
  }

  // 2. Configured deterministic shell commands (lint, typecheck, unit tests, etc.)
  const env = buildSanitizedEnv(input.extraEnv ?? {});
  for (const cmd of input.commands) {
    const started = Date.now();
    const res = spawnSync('sh', ['-c', cmd.command], {
      cwd: input.worktreePath,
      env,
      encoding: 'utf8',
      timeout: cmd.timeoutMs ?? 120_000,
    });
    const exitCode = res.status ?? 1;
    const combinedErr = [res.stderr || '', res.stdout || ''].filter(Boolean).join('\n');
    checks.push({
      name: cmd.name,
      command: cmd.command,
      passed: exitCode === 0 && !res.error,
      exitCode,
      stderrExcerpt:
        exitCode === 0 && !res.error
          ? ''
          : boundStderr(res.error ? `${res.error.message}\n${combinedErr}` : combinedErr, maxChars),
      durationMs: Date.now() - started,
    });
  }

  const failed = checks.filter((c) => !c.passed);
  return {
    allPassed: failed.length === 0,
    llmTokensUsed: 0,
    checks,
    failedSummary: failed.map((f) => `${f.name} (exit ${f.exitCode}): ${f.stderrExcerpt}`).join('\n\n'),
  };
}
