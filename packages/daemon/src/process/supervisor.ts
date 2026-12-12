import { spawn, type ChildProcess } from 'node:child_process';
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
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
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
 * - Injects non-interactive safety flags so nested git/ssh never deadlock on hidden TTY prompts
 * - Isolates CODEX_HOME & XDG_CONFIG_HOME when requested to prevent multi-session state collisions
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
  env.SSH_BATCH_MODE = 'yes';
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
    const env = buildSanitizedEnv(
      {
        ...pickDriverAuthEnv(opts.driver),
        FACTORY_TASK_ID: opts.taskId,
        FACTORY_ATTEMPT_ID: opts.attemptId,
        ...(opts.extraEnv ?? {}),
      },
      opts.isolatedConfigDir,
    );

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env,
      detached: true, // Creates new OS process group (pgid === pid) on POSIX
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pid = child.pid;
    if (!pid) {
      throw new Error(`Failed to spawn driver binary "${opts.command}"`);
    }
    const pgid = pid;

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

    let killed = false;
    const killTree = async (graceMs = 1500): Promise<void> => {
      if (killed) return;
      killed = true;
      await killProcessGroup(pgid, graceMs);
      this.store.markProcessStatus(pid, 'reaped');
      this.liveHandles.delete(pid);
    };

    child.once('exit', () => {
      if (!killed) {
        try {
          this.store.markProcessStatus(pid, 'exited');
        } catch {
          // Store may already be closed during shutdown/crash recovery
        }
      }
      this.liveHandles.delete(pid);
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
   * reaps any orphaned process trees left after a SIGKILL/OOM, and transitions their
   * tasks to `paused_recoverable` for clean resume.
   */
  public async reconcileOrphansOnBoot(): Promise<CrashReconciliationReport> {
    const running = this.store.listRunningProcesses();
    const reapedPids: number[] = [];
    const pausedSet = new Set<string>();

    for (const rec of running) {
      if (isProcessGroupAlive(rec.pgid) || isProcessAlive(rec.pid)) {
        await killProcessGroup(rec.pgid, 1000);
        reapedPids.push(rec.pid);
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
