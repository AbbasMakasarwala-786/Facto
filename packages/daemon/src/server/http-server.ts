import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  McpConnectorSpecSchema,
  MemoryCardSchema,
  SchemaValidationError,
  SkillSpecSchema,
  WorkflowConfigSchema,
  validateWorkflowGraph,
  type WorkflowConfig,
} from '../../../schemas/src/index.ts';
import { buildRepoMap } from '../context/repo-map.ts';
import { FactoryStore } from '../db/store.ts';
import {
  detectInstalledClis,
  listAvailableModels,
  warmCliAndModelCacheAsync,
} from '../drivers/registry.ts';
import { makeId } from '../drivers/types.ts';
import {
  IntegrationError,
  getGithubIssue,
  getGithubStatus,
  getJiraIssue,
  getJiraStatus,
  listGithubIssues,
  listGithubPrs,
  listJiraIssues,
  postJiraComment,
  pushBranchAndCreatePr,
  updateGithubConfig,
  updateJiraConfig,
} from '../integrations/index.ts';
import { reflectProjectMemory, meditateProjectMemory, ruminateProjectHistory, exportBrainVault } from '../pm/memory-loop.ts';
import { PmRouter } from '../pm/pm-router.ts';
import { ProcessSupervisor } from '../process/supervisor.ts';
import { SdlcEngine, createDefaultPipelineConfig, type BuiltinPipelinePreset } from '../sdlc/engine.ts';
import { RealPmAgentService, RealTaskExecutor, inspectGitRepoInfo } from '../sdlc/executor.ts';
import { CliUsageMonitor } from '../usage/quota-monitor.ts';
import { QuotaResumeScheduler } from '../usage/resume-scheduler.ts';

const MAX_BODY_BYTES = 1_048_576; // 1 MB
const MAX_SSE_CLIENTS = 64;
const SSE_HEARTBEAT_MS = 25_000;

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const STATIC_ASSET_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.json',
  '.map',
]);

const VALID_PRESETS = new Set<BuiltinPipelinePreset>(['solo', 'strict', 'production', 'zazen_factory']);
const VALID_TASK_ACTIONS = new Set([
  'abort',
  'steer',
  'resolve_escalation',
  'approve_advance',
  'bounce_build',
  'retry_stage',
  'swap_agent',
  'merge',
  'resume_quota_now',
  'cancel_auto_resume',
  'ask_pm',
]);

const ALLOWED_SETTINGS_KEYS = new Set([
  'theme',
  'pmModel',
  'dailyUsdCap',
  'defaultSandboxTier',
  'autoResumeOnQuotaRefresh',
  'defaultQuotaCooldownSec',
  'autoApproveBuildTools',
]);

class HttpError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

export interface DaemonServerOptions {
  repoRoot: string;
  dbPath?: string;
  webRoot?: string;
  host?: string;
  port?: number;
  authToken?: string;
}

export interface RunningDaemonServer {
  host: string;
  port: number;
  url: string;
  authToken: string | null;
  store: FactoryStore;
  usageMonitor: CliUsageMonitor;
  resumeScheduler: QuotaResumeScheduler;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function parseHostHeader(rawHost: string | undefined): { hostname: string; port: string | null } | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!parsed.hostname) return null;
    return { hostname: normalizeHostname(parsed.hostname), port: parsed.port || null };
  } catch {
    return null;
  }
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function extractRequestToken(req: IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)) {
    const tok = authHeader.replace(/^bearer\s+/i, '').trim();
    if (tok) return tok;
  }
  const xTok = req.headers['x-facto-token'];
  if (typeof xTok === 'string' && xTok.trim()) {
    return xTok.trim();
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  if (cookies.facto_token) return cookies.facto_token;
  const qTok = url.searchParams.get('token');
  if (qTok) return qTok;
  return null;
}

function validateHttpUrl(raw: string, fieldName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, `Invalid ${fieldName}: "${raw}" (must be a valid http:// or https:// URL).`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, `Invalid ${fieldName}: only http:// and https:// URLs are allowed.`);
  }
  return raw;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLen = req.headers['content-length'];
  if (typeof contentLen === 'string' && /^\d+$/.test(contentLen)) {
    if (Number(contentLen) > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large (max 1 MB)');
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large (max 1 MB)');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const data = Buffer.from(`${JSON.stringify(body)}\n`, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    ...(extraHeaders ?? {}),
  });
  res.end(data);
}

function ensureRealWorkspaceInitialized(
  store: FactoryStore,
  sdlc: SdlcEngine,
  repoRoot: string,
): void {
  if (store.listProjects().length === 0) {
    const abs = path.resolve(repoRoot);
    const name = path.basename(abs) || 'workspace';
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
    store.upsertProject({ id: slug, slug, name, repoPath: abs });
    sdlc.ensureDefaultPipeline(slug, 'zazen_factory');
  }

  if (!store.getGlobalSettings()) {
    const models = listAvailableModels({ fast: true });
    const fastPmModel =
      models.find((m) => m.id === 'gemini-3.8-flash-medium')?.id ??
      models.find((m) => m.id === 'gemini-3.8-flash-low')?.id ??
      models[0]?.id ??
      '';
    store.saveGlobalSettings({
      theme: 'dark', // Developer dark-first default
      pmModel: fastPmModel,
      dailyUsdCap: 25.0,
      defaultSandboxTier: 1,
      autoResumeOnQuotaRefresh: true,
      defaultQuotaCooldownSec: 900,
    });
  }
}

