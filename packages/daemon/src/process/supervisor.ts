import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FactoryStore } from '../db/store.ts';

const SAFE_INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'COLORTERM',
  'SSH_AUTH_SOCK',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

const DRIVER_AUTH_ENV_KEYS: Record<string, readonly string[]> = {
  'agy-native': ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  'claude-native': ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
  'codex-native': ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  'acp-native': ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
};

export function pickDriverAuthEnv(driver: string): Record<string, string> {
  const keys = DRIVER_AUTH_ENV_KEYS[driver] ?? [];
  const out: Record<string, string> = {};
  for (const key of keys) {
    const val = process.env[key];
    if (val !== undefined && val !== '') out[key] = val;
  }
  return out;
}

export interface SpawnManagedOptions {
  command: string;
  args: string[];
  cwd: string;
  taskId: string;
  attemptId: string;
  driver: string;
  extraEnv?: Record<string, string>;
  /** Opt-in isolated CODEX_HOME/XDG_CONFIG_HOME directory. Disabled by default so users' OAuth/subscription auth stays intact. */
  isolateAuthConfig?: boolean;
  isolatedConfigDir?: string;
}

export interface ManagedProcess {
  pid: number;
  pgid: number;
  child: ChildProcess;
  killTree: (graceMs?: number) => Promise<void>;
}

export interface CrashReconciliationReport {
  reapedPids: number[];
  pausedTaskIds: string[];
}

/**
 * Zero-inheritance environment builder:
 * - Never leaks arbitrary host secrets (AWS keys, unrelated tokens, etc.)
 * - Preserves SSH_AUTH_SOCK & user auth dirs (CODEX_HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR)
 * - Injects non-interactive safety flags (GIT_TERMINAL_PROMPT=0, GIT_SSH_COMMAND) so nested git/ssh never deadlock
 * - Only redirects CODEX_HOME & XDG_CONFIG_HOME when `isolatedConfigDir` is explicitly supplied
 */
export function buildSanitizedEnv(
  extraEnv: Record<string, string> = {},
  isolatedConfigDir?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }

  // Ensure the active Node.js runtime bin dir is always resolvable by child agents & Pre-Gate commands
  const nodeBinDir = path.dirname(process.execPath);
  if (nodeBinDir && !(env.PATH ?? '').split(path.delimiter).includes(nodeBinDir)) {
    env.PATH = env.PATH ? `${nodeBinDir}${path.delimiter}${env.PATH}` : nodeBinDir;
  }

  // Non-interactive guards to eliminate hidden TTY prompt deadlocks
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_SSH_COMMAND = process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes';
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
  env.NO_COLOR = '1';
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';

  if (isolatedConfigDir) {
    fs.mkdirSync(isolatedConfigDir, { recursive: true });
    env.CODEX_HOME = path.join(isolatedConfigDir, 'codex');
    env.XDG_CONFIG_HOME = path.join(isolatedConfigDir, 'xdg-config');
    fs.mkdirSync(env.CODEX_HOME, { recursive: true });
    fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  }

  for (const [k, v] of Object.entries(extraEnv)) {
    env[k] = v;
  }
  return env;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Kills an entire OS process group (`-pgid`) cleanly: SIGTERM -> wait graceMs -> SIGKILL.
 * Eliminates orphan grandchild processes (Vite, Playwright, nested bash/test runners).
 */
export async function killProcessGroup(pgid: number, graceMs = 1500): Promise<void> {
  if (pgid <= 1) return;

  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pgid, sig);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH') {
        try {
          process.kill(pgid, sig);
        } catch {
          // Already exited
        }
      }
    }
  };

  signalGroup('SIGTERM');

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid) && !isProcessAlive(pgid)) return;
    await sleep(40);
  }

  signalGroup('SIGKILL');
  // Brief settle for kernel reap
  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline) {
    if (!isProcessGroupAlive(pgid) && !isProcessAlive(pgid)) return;
    await sleep(25);
  }
}

const KNOWN_FACTORY_CMD_MARKERS =
  /\b(agy|claude|codex|opencode|gemini|software-factory|app-server|stream-json|mock-(?:claude|codex|acp|agy))\b/i;

function doesProcessBelongToFactory(
  pid: number,
  rec: { taskId: string; attemptId: string; driver: string; worktreePath: string },
): boolean {
  if (pid <= 1) return false;

  // Linux: check /proc/<pid>/environ (exact FACTORY_TASK_ID match), /proc/<pid>/cwd, and /proc/<pid>/cmdline
  const procDir = `/proc/${pid}`;
  if (fs.existsSync(procDir)) {
    try {
      const environ = fs.readFileSync(path.join(procDir, 'environ'), 'utf8');
      if (environ.includes(`FACTORY_TASK_ID=${rec.taskId}\0`) || environ.endsWith(`FACTORY_TASK_ID=${rec.taskId}`)) {
        return true;
      }
      if (environ.includes('FACTORY_TASK_ID=')) {
        // PID was reused by a DIFFERENT factory task — do not kill it
        return false;
      }
    } catch {
      // Fall through to cmdline/cwd inspection
    }

    try {
      const cmdline = fs.readFileSync(path.join(procDir, 'cmdline'), 'utf8').replace(/\0/g, ' ').trim();
      if (!cmdline) return false;
      if (
        (rec.attemptId && cmdline.includes(rec.attemptId)) ||
        (rec.taskId && cmdline.includes(rec.taskId)) ||
        (rec.worktreePath && cmdline.includes(rec.worktreePath)) ||
        KNOWN_FACTORY_CMD_MARKERS.test(cmdline)
      ) {
        return true;
      }
      try {
        const cwdLink = fs.readlinkSync(path.join(procDir, 'cwd'));
        if (rec.worktreePath && path.resolve(cwdLink) === path.resolve(rec.worktreePath)) {
          return true;
        }
      } catch {
        // ignore unreadable cwd
      }
      return false;
    } catch {
      return false;
    }
  }

  // macOS / POSIX fallback via `ps`
  try {
    const argsOut = execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (!argsOut) return false;
    if (
      (rec.attemptId && argsOut.includes(rec.attemptId)) ||
      (rec.taskId && argsOut.includes(rec.taskId)) ||
      (rec.worktreePath && argsOut.includes(rec.worktreePath)) ||
      KNOWN_FACTORY_CMD_MARKERS.test(argsOut)
    ) {
      return true;
    }
  } catch {
    return false;
  }

  try {
    const envOut = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    if (envOut.includes(`FACTORY_TASK_ID=${rec.taskId}`)) {
      return true;
    }
  } catch {
    // ignore if ps eww not permitted
  }

  return false;
}

