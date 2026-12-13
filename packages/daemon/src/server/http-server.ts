import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  McpConnectorSpecSchema,
  MemoryCardSchema,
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
import { PmRouter } from '../pm/pm-router.ts';
import { ProcessSupervisor } from '../process/supervisor.ts';
import { SdlcEngine, createDefaultPipelineConfig, type BuiltinPipelinePreset } from '../sdlc/engine.ts';
import { RealPmAgentService, RealTaskExecutor, inspectGitRepoInfo } from '../sdlc/executor.ts';
import { CliUsageMonitor } from '../usage/quota-monitor.ts';
import { QuotaResumeScheduler } from '../usage/resume-scheduler.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export interface DaemonServerOptions {
  repoRoot: string;
  dbPath?: string;
  webRoot?: string;
  host?: string;
  port?: number;
}

export interface RunningDaemonServer {
  host: string;
  port: number;
  url: string;
  store: FactoryStore;
  usageMonitor: CliUsageMonitor;
  resumeScheduler: QuotaResumeScheduler;
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(`${JSON.stringify(body)}\n`, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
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
  const host = opts.host ?? '0.0.0.0';
  const port = opts.port ?? 4310;

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = opts.webRoot ?? path.resolve(__dirname, '../../../web');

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

  const buildEnrichedTasks = () => {
    const rawTasks = store.listTasks();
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
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        const pathname = url.pathname;
        const method = req.method ?? 'GET';

        if (pathname === '/health' && method === 'GET') {
          sendJson(res, 200, { ok: true, app: 'software-factory-daemon', mode: 'real' });
          return;
        }

        if (pathname === '/api/stream' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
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

        // Create & launch a real Task directly in an isolated git worktree
        if (pathname === '/api/tasks' && method === 'POST') {
          const body = await readJsonBody(req);
          const projectId = String(body.projectId ?? store.listProjects()[0]?.id ?? '');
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

        // Task live events, real worktree diff, decisions, delete
        const taskSubMatch = pathname.match(/^\/api\/tasks\/([^/]+)(\/events|\/diff|\/decisions)?$/);
        if (taskSubMatch) {
          const taskId = decodeURIComponent(taskSubMatch[1]!);
          const sub = taskSubMatch[2] ?? '';

          if (method === 'DELETE' && sub === '') {
            await executor.deleteTask(taskId);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (method === 'GET' && sub === '/events') {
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
              void executor.executeStage(taskId, task.currentStageId, {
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
                void executor.executeStage(taskId, task.currentStageId, {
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
                void executor.executeStage(taskId, nextStage.id);
                payload = { ok: true, taskId, action, nextStageId: nextStage.id };
              } else {
                const mergeRes = await executor.mergeTask(taskId);
                payload = { ok: mergeRes.status === 'merged', taskId, action: 'merge', mergeResult: mergeRes };
              }
            } else if (action === 'bounce_build') {
              const buildStage = enabledStages.find((s) => s.kind === 'build') ?? enabledStages[0]!;
              void executor.executeStage(taskId, buildStage.id, {
                steerPrompt: 'Pre-Gate verification checks failed. Fix the failing tests/lint issues cleanly in this worktree.',
              });
              payload = { ok: true, taskId, action, nextStageId: buildStage.id };
            } else if (action === 'retry_stage') {
              void executor.executeStage(taskId, task.currentStageId);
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
            const rawPreset = String(body.preset ?? 'zazen_factory');
            const preset: BuiltinPipelinePreset =
              rawPreset === 'solo' || rawPreset === 'strict' || rawPreset === 'production' || rawPreset === 'zazen_factory'
                ? rawPreset
                : 'zazen_factory';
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
          const transport = body.transport === 'http' ? 'http' : 'stdio';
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
            url: typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined,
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
            const updated = McpConnectorSpecSchema.parse({
              ...existing,
              name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
              description: typeof body.description === 'string' ? body.description.trim() : existing.description,
              transport: body.transport === 'http' ? 'http' : body.transport === 'stdio' ? 'stdio' : existing.transport,
              command: typeof body.command === 'string' ? body.command.trim() || undefined : existing.command,
              url: typeof body.url === 'string' ? body.url.trim() || undefined : existing.url,
              enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
              updatedAt: new Date().toISOString(),
            });
            const saved = store.upsertMcpConnector(updated);
            broadcast('state.changed', { reason: 'mcp.updated', id: saved.id });
            sendJson(res, 200, { mcpConnector: saved });
            return;
          }
          if (method === 'DELETE') {
            store.deleteMcpConnector(mcpId);
            broadcast('state.changed', { reason: 'mcp.deleted', id: mcpId });
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        // Memory CRUD
        if (pathname === '/api/memory' && method === 'GET') {
          const projectId = url.searchParams.get('projectId') ?? undefined;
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
        const memMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
        if (memMatch && method === 'DELETE') {
          store.deleteMemoryCard(decodeURIComponent(memMatch[1]!));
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

        // Global Settings
        if (pathname === '/api/settings' && method === 'GET') {
          sendJson(res, 200, {
            settings: store.getGlobalSettings() ?? {},
            detectedClis: detectInstalledClis(),
            availableModels: listAvailableModels(),
          });
          return;
        }
        if (pathname === '/api/settings' && method === 'PUT') {
          const body = await readJsonBody(req);
          const merged = { ...(store.getGlobalSettings() ?? {}), ...body };
          store.saveGlobalSettings(merged);
          broadcast('state.changed', { reason: 'settings.updated' });
          sendJson(res, 200, { settings: merged });
          return;
        }

        // Static UI files
        const relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const candidate = path.resolve(webRoot, relFile);
        const targetFile =
          candidate.startsWith(webRoot) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            ? candidate
            : path.join(webRoot, 'index.html');

        if (!fs.existsSync(targetFile)) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }

        const ext = path.extname(targetFile);
        const content = fs.readFileSync(targetFile);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Content-Length': String(content.length),
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        });
        res.end(content);
      } catch (err) {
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

  return {
    host,
    port: actualPort,
    url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${actualPort}`,
    store,
    usageMonitor,
    resumeScheduler,
    async close() {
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