export async function startDaemonServer(opts: DaemonServerOptions): Promise<RunningDaemonServer> {
  const repoRoot = path.resolve(opts.repoRoot);
  const dbPath = opts.dbPath ?? path.join(repoRoot, '.factory', 'factory.db');
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 4310;
  const boundLoopback = isLoopbackHost(host);
  const activeAuthToken =
    typeof opts.authToken === 'string' && opts.authToken.trim().length > 0
      ? opts.authToken.trim()
      : !boundLoopback
        ? crypto.randomBytes(24).toString('base64url')
        : null;

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(opts.webRoot ?? path.resolve(__dirname, '../../../web'));

  const store = new FactoryStore(dbPath);
  store.ensureBuiltinCatalogs();
  const supervisor = new ProcessSupervisor(store);
  await supervisor.reconcileOrphansOnBoot();

  const sdlc = new SdlcEngine(store);
  const pmRouter = new PmRouter(store);

  ensureRealWorkspaceInitialized(store, sdlc, repoRoot);

  const sseClients = new Set<ServerResponse>();
  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const sseHeartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeatTimer.unref();

  const usageMonitor = new CliUsageMonitor(store, { broadcast });
  let executorRef: RealTaskExecutor | null = null;
  const resumeScheduler = new QuotaResumeScheduler(store, usageMonitor, {
    broadcast,
    onResumeTask: async (sched, handoffMarkdown) => {
      if (!executorRef) return;
      await executorRef.executeStage(sched.taskId, sched.stageId, {
        benchIndex: 0,
        handoffMarkdown,
      });
    },
  });

  const pmAgent = new RealPmAgentService(store, supervisor, { broadcast, usageMonitor, resumeScheduler });
  const executor = new RealTaskExecutor(store, supervisor, sdlc, { broadcast, usageMonitor, resumeScheduler });
  executorRef = executor;

  const fireAndForgetStage = (
    taskId: string,
    stageId: string,
    stageOpts?: Parameters<RealTaskExecutor['executeStage']>[2],
  ) => {
    void executor.executeStage(taskId, stageId, stageOpts).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Facto] Background executeStage failed for ${taskId}/${stageId}: ${msg}`);
      try {
        store.updateTaskStatus(taskId, 'waiting_human', stageId);
        broadcast('state.changed', { reason: 'stage.error', taskId, stageId, error: msg });
      } catch {
        // ignore if store closed
      }
    });
  };

  // Recover any tasks parked waiting for CLI quota refresh across daemon restarts!
  resumeScheduler.recoverOnBoot();

  // Warm real CLI versions, live `agy models`, and live CLI account usage asynchronously
  void warmCliAndModelCacheAsync()
    .then(({ models }) => {
      if (models.length > 0) {
        const cur = store.getGlobalSettings();
        if (cur && !cur.pmModel) {
          const preferred =
            models.find((m) => m.id === 'gemini-3.8-flash-medium')?.id ??
            models.find((m) => m.id === 'gemini-3.8-flash-low')?.id ??
            models[0]?.id ??
            '';
          if (preferred) {
            try {
              store.saveGlobalSettings({ ...cur, pmModel: preferred });
            } catch {
              // ignore if store closed during short-lived test
            }
          }
        }
        broadcast('state.changed', { reason: 'models.warmed', count: models.length });
      }
      return usageMonitor.refreshAllInstalledClis();
    })
    .then(() => {
      broadcast('usage.updated', { reason: 'startup.warmed' });
    })
    .catch(() => {
      // Non-fatal if CLI unavailable in isolated env
    });

  const buildEnrichedTasks = (projectFilter?: string) => {
    const rawTasks = projectFilter
      ? store.listTasks().filter((t) => t.projectId === projectFilter)
      : store.listTasks();
    const openEscalations = store.listOpenEscalations();
    const leases = store.listWorktreeLeases();
    const leaseByTask = new Map(leases.map((l) => [l.taskId, l]));
    const schedByTask = new Map(resumeScheduler.listSchedules().map((s) => [s.taskId, s]));

    return rawTasks.map((row) => {
      const full = store.getTask(row.id)!;
      const events = store.listEvents(row.id);
      const lastAgentEv = [...events].reverse().find((e) => e.actor.kind === 'agent');
      const lastHandoff = [...events].reverse().find((e) => e.payload.type === 'handoff.created');
      const taskEscalations = openEscalations.filter((e) => e.taskId === row.id);
      const primaryEsc = taskEscalations[0] ?? null;
      const lease = leaseByTask.get(row.id);
      const quotaSchedule = schedByTask.get(row.id) ?? null;

      return {
        ...full,
        isLiveRunning: executor.isTaskRunning(row.id),
        activeAgent: lastAgentEv?.actor.agentName ?? null,
        activeModel: lastAgentEv?.actor.model ?? null,
        relayedFrom:
          lastHandoff && lastHandoff.payload.type === 'handoff.created'
            ? lastHandoff.payload.reason
            : null,
        ports: lease?.ports ?? null,
        eventCount: events.length,
        needsHuman: primaryEsc !== null || full.status === 'waiting_human' || full.status === 'waiting_quota_reset',
        glowKind: primaryEsc?.glowKind ?? (full.status === 'waiting_quota_reset' ? 'amber_decision' : null),
        openEscalations: taskEscalations,
        quotaSchedule: quotaSchedule && (quotaSchedule.status === 'scheduled' || quotaSchedule.status === 'verifying')
          ? quotaSchedule
          : null,
      };
    });
  };

  const buildBootstrap = () => {
    const rawProjects = store.listProjects();
    const projects = rawProjects.map((p) => ({
      ...p,
      git: inspectGitRepoInfo(p.repoPath),
      pmThinking: pmAgent.isBusy(p.id),
    }));

    const pipelines: Record<string, { versionNum: number; canUndo: boolean; changeSummary: string; config: WorkflowConfig }> = {};
    for (const p of projects) {
      sdlc.ensureDefaultPipeline(p.id);
      const active = store.getActivePipelineVersion<WorkflowConfig>(p.id)!;
      pipelines[p.id] = {
        versionNum: active.versionNum,
        canUndo: active.parentVersionId !== null,
        changeSummary: active.changeSummary,
        config: active.config,
      };
    }

    const repoMap = buildRepoMap(repoRoot, store, { maxTokens: 900 });

    const detectedClis = detectInstalledClis({ fast: true });
    return {
      repoRoot,
      projects,
      tasks: buildEnrichedTasks(),
      pipelines,
      skills: store.listSkills(),
      mcpConnectors: store.listMcpConnectors(),
      memories: store.listMemoryCards(),
      detectedClis,
      cliUsage: usageMonitor.getUsageSummary(detectedClis),
      quotaSchedules: resumeScheduler.listSchedules(),
      availableModels: listAvailableModels({ fast: true }),
      settings: {
        autoResumeOnQuotaRefresh: true,
        defaultQuotaCooldownSec: 900,
        autoApproveBuildTools: false,
        ...(store.getGlobalSettings() ?? { theme: 'dark', dailyUsdCap: 25, defaultSandboxTier: 1 }),
      },
      repoMap: {
        totalFilesIndexed: repoMap.totalFilesIndexed,
        cacheHits: repoMap.cacheHits,
        tokenEstimate: repoMap.tokenEstimate,
      },
    };
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';

        // Handle CORS/preflight OPTIONS cleanly
        if (method === 'OPTIONS') {
          res.writeHead(204, { ...SECURITY_HEADERS });
          res.end();
          return;
        }

        // Validate Host header (prevents crashes on malformed Host & blocks DNS rebinding on loopback)
        const parsedHost = parseHostHeader(req.headers.host);
        if (req.headers.host !== undefined && !parsedHost) {
          sendJson(res, 400, { error: 'Malformed Host header' });
          return;
        }

        const boundHostname = normalizeHostname(host);
        if (boundLoopback && parsedHost) {
          const h = parsedHost.hostname;
          if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== boundHostname) {
            sendJson(res, 403, { error: 'Forbidden Host header' });
            return;
          }
        }

        let url: URL;
        try {
          const hostForUrl = parsedHost
            ? parsedHost.hostname.includes(':')
              ? `[${parsedHost.hostname}]${parsedHost.port ? `:${parsedHost.port}` : ''}`
              : `${parsedHost.hostname}${parsedHost.port ? `:${parsedHost.port}` : ''}`
            : '127.0.0.1';
          url = new URL(req.url ?? '/', `http://${hostForUrl}`);
        } catch {
          sendJson(res, 400, { error: 'Malformed request URL' });
          return;
        }

        const pathname = url.pathname;

        // Public minimal health check
        if (pathname === '/health' && method === 'GET') {
          sendJson(res, 200, { ok: true, app: 'software-factory-daemon', mode: 'real' });
          return;
        }

        // Origin CSRF check for state-changing /api/* requests
        if (
          pathname.startsWith('/api/') &&
          (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
        ) {
          const originHeader = req.headers.origin;
          if (typeof originHeader === 'string' && originHeader.trim()) {
            let originHost: string;
            try {
              originHost = normalizeHostname(new URL(originHeader).hostname);
            } catch {
              sendJson(res, 403, { error: 'Invalid Origin header' });
              return;
            }
            const reqHost = parsedHost?.hostname ?? boundHostname;
            const originAllowed = boundLoopback
              ? originHost === '127.0.0.1' ||
                originHost === 'localhost' ||
                originHost === '::1' ||
                originHost === boundHostname ||
                originHost === reqHost
              : originHost === reqHost;
            if (!originAllowed) {
              sendJson(res, 403, { error: 'Cross-origin state-changing request blocked' });
              return;
            }
          }
        }

        // Pairing token auth for /api/* routes when active
        if (activeAuthToken && pathname.startsWith('/api/')) {
          const provided = extractRequestToken(req, url);
          if (!provided || !timingSafeTokenEqual(provided, activeAuthToken)) {
            sendJson(res, 401, { error: 'Authentication required. Provide Facto pairing token.' });
            return;
          }
        }

        if (pathname === '/api/stream' && method === 'GET') {
          if (sseClients.size >= MAX_SSE_CLIENTS) {
            sendJson(res, 503, { error: 'Too many active SSE clients' });
            return;
          }
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
          sseClients.add(res);
          const cleanup = () => sseClients.delete(res);
          req.on('close', cleanup);
          req.on('error', cleanup);
          return;
        }

        if (pathname === '/api/bootstrap' && method === 'GET') {
          sendJson(res, 200, buildBootstrap());
          return;
        }

        if (pathname === '/api/usage' && method === 'GET') {
          sendJson(res, 200, {
            clis: usageMonitor.getUsageSummary(),
            schedules: resumeScheduler.listSchedules(),
            autoResumeOnQuotaRefresh: resumeScheduler.isAutoResumeEnabled(),
          });
          return;
        }

        if (pathname === '/api/usage/refresh' && method === 'POST') {
          const clis = await usageMonitor.refreshAllInstalledClis();
          broadcast('usage.updated', { reason: 'manual.refresh' });
          sendJson(res, 200, {
            clis,
            schedules: resumeScheduler.listSchedules(),
            autoResumeOnQuotaRefresh: resumeScheduler.isAutoResumeEnabled(),
          });
          return;
        }

        const quotaSchedMatch = pathname.match(/^\/api\/quota\/schedules\/([^/]+)\/(resume|cancel)$/);
        if (quotaSchedMatch && method === 'POST') {
          const tid = decodeURIComponent(quotaSchedMatch[1]!);
          const op = quotaSchedMatch[2]!;
          if (op === 'resume') {
            const resObj = await resumeScheduler.triggerResume(tid, { force: true });
            sendJson(res, 200, { ok: resObj.resumed, ...resObj });
          } else {
            const cancelled = resumeScheduler.cancelSchedule(tid);
            sendJson(res, 200, { ok: cancelled, cancelled });
          }
          return;
        }

        if (pathname === '/api/models' && method === 'GET') {
          const refresh = url.searchParams.get('refresh') === '1';
          const { models, clis } = await warmCliAndModelCacheAsync(refresh);
          if (models.length > 0) {
            const cur = store.getGlobalSettings();
            if (cur && !cur.pmModel) {
              const preferred =
                models.find((m) => m.id === 'gemini-3.8-flash-medium')?.id ??
                models.find((m) => m.id === 'gemini-3.8-flash-low')?.id ??
                models[0]?.id ??
                '';
              if (preferred) store.saveGlobalSettings({ ...cur, pmModel: preferred });
            }
          }
          sendJson(res, 200, { models, clis });
          return;
        }

        // ---- GitHub & Jira Integrations API ----
        if (pathname === '/api/integrations' && method === 'GET') {
          const github = await getGithubStatus(store, repoRoot);
          const jira = getJiraStatus(store);
          sendJson(res, 200, { github, jira });
          return;
        }

        if (pathname === '/api/integrations/github' && method === 'PUT') {
          const body = await readJsonBody(req);
          const github = await updateGithubConfig(store, body, repoRoot);
          broadcast('state.changed', { reason: 'integrations.github.updated' });
          sendJson(res, 200, github);
          return;
        }

        if (pathname === '/api/integrations/jira' && method === 'PUT') {
          const body = await readJsonBody(req);
          const jira = updateJiraConfig(store, body);
          broadcast('state.changed', { reason: 'integrations.jira.updated' });
          sendJson(res, 200, jira);
          return;
        }

        if (pathname === '/api/integrations/github/issues' && method === 'GET') {
          const repo = url.searchParams.get('repo') ?? undefined;
          const state = url.searchParams.get('state') ?? 'open';
          const data = await listGithubIssues(store, { repo, state, repoRoot });
          sendJson(res, 200, data);
          return;
        }

        if (pathname === '/api/integrations/github/prs' && method === 'GET') {
          const repo = url.searchParams.get('repo') ?? undefined;
          const state = url.searchParams.get('state') ?? 'open';
          const data = await listGithubPrs(store, { repo, state, repoRoot });
          sendJson(res, 200, data);
          return;
        }

        if (pathname === '/api/integrations/github/import' && method === 'POST') {
          const body = await readJsonBody(req);
          const projectId = String(body.projectId ?? store.listProjects()[0]?.id ?? '').trim();
          const proj = store.listProjects().find((p) => p.id === projectId);
          if (!proj) return sendJson(res, 404, { error: `Project "${projectId}" not found.` });
          const issueNumber = Number(body.issueNumber);
          const issue = await getGithubIssue(store, {
            repo: typeof body.repo === 'string' ? body.repo : undefined,
            issueNumber,
            repoRoot: proj.repoPath,
          });
          const task = await executor.launchNewTask({
            projectId,
            title: `[GH #${issue.number}] ${issue.title}`.slice(0, 140),
            goal: [
              issue.body.trim() || issue.title,
              '',
              `Source: ${issue.url}`,
              issue.labels.length ? `Labels: ${issue.labels.join(', ')}` : '',
            ].filter(Boolean).join('\n'),
            acceptanceCriteria: [
              `Resolve GitHub issue #${issue.number}: ${issue.title}`,
              `Reference: ${issue.url}`,
            ],
            autoStart: false,
          });
          sendJson(res, 201, { task });
          return;
        }

        const ghPrMatch = pathname.match(/^\/api\/integrations\/github\/tasks\/([^/]+)\/pr$/);
        if (ghPrMatch && method === 'POST') {
          const taskId = decodeURIComponent(ghPrMatch[1]!);
          const task = store.getTask(taskId);
          if (!task) return sendJson(res, 404, { error: `Task "${taskId}" not found.` });
          const proj = store.listProjects().find((p) => p.id === task.projectId);
          if (!proj) return sendJson(res, 404, { error: `Project "${task.projectId}" not found.` });
          const branch = task.worktreeBranch;
          if (!branch) return sendJson(res, 400, { error: `Task "${taskId}" does not have a git branch.` });
          const body = await readJsonBody(req);
          const prRes = await pushBranchAndCreatePr(store, {
            repoPath: proj.repoPath,
            branch,
            title:
              typeof body.title === 'string' && body.title.trim()
                ? body.title.trim()
                : `${task.id}: ${task.title}`,
            body:
              typeof body.body === 'string'
                ? body.body
                : `${task.goal}\n\nCreated by Facto from task \`${task.id}\`.`,
            baseBranch: typeof body.baseBranch === 'string' ? body.baseBranch : undefined,
            draft: typeof body.draft === 'boolean' ? body.draft : undefined,
            repo: typeof body.repo === 'string' ? body.repo : undefined,
          });
          sendJson(res, 200, prRes);
          return;
        }

        if (pathname === '/api/integrations/jira/issues' && method === 'GET') {
          const jql = url.searchParams.get('jql') ?? undefined;
          const data = await listJiraIssues(store, { jql });
          sendJson(res, 200, data);
          return;
        }

        if (pathname === '/api/integrations/jira/import' && method === 'POST') {
          const body = await readJsonBody(req);
          const projectId = String(body.projectId ?? store.listProjects()[0]?.id ?? '').trim();
          const proj = store.listProjects().find((p) => p.id === projectId);
          if (!proj) return sendJson(res, 404, { error: `Project "${projectId}" not found.` });
          const issueKey = String(body.issueKey ?? '').trim();
          const issue = await getJiraIssue(store, issueKey);
          const task = await executor.launchNewTask({
            projectId,
            title: `[${issue.key}] ${issue.summary}`.slice(0, 140),
            goal: [
              issue.description.trim() || issue.summary,
              '',
              `Source: ${issue.url}`,
              issue.status ? `Jira Status: ${issue.status}` : '',
              issue.priority ? `Priority: ${issue.priority}` : '',
              issue.issueType ? `Type: ${issue.issueType}` : '',
            ].filter(Boolean).join('\n'),
            acceptanceCriteria: [
              `Resolve Jira issue ${issue.key}: ${issue.summary}`,
              `Reference: ${issue.url}`,
            ],
            autoStart: false,
          });
          sendJson(res, 201, { task });
          return;
        }

        const jiraCommentMatch = pathname.match(/^\/api\/integrations\/jira\/issues\/([^/]+)\/comment$/);
        if (jiraCommentMatch && method === 'POST') {
          const issueKey = decodeURIComponent(jiraCommentMatch[1]!);
          const body = await readJsonBody(req);
          const result = await postJiraComment(store, issueKey, String(body.body ?? ''));
          sendJson(res, 200, result);
          return;
        }

        // Register real local git repository as a Project
        if (pathname === '/api/projects' && method === 'POST') {
          const body = await readJsonBody(req);
          const repoPathRaw = String(body.repoPath ?? '').trim();
          if (!repoPathRaw) return sendJson(res, 400, { error: 'Local repository path is required' });
          const resolved = path.resolve(repoPathRaw);
          const gitInfo = inspectGitRepoInfo(resolved);
          if (!gitInfo.isGitRepo) {
            return sendJson(res, 400, {
              error: `Directory "${resolved}" does not exist or is not a Git repository.`,
            });
          }
          const name = String(body.name ?? path.basename(resolved)).trim() || path.basename(resolved);
          const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || makeId('proj');
          store.upsertProject({ id: slug, slug, name, repoPath: resolved });
          sdlc.ensureDefaultPipeline(slug, 'zazen_factory');
          broadcast('state.changed', { reason: 'project.created', projectId: slug });
          sendJson(res, 201, { id: slug, slug, name, repoPath: resolved, git: gitInfo });
          return;
        }

        // Real Product Manager Studio endpoints
        const pmMatch = pathname.match(/^\/api\/projects\/([^/]+)\/pm(\/messages|\/launch-task|\/abort)?$/);
        if (pmMatch) {
          const projectId = decodeURIComponent(pmMatch[1]!);
          const sub = pmMatch[2] ?? '';

          if (method === 'GET' && sub === '') {
            const pmState = pmAgent.getActiveState(projectId);
            sendJson(res, 200, {
              projectId,
              thinking: pmState.thinking,
              pmState,
              messages: store.listPmMessages(projectId),
              productMemories: store.listMemoryCards(projectId).filter((m) => m.tier === 'product'),
            });
            return;
          }

          if (method === 'POST' && sub === '/abort') {
            const stopped = await pmAgent.abortTurn(projectId);
            sendJson(res, 200, { ok: stopped, stopped });
            return;
          }

          if (method === 'POST' && sub === '/messages') {
            const body = await readJsonBody(req);
            const text = String(body.text ?? '').trim();
            if (!text) return sendJson(res, 400, { error: 'Message text required' });
            const model = typeof body.model === 'string' && body.model ? body.model : undefined;
            const reply = await pmAgent.sendMessage(projectId, text, { model });
            sendJson(res, 201, reply);
            return;
          }

          if (method === 'POST' && sub === '/launch-task') {
            const body = await readJsonBody(req);
            const proj = store.listProjects().find((p) => p.id === projectId);
            if (!proj) return sendJson(res, 404, { error: `Project "${projectId}" not found.` });
            const task = await executor.launchNewTask({
              projectId,
              title: String(body.title ?? '').trim() || 'New Task',
              goal: String(body.goal ?? body.title ?? '').trim(),
              acceptanceCriteria: Array.isArray(body.bullets) ? body.bullets.map(String) : undefined,
              allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths.map(String) : ['**'],
              sourcePmMessageId: typeof body.sourcePmMessageId === 'string' ? body.sourcePmMessageId : undefined,
              autoStart: body.autoStart !== false,
            });
            sendJson(res, 201, { task });
            return;
          }
        }

        // List tasks
        if (pathname === '/api/tasks' && method === 'GET') {
          const projectId = url.searchParams.get('projectId') ?? undefined;
          sendJson(res, 200, { tasks: buildEnrichedTasks(projectId) });
          return;
        }

        // Create & launch a real Task directly in an isolated git worktree
        if (pathname === '/api/tasks' && method === 'POST') {
          const body = await readJsonBody(req);
          const projectId = String(body.projectId ?? store.listProjects()[0]?.id ?? '');
          const proj = store.listProjects().find((p) => p.id === projectId);
          if (!proj) return sendJson(res, 404, { error: `Project "${projectId}" not found.` });
          const title = String(body.title ?? '').trim();
          const goal = String(body.goal ?? title).trim();
          if (!title) return sendJson(res, 400, { error: 'Task title is required' });
          const allowedPaths =
            typeof body.allowedPaths === 'string'
              ? body.allowedPaths.split(',').map((s) => s.trim()).filter(Boolean)
              : Array.isArray(body.allowedPaths)
                ? body.allowedPaths.map(String)
                : ['**'];

          const task = await executor.launchNewTask({
            projectId,
            title,
            goal,
            allowedPaths,
            stageId: typeof body.stageId === 'string' ? body.stageId : undefined,
            autoStart: body.autoStart !== false,
          });
          sendJson(res, 201, { task });
          return;
        }

        // Task detail, live events, real worktree diff, decisions, delete
        const taskSubMatch = pathname.match(/^\/api\/tasks\/([^/]+)(\/events|\/diff|\/decisions)?$/);
        if (taskSubMatch) {
          const taskId = decodeURIComponent(taskSubMatch[1]!);
          const sub = taskSubMatch[2] ?? '';

          if (method === 'GET' && sub === '') {
            const enriched = buildEnrichedTasks().find((t) => t.id === taskId);
            if (!enriched) return sendJson(res, 404, { error: `Task ${taskId} not found` });
            sendJson(res, 200, { task: enriched });
            return;
          }

          if (method === 'DELETE' && sub === '') {
            if (!store.getTask(taskId)) {
              return sendJson(res, 404, { error: `Task ${taskId} not found` });
            }
            await executor.deleteTask(taskId);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (method === 'GET' && sub === '/events') {
            if (!store.getTask(taskId)) {
              return sendJson(res, 404, { error: `Task ${taskId} not found` });
            }
            const afterSeq = Number(url.searchParams.get('after_seq') ?? '0');
            sendJson(res, 200, {
              taskId,
              isLiveRunning: executor.isTaskRunning(taskId),
              events: store.listEvents(taskId, Number.isFinite(afterSeq) ? afterSeq : 0),
              escalations: store.listOpenEscalations(taskId),
            });
            return;
          }

          if (method === 'GET' && sub === '/diff') {
            if (!store.getTask(taskId)) {
              return sendJson(res, 404, { error: `Task ${taskId} not found` });
            }
            sendJson(res, 200, executor.getLiveWorktreeDiff(taskId));
            return;
          }

          if (method === 'POST' && sub === '/decisions') {
            const body = await readJsonBody(req);
            const idemKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null;
            if (idemKey) {
              const cached = store.getIdempotentResponse(idemKey);
              if (cached) {
                sendJson(res, 200, { ...((cached as Record<string, unknown>) ?? {}), deduplicated: true });
                return;
              }
            }

            const task = store.getTask(taskId);
            if (!task) return sendJson(res, 404, { error: `Task ${taskId} not found` });

            const action = String(body.action ?? 'steer');
            if (!VALID_TASK_ACTIONS.has(action)) {
              return sendJson(res, 400, {
                error: `Unknown task action "${action}". Allowed: ${[...VALID_TASK_ACTIONS].join(', ')}`,
              });
            }

            const pipeline = sdlc.ensureDefaultPipeline(task.projectId);
            const enabledStages = pipeline.stages.filter((s) => s.enabled);
            const curIdx = enabledStages.findIndex((s) => s.id === task.currentStageId);
            let payload: Record<string, unknown> = { ok: true, taskId, action };

            if (action === 'abort') {
              const stopped = await executor.abortTask(taskId);
              payload = { ok: true, taskId, action, stopped };
            } else if (action === 'steer') {
              const text = String(body.text ?? '').trim();
              const diffComment =
                body.diffComment && typeof body.diffComment === 'object'
                  ? {
                      filePath: String((body.diffComment as Record<string, unknown>).filePath ?? ''),
                      lineNumber:
                        typeof (body.diffComment as Record<string, unknown>).lineNumber === 'number'
                          ? Number((body.diffComment as Record<string, unknown>).lineNumber)
                          : undefined,
                      text: String((body.diffComment as Record<string, unknown>).text ?? text).trim(),
                    }
                  : undefined;
              const effectiveText = diffComment?.text || text;
              if (!effectiveText) return sendJson(res, 400, { error: 'Feedback text required' });
              const modelOverride =
                typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
              const modeOverride =
                body.mode === 'plan' || body.mode === 'accept-edits' || body.mode === 'auto'
                  ? body.mode
                  : undefined;
              fireAndForgetStage(taskId, task.currentStageId, {
                steerPrompt: diffComment ? undefined : effectiveText,
                diffComment,
                modelOverride,
                modeOverride,
              });
              payload = { ok: true, taskId, action, tasteProposal: effectiveText };
            } else if (action === 'resolve_escalation') {
              const escalationId = String(body.escalationId ?? '');
              const answer = String(body.answer ?? '').trim();
              const open = store.listOpenEscalations(taskId).find((e) => e.id === escalationId);
              if (open) {
                const resObj = pmRouter.resolveEscalation({
                  escalationId,
                  taskId,
                  projectId: task.projectId,
                  question: open.promptMd,
                  answer,
                  saveToProductMemory: body.saveToMemory !== false,
                });
                fireAndForgetStage(taskId, task.currentStageId, {
                  steerPrompt: `Human product decision resolved: "${answer}". Continue executing the stage strictly following this decision.`,
                });
                payload = { ok: true, taskId, action, savedMemoryCard: resObj.memoryCard };
              }
            } else if (action === 'approve_advance') {
              const curStage = enabledStages[curIdx];
              const nextStage = curIdx >= 0 && curIdx < enabledStages.length - 1 ? enabledStages[curIdx + 1] : null;
              if (curStage?.kind === 'review' || nextStage?.kind === 'deploy') {
                const mergeRes = await executor.mergeTask(taskId);
                payload = { ok: mergeRes.status === 'merged', taskId, action: 'merge', mergeResult: mergeRes };
              } else if (nextStage) {
                fireAndForgetStage(taskId, nextStage.id);
                payload = { ok: true, taskId, action, nextStageId: nextStage.id };
              } else {
                const mergeRes = await executor.mergeTask(taskId);
                payload = { ok: mergeRes.status === 'merged', taskId, action: 'merge', mergeResult: mergeRes };
              }
            } else if (action === 'bounce_build') {
              const buildStage = enabledStages.find((s) => s.kind === 'build') ?? enabledStages[0]!;
              fireAndForgetStage(taskId, buildStage.id, {
                steerPrompt: 'Pre-Gate verification checks failed. Fix the failing tests/lint issues cleanly in this worktree.',
              });
              payload = { ok: true, taskId, action, nextStageId: buildStage.id };
            } else if (action === 'retry_stage') {
              fireAndForgetStage(taskId, task.currentStageId);
              payload = { ok: true, taskId, action };
            } else if (action === 'swap_agent') {
              const swapRes = await executor.swapAgent(taskId);
              payload = { ok: true, taskId, action, ...swapRes };
            } else if (action === 'merge') {
              const mergeRes = await executor.mergeTask(taskId);
              payload = { ok: mergeRes.status === 'merged', taskId, action, mergeResult: mergeRes };
            } else if (action === 'resume_quota_now') {
              const resObj = await resumeScheduler.triggerResume(taskId, { force: true });
              payload = { ok: resObj.resumed, taskId, action, ...resObj };
            } else if (action === 'cancel_auto_resume') {
              const cancelled = resumeScheduler.cancelSchedule(taskId);
              payload = { ok: cancelled, taskId, action, cancelled };
            } else if (action === 'ask_pm') {
              const question = String(body.question ?? '').trim();
              if (!question) return sendJson(res, 400, { error: 'Question required' });
              const pmRes = await pmRouter.askPm(
                {
                  taskId,
                  projectId: task.projectId,
                  stageId: task.currentStageId,
                  question,
                  reversibility: 'costly_to_reverse',
                },
                {
                  onSuspendForHuman: async (tid) => {
                    await executor.abortTask(tid);
                  },
                },
              );
              payload = { ok: true, taskId, action, pmResult: pmRes };
            }

            if (idemKey) store.saveIdempotentResponse(idemKey, payload);
            broadcast('state.changed', { reason: `task.${action}`, taskId });
            sendJson(res, 200, payload);
            return;
          }
        }

        // Live Tarjan SCC Static Graph Compiler validation for the visual Workflow Studio
        if (pathname === '/api/pipeline/validate' && method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const parsed = WorkflowConfigSchema.parse(body.config ?? body);
            const errors = validateWorkflowGraph(parsed);
            sendJson(res, 200, { ok: errors.length === 0, errors });
          } catch (err) {
            sendJson(res, 200, {
              ok: false,
              errors: [
                {
                  code: 'SCHEMA_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                  stageIds: [],
                },
              ],
            });
          }
          return;
        }

        // Zero-YAML Visual Pipeline Snapshot CRUD + O(1) Undo + Presets
        const pipeMatch = pathname.match(/^\/api\/pipeline\/([^/]+)(\/undo|\/preset)?$/);
        if (pipeMatch) {
          const projectId = decodeURIComponent(pipeMatch[1]!);
          const sub = pipeMatch[2] ?? '';

          if (method === 'GET' && sub === '') {
            sdlc.ensureDefaultPipeline(projectId);
            sendJson(res, 200, store.getActivePipelineVersion(projectId));
            return;
          }
          if (method === 'PUT' && sub === '') {
            const body = await readJsonBody(req);
            const resSave = sdlc.saveVisualPipeline(
              projectId,
              body.config,
              String(body.changeSummary ?? 'Updated stage configuration'),
            );
            if (!resSave.ok) {
              const summary = (resSave.errors ?? []).join('; ');
              return sendJson(res, 400, { ok: false, error: summary || 'Workflow graph validation failed', errors: resSave.errors });
            }
            broadcast('pipeline.updated', { projectId, versionNum: resSave.versionNum });
            sendJson(res, 200, resSave);
            return;
          }
          if (method === 'POST' && sub === '/undo') {
            const undone = store.undoPipelineVersion(projectId);
            if (!undone) return sendJson(res, 400, { ok: false, error: 'Nothing to undo' });
            broadcast('pipeline.updated', { projectId });
            sendJson(res, 200, { ok: true, active: store.getActivePipelineVersion(projectId) });
            return;
          }
          if (method === 'POST' && sub === '/preset') {
            const body = await readJsonBody(req);
            const rawPreset = String(body.preset ?? '');
            if (!VALID_PRESETS.has(rawPreset as BuiltinPipelinePreset)) {
              return sendJson(res, 400, {
                error: `Unknown pipeline preset "${rawPreset}". Allowed: ${[...VALID_PRESETS].join(', ')}`,
              });
            }
            const preset = rawPreset as BuiltinPipelinePreset;
            const cfg = createDefaultPipelineConfig(preset);
            const saved = store.savePipelineVersion({
              id: makeId('pv'),
              projectId,
              changeSummary: `Applied "${cfg.name}" preset`,
              config: cfg,
            });
            broadcast('pipeline.updated', { projectId, versionNum: saved.versionNum });
            sendJson(res, 200, { ok: true, versionNum: saved.versionNum, config: cfg });
            return;
          }
        }

        // Skills Registry CRUD
        if (pathname === '/api/skills' && method === 'GET') {
          sendJson(res, 200, { skills: store.listSkills() });
          return;
        }
        if (pathname === '/api/skills' && method === 'POST') {
          const body = await readJsonBody(req);
          const name = String(body.name ?? '').trim();
          if (!name) return sendJson(res, 400, { error: 'Skill name is required' });
          const rawId =
            typeof body.id === 'string' && body.id.trim()
              ? body.id.trim()
              : name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || makeId('skill');
          const tags = Array.isArray(body.tags)
            ? body.tags.map((t) => String(t).trim()).filter(Boolean)
            : typeof body.tags === 'string'
              ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
              : [];
          const parsed = SkillSpecSchema.parse({
            id: rawId,
            name,
            description: String(body.description ?? '').trim(),
            instructions: String(body.instructions ?? '').trim(),
            sourcePath: typeof body.sourcePath === 'string' && body.sourcePath.trim() ? body.sourcePath.trim() : undefined,
            tags,
            enabled: body.enabled !== false,
            builtIn: false,
          });
          const saved = store.upsertSkill(parsed);
          broadcast('state.changed', { reason: 'skill.upserted', id: saved.id });
          sendJson(res, 201, { skill: saved });
          return;
        }
        const skillMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
        if (skillMatch) {
          const skillId = decodeURIComponent(skillMatch[1]!);
          if (method === 'PATCH') {
            const existing = store.getSkill(skillId);
            if (!existing) return sendJson(res, 404, { error: 'Skill not found' });
            const body = await readJsonBody(req);
            const updated = SkillSpecSchema.parse({
              ...existing,
              name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
              description: typeof body.description === 'string' ? body.description.trim() : existing.description,
              instructions: typeof body.instructions === 'string' ? body.instructions.trim() : existing.instructions,
              sourcePath: typeof body.sourcePath === 'string' ? body.sourcePath.trim() || undefined : existing.sourcePath,
              enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
              updatedAt: new Date().toISOString(),
            });
            const saved = store.upsertSkill(updated);
            broadcast('state.changed', { reason: 'skill.updated', id: saved.id });
            sendJson(res, 200, { skill: saved });
            return;
          }
          if (method === 'DELETE') {
            if (!store.getSkill(skillId)) return sendJson(res, 404, { error: 'Skill not found' });
            store.deleteSkill(skillId);
            broadcast('state.changed', { reason: 'skill.deleted', id: skillId });
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        // MCP Connectors Registry CRUD
        if (pathname === '/api/mcp-connectors' && method === 'GET') {
          sendJson(res, 200, { mcpConnectors: store.listMcpConnectors() });
          return;
        }
        if (pathname === '/api/mcp-connectors' && method === 'POST') {
          const body = await readJsonBody(req);
          const name = String(body.name ?? '').trim();
          if (!name) return sendJson(res, 400, { error: 'MCP connector name is required' });
          const rawId =
            typeof body.id === 'string' && body.id.trim()
              ? body.id.trim()
              : name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || makeId('mcp');
          const rawTransport = body.transport === undefined ? 'stdio' : String(body.transport);
          const urlVal = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
          if (rawTransport === 'http' || rawTransport === 'sse') {
            if (!urlVal) {
              return sendJson(res, 400, { error: `MCP connector URL is required for transport "${rawTransport}"` });
            }
            validateHttpUrl(urlVal, 'MCP connector URL');
          } else if (urlVal) {
            validateHttpUrl(urlVal, 'MCP connector URL');
          }
          if (rawTransport !== 'stdio' && rawTransport !== 'http' && rawTransport !== 'sse') {
            return sendJson(res, 400, { error: `Invalid transport "${rawTransport}". Expected "stdio" or "http".` });
          }
          if (rawTransport === 'sse') {
            return sendJson(res, 400, { error: 'Transport "sse" is not yet supported; use "http" or "stdio".' });
          }
          const transport = rawTransport;
          const args = Array.isArray(body.args)
            ? body.args.map((a) => String(a).trim()).filter(Boolean)
            : typeof body.args === 'string'
              ? body.args.trim().split(/\s+/).filter(Boolean)
              : [];
          const envKeys = Array.isArray(body.envKeys)
            ? body.envKeys.map((k) => String(k).trim()).filter(Boolean)
            : typeof body.envKeys === 'string'
              ? body.envKeys.split(',').map((k) => k.trim()).filter(Boolean)
              : [];
          const parsed = McpConnectorSpecSchema.parse({
            id: rawId,
            name,
            description: String(body.description ?? '').trim(),
            transport,
            command: typeof body.command === 'string' && body.command.trim() ? body.command.trim() : undefined,
            args,
            url: urlVal,
            envKeys,
            enabled: body.enabled !== false,
            builtIn: false,
          });
          const saved = store.upsertMcpConnector(parsed);
          broadcast('state.changed', { reason: 'mcp.upserted', id: saved.id });
          sendJson(res, 201, { mcpConnector: saved });
          return;
        }
        const mcpMatch = pathname.match(/^\/api\/mcp-connectors\/([^/]+)$/);
        if (mcpMatch) {
          const mcpId = decodeURIComponent(mcpMatch[1]!);
          if (method === 'PATCH') {
            const existing = store.getMcpConnector(mcpId);
            if (!existing) return sendJson(res, 404, { error: 'MCP connector not found' });
            const body = await readJsonBody(req);
            if (body.transport === 'sse') {
              return sendJson(res, 400, { error: 'Transport "sse" is not yet supported; use "http" or "stdio".' });
            }
            const nextTransport =
              body.transport === 'http' ? 'http' : body.transport === 'stdio' ? 'stdio' : existing.transport;
            const nextUrl =
              typeof body.url === 'string' ? body.url.trim() || undefined : existing.url;
            if (nextTransport === 'http' && nextUrl) {
              validateHttpUrl(nextUrl, 'MCP connector URL');
            } else if (nextTransport === 'http' && !nextUrl) {
              return sendJson(res, 400, { error: 'MCP connector URL is required for transport "http"' });
            } else if (nextUrl) {
              validateHttpUrl(nextUrl, 'MCP connector URL');
            }
            const nextArgs =
              body.args === undefined
                ? existing.args
                : Array.isArray(body.args)
                  ? body.args.map((a) => String(a).trim()).filter(Boolean)
                  : typeof body.args === 'string'
                    ? body.args.trim().split(/\s+/).filter(Boolean)
                    : existing.args;
            const nextEnvKeys =
              body.envKeys === undefined
                ? existing.envKeys
                : Array.isArray(body.envKeys)
                  ? body.envKeys.map((k) => String(k).trim()).filter(Boolean)
                  : typeof body.envKeys === 'string'
                    ? body.envKeys.split(',').map((k) => k.trim()).filter(Boolean)
                    : existing.envKeys;
            const updated = McpConnectorSpecSchema.parse({
              ...existing,
              name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
              description: typeof body.description === 'string' ? body.description.trim() : existing.description,
              transport: nextTransport,
              command: typeof body.command === 'string' ? body.command.trim() || undefined : existing.command,
              args: nextArgs,
              url: nextUrl,
              envKeys: nextEnvKeys,
              enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
              updatedAt: new Date().toISOString(),
            });
            const saved = store.upsertMcpConnector(updated);
            broadcast('state.changed', { reason: 'mcp.updated', id: saved.id });
            sendJson(res, 200, { mcpConnector: saved });
            return;
          }
          if (method === 'DELETE') {
            if (!store.getMcpConnector(mcpId)) return sendJson(res, 404, { error: 'MCP connector not found' });
            store.deleteMcpConnector(mcpId);
            broadcast('state.changed', { reason: 'mcp.deleted', id: mcpId });
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        // Memory CRUD (with FTS5 search via ?q=...)
        if (pathname === '/api/memory' && method === 'GET') {
          const projectId = url.searchParams.get('projectId') ?? undefined;
          const q = url.searchParams.get('q')?.trim() ?? '';
          if (q) {
            if (projectId) {
              sendJson(res, 200, { memories: store.searchActiveMemories(q, projectId, 25) });
            } else {
              const seen = new Set<string>();
              const combined = [];
              const projectIds = store.listProjects().map((p) => p.id);
              if (projectIds.length === 0) projectIds.push('');
              for (const pid of projectIds) {
                for (const card of store.searchActiveMemories(q, pid, 25)) {
                  if (!seen.has(card.id)) {
                    seen.add(card.id);
                    combined.push(card);
                  }
                }
              }
              sendJson(res, 200, { memories: combined });
            }
            return;
          }
          sendJson(res, 200, { memories: store.listMemoryCards(projectId) });
          return;
        }
        if (pathname === '/api/memory' && method === 'POST') {
          const body = await readJsonBody(req);
          const now = new Date().toISOString();
          const card = MemoryCardSchema.parse({
            id: makeId('M'),
            projectId: body.tier === 'taste' && body.global ? null : String(body.projectId ?? store.listProjects()[0]?.id ?? 'workspace'),
            tier: body.tier ?? 'product',
            text: String(body.text ?? '').trim(),
            scopeGlobs: typeof body.scope === 'string' ? [body.scope.trim() || '**'] : ['**'],
            citations: [{ path: String(body.source ?? 'Manual Rule'), commitSha: 'HEAD', status: 'verified' }],
            pinned: Boolean(body.pinned ?? true),
            validFrom: now,
            createdAt: now,
            updatedAt: now,
          });
          store.upsertMemoryCard(card);
          broadcast('state.changed', { reason: 'memory.created' });
          sendJson(res, 201, { card });
          return;
        }
        if (pathname === '/api/memory/reflect' && method === 'POST') {
          const body = await readJsonBody(req);
          const projects = store.listProjects();
          const rawProjectId = body.projectId !== undefined && body.projectId !== null ? String(body.projectId).trim() : '';
          const project = rawProjectId ? projects.find((p) => p.id === rawProjectId) : projects[0];
          if (!project) {
            return sendJson(res, 400, { error: rawProjectId ? `Project not found: ${rawProjectId}` : 'No project available' });
          }
          const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;
          if (taskId) {
            const task = store.getTask(taskId);
            if (!task) {
              return sendJson(res, 404, { error: `Task not found: ${taskId}` });
            }
          }
          const result = reflectProjectMemory(store, {
            projectId: project.id,
            taskId,
            save: Boolean(body.save),
          });
          if (result.savedCards.length > 0) {
            broadcast('state.changed', { reason: 'memory.reflected', projectId: project.id });
          }
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/memory/meditate' && method === 'POST') {
          const body = await readJsonBody(req);
          const projects = store.listProjects();
          const rawProjectId = body.projectId !== undefined && body.projectId !== null ? String(body.projectId).trim() : '';
          const project = rawProjectId ? projects.find((p) => p.id === rawProjectId) : projects[0];
          if (!project) {
            return sendJson(res, 400, { error: rawProjectId ? `Project not found: ${rawProjectId}` : 'No project available' });
          }
          const result = meditateProjectMemory(store, {
            projectId: project.id,
            apply: Boolean(body.apply),
          });
          if (result.prunedCount > 0) {
            broadcast('state.changed', { reason: 'memory.meditated', projectId: project.id });
          }
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/memory/ruminate' && method === 'POST') {
          const body = await readJsonBody(req);
          const projects = store.listProjects();
          const rawProjectId = body.projectId !== undefined && body.projectId !== null ? String(body.projectId).trim() : '';
          const project = rawProjectId ? projects.find((p) => p.id === rawProjectId) : projects[0];
          if (!project) {
            return sendJson(res, 400, { error: rawProjectId ? `Project not found: ${rawProjectId}` : 'No project available' });
          }
          const result = ruminateProjectHistory(store, {
            projectId: project.id,
            save: Boolean(body.save),
          });
          if (result.savedCards.length > 0) {
            broadcast('state.changed', { reason: 'memory.ruminated', projectId: project.id });
          }
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/memory/export-brain' && method === 'POST') {
          const body = await readJsonBody(req);
          if (body.subdir !== undefined && body.subdir !== null) {
            if (typeof body.subdir !== 'string') {
              return sendJson(res, 400, { error: 'Invalid subdir: must be a string' });
            }
            const rawSubdir = body.subdir.trim();
            if (rawSubdir) {
              const normalized = rawSubdir.replace(/\\/g, '/');
              if (
                rawSubdir.includes('\0') ||
                path.isAbsolute(rawSubdir) ||
                normalized.startsWith('/') ||
                normalized.includes('..') ||
                normalized !== '.factory/brain'
              ) {
                return sendJson(res, 400, { error: 'Invalid subdir: arbitrary paths and traversal are not allowed' });
              }
            }
          }
          const projects = store.listProjects();
          const rawProjectId = body.projectId !== undefined && body.projectId !== null ? String(body.projectId).trim() : '';
          const project = rawProjectId ? projects.find((p) => p.id === rawProjectId) : projects[0];
          if (!project) {
            return sendJson(res, 400, { error: rawProjectId ? `Project not found: ${rawProjectId}` : 'No project available' });
          }
          const result = exportBrainVault(store, {
            projectId: project.id,
            repoRoot: project.repoPath,
            includePrinciples: body.includePrinciples === undefined ? undefined : Boolean(body.includePrinciples),
          });
          sendJson(res, 200, result);
          return;
        }
        const memMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
        if (memMatch && method === 'DELETE') {
          const id = decodeURIComponent(memMatch[1]!);
          const existing = store.listMemoryCards(undefined, true).find((m) => m.id === id);
          if (!existing) return sendJson(res, 404, { error: 'Memory card not found' });
          store.deleteMemoryCard(id);
          broadcast('state.changed', { reason: 'memory.deleted' });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (memMatch && method === 'PATCH') {
          const id = decodeURIComponent(memMatch[1]!);
          const existing = store.listMemoryCards(undefined, true).find((m) => m.id === id);
          if (!existing) return sendJson(res, 404, { error: 'Memory card not found' });
          const body = await readJsonBody(req);
          const updated = MemoryCardSchema.parse({
            ...existing,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : existing.pinned,
            text: typeof body.text === 'string' && body.text.trim() ? body.text.trim() : existing.text,
            updatedAt: new Date().toISOString(),
          });
          store.upsertMemoryCard(updated);
          broadcast('state.changed', { reason: 'memory.updated' });
          sendJson(res, 200, { card: updated });
          return;
        }

        // Global Settings (fast non-blocking CLI/model reads!)
        if (pathname === '/api/settings' && method === 'GET') {
          sendJson(res, 200, {
            settings: store.getGlobalSettings() ?? {},
            detectedClis: detectInstalledClis({ fast: true }),
            availableModels: listAvailableModels({ fast: true }),
          });
          return;
        }
        if (pathname === '/api/settings' && method === 'PUT') {
          const body = await readJsonBody(req);
          const filtered: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(body)) {
            if (!ALLOWED_SETTINGS_KEYS.has(k)) continue;
            if (k === 'autoApproveBuildTools' || k === 'autoResumeOnQuotaRefresh') {
              if (typeof v !== 'boolean') {
                return sendJson(res, 400, { error: `${k} must be a boolean` });
              }
            } else if (k === 'dailyUsdCap') {
              if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
                return sendJson(res, 400, { error: 'dailyUsdCap must be a non-negative number' });
              }
            } else if (k === 'defaultQuotaCooldownSec') {
              if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
                return sendJson(res, 400, { error: 'defaultQuotaCooldownSec must be a non-negative integer' });
              }
            } else if (k === 'defaultSandboxTier') {
              if (v !== 1 && v !== 2) {
                return sendJson(res, 400, { error: 'defaultSandboxTier must be 1 or 2' });
              }
            } else if (k === 'theme') {
              if (v !== 'dark' && v !== 'light') {
                return sendJson(res, 400, { error: 'theme must be "dark" or "light"' });
              }
            } else if (k === 'pmModel') {
              if (typeof v !== 'string') {
                return sendJson(res, 400, { error: 'pmModel must be a string' });
              }
            }
            filtered[k] = v;
          }
          const merged = { ...(store.getGlobalSettings() ?? {}), ...filtered };
          store.saveGlobalSettings(merged);
          broadcast('state.changed', { reason: 'settings.updated' });
          sendJson(res, 200, { settings: merged });
          return;
        }

        // Unmatched /api/* routes MUST return JSON 404 (never SPA index.html)
        if (pathname.startsWith('/api/')) {
          sendJson(res, 404, { error: 'API route not found' });
          return;
        }

        // Static UI files with strict path traversal guard
        let decodedRel: string;
        try {
          decodedRel = decodeURIComponent(pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
        } catch {
          sendJson(res, 400, { error: 'Invalid path encoding' });
          return;
        }
        const candidate = path.resolve(webRoot, decodedRel);
        const insideWebRoot = candidate === webRoot || candidate.startsWith(webRoot + path.sep);
        const candidateExists = insideWebRoot && fs.existsSync(candidate) && fs.statSync(candidate).isFile();

        let targetFile: string;
        if (candidateExists) {
          targetFile = candidate;
        } else {
          const requestedExt = path.extname(decodedRel).toLowerCase();
          if (!insideWebRoot || STATIC_ASSET_EXTS.has(requestedExt)) {
            sendJson(res, 404, { error: 'Not found' });
            return;
          }
          targetFile = path.join(webRoot, 'index.html');
        }

        if (!fs.existsSync(targetFile)) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }

        const ext = path.extname(targetFile).toLowerCase();
        const content = fs.readFileSync(targetFile);
        const extraHeaders: Record<string, string> = {};
        if (activeAuthToken && ext === '.html') {
          const qTok = url.searchParams.get('token');
          if (qTok && timingSafeTokenEqual(qTok, activeAuthToken)) {
            extraHeaders['Set-Cookie'] = `facto_token=${encodeURIComponent(activeAuthToken)}; HttpOnly; SameSite=Strict; Path=/`;
          }
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Content-Length': String(content.length),
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          ...extraHeaders,
        });
        res.end(content);
      } catch (err) {
        if (err instanceof HttpError || err instanceof IntegrationError) {
          sendJson(res, err.statusCode, { error: err.message });
          return;
        }
        if (err instanceof SyntaxError) {
          sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
          return;
        }
        if (
          err instanceof SchemaValidationError ||
          (err instanceof Error &&
            (err.name === 'ValidationError' || err.message.startsWith('Schema validation failed')))
        ) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? 'localhost' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;

  return {
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    authToken: activeAuthToken,
    store,
    usageMonitor,
    resumeScheduler,
    async close() {
      clearInterval(sseHeartbeatTimer);
      resumeScheduler.stop();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await supervisor.stopAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
