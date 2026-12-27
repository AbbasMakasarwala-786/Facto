import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type {
  CliQuotaSnapshotRecord,
  CliQuotaWindowRecord,
  CliUsageRollupRecord,
  FactoryStore,
} from '../db/store.ts';
import { detectInstalledClis, type DetectedCli } from '../drivers/registry.ts';
import { makeId } from '../drivers/types.ts';
import { buildSanitizedEnv, pickDriverAuthEnv } from '../process/supervisor.ts';

function runBoundedAgyUsage(
  binPath: string,
  env: Record<string, string>,
  timeoutMs = 5_000,
): Promise<{ stdout: string; stderr: string; timedOut: boolean; error: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maxBytes = 1024 * 1024;

    const child = spawn(binPath, ['usage', '--json'], {
      env,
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

    const finish = (res: { stdout: string; stderr: string; timedOut: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      killGroup();
      finish({ stdout: '', stderr: '', timedOut: true, error: 'agy usage probe timed out' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= maxBytes) stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes <= maxBytes) stderrChunks.push(chunk);
    });
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    child.once('error', (err) => {
      killGroup();
      finish({ stdout: '', stderr: '', timedOut: false, error: err.message });
    });
    child.once('close', (code) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut: false,
        error: code === 0 ? null : `agy usage exited with code ${code ?? 'null'}`,
      });
    });
  });
}

export interface CliUsageEntry {
  id: string;
  name: string;
  protocol: string;
  found: boolean;
  version: string | null;
  authMode: 'subscription' | 'api_key' | 'unknown';
  status: 'ready' | 'low' | 'exhausted' | 'unavailable';
  windows: CliQuotaWindowRecord[];
  nextResetAt: string | null;
  note: string;
  lastError: string | null;
  updatedAt: string | null;
  ledger: CliUsageRollupRecord;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

export function normalizeResetTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Unix epoch seconds (< 1e12) vs milliseconds
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const str = String(raw).trim();
  if (/^\d{10,13}$/.test(str)) {
    const num = Number(str);
    const ms = num < 1e12 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * Extracts exact reset timestamp or retry-after duration from provider 429 / quota error messages.
 * Supports ISO timestamps, `retry-after: 1800`, `resets in 2h 15m`, `in 45 minutes`, `in 90s`.
 */
export function parseResetTimeFromText(
  text: string,
  nowMs = Date.now(),
): { resetsAt: string | null; retryAfterSec: number | null } {
  const s = String(text || '');
  if (!s.trim()) return { resetsAt: null, retryAfterSec: null };

  // 1. Explicit ISO-8601 timestamp
  const isoMatch = s.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/);
  if (isoMatch?.[1]) {
    const ms = Date.parse(isoMatch[1]);
    if (!Number.isNaN(ms)) {
      const deltaSec = Math.max(0, Math.ceil((ms - nowMs) / 1000));
      return { resetsAt: new Date(ms).toISOString(), retryAfterSec: deltaSec };
    }
  }

  // 2. `retry-after: 120` / `retry-after: 300ms` / `retry_after=300` / `retryAfter: 60`
  const retryHeader = s.match(/retry[-_\s]?after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?\b/i);
  if (retryHeader?.[1]) {
    const val = Number(retryHeader[1]);
    const unit = (retryHeader[2] ?? 's').toLowerCase();
    const mult =
      unit.startsWith('ms') || unit.startsWith('msec') || unit.startsWith('milli')
        ? 0.001
        : unit.startsWith('h')
          ? 3600
          : unit.startsWith('m')
            ? 60
            : 1;
    const sec = Math.max(1, Math.ceil(val * mult));
    return { resetsAt: new Date(nowMs + sec * 1000).toISOString(), retryAfterSec: sec };
  }

  // 3. Human compound durations: `resets in 2h 15m`, `try again in 1 hour 30 minutes`, `wait 45s`
  const durCtx = s.match(/(?:reset|refresh|try again|retry|available|wait)[^.\n]{0,40}?\bin\s+((?:\d+\s*(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\s*,?\s*)+)/i);
  const targetStr = durCtx?.[1] ?? '';
  if (targetStr) {
    let totalSec = 0;
    const re = /(\d+)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(targetStr)) !== null) {
      const v = Number(m[1]);
      const u = m[2]!.toLowerCase();
      if (u.startsWith('d')) totalSec += v * 86400;
      else if (u.startsWith('h')) totalSec += v * 3600;
      else if (u.startsWith('m')) totalSec += v * 60;
      else totalSec += v;
    }
    if (totalSec > 0) {
      return { resetsAt: new Date(nowMs + totalSec * 1000).toISOString(), retryAfterSec: totalSec };
    }
  }

