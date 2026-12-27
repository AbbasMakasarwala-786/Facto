import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentBenchEntry, DriverKind } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import type { ProcessSupervisor } from '../process/supervisor.ts';
import { AcpNativeDriver } from './acp-native.ts';
import { AgyNativeDriver } from './agy-native.ts';
import { ClaudeNativeDriver } from './claude-native.ts';
import { CodexNativeDriver } from './codex-native.ts';
import type { AgentDriver } from './types.ts';

const CACHE_TTL_MS = 30 * 60_000; // 30 minutes
const FAILED_CACHE_TTL_MS = 60_000; // Retry failed/timed-out probes after 1 minute
const VERSION_PROBE_SYNC_TIMEOUT_MS = 3_000;
const VERSION_PROBE_ASYNC_TIMEOUT_MS = 4_000;
const MODELS_PROBE_TIMEOUT_MS = 5_000;

export interface AvailableModel {
  id: string;
  label: string;
  cliId: string;
  driver: DriverKind;
}

export interface DetectedCli {
  id: string;
  name: string;
  binary: string;
  driver: DriverKind | 'runtime';
  protocol: string;
  found: boolean;
  resolvedPath: string | null;
  version: string | null;
}

interface CliProbeSpec {
  id: string;
  name: string;
  binary: string;
  driver: DriverKind | 'runtime';
  protocol: string;
  versionArgs: string[];
}

const CLI_PROBES: CliProbeSpec[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    binary: 'claude',
    driver: 'claude-native',
    protocol: 'stream-json + control_request',
    versionArgs: ['--version'],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    binary: 'codex',
    driver: 'codex-native',
    protocol: 'codex app-server (JSON-RPC stdio)',
    versionArgs: ['--version'],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    binary: 'opencode',
    driver: 'acp-native',
    protocol: 'ACP (opencode acp)',
    versionArgs: ['--version'],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    binary: 'gemini',
    driver: 'acp-native',
    protocol: 'ACP (gemini --acp)',
    versionArgs: ['--version'],
  },
  {
    id: 'agy',
    name: 'Antigravity (agy)',
    binary: 'agy',
    driver: 'agy-native',
    protocol: 'stream-json + ACP (agy)',
    versionArgs: ['--version'],
  },
  {
    id: 'git',
    name: 'Git',
    binary: 'git',
    driver: 'runtime',
    protocol: 'git worktree',
    versionArgs: ['--version'],
  },
  {
    id: 'node',
    name: 'Node.js',
    binary: process.execPath,
    driver: 'runtime',
    protocol: 'ESM + native TS + node:sqlite',
    versionArgs: ['--version'],
  },
];

function resolveBinary(bin: string): string | null {
  if (bin.includes('/')) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  const envPath = process.env.PATH ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // continue scanning PATH
    }
  }
  return null;
}

