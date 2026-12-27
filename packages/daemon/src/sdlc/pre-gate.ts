import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { CheckResult } from '../../../schemas/src/index.ts';
import { isProtectedControlPath, matchesAnyGlob } from '../drivers/policy.ts';
import { buildSanitizedEnv } from '../process/supervisor.ts';
import { HARDENED_GIT_FLAGS } from '../worktree/manager.ts';

const execFileAsync = promisify(execFile);

export interface PreGateCommand {
  name: string;
  command: string;
  timeoutMs?: number;
}

export interface PreGateInput {
  worktreePath: string;
  baseCommit: string;
  allowedPaths: string[];
  forbiddenPaths?: string[];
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

const MAX_OUTPUT_BUFFER_BYTES = 1024 * 1024;

function boundStderr(raw: string, maxChars: number): string {
  const lines = raw.trim().split(/\r?\n/);
  const tail = lines.slice(-120).join('\n');
  if (tail.length <= maxChars) return tail;
  return tail.slice(-maxChars);
}

function collectAuditViolations(
  touched: string[],
  allowedPaths: string[],
  forbiddenPaths?: string[],
): string[] {
  const violations: string[] = [];
  for (const file of touched) {
    if (isProtectedControlPath(file)) {
      violations.push(`Protected control file modified: ${file}`);
    } else if (forbiddenPaths && forbiddenPaths.length > 0 && matchesAnyGlob(file, forbiddenPaths)) {
      violations.push(`Forbidden file modified: ${file} (forbidden: ${forbiddenPaths.join(', ')})`);
    } else if (!matchesAnyGlob(file, allowedPaths)) {
      violations.push(`Out-of-scope file modified: ${file} (allowed: ${allowedPaths.join(', ')})`);
    }
  }
  return violations;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already dead
    }
  }
}

export async function runShellCommandAsync(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ exitCode: number; stdout: string; stderr: string; error?: string; timedOut: boolean }> {
  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const child = spawn('sh', ['-c', command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const appendBounded = (cur: string, chunk: Buffer | string): string => {
      const next = cur + chunk.toString();
      return next.length > MAX_OUTPUT_BUFFER_BYTES ? next.slice(-MAX_OUTPUT_BUFFER_BYTES) : next;
    };

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
      }, 2500);
      killTimer.unref?.();
    }, opts.timeoutMs);
    timeoutTimer.unref?.();

    const finish = (exitCode: number, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode,
        stdout,
        stderr,
        error: timedOut ? `Command timed out after ${opts.timeoutMs}ms` : error,
        timedOut,
      });
    };

    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(code ?? (timedOut ? 124 : 1)));
  });
}

/**
 * Layer-1 Deterministic 0-Token Pre-Gate (synchronous — preserved for unit tests & sync callers).
 * Runs path-policy git diff audit + configured shell commands (lint, typecheck, tests, SAST)
 * inside the isolated worktree BEFORE any LLM Reviewer is invoked.
 */
export function runDeterministicPreGate(input: PreGateInput): PreGateReport {
  const maxChars = input.stderrMaxChars ?? 4000;
  const checks: CheckResult[] = [];

  // 1. Deterministic Allowed-Paths, Forbidden-Paths & Control-File Audit (0 tokens)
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
    const violations = collectAuditViolations(touched, input.allowedPaths, input.forbiddenPaths);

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

/**
 * Layer-1 Deterministic 0-Token Pre-Gate (non-blocking async variant).
 * Spawns each command in its own process group with timeout + SIGTERM/SIGKILL escalation
 * so the HTTP/SSE event loop never freezes during lint/typecheck/test runs.
 */
export async function runDeterministicPreGateAsync(input: PreGateInput): Promise<PreGateReport> {
  const maxChars = input.stderrMaxChars ?? 4000;
  const checks: CheckResult[] = [];

  // 1. Deterministic Allowed-Paths, Forbidden-Paths & Control-File Audit (0 tokens)
  const auditStart = Date.now();
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...HARDENED_GIT_FLAGS, 'diff', '--name-only', `${input.baseCommit}..HEAD`],
      {
        cwd: input.worktreePath,
        encoding: 'utf8',
        maxBuffer: MAX_OUTPUT_BUFFER_BYTES,
      },
    );
    const touched = stdout.trim() ? stdout.trim().split(/\r?\n/).filter(Boolean) : [];
    const violations = collectAuditViolations(touched, input.allowedPaths, input.forbiddenPaths);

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
    const res = await runShellCommandAsync(cmd.command, {
      cwd: input.worktreePath,
      env,
      timeoutMs: cmd.timeoutMs ?? 120_000,
    });
    const combinedErr = [res.stderr, res.stdout].filter(Boolean).join('\n');
    const passed = res.exitCode === 0 && !res.error;
    checks.push({
      name: cmd.name,
      command: cmd.command,
      passed,
      exitCode: res.exitCode,
      stderrExcerpt: passed
        ? ''
        : boundStderr(res.error ? `${res.error}\n${combinedErr}` : combinedErr, maxChars),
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