  return { resetsAt: null, retryAfterSec: null };
}

function computeStatusFromWindows(windows: CliQuotaWindowRecord[]): 'ready' | 'low' | 'exhausted' {
  if (windows.length === 0) return 'ready';
  const maxUsed = Math.max(...windows.map((w) => w.usedPercent));
  if (maxUsed >= 99.5) return 'exhausted';
  if (maxUsed >= 80) return 'low';
  return 'ready';
}

/**
 * Parses Claude Code `rate_limits` (`five_hour` & `seven_day` windows from stream-json / statusLine).
 */
export function parseClaudeRateLimits(raw: Record<string, unknown>): CliQuotaWindowRecord[] {
  const rl = (raw.rate_limits && typeof raw.rate_limits === 'object' ? raw.rate_limits : raw) as Record<
    string,
    unknown
  >;
  const windows: CliQuotaWindowRecord[] = [];
  const defs: Array<{ key: string; id: string; label: string; mins: number }> = [
    { key: 'five_hour', id: 'five_hour', label: '5-Hour Session', mins: 300 },
    { key: 'seven_day', id: 'seven_day', label: '7-Day Weekly', mins: 10080 },
    { key: 'primary', id: 'primary', label: 'Primary Window', mins: 300 },
    { key: 'secondary', id: 'secondary', label: 'Secondary Window', mins: 10080 },
  ];

  for (const def of defs) {
    const w = rl[def.key];
    if (!w || typeof w !== 'object') continue;
    const obj = w as Record<string, unknown>;
    const rawUsed = obj.used_percentage ?? obj.usedPercent ?? obj.utilization;
    if (rawUsed === undefined) continue;
    let used = Number(rawUsed);
    if (used <= 1 && rawUsed !== 0 && obj.utilization !== undefined) used *= 100;
    used = clampPct(used);
    windows.push({
      id: def.id,
      label: def.label,
      usedPercent: used,
      remainingPercent: clampPct(100 - used),
      windowMins: def.mins,
      resetsAt: normalizeResetTimestamp(obj.resets_at ?? obj.resetsAt ?? obj.reset_at),
    });
  }
  return windows;
}

/**
 * Parses Codex `account/rateLimits/read` or `account/rateLimits/updated` payloads.
 */
export function parseCodexRateLimits(raw: Record<string, unknown>): CliQuotaWindowRecord[] {
  const root = (raw.rateLimits && typeof raw.rateLimits === 'object' ? raw.rateLimits : raw) as Record<string, unknown>;
  const windows: CliQuotaWindowRecord[] = [];

  for (const [key, fallbackLabel, fallbackMins] of [
    ['primary', '5-Hour Session', 300],
    ['secondary', '7-Day Weekly', 10080],
  ] as const) {
    const w = root[key];
    if (!w || typeof w !== 'object') continue;
    const obj = w as Record<string, unknown>;
    if (obj.usedPercent === undefined && obj.used_percent === undefined) continue;
    const used = clampPct(Number(obj.usedPercent ?? obj.used_percent ?? 0));
    const mins = Number(obj.windowDurationMins ?? obj.window_duration_mins ?? fallbackMins);
    const label = mins >= 10000 ? '7-Day Weekly' : mins >= 1400 ? `${Math.round(mins / 1440)}d Window` : mins >= 60 ? `${Math.round(mins / 60)}h Session` : fallbackLabel;
    windows.push({
      id: key,
      label,
      usedPercent: used,
      remainingPercent: clampPct(100 - used),
      windowMins: mins,
      resetsAt: normalizeResetTimestamp(obj.resetsAt ?? obj.resets_at),
    });
  }

  // Fallback flat `{ usedPercent, resetsAt }` notification format
  if (windows.length === 0 && (root.usedPercent !== undefined || root.used_percent !== undefined)) {
    const used = clampPct(Number(root.usedPercent ?? root.used_percent ?? 0));
    windows.push({
      id: 'primary',
      label: 'Session Quota',
      usedPercent: used,
      remainingPercent: clampPct(100 - used),
      windowMins: 300,
      resetsAt: normalizeResetTimestamp(root.resetsAt ?? root.resets_at),
    });
  }

  return windows;
}

