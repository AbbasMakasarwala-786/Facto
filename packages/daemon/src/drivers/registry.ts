import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentBenchEntry, DriverKind } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import type { ProcessSupervisor } from '../process/supervisor.ts';
import { AcpNativeDriver } from './acp-native.ts';
import { AgyNativeDriver } from './agy-native.ts';
import { ClaudeNativeDriver } from './claude-native.ts';
import { CodexNativeDriver } from './codex-native.ts';
import type { AgentDriver } from './types.ts';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 30 * 60_000; // 30 minutes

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
  if (bin.includes('/')) return bin;
  try {
    const out = execFileSync('which', [bin], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function probeVersionSync(binPath: string, args: string[]): string | null {
  try {
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
}

async function probeVersionAsync(binPath: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binPath, args, {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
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
      try {
        const { stdout } = await execFileAsync(agy.resolvedPath, ['models'], {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        models.push(...parseAgyModelsOutput(stdout));
      } catch {
        // Leave empty so a subsequent refresh can retry rather than caching []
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
        timeout: 30_000,
      });
      models.push(...parseAgyModelsOutput(out));
    } catch {
      // Do not cache empty array when agy timed out
    }
  }
  appendStaticModelsForOtherClis(clis, models);

  if (models.length > 0 || !agy) {
    cachedModels = { at: Date.now(), items: models };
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