function cleanupIsolatedDir(dir?: string): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * OS Process-Group Supervisor with write-ahead SQLite PID registry and boot-time crash reconciliation.
 */
export class ProcessSupervisor {
  private readonly store: FactoryStore;
  private readonly liveHandles = new Map<number, ManagedProcess>();

  constructor(store: FactoryStore) {
    this.store = store;
  }

  public spawnManaged(opts: SpawnManagedOptions): ManagedProcess {
    // Only isolate CODEX_HOME/XDG_CONFIG_HOME when explicitly opted in via isolateAuthConfig
    const activeIsolatedDir = opts.isolateAuthConfig ? opts.isolatedConfigDir : undefined;

    const env = buildSanitizedEnv(
      {
        ...pickDriverAuthEnv(opts.driver),
        FACTORY_TASK_ID: opts.taskId,
        FACTORY_ATTEMPT_ID: opts.attemptId,
        ...(opts.extraEnv ?? {}),
      },
      activeIsolatedDir,
    );

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env,
      detached: true, // Creates new OS process group (pgid === pid) on POSIX
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Always attach error listeners immediately after spawn() so ENOENT / EPIPE never crash the daemon
    child.stdin?.on('error', () => {});
    const pid = child.pid;
    const pgid = pid ?? -1;

    let killed = false;
    let finalized = false;
    const finalize = (status: 'exited' | 'reaped') => {
      if (finalized) return;
      finalized = true;
      if (pid && pid > 0) {
        try {
          this.store.markProcessStatus(pid, status);
        } catch {
          // Store may already be closed during shutdown/crash recovery
        }
        this.liveHandles.delete(pid);
      }
      cleanupIsolatedDir(activeIsolatedDir);
    };

    child.on('error', () => {
      finalize('exited');
    });

    if (!pid) {
      return {
        pid: -1,
        pgid: -1,
        child,
        killTree: async () => {
          killed = true;
          finalize('reaped');
        },
      };
    }

    // Write-ahead persistence before returning handle
    this.store.registerProcess({
      pid,
      pgid,
      taskId: opts.taskId,
      attemptId: opts.attemptId,
      driver: opts.driver,
      worktreePath: opts.cwd,
      startedAt: new Date().toISOString(),
    });

    const killTree = async (graceMs = 1500): Promise<void> => {
      if (killed) return;
      killed = true;
      await killProcessGroup(pgid, graceMs);
      finalize('reaped');
    };

    child.once('exit', () => {
      if (!killed) {
        finalize('exited');
      }
    });

    const handle: ManagedProcess = { pid, pgid, child, killTree };
    this.liveHandles.set(pid, handle);
    return handle;
  }

  public async stopAll(graceMs = 1500): Promise<void> {
    const handles = [...this.liveHandles.values()];
    await Promise.all(handles.map((h) => h.killTree(graceMs)));
  }

  /**
   * Boot-time crash recovery: scans SQLite for previously `running` process groups,
   * verifies process identity before signalling `-pgid` (avoids killing unrelated host
   * processes on PID reuse), reaps orphaned trees, and transitions tasks to `paused_recoverable`.
   */
  public async reconcileOrphansOnBoot(): Promise<CrashReconciliationReport> {
    const running = this.store.listRunningProcesses();
    const reapedPids: number[] = [];
    const pausedSet = new Set<string>();

    for (const rec of running) {
      const pidAlive = isProcessAlive(rec.pid);
      const pgidAlive = isProcessGroupAlive(rec.pgid);
      if (pidAlive || pgidAlive) {
        const probePid = pidAlive ? rec.pid : rec.pgid;
        if (doesProcessBelongToFactory(probePid, rec)) {
          await killProcessGroup(rec.pgid, 1000);
          reapedPids.push(rec.pid);
        }
      }
      this.store.markProcessStatus(rec.pid, 'reaped');

      const task = this.store.getTask(rec.taskId);
      if (task && task.status === 'running') {
        this.store.updateTaskStatus(rec.taskId, 'paused_recoverable');
        pausedSet.add(rec.taskId);
      }
    }

    return {
      reapedPids,
      pausedTaskIds: [...pausedSet],
    };
  }

  public static defaultIsolatedConfigDir(taskId: string, attemptId: string): string {
    return path.join(os.tmpdir(), 'software-factory-runtime', taskId, attemptId);
  }
}