/**
 * Parses real `agy usage --json` output (both OAuth subscription JSON buckets AND Gemini API-key notice).
 */
export function parseAgyUsageOutput(
  stdout: string,
  stderr: string,
): Omit<CliQuotaSnapshotRecord, 'cliId' | 'updatedAt'> {
  const combined = `${stdout}\n${stderr}`.trim();
  if (/not available with a Gemini API key/i.test(combined)) {
    return {
      authMode: 'api_key',
      status: 'ready',
      windows: [],
      note: 'Authenticated via GEMINI_API_KEY (usage metered via local Factory token ledger & AI Studio)',
      lastError: null,
    };
  }

  const trimmed = stdout.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const windows: CliQuotaWindowRecord[] = [];
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>).buckets)
          ? ((parsed as Record<string, unknown>).buckets as unknown[])
          : Array.isArray((parsed as Record<string, unknown>).windows)
            ? ((parsed as Record<string, unknown>).windows as unknown[])
            : Array.isArray((parsed as Record<string, unknown>).models)
              ? ((parsed as Record<string, unknown>).models as unknown[])
              : Array.isArray((parsed as Record<string, unknown>).quotas)
                ? ((parsed as Record<string, unknown>).quotas as unknown[])
                : null;

      if (arr) {
        for (let i = 0; i < arr.length; i++) {
          const item = (arr[i] ?? {}) as Record<string, unknown>;
          const label = String(item.label ?? item.name ?? item.model ?? item.bucket ?? `Quota ${i + 1}`);
          let remaining: number | null = null;
          let used: number | null = null;
          if (item.remainingPercent !== undefined || item.remaining_percent !== undefined || item.remainingFraction !== undefined) {
            const raw = Number(item.remainingPercent ?? item.remaining_percent ?? item.remainingFraction);
            remaining = raw <= 1 && item.remainingFraction !== undefined ? clampPct(raw * 100) : clampPct(raw);
            used = clampPct(100 - remaining);
          } else if (item.usedPercent !== undefined || item.used_percent !== undefined) {
            used = clampPct(Number(item.usedPercent ?? item.used_percent));
            remaining = clampPct(100 - used);
          }
          if (used !== null && remaining !== null) {
            windows.push({
              id: String(item.id ?? `agy-${i}`),
              label,
              usedPercent: used,
              remainingPercent: remaining,
              resetsAt: normalizeResetTimestamp(
                item.resetsAt ?? item.resetAt ?? item.resets_at ?? item.resetTime ?? item.reset_time,
              ),
            });
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        windows.push(...parseClaudeRateLimits(parsed as Record<string, unknown>));
        if (windows.length === 0) {
          windows.push(...parseCodexRateLimits(parsed as Record<string, unknown>));
        }
      }

      if (windows.length > 0) {
        return {
          authMode: 'subscription',
          status: computeStatusFromWindows(windows),
          windows,
          note: `Live account quota from agy usage (${windows.length} window${windows.length === 1 ? '' : 's'})`,
          lastError: null,
        };
      }
    } catch {
      // Fall through to text parsing
    }
  }

  // Fallback text parser if agy returns plain text percentage + reset time
  const pctMatch = combined.match(/(\d+(?:\.\d+)?)\s*%\s*(remaining|left|used)/i);
  if (pctMatch?.[1]) {
    const val = Number(pctMatch[1]);
    const isRem = /remaining|left/i.test(pctMatch[2] ?? '');
    const used = clampPct(isRem ? 100 - val : val);
    const resetInfo = parseResetTimeFromText(combined);
    const w: CliQuotaWindowRecord = {
      id: 'agy-account',
      label: 'Account Quota',
      usedPercent: used,
      remainingPercent: clampPct(100 - used),
      resetsAt: resetInfo.resetsAt,
    };
    return {
      authMode: 'subscription',
      status: computeStatusFromWindows([w]),
      windows: [w],
      note: 'Live account quota parsed from agy usage',
      lastError: null,
    };
  }

  return {
    authMode: 'unknown',
    status: 'ready',
    windows: [],
    note: combined ? combined.slice(0, 200) : 'agy installed — tracking live Factory usage ledger',
    lastError: null,
  };
}