function runBoundedExecFile(
  binPath: string,
  args: string[],
  timeoutMs: number,
  maxBuffer = 1024 * 1024,
): Promise<{ stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child = spawn(binPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const pid = child.pid;

    const killGroup = () => {
      if (pid && pid > 1) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const finish = (result: { stdout: string; stderr: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killGroup();
      finish(null);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= maxBuffer) {
        stdoutChunks.push(chunk);
      } else {
        killGroup();
        finish(null);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes <= maxBuffer) stderrChunks.push(chunk);
    });
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    child.once('error', () => {
      killGroup();
      finish(null);
    });

    child.once('close', (code) => {
      if (code !== 0) {
        finish(null);
      } else {
        finish({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      }
    });
  });
}

function probeVersionSync(binPath: string, args: string[]): string | null {
  try {
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: VERSION_PROBE_SYNC_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
}

async function probeVersionAsync(binPath: string, args: string[]): Promise<string | null> {
  const res = await runBoundedExecFile(binPath, args, VERSION_PROBE_ASYNC_TIMEOUT_MS);
  if (!res) return null;
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim();
  return firstLine || null;
}

function parseAgyModelsOutput(out: string): AvailableModel[] {
  const models: AvailableModel[] = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.replace(/^[^\S\t]*\r+/, '').trim();
    if (!line || line.startsWith('Fetching ')) continue;
    // Live `agy models` outputs TAB-separated `<model-id>\t<Display Label>`
    const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
    if (m && m[1] && m[2]) {
      models.push({ id: m[1].trim(), label: m[2].trim(), cliId: 'agy', driver: 'agy-native' });
    }
  }
  return models;
}

function appendStaticModelsForOtherClis(clis: DetectedCli[], models: AvailableModel[]): void {
  if (clis.some((c) => c.id === 'claude' && c.found)) {
    models.push(
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', cliId: 'claude', driver: 'claude-native' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', cliId: 'claude', driver: 'claude-native' },
    );
  }
  if (clis.some((c) => c.id === 'codex' && c.found)) {
    models.push({ id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', cliId: 'codex', driver: 'codex-native' });
  }
  if (clis.some((c) => c.id === 'gemini' && c.found)) {
    models.push({ id: 'gemini-2.5-pro', label: 'Gemini CLI (ACP)', cliId: 'gemini', driver: 'acp-native' });
  }
  if (clis.some((c) => c.id === 'opencode' && c.found)) {
    models.push({ id: 'opencode-default', label: 'OpenCode (ACP)', cliId: 'opencode', driver: 'acp-native' });
  }
}

let cachedClis: { at: number; hasVersions: boolean; items: DetectedCli[] } | null = null;
let cachedModels: { at: number; items: AvailableModel[] } | null = null;
let inFlightWarm: Promise<{ clis: DetectedCli[]; models: AvailableModel[] }> | null = null;

export function detectInstalledClis(opts?: { fast?: boolean; forceRefresh?: boolean }): DetectedCli[] {
  const fast = opts?.fast ?? false;
  const forceRefresh = opts?.forceRefresh ?? false;

  if (
    !forceRefresh &&
    cachedClis &&
    Date.now() - cachedClis.at < CACHE_TTL_MS &&
    (fast || cachedClis.hasVersions)
  ) {
    return cachedClis.items;
  }

  const items = CLI_PROBES.map((spec) => {
    const resolvedPath = resolveBinary(spec.binary);
    if (!resolvedPath) {
      return {
        id: spec.id,
        name: spec.name,
        binary: spec.binary,
        driver: spec.driver,
        protocol: spec.protocol,
        found: false,
        resolvedPath: null,
        version: null,
      };
    }
    return {
      id: spec.id,
      name: spec.name,
      binary: spec.binary,
      driver: spec.driver,
      protocol: spec.protocol,
      found: true,
      resolvedPath,
      version: fast ? null : probeVersionSync(resolvedPath, spec.versionArgs),
    };
  });

  cachedClis = { at: Date.now(), hasVersions: !fast, items };
  return items;
}

/**
 * Non-blocking async warmup that probes live CLI versions (`agy --version`, etc.)
 * and live model catalogs (`agy models`) without ever stalling the HTTP event loop.
 */
export async function warmCliAndModelCacheAsync(
  forceRefresh = false,
): Promise<{ clis: DetectedCli[]; models: AvailableModel[] }> {
  if (
    !forceRefresh &&
    cachedClis?.hasVersions &&
    Date.now() - cachedClis.at < CACHE_TTL_MS &&
    cachedModels &&
    cachedModels.items.length > 0 &&
    Date.now() - cachedModels.at < CACHE_TTL_MS
  ) {
    return { clis: cachedClis.items, models: cachedModels.items };
  }

  if (inFlightWarm && !forceRefresh) {
    return inFlightWarm;
  }

  const task = (async () => {
    const baseClis = detectInstalledClis({ fast: true, forceRefresh: true });
    const clis = await Promise.all(
      baseClis.map(async (c) => {
        if (!c.found || !c.resolvedPath) return c;
        const spec = CLI_PROBES.find((s) => s.id === c.id);
        const version = spec ? await probeVersionAsync(c.resolvedPath, spec.versionArgs) : null;
        return { ...c, version };
      }),
    );
    cachedClis = { at: Date.now(), hasVersions: true, items: clis };

    const models: AvailableModel[] = [];
    const agy = clis.find((c) => c.id === 'agy' && c.found && c.resolvedPath);
    if (agy?.resolvedPath) {
      const res = await runBoundedExecFile(agy.resolvedPath, ['models'], MODELS_PROBE_TIMEOUT_MS, 2 * 1024 * 1024);
      if (res) {
        models.push(...parseAgyModelsOutput(res.stdout));
      }
    }
    appendStaticModelsForOtherClis(clis, models);

    if (models.length > 0 || !agy) {
      cachedModels = { at: Date.now(), items: models };
    }
    return { clis, models };
  })();

  inFlightWarm = task;
  try {
    return await task;
  } finally {
    if (inFlightWarm === task) inFlightWarm = null;
  }
}

/**
 * Discovers real available models from installed CLIs (e.g., live `agy models`).
 * When `fast: true` is passed (HTTP bootstrap), returns cached models immediately
 * without blocking the event loop; call `warmCliAndModelCacheAsync()` to populate.
 */
export function listAvailableModels(opts?: boolean | { fast?: boolean; forceRefresh?: boolean }): AvailableModel[] {
  const forceRefresh = typeof opts === 'boolean' ? opts : (opts?.forceRefresh ?? false);
  const fast = typeof opts === 'boolean' ? false : (opts?.fast ?? false);

  if (!forceRefresh && cachedModels && cachedModels.items.length > 0 && Date.now() - cachedModels.at < CACHE_TTL_MS) {
    return cachedModels.items;
  }
  if (fast) {
    return cachedModels?.items ?? [];
  }

  const clis = detectInstalledClis({ fast: true });
  const models: AvailableModel[] = [];

  const agy = clis.find((c) => c.id === 'agy' && c.found && c.resolvedPath);
  if (agy?.resolvedPath) {
    try {
      const out = execFileSync(agy.resolvedPath, ['models'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: MODELS_PROBE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      models.push(...parseAgyModelsOutput(out));
    } catch {
      // Do not cache empty array when agy timed out
    }
  }
  appendStaticModelsForOtherClis(clis, models);

  if (models.length > 0 || !agy) {
    cachedModels = { at: Date.now(), items: models };
  } else {
    // Cache fallback briefly so repeated calls don't stall on a slow CLI binary
    cachedModels = { at: Date.now() - (CACHE_TTL_MS - FAILED_CACHE_TTL_MS), items: models };
  }
  return models;
}

export function buildDefaultBenchFromInstalledClis(): AgentBenchEntry[] {
  const clis = detectInstalledClis({ fast: true }).filter((c) => c.driver !== 'runtime' && c.found && c.resolvedPath);
  const models = listAvailableModels({ fast: true });
  const bench: AgentBenchEntry[] = [];

  for (const cli of clis) {
    if (cli.id === 'agy') {
      const preferred =
        models.find((m) => m.id === 'gemini-4-neon-high')?.id ??
        models.find((m) => m.cliId === 'agy')?.id ??
        'gemini-3.8-flash-medium';
      bench.push({
        id: 'agy',
        driver: 'agy-native',
        binary: cli.resolvedPath!,
        args: [],
        model: preferred,
        failoverOn: ['hard_429', 'stuck_loop', 'crash'],
      });
    } else if (cli.id === 'claude') {
      bench.push({
        id: 'claude',
        driver: 'claude-native',
        binary: cli.resolvedPath!,
        args: [],
        model: 'claude-sonnet-4-6',
        failoverOn: ['hard_429', 'stuck_loop', 'crash'],
      });
    } else if (cli.id === 'codex') {
      bench.push({
        id: 'codex',
        driver: 'codex-native',
        binary: cli.resolvedPath!,
        args: [],
        model: 'gpt-5.2-codex',
        failoverOn: ['hard_429', 'stuck_loop', 'crash'],
      });
    } else {
      bench.push({
        id: cli.id,
        driver: 'acp-native',
        binary: cli.resolvedPath!,
        args: cli.id === 'gemini' ? ['--acp'] : ['acp'],
        failoverOn: ['hard_429', 'stuck_loop', 'crash'],
      });
    }
  }

  return bench;
}

export function createDriverForBenchEntry(
  entry: AgentBenchEntry,
  supervisor: ProcessSupervisor,
  store: FactoryStore,
): AgentDriver {
  switch (entry.driver) {
    case 'agy-native':
      return new AgyNativeDriver(supervisor, store);
    case 'claude-native':
      return new ClaudeNativeDriver(supervisor, store);
    case 'acp-native':
      return new AcpNativeDriver(supervisor, store);
    case 'codex-native':
      return new CodexNativeDriver(supervisor, store);
    case 'pty-fallback':
      throw new Error(
        `Driver "${entry.driver}" requires optional node-pty package (deferred to Phase 4 escape hatch).`,
      );
  }
}