/**
 * Probes Codex CLI's live `account/rateLimits/read` JSON-RPC endpoint in a short-lived stdio child.
 */
async function probeCodexRateLimits(binaryPath: string): Promise<Omit<CliQuotaSnapshotRecord, 'cliId' | 'updatedAt'>> {
  return new Promise((resolve) => {
    const env = buildSanitizedEnv(pickDriverAuthEnv('codex-native'));
    const child = spawn(binaryPath, ['app-server'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const pid = child.pid;
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', () => {});

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killGroup = (sig: NodeJS.Signals) => {
      if (pid && pid > 1) {
        try {
          process.kill(-pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        }
      } else {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const finish = (res: Omit<CliQuotaSnapshotRecord, 'cliId' | 'updatedAt'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }, 500);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      child.unref();
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        authMode: 'unknown',
        status: 'ready',
        windows: [],
        note: 'Codex app-server probe timed out — live rate limits will populate on next turn',
        lastError: 'Codex app-server probe timed out',
      });
    }, 5_000);
    if (typeof timer.unref === 'function') timer.unref();

    rl.on('line', (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line.trim()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id === 1 && !msg.error) {
        try {
          child.stdin.write(`${JSON.stringify({ id: 2, method: 'account/rateLimits/read', params: {} })}\n`);
        } catch {
          finish({
            authMode: 'unknown',
            status: 'ready',
            windows: [],
            note: 'Codex stdio probe closed early',
            lastError: 'Codex stdin closed early',
          });
        }
      } else if (msg.id === 2) {
        if (msg.error) {
          finish({
            authMode: 'api_key',
            status: 'ready',
            windows: [],
            note: 'Codex API-key or unauthenticated quota view — tracking local Factory token ledger',
            lastError: String((msg.error as Record<string, unknown>).message ?? ''),
          });
        } else {
          const result = (msg.result ?? {}) as Record<string, unknown>;
          const windows = parseCodexRateLimits(result);
          finish({
            authMode: windows.length > 0 ? 'subscription' : 'api_key',
            status: computeStatusFromWindows(windows),
            windows,
            note:
              windows.length > 0
                ? `Live Codex account rate limits (${windows.length} windows)`
                : 'Codex ready — tracking live Factory token ledger',
            lastError: null,
          });
        }
      }
    });

    child.once('error', (err) => {
      finish({
        authMode: 'unknown',
        status: 'unavailable',
        windows: [],
        note: 'Failed to launch Codex app-server probe',
        lastError: err.message,
      });
    });

    try {
      child.stdin.write(
        `${JSON.stringify({
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'software-factory-usage', version: '0.1.0' } },
        })}\n`,
      );
    } catch {
      finish({
        authMode: 'unknown',
        status: 'ready',
        windows: [],
        note: 'Codex stdio probe closed early',
        lastError: 'Codex stdio probe closed early',
      });
    }
  });
}

export interface CliUsageMonitorHooks {
  broadcast?: (event: string, data: unknown) => void;
}

/**
 * Live CLI Usage & Credit Monitor across `agy`, `claude`, `codex`, `opencode`, `gemini`.
 * Combines real native account quota probes (`agy usage --json`, Codex `account/rateLimits/read`,
 * Claude `rate_limit_event`) with persistent SQLite rolling token/cache/turn usage ledgers.
 */
export class CliUsageMonitor {
  private readonly store: FactoryStore;
  private readonly hooks: CliUsageMonitorHooks;
  private refreshPromise: Promise<CliUsageEntry[]> | null = null;

  constructor(store: FactoryStore, hooks: CliUsageMonitorHooks = {}) {
    this.store = store;
    this.hooks = hooks;
    // Backfill historical task_events telemetry once on boot so existing tasks reflect real usage immediately
    this.store.backfillCliUsageFromTaskEvents();
  }

  public normalizeCliId(agentOrDriver: string): string {
    const lower = String(agentOrDriver || '').toLowerCase();
    if (lower.includes('agy') || lower.includes('antigravity')) return 'agy';
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('codex')) return 'codex';
    if (lower.includes('opencode')) return 'opencode';
    if (lower.includes('gemini')) return 'gemini';
    return lower || 'agy';
  }

  public recordUsageTelemetry(input: {
    cliId: string;
    model?: string;
    taskId?: string;
    stageId?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    costUsd?: number;
  }): void {
    const normalized = this.normalizeCliId(input.cliId);
    this.store.recordCliUsage({
      id: makeId('use'),
      cliId: normalized,
      model: input.model ?? null,
      taskId: input.taskId ?? null,
      stageId: input.stageId ?? null,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens ?? 0,
      costUsd: input.costUsd ?? 0,
    });
  }

  /**
   * Records live provider rate-limit / credit frames emitted directly from Claude, Codex, or agy drivers.
   */
  public recordWireRateLimitSignal(
    rawCliId: string,
    signal: {
      severity: 'transient' | 'hard_quota' | 'warning';
      usedPercent?: number;
      resetsAt?: string;
      retryAfterSec?: number;
      rawMessage?: string;
      windows?: CliQuotaWindowRecord[];
    },
  ): CliQuotaSnapshotRecord {
    const cliId = this.normalizeCliId(rawCliId);
    const existing = this.store.getCliQuotaSnapshot(cliId);
    const nowIso = new Date().toISOString();

    let windows: CliQuotaWindowRecord[] =
      Array.isArray(signal.windows) && signal.windows.length > 0 ? signal.windows : (existing?.windows ?? []);

    const parsedReset =
      signal.resetsAt ??
      (signal.retryAfterSec ? new Date(Date.now() + signal.retryAfterSec * 1000).toISOString() : null) ??
      (signal.rawMessage ? parseResetTimeFromText(signal.rawMessage).resetsAt : null);

    if (windows.length === 0 && (signal.usedPercent !== undefined || signal.severity === 'hard_quota')) {
      const used = signal.severity === 'hard_quota' ? 100 : clampPct(signal.usedPercent ?? 90);
      windows = [
        {
          id: 'session',
          label: 'Active Quota Window',
          usedPercent: used,
          remainingPercent: clampPct(100 - used),
          resetsAt: parsedReset,
        },
      ];
    } else if (parsedReset && signal.severity === 'hard_quota') {
      // Update primary window to 100% exhausted with exact reset timestamp
      windows = windows.map((w, idx) =>
        idx === 0
          ? { ...w, usedPercent: 100, remainingPercent: 0, resetsAt: parsedReset }
          : w,
      );
    }

    const status: CliQuotaSnapshotRecord['status'] =
      signal.severity === 'hard_quota' ? 'exhausted' : computeStatusFromWindows(windows);

    const snap: CliQuotaSnapshotRecord = {
      cliId,
      authMode: windows.length > 0 ? 'subscription' : (existing?.authMode ?? 'unknown'),
      status,
      windows,
      note:
        signal.severity === 'hard_quota'
          ? `Credits exhausted (${signal.rawMessage?.slice(0, 140) || '429 rate limit'})`
          : existing?.note || `Live ${cliId} usage telemetry captured`,
      lastError: signal.severity === 'hard_quota' ? (signal.rawMessage ?? 'Quota exhausted') : null,
      updatedAt: nowIso,
    };

    this.store.upsertCliQuotaSnapshot(snap);
    this.hooks.broadcast?.('usage.updated', { cliId, snapshot: snap });
    return snap;
  }

  public markCliExhausted(cliIdRaw: string, resetsAtIso: string, reason: string): CliQuotaSnapshotRecord {
    return this.recordWireRateLimitSignal(cliIdRaw, {
      severity: 'hard_quota',
      usedPercent: 100,
      resetsAt: resetsAtIso,
      rawMessage: reason,
    });
  }

  public markCliReady(cliIdRaw: string, note?: string): CliQuotaSnapshotRecord {
    const cliId = this.normalizeCliId(cliIdRaw);
    const existing = this.store.getCliQuotaSnapshot(cliId);
    const refreshedWindows = (existing?.windows ?? []).map((w) => {
      if (w.resetsAt && Date.parse(w.resetsAt) <= Date.now()) {
        return { ...w, usedPercent: 0, remainingPercent: 100, resetsAt: null };
      }
      return w;
    });
    const snap: CliQuotaSnapshotRecord = {
      cliId,
      authMode: existing?.authMode ?? 'unknown',
      status: 'ready',
      windows: refreshedWindows,
      note: note ?? existing?.note ?? `${cliId} credits refreshed and ready`,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertCliQuotaSnapshot(snap);
    this.hooks.broadcast?.('usage.updated', { cliId, snapshot: snap });
    return snap;
  }

  /**
   * Probes one installed CLI directly for live account usage / refresh window.
   */
  public async refreshCli(cliIdRaw: string): Promise<CliQuotaSnapshotRecord | null> {
    const cliId = this.normalizeCliId(cliIdRaw);
    const cli = detectInstalledClis({ fast: true }).find((c) => c.id === cliId && c.found && c.resolvedPath);
    if (!cli?.resolvedPath) return null;

    const nowIso = new Date().toISOString();

    if (cliId === 'agy') {
      const env = buildSanitizedEnv(pickDriverAuthEnv('agy-native'));
      const res = await runBoundedAgyUsage(cli.resolvedPath, env, 5_000);
      if (res.timedOut) {
        const existing = this.store.getCliQuotaSnapshot('agy');
        const snap: CliQuotaSnapshotRecord = {
          cliId: 'agy',
          authMode: existing?.authMode ?? 'unknown',
          status: existing?.status ?? 'ready',
          windows: existing?.windows ?? [],
          note: 'agy usage probe timed out — preserving last known quota state',
          lastError: res.error ?? 'agy usage probe timed out',
          updatedAt: nowIso,
        };
        this.store.upsertCliQuotaSnapshot(snap);
        this.hooks.broadcast?.('usage.updated', { cliId: 'agy', snapshot: snap });
        return snap;
      }
      const parsed = parseAgyUsageOutput(res.stdout, res.stderr || res.error || '');
      const snap: CliQuotaSnapshotRecord = { cliId: 'agy', ...parsed, updatedAt: nowIso };
      this.store.upsertCliQuotaSnapshot(snap);
      this.hooks.broadcast?.('usage.updated', { cliId: 'agy', snapshot: snap });
      return snap;
    }

    if (cliId === 'codex') {
      const parsed = await probeCodexRateLimits(cli.resolvedPath);
      const snap: CliQuotaSnapshotRecord = { cliId: 'codex', ...parsed, updatedAt: nowIso };
      this.store.upsertCliQuotaSnapshot(snap);
      this.hooks.broadcast?.('usage.updated', { cliId: 'codex', snapshot: snap });
      return snap;
    }

    if (cliId === 'claude') {
      // Claude Code streams live 5h/7d rate_limits during turns; preserve any active window and auto-clear expired ones
      const existing = this.store.getCliQuotaSnapshot('claude');
      const windows = (existing?.windows ?? []).map((w) => {
        if (w.resetsAt && Date.parse(w.resetsAt) <= Date.now()) {
          return { ...w, usedPercent: 0, remainingPercent: 100, resetsAt: null };
        }
        return w;
      });
      const snap: CliQuotaSnapshotRecord = {
        cliId: 'claude',
        authMode: windows.length > 0 ? 'subscription' : (existing?.authMode ?? 'unknown'),
        status: computeStatusFromWindows(windows),
        windows,
        note:
          windows.length > 0
            ? 'Live Claude Code 5h/7d limits captured from stream-json'
            : 'Claude Code installed — live 5h/7d limits populate automatically on first turn',
        lastError: null,
        updatedAt: nowIso,
      };
      this.store.upsertCliQuotaSnapshot(snap);
      this.hooks.broadcast?.('usage.updated', { cliId: 'claude', snapshot: snap });
      return snap;
    }

    // OpenCode / Gemini CLI
    const existing = this.store.getCliQuotaSnapshot(cliId);
    const snap: CliQuotaSnapshotRecord = {
      cliId,
      authMode: existing?.authMode ?? 'unknown',
      status: existing?.status === 'exhausted' ? 'exhausted' : 'ready',
      windows: existing?.windows ?? [],
      note: existing?.note || `${cli.name} ready — tracking live Factory usage ledger`,
      lastError: null,
      updatedAt: nowIso,
    };
    this.store.upsertCliQuotaSnapshot(snap);
    return snap;
  }

  public async refreshAllInstalledClis(): Promise<CliUsageEntry[]> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      const clis = detectInstalledClis({ fast: true }).filter((c) => c.driver !== 'runtime' && c.found);
      await Promise.all(clis.map((c) => this.refreshCli(c.id).catch(() => null)));
      return this.getUsageSummary();
    })();
    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  /**
   * Resolves the best known reset timestamp for a CLI (checking live snapshot windows first).
   */
  public resolveNextResetAt(cliIdRaw: string): string | null {
    const cliId = this.normalizeCliId(cliIdRaw);
    const snap = this.store.getCliQuotaSnapshot(cliId);
    if (!snap) return null;
    const futureResets = snap.windows
      .map((w) => w.resetsAt)
      .filter((r): r is string => Boolean(r) && Date.parse(r!) > Date.now())
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return futureResets[0] ?? null;
  }

  /**
   * Returns complete usage & credit status for every agent CLI (connected & available).
   */
  public getUsageSummary(detectedClis?: DetectedCli[]): CliUsageEntry[] {
    const clis = (detectedClis ?? detectInstalledClis({ fast: true })).filter((c) => c.driver !== 'runtime');
    const snapsById = new Map(this.store.listCliQuotaSnapshots().map((s) => [s.cliId, s]));
    const nowMs = Date.now();

    return clis.map((cli) => {
      const snap = snapsById.get(cli.id);
      const ledger = this.store.getCliUsageRollup(cli.id);
      const rawWindows = snap?.windows ?? [];

      // Reflect expired reset windows cleanly as refreshed (0% used)
      const windows = rawWindows.map((w) => {
        if (w.resetsAt && Date.parse(w.resetsAt) <= nowMs && w.usedPercent >= 99) {
          return { ...w, usedPercent: 0, remainingPercent: 100, resetsAt: null };
        }
        return w;
      });

      const futureResets = windows
        .map((w) => w.resetsAt)
        .filter((r): r is string => Boolean(r) && Date.parse(r!) > nowMs)
        .sort((a, b) => Date.parse(a) - Date.parse(b));

      let status: CliUsageEntry['status'] = !cli.found
        ? 'unavailable'
        : snap?.status === 'exhausted' && futureResets.length === 0 && rawWindows.some((w) => w.resetsAt)
          ? 'ready'
          : (snap?.status ?? 'ready');

      if (cli.found && windows.length > 0 && status !== 'exhausted') {
        status = computeStatusFromWindows(windows);
      }

      return {
        id: cli.id,
        name: cli.name,
        protocol: cli.protocol,
        found: cli.found,
        version: cli.version,
        authMode: snap?.authMode ?? 'unknown',
        status,
        windows,
        nextResetAt: futureResets[0] ?? null,
        note:
          snap?.note ||
          (cli.found ? 'Connected — click Refresh to probe account quota' : 'CLI binary not installed on PATH'),
        lastError: snap?.lastError ?? null,
        updatedAt: snap?.updatedAt ?? null,
        ledger,
      };
    });
  }
}
