import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TaskSpecSchema,
  type AgentBenchEntry,
  type CanonicalEventEnvelope,
  type StageSpec,
  type TaskSpec,
  type WorkflowConfig,
} from '../../../schemas/src/index.ts';
import { packKvCachePrompt } from '../context/prompt-packer.ts';
import { buildRepoMap } from '../context/repo-map.ts';
import type { FactoryStore } from '../db/store.ts';
import { AgyNativeDriver } from '../drivers/agy-native.ts';
import {
  buildDefaultBenchFromInstalledClis,
  createDriverForBenchEntry,
  listAvailableModels,
} from '../drivers/registry.ts';
import { buildEnvelope, makeId, type AgentDriver, type McpServerInjection } from '../drivers/types.ts';
import type { ProcessSupervisor } from '../process/supervisor.ts';
import { HandoffSerializer } from '../relay/handoff.ts';
import { TaskExecutionLedger } from '../relay/ledger.ts';
import { HARDENED_GIT_FLAGS, WorktreeManager } from '../worktree/manager.ts';
import type { CliUsageMonitor } from '../usage/quota-monitor.ts';
import type { QuotaResumeScheduler } from '../usage/resume-scheduler.ts';
import type { SdlcEngine } from './engine.ts';
import { SerializedMergeQueue, type MergeQueueResult } from './merge-queue.ts';
import { runDeterministicPreGateAsync, type PreGateCommand } from './pre-gate.ts';

export interface LiveWorktreeDiff {
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  files: Array<{
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
    unifiedDiff: string;
  }>;
}

export interface RealExecutorHooks {
  broadcast: (event: string, data: unknown) => void;
  usageMonitor?: CliUsageMonitor;
  resumeScheduler?: QuotaResumeScheduler;
}

function parseGitDiffByFile(rawDiff: string): LiveWorktreeDiff['files'] {
  if (!rawDiff.trim()) return [];
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);
  const files: LiveWorktreeDiff['files'] = [];

  for (const chunk of chunks) {
    const full = `diff --git ${chunk}`;
    const headerMatch = chunk.match(/^a\/(.+?)\s+b\/(.+?)\r?\n/);
    const filePath = headerMatch?.[2] ?? 'unknown';
    let status: 'added' | 'modified' | 'deleted' | 'renamed' = 'modified';
    if (chunk.includes('\nnew file mode ')) status = 'added';
    else if (chunk.includes('\ndeleted file mode ')) status = 'deleted';
    else if (chunk.includes('\nrename from ')) status = 'renamed';

    let additions = 0;
    let deletions = 0;
    for (const line of full.split(/\r?\n/)) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }

    files.push({
      path: filePath,
      status,
      additions,
      deletions,
      unifiedDiff: full.slice(0, 24_000),
    });
  }
  return files;
}

export function inspectGitRepoInfo(repoPath: string): {
  isGitRepo: boolean;
  branch: string | null;
  headSha: string | null;
  dirtyCount: number;
} {
  if (!fs.existsSync(repoPath)) {
    return { isGitRepo: false, branch: null, headSha: null, dirtyCount: 0 };
  }
  try {
    const git = (args: string[]) =>
      execFileSync('git', [...HARDENED_GIT_FLAGS, ...args], {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const inside = git(['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return { isGitRepo: false, branch: null, headSha: null, dirtyCount: 0 };
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const headSha = git(['rev-parse', '--short', 'HEAD']);
    const status = execFileSync('git', [...HARDENED_GIT_FLAGS, 'status', '--porcelain'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\r?\n$/, '');
    const dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
    return { isGitRepo: true, branch, headSha, dirtyCount };
  } catch {
    return { isGitRepo: false, branch: null, headSha: null, dirtyCount: 0 };
  }
}

/**
 * Real Product Manager Agent Service:
 * Runs real non-technical PM turns using an installed CLI agent (`agy --mode plan`, etc.)
 * with strict project-isolated SQLite Product Memory and persistent conversation continuity.
 * Zero canned responses.
 */
const MCP_SERVER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../pm/mcp-server.ts',
);

const MAX_SKILL_FILE_BYTES = 8 * 1024;
const MAX_DIFF_EVENT_BYTES = 64 * 1024;

function isPathContainedIn(targetPath: string, rootDir: string): boolean {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const lstat = fs.lstatSync(targetPath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return false;
    const realTarget = fs.realpathSync(targetPath);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

function readSkillSourceSafely(sourcePath: string | undefined, allowedRoots: string[]): string | null {
  if (!sourcePath) return null;
  const trimmed = sourcePath.trim();
  if (!trimmed) return null;
  for (const root of allowedRoots) {
    const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(root, trimmed);
    if (!isPathContainedIn(candidate, root)) continue;
    try {
      const fd = fs.openSync(candidate, 'r');
      try {
        const buf = Buffer.alloc(MAX_SKILL_FILE_BYTES);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_SKILL_FILE_BYTES, 0);
        const text = buf.subarray(0, bytesRead).toString('utf8').trim();
        return text || null;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  return null;
}

function ensureRepoHasInitialCommit(repoPath: string): void {
  const info = inspectGitRepoInfo(repoPath);
  if (!info.isGitRepo) {
    // Double-check if it's a freshly initialized git repo with 0 commits
    try {
      const inside = execFileSync(
        'git',
        [...HARDENED_GIT_FLAGS, 'rev-parse', '--is-inside-work-tree'],
        { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      if (inside === 'true') {
        throw new Error(
          `Repository "${repoPath}" has no commits yet. Make an initial commit on main before launching tasks.`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('no commits yet')) throw err;
    }
    throw new Error(`Directory "${repoPath}" is not a git repository.`);
  }
}

function capDiffFilesForEvent(files: LiveWorktreeDiff['files']): {
  files: LiveWorktreeDiff['files'];
  truncated: boolean;
} {
  const kept: LiveWorktreeDiff['files'] = [];
  let used = 256;
  let truncated = false;
  for (const f of files) {
    const size = Buffer.byteLength(JSON.stringify(f), 'utf8');
    if (used + size <= MAX_DIFF_EVENT_BYTES) {
      kept.push(f);
      used += size + 1;
      continue;
    }
    const rem = MAX_DIFF_EVENT_BYTES - used - 180;
    if (rem > 200) {
      const partial = {
        ...f,
        unifiedDiff: `${f.unifiedDiff.slice(0, rem)}\n... [truncated to stay within 64 KB event limit]`,
      };
      if (used + Buffer.byteLength(JSON.stringify(partial), 'utf8') <= MAX_DIFF_EVENT_BYTES) {
        kept.push(partial);
      }
    }
    truncated = true;
    break;
  }
  if (kept.length < files.length) truncated = true;
  return { files: kept, truncated };
}

const SEVERITY_RANK: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function detectLaneBlockingVerdict(
  text: string,
  blocksMergeOnSeverity: 'critical' | 'high' | 'medium' | 'none' = 'high',
): string | null {
  if (!text.trim()) return null;

  // Explicit failure/changes-requested verdicts (avoid negated forms like "no request changes")
  if (
    /\b(CHANGES[_\s]REQUESTED|REQUEST(?:ING)?\s+CHANGES|VERDICT\s*:\s*FAIL)\b/i.test(text) &&
    !/\bno\s+changes\s+requested\b/i.test(text)
  ) {
    return 'Requested changes';
  }
  if (/^\s*(?:[#*-]+\s*)?(?:status|verdict|recommendation)\s*:\s*(?:FAIL|REJECT|BLOCK)\b/im.test(text)) {
    return 'Verdict: FAIL';
  }

  const threshold = SEVERITY_RANK[blocksMergeOnSeverity] ?? 3;
  if (threshold <= 0) return null;

  // Look for explicit finding lines declaring severity: critical|high|medium (ignoring "none" / "0 critical" / "no high")
  const severityRegex = /\b(?:severity\s*[:=]\s*|\[\s*)(CRITICAL|HIGH|MEDIUM)\b/gi;
  for (const m of text.matchAll(severityRegex)) {
    const sev = m[1]!.toLowerCase();
    const rank = SEVERITY_RANK[sev] ?? 0;
    if (rank >= threshold) {
      const start = Math.max(0, (m.index ?? 0) - 24);
      const prefix = text.slice(start, m.index ?? 0);
      if (/\b(?:no|zero|0|without)\s+$/i.test(prefix)) continue;
      return `Blocking ${sev.toUpperCase()} severity finding`;
    }
  }
  return null;
}

export class RealPmAgentService {
  private readonly store: FactoryStore;
  private readonly supervisor: ProcessSupervisor;
  private readonly hooks: RealExecutorHooks;
  private readonly activePmRuns = new Map<
    string,
    { driver: AgentDriver | null; startedAt: string; phase: string; model: string; liveText: string; aborted: boolean }
  >();
  private readonly pmMutexes = new Map<string, Promise<unknown>>();

  constructor(store: FactoryStore, supervisor: ProcessSupervisor, hooks: RealExecutorHooks) {
    this.store = store;
    this.supervisor = supervisor;
    this.hooks = hooks;
  }

  public isBusy(projectId: string): boolean {
    return this.activePmRuns.has(projectId);
  }

  public getActiveState(projectId: string): {
    thinking: boolean;
    startedAt: string | null;
    phase: string | null;
    model: string | null;
    liveText: string;
  } {
    const run = this.activePmRuns.get(projectId);
    if (!run) return { thinking: false, startedAt: null, phase: null, model: null, liveText: '' };
    return {
      thinking: true,
      startedAt: run.startedAt,
      phase: run.phase,
      model: run.model,
      liveText: run.liveText,
    };
  }

  public async abortTurn(projectId: string): Promise<boolean> {
    const run = this.activePmRuns.get(projectId);
    if (!run) return false;
    run.aborted = true;
    if (run.driver) {
      await run.driver.abort();
      await run.driver.stop();
    }
    this.activePmRuns.delete(projectId);
    this.hooks.broadcast('pm.updated', { projectId, thinking: false });
    return true;
  }

  public async sendMessage(
    projectId: string,
    userText: string,
    opts?: { model?: string },
  ): Promise<{ userMessageId: string; pmMessageId: string; content: string; bullets: string[]; suggestedTitle: string | null }> {
    // Per-project mutex prevents concurrent double-clicks from leaking orphan processes
    // or racing on pmConversationId updates.
    const prev = this.pmMutexes.get(projectId) ?? Promise.resolve();
    const next = prev.then(
      () => this.sendMessageUnlocked(projectId, userText, opts),
      () => this.sendMessageUnlocked(projectId, userText, opts),
    );
    const tail = next.catch(() => undefined);
    this.pmMutexes.set(projectId, tail);
    try {
      return await next;
    } finally {
      if (this.pmMutexes.get(projectId) === tail) {
        this.pmMutexes.delete(projectId);
      }
    }
  }

  private async sendMessageUnlocked(
    projectId: string,
    userText: string,
    opts?: { model?: string },
  ): Promise<{ userMessageId: string; pmMessageId: string; content: string; bullets: string[]; suggestedTitle: string | null }> {
    const proj = this.store.listProjects().find((p) => p.id === projectId);
    if (!proj) throw new Error(`Project "${projectId}" not found.`);

    const bench = buildDefaultBenchFromInstalledClis();
    if (bench.length === 0) {
      throw new Error('No coding agent CLI installed on this machine. Install agy, claude, codex, opencode, or gemini and verify via `factory doctor`.');
    }

    const userMessageId = makeId('pm-u');
    this.store.appendPmMessage({
      id: userMessageId,
      projectId,
      role: 'user',
      content: userText.trim(),
    });

    const productRules = this.store
      .listMemoryCards(projectId)
      .filter((m) => m.tier === 'product' || m.tier === 'taste');
    const history = this.store.listPmMessages(projectId).slice(-8);

    const primary = bench[0]!;
    const models = listAvailableModels({ fast: true });
    const fastDefaultModel =
      opts?.model ??
      (this.store.getGlobalSettings<{ pmModel?: string }>()?.pmModel ||
        models.find((m) => m.id === 'gemini-3.8-flash-medium')?.id ||
        models.find((m) => m.id === 'gemini-3.8-flash-low')?.id ||
        primary.model);

    const pmPrompt = [
      `You are the Product Manager for project "${proj.name}".`,
      `STRICT RULES:`,
      `1. Focus ONLY on WHAT we are building, WHY it matters, user flows, edge cases, and observable outcomes.`,
      `2. Do NOT discuss code, file paths, frameworks, database tables, or software architecture.`,
      `3. Be crisp, concise, and practical (short paragraphs + bulleted user outcomes when scoping a feature).`,
      `4. Do NOT invoke file editing or terminal tools — reply directly in plain Markdown.`,
      '',
      `ACTIVE PRODUCT MEMORY (${productRules.length} rules):`,
      ...(productRules.length > 0
        ? productRules.map((m) => `- [${m.id}|${m.tier}] ${m.text}`)
        : ['- (No product rules saved yet — learn from the user as we go.)']),
      '',
      ...(proj.pmConversationId
        ? [`USER MESSAGE:\n${userText.trim()}`]
        : [
            `RECENT CONVERSATION:`,
            ...history.map((h) => `${h.role === 'user' ? 'User' : 'PM'}: ${h.content}`),
          ]),
    ].join('\n');

    const startedAt = new Date().toISOString();
    const runState = {
      driver: null as AgentDriver | null,
      startedAt,
      phase: `Starting ${primary.id}…`,
      model: fastDefaultModel ?? primary.id,
      liveText: '',
      aborted: false,
    };
    this.activePmRuns.set(projectId, runState);
    this.hooks.broadcast('pm.status', {
      projectId,
      thinking: true,
      startedAt,
      phase: runState.phase,
      model: runState.model,
    });
    this.hooks.broadcast('pm.updated', { projectId, thinking: true });

    let replyText = '';
    let errorDetail = '';
    const attemptId = makeId('pm-att');

    try {
      const driver = createDriverForBenchEntry({ ...primary, model: fastDefaultModel }, this.supervisor, this.store);
      runState.driver = driver;
      const unsub = driver.onEvent((ev) => {
        if (ev.payload.type === 'attempt.started') {
          runState.phase = `Waiting for ${runState.model}…`;
          this.hooks.broadcast('pm.status', { projectId, thinking: true, startedAt, phase: runState.phase, model: runState.model });
        } else if (ev.payload.type === 'thinking.delta') {
          if (runState.phase !== 'Reasoning…') {
            runState.phase = 'Reasoning…';
            this.hooks.broadcast('pm.status', { projectId, thinking: true, startedAt, phase: runState.phase, model: runState.model });
          }
        } else if (ev.payload.type === 'message.assistant.delta') {
          runState.phase = 'Streaming response…';
          runState.liveText += ev.payload.text;
          this.hooks.broadcast('pm.delta', { projectId, delta: ev.payload.text, phase: runState.phase });
        } else if (ev.payload.type === 'message.assistant.completed') {
          replyText = ev.payload.text;
          runState.liveText = ev.payload.text;
        } else if (ev.payload.type === 'telemetry.usage') {
          this.hooks.usageMonitor?.recordUsageTelemetry({
            cliId: primary.id,
            model: fastDefaultModel,
            taskId: `pm-${projectId}`,
            stageId: 'product',
            inputTokens: ev.payload.inputTokens,
            outputTokens: ev.payload.outputTokens,
            cacheReadTokens: ev.payload.cacheReadTokens,
            costUsd: ev.payload.costUsd,
          });
        } else if (ev.payload.type === 'rate_limit.signal') {
          this.hooks.usageMonitor?.recordWireRateLimitSignal(primary.id, ev.payload as Parameters<CliUsageMonitor['recordWireRateLimitSignal']>[1]);
        } else if (ev.payload.type === 'attempt.ended' && ev.payload.error?.message) {
          errorDetail = ev.payload.error.message;
        }
      });

      const sessionCfg = {
        taskId: `pm-${projectId}`,
        stageId: 'product',
        attemptId,
        cwd: proj.repoPath,
        baseCommit: 'HEAD',
        binary: primary.binary,
        args: primary.args,
        agentName: primary.id,
        model: fastDefaultModel,
        allowedPaths: [],
        ...(driver instanceof AgyNativeDriver
          ? { agyMode: 'plan' as const, resumeConversationId: proj.pmConversationId ?? undefined }
          : {}),
      };

      await driver.startSession(sessionCfg);
      await driver.sendTurn(pmPrompt);
      unsub();

      if (driver instanceof AgyNativeDriver && driver.getConversationId()) {
        this.store.setProjectPmConversationId(projectId, driver.getConversationId()!);
      }
      await driver.stop();
    } finally {
      this.activePmRuns.delete(projectId);
    }

    if (runState.aborted) {
      this.hooks.broadcast('pm.updated', { projectId, thinking: false });
      return {
        userMessageId,
        pmMessageId: '',
        content: '(Cancelled by user)',
        bullets: [],
        suggestedTitle: null,
      };
    }

    const finalContent =
      replyText.trim() ||
      (errorDetail
        ? `CLI agent error: ${errorDetail}`
        : '(Agent returned an empty response — check CLI authentication via `factory doctor`.)');
    const bullets = finalContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[-*•]\s+/.test(l) || /^\d+\.\s+/.test(l))
      .map((l) => l.replace(/^([-*•]|\d+\.)\s+/, '').trim())
      .slice(0, 6);

    const suggestedTitle = userText.trim().length > 72 ? `${userText.trim().slice(0, 69)}...` : userText.trim();
    const pmMessageId = makeId('pm-a');
    this.store.appendPmMessage({
      id: pmMessageId,
      projectId,
      role: 'pm',
      content: finalContent,
      bullets,
      suggestedTitle,
    });

    this.hooks.broadcast('pm.updated', { projectId, thinking: false });
    return { userMessageId, pmMessageId, content: finalContent, bullets, suggestedTitle };
  }
}

/**
 * Real End-to-End Task Executor:
 * Runs real CLI coding agents inside real isolated git worktrees across Plan -> Build -> Review -> Merge.
 * Streams real events into SQLite + SSE, reads real git diffs from disk, supports live abort,
 * real agent swap (checkpoint + HANDOFF.md), and SerializedMergeQueue landing.
 */
export class RealTaskExecutor {
  private readonly store: FactoryStore;
  private readonly supervisor: ProcessSupervisor;
  private readonly sdlc: SdlcEngine;
  private readonly hooks: RealExecutorHooks;
  private readonly runningDrivers = new Map<
    string,
    { stageId: string; benchIndex: number; agentId: string; drivers: Set<AgentDriver> }
  >();
  private readonly mergeQueues = new Map<string, SerializedMergeQueue>();

  constructor(
    store: FactoryStore,
    supervisor: ProcessSupervisor,
    sdlc: SdlcEngine,
    hooks: RealExecutorHooks,
  ) {
    this.store = store;
    this.supervisor = supervisor;
    this.sdlc = sdlc;
    this.hooks = hooks;
  }

  public isTaskRunning(taskId: string): boolean {
    return this.runningDrivers.has(taskId);
  }

  private getMergeQueue(projectId: string, repoPath: string, worktrees: WorktreeManager): SerializedMergeQueue {
    const existing = this.mergeQueues.get(projectId);
    if (existing) return existing;
    const queue = new SerializedMergeQueue(repoPath, worktrees, this.store);
    this.mergeQueues.set(projectId, queue);
    return queue;
  }

  private launchStageBackground(
    taskId: string,
    stageId: string,
    opts?: Parameters<RealTaskExecutor['executeStage']>[2],
  ): void {
    void this.executeStage(taskId, stageId, opts).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        this.store.openEscalation({
          id: makeId('esc'),
          taskId,
          stageId,
          kind: 'circuit_breaker',
          glowKind: 'rose_alert',
          title: `Stage "${stageId}" Failed Unexpectedly`,
          promptMd: msg,
          options: [{ id: 'retry', label: 'Retry Stage', recommended: true }],
        });
        this.store.updateTaskStatus(taskId, 'waiting_human', stageId);
      } catch {
        // best effort state transition
      }
      this.hooks.broadcast('state.changed', { reason: 'stage.error', taskId, stageId, error: msg });
    });
  }

  private getWorktreeManager(projectId: string): WorktreeManager {
    const proj = this.store.listProjects().find((p) => p.id === projectId);
    if (!proj) throw new Error(`Project "${projectId}" not found.`);
    return new WorktreeManager(proj.repoPath, this.store);
  }

  public async launchNewTask(input: {
    projectId: string;
    title: string;
    goal: string;
    acceptanceCriteria?: string[];
    allowedPaths?: string[];
    stageId?: string;
    sourcePmMessageId?: string;
    autoStart?: boolean;
  }): Promise<TaskSpec> {
    const proj = this.store.listProjects().find((p) => p.id === input.projectId);
    if (!proj) throw new Error(`Project "${input.projectId}" not found.`);

    ensureRepoHasInitialCommit(proj.repoPath);

    const pipeline = this.sdlc.ensureDefaultPipeline(input.projectId);
    const entryStage =
      pipeline.stages.find((s) => s.id === (input.stageId || pipeline.entryStageId) && s.enabled) ??
      pipeline.stages.find((s) => s.enabled) ??
      pipeline.stages[0]!;

    const now = new Date().toISOString();
    const seqNum = this.store.listTasks().length + 1;
    let taskId = `SF-${seqNum}`;
    if (this.store.getTask(taskId)) {
      taskId = `SF-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    }

    const worktrees = new WorktreeManager(proj.repoPath, this.store);
    const wt = await worktrees.create(taskId);

    const spec = TaskSpecSchema.parse({
      id: taskId,
      projectId: input.projectId,
      title: input.title.trim(),
      goal: input.goal.trim(),
      acceptanceCriteria: (input.acceptanceCriteria?.length ? input.acceptanceCriteria : [input.goal.trim()]).map(
        (stmt, i) => ({
          reqCode: `AC-${i + 1}`,
          earsPattern: 'event_driven' as const,
          statement: stmt,
        }),
      ),
      allowedPaths: input.allowedPaths?.length ? input.allowedPaths : ['**'],
      riskLevel: 'low',
      status: 'running',
      currentStageId: entryStage.id,
      createdAt: now,
      updatedAt: now,
    });

    this.store.upsertTask(spec, { path: wt.worktreePath, branch: wt.branch });
    this.store.updateTaskRuntimeMeta(taskId, {
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branch,
      baseCommit: wt.baseCommit,
    });

    if (input.sourcePmMessageId) {
      this.store.markPmMessageLaunched(input.sourcePmMessageId, taskId);
    }

    this.hooks.broadcast('state.changed', { reason: 'task.created', taskId });

    if (input.autoStart !== false) {
      this.launchStageBackground(taskId, entryStage.id);
    }

    return spec;
  }

  public async executeStage(
    taskId: string,
    stageId: string,
    opts?: {
      steerPrompt?: string;
      benchIndex?: number;
      handoffMarkdown?: string;
      modelOverride?: string;
      modeOverride?: 'plan' | 'accept-edits' | 'auto';
      diffComment?: { filePath: string; lineNumber?: number; text: string };
    },
  ): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);

    const proj = this.store.listProjects().find((p) => p.id === task.projectId);
    if (!proj) throw new Error(`Project "${task.projectId}" not found.`);

    if (this.runningDrivers.has(taskId)) {
      await this.abortTask(taskId);
    }

    const pipeline = this.sdlc.ensureDefaultPipeline(task.projectId);
    const stage = pipeline.stages.find((s) => s.id === stageId);
    if (!stage) throw new Error(`Stage "${stageId}" not found.`);

    ensureRepoHasInitialCommit(proj.repoPath);

    const worktrees = new WorktreeManager(proj.repoPath, this.store);
    const wt = await worktrees.create(taskId);
    const baseCommit = task.baseCommit || wt.baseCommit;
    this.store.updateTaskRuntimeMeta(taskId, {
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branch,
      baseCommit,
    });

    // Resolve open escalations before running
    for (const esc of this.store.listOpenEscalations(taskId)) {
      this.store.resolveEscalation(esc.id, { resumed: true });
    }

    this.store.updateTaskStatus(taskId, 'running', stage.id);
    this.hooks.broadcast('state.changed', { reason: 'stage.started', taskId, stageId: stage.id });

    // Identify deterministic 0-token gate stages (e.g. zazen_factory `gate` stage)
    const isDeterministicGateStage =
      stage.id === 'gate' || (stage.kind === 'custom' && (stage.preGateCommands?.length ?? 0) > 0);
    const enabledSubagents = (stage.subagents ?? []).filter((s) => s.enabled);

    // Review & deterministic Gate stages: ALWAYS run async 0-Token Deterministic Pre-Gate FIRST!
    if (stage.kind === 'review' || isDeterministicGateStage) {
      const preGate = await runDeterministicPreGateAsync({
        worktreePath: wt.worktreePath,
        baseCommit,
        allowedPaths: task.allowedPaths,
        forbiddenPaths: task.forbiddenPaths,
        commands: stage.preGateCommands ?? [],
        extraEnv: wt.runtime.env,
      });

      const summaryLines = preGate.checks.map(
        (c) => `${c.passed ? '[PASS]' : '[FAIL]'} ${c.name} (${c.durationMs}ms)${c.stderrExcerpt ? `\n${c.stderrExcerpt.slice(0, 600)}` : ''}`,
      );
      this.appendAndBroadcast(
        taskId,
        stage.id,
        makeId('gate'),
        { kind: 'system' },
        {
          type: 'message.assistant.completed',
          turnId: makeId('turn'),
          stopReason: 'end_turn',
          text: `0-Token Deterministic ${isDeterministicGateStage ? 'Quality Gate' : 'Pre-Gate'} (${preGate.allPassed ? 'PASSED' : 'FAILED'}):\n${summaryLines.join('\n')}`,
        },
      );

      if (!preGate.allPassed) {
        this.store.openEscalation({
          id: makeId('esc'),
          taskId,
          stageId: stage.id,
          kind: 'review_limit',
          glowKind: 'rose_alert',
          title: isDeterministicGateStage
            ? 'Quality Gate Failed (0 Tokens Spent)'
            : 'Pre-Gate Failed (0 Reviewer Tokens Spent)',
          promptMd: preGate.failedSummary.slice(0, 1400),
          options: [
            { id: 'bounce_build', label: 'Send Failures Back to Build', recommended: true },
          ],
        });
        this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
        this.hooks.broadcast('state.changed', { reason: 'pregate.failed', taskId });
        return;
      }

      // Pure deterministic gate stage (no LLM review lanes): advance cleanly with 0 tokens spent!
      if (isDeterministicGateStage && enabledSubagents.length === 0) {
        if (stage.exitGate.mode === 'always_human') {
          this.store.openEscalation({
            id: makeId('esc'),
            taskId,
            stageId: stage.id,
            kind: 'plan_approval',
            glowKind: 'indigo_gate',
            title: `${stage.name} Passed (0 Tokens) — Approve to Continue`,
            promptMd: 'All deterministic gate checks passed. Approve to advance to the next stage.',
            options: [{ id: 'approve', label: 'Approve & Advance', recommended: true }],
          });
          this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
          this.hooks.broadcast('state.changed', { reason: 'stage.completed', taskId, stageId: stage.id });
          return;
        }
        const enabledStages = pipeline.stages.filter((s) => s.enabled);
        const curIdx = enabledStages.findIndex((s) => s.id === stage.id);
        const nextStage = curIdx >= 0 && curIdx < enabledStages.length - 1 ? enabledStages[curIdx + 1] : null;
        if (nextStage && nextStage.kind !== 'deploy') {
          this.launchStageBackground(taskId, nextStage.id);
          return;
        }
        this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
        this.hooks.broadcast('state.changed', { reason: 'stage.completed', taskId, stageId: stage.id });
        return;
      }
    }

    // Resolve live installed bench
    const installedBench = buildDefaultBenchFromInstalledClis();
    const usableBench = this.resolveExecutableBench(stage, installedBench);
    if (usableBench.length === 0) {
      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: stage.id,
        kind: 'circuit_breaker',
        glowKind: 'rose_alert',
        title: 'No Installed CLI Agent Available for This Stage',
        promptMd:
          'None of the CLIs configured on this stage bench were found on PATH. Open Stage Settings to select an installed CLI (e.g., `agy`) or install `claude` / `codex`.',
        options: [],
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
      this.hooks.broadcast('state.changed', { reason: 'bench.missing', taskId });
      return;
    }

    const startIdx = opts?.benchIndex ?? 0;
    const baseBenchEntry = usableBench[startIdx % usableBench.length]!;
    const benchEntry: AgentBenchEntry = opts?.modelOverride
      ? { ...baseBenchEntry, model: opts.modelOverride }
      : baseBenchEntry;
    const attemptId = makeId('att');
    const ledger = new TaskExecutionLedger();

    // Build KV-cache-ordered prompt with real Repo Map + active Memory Cards + live Diff
    const repoMap = buildRepoMap(wt.worktreePath, this.store, {
      projectId: task.projectId,
      maxTokens: 1400,
      focusPaths: task.allowedPaths,
    });
    const allActiveMem = this.store.listMemoryCards(task.projectId);
    const tasteRules = allActiveMem.filter((m) => m.tier === 'taste');
    const scopedRules = allActiveMem.filter((m) => m.tier !== 'taste');

    const liveDiff = this.getLiveWorktreeDiff(taskId);
    const diffContext =
      stage.kind === 'review' && liveDiff.files.length > 0
        ? `\n\nCURRENT WORKTREE GIT DIFF:\n${liveDiff.files.map((f) => f.unifiedDiff).join('\n\n').slice(0, 12_000)}`
        : '';

    const effectiveSteer = opts?.diffComment
      ? `Inline Diff Review Comment on \`${opts.diffComment.filePath}${opts.diffComment.lineNumber ? `:${opts.diffComment.lineNumber}` : ''}\`:\n${opts.diffComment.text}\n\nAddress this feedback directly in the worktree and re-run verification.`
      : opts?.steerPrompt;

    const turnInstruction =
      effectiveSteer ??
      (stage.kind === 'plan'
        ? `Analyze the Repository Map and Task Contract provided above and produce a concise implementation plan (<=5 bullets), exact files to modify, and verification plan for "${task.title}". Reply directly in Markdown — do NOT invoke shell commands or edit files.`
        : stage.kind === 'review'
          ? `Review the Git Diff provided below strictly against the Task Contract, security best practices, and active memory rules. Reply directly in Markdown with concrete findings (severity: none/low/medium/high/critical) and an Approve or Request Changes recommendation — do NOT run shell commands or modify files.${diffContext}`
          : `Implement "${task.title}" cleanly inside this git worktree (${wt.worktreePath}), respecting allowed_paths [${task.allowedPaths.join(', ')}]. Write the real code and automated tests, run the verification tests via shell commands, and report exact pass/fail results.`);

    const allowedSkillRoots = [wt.worktreePath, proj.repoPath];
    const formatSkillsAndMcps = (skillIds?: string[], mcpIds?: string[]): string => {
      const blocks: string[] = [];
      if (skillIds && skillIds.length > 0) {
        const allSkills = this.store.listSkills(true);
        const matched = skillIds
          .map((id) => allSkills.find((s) => s.id === id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s));
        if (matched.length > 0) {
          blocks.push(
            '## Attached Skills\n' +
              matched
                .map((s) => {
                  const fileBody = readSkillSourceSafely(s.sourcePath, allowedSkillRoots);
                  const body = fileBody
                    ? `${s.instructions ? `${s.instructions}\n\n` : ''}${fileBody}`
                    : s.instructions || s.description;
                  return `- **${s.name}** (\`${s.id}\`): ${body}`;
                })
                .join('\n'),
          );
        }
      }
      if (mcpIds && mcpIds.length > 0) {
        const allMcps = this.store.listMcpConnectors(true);
        const matched = mcpIds
          .map((id) => allMcps.find((m) => m.id === id))
          .filter((m): m is NonNullable<typeof m> => Boolean(m));
        if (matched.length > 0) {
          blocks.push(
            '## Configured MCP Connectors (prompt metadata only — live tool server attached only on MCP-capable drivers)\n' +
              matched
                .map((m) => {
                  const target = m.transport === 'http' ? m.url || '' : [m.command, ...(m.args ?? [])].filter(Boolean).join(' ');
                  return `- **${m.name}** (\`${m.id}\`, ${m.transport}${target ? ` · \`${target}\`` : ''}): ${m.description}`;
                })
                .join('\n'),
          );
        }
      }
      return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}` : '';
    };

    const mcpServersForSession: McpServerInjection[] = fs.existsSync(MCP_SERVER_SCRIPT)
      ? [
          {
            name: 'software-factory-mcp',
            command: process.execPath,
            args: [
              MCP_SERVER_SCRIPT,
              '--repo',
              proj.repoPath,
              '--project',
              task.projectId,
              '--task',
              taskId,
              '--stage',
              stage.id,
            ],
          },
        ]
      : [];

    // Parallel Sub-Agent Review Lanes (fresh-context reviewers running side-by-side)
    if (
      stage.kind === 'review' &&
      stage.executionMode === 'parallel_subagents' &&
      enabledSubagents.length > 0 &&
      !effectiveSteer
    ) {
      const lanes = enabledSubagents.slice(0, 4);
      const laneErrors: string[] = [];
      const laneBlockers: string[] = [];
      const laneSummaries: string[] = [];
      const laneDriverSet = new Set<AgentDriver>();
      this.runningDrivers.set(taskId, {
        stageId: stage.id,
        benchIndex: startIdx,
        agentId: benchEntry.id,
        drivers: laneDriverSet,
      });
      this.hooks.broadcast('state.changed', { reason: 'agent.running', taskId });

      try {
        await Promise.all(
          lanes.map(async (sub) => {
            const requestedSubModel = sub.model || (sub as { modelOverride?: string }).modelOverride;
            const laneBench: AgentBenchEntry = requestedSubModel
              ? { ...benchEntry, model: requestedSubModel }
              : benchEntry;
            const laneDriver = createDriverForBenchEntry(laneBench, this.supervisor, this.store);
            laneDriverSet.add(laneDriver);
            const laneAttempt = makeId(`lane-${sub.id.slice(0, 6)}`);
            const subSkillMcpCtx = formatSkillsAndMcps(
              sub.skillIds?.length ? sub.skillIds : stage.skillIds,
              sub.mcpConnectorIds?.length ? sub.mcpConnectorIds : stage.mcpConnectorIds,
            );
            const lanePacked = packKvCachePrompt({
              roleSystemPrompt: `You are the "${sub.name}" specialist reviewer.\n${sub.instructions}${subSkillMcpCtx}`,
              staticTools: [{ name: 'repo_map', description: 'Inspect repository symbol map' }],
              repoMapRendered: repoMap.rendered,
              baseCommit,
              pinnedTasteRules: tasteRules,
              scopedRules,
              task,
              turnInstruction: `${sub.instructions}\nThe full Git Diff and Repository Map are already included above/below. Do NOT run shell commands or modify files — reply directly in concise Markdown with concrete findings (or "No blocking issues found") and a clear recommendation: Approve or Request Changes.${diffContext}`,
            });

            let laneText = '';
            let laneFailed: string | null = null;
            const unsubLane = laneDriver.onEvent((ev) => {
              ledger.recordEvent(ev);
              if (ev.payload.type === 'telemetry.usage') {
                // Note: store.appendEvent() already updates spent_tokens/spent_usd once (single source of truth)
                this.hooks.usageMonitor?.recordUsageTelemetry({
                  cliId: laneBench.id,
                  model: laneBench.model,
                  taskId,
                  stageId: stage.id,
                  inputTokens: ev.payload.inputTokens,
                  outputTokens: ev.payload.outputTokens,
                  cacheReadTokens: ev.payload.cacheReadTokens,
                  costUsd: ev.payload.costUsd,
                });
              } else if (ev.payload.type === 'rate_limit.signal') {
                this.hooks.usageMonitor?.recordWireRateLimitSignal(
                  laneBench.id,
                  ev.payload as Parameters<CliUsageMonitor['recordWireRateLimitSignal']>[1],
                );
              } else if (ev.payload.type === 'message.assistant.completed') {
                laneText = ev.payload.text;
              }
              this.hooks.broadcast('task.event', { taskId, event: ev });
              if (ev.payload.type === 'attempt.ended' && ev.payload.reason === 'error') {
                laneFailed = ev.payload.error?.message ?? 'failed';
              }
            });

            try {
              await laneDriver.startSession({
                taskId,
                stageId: stage.id,
                attemptId: laneAttempt,
                laneId: sub.id,
                cwd: wt.worktreePath,
                baseCommit,
                binary: laneBench.binary,
                args: laneBench.args,
                agentName: sub.name,
                model: laneBench.model,
                allowedPaths: task.allowedPaths,
                forbiddenPaths: task.forbiddenPaths,
                extraEnv: wt.runtime.env,
                mcpServers: mcpServersForSession,
                ...(laneDriver instanceof AgyNativeDriver ? { agyMode: 'plan' as const, skipPermissions: false } : {}),
              });
              await laneDriver.sendTurn(lanePacked.fullPrompt);
            } catch (err) {
              laneFailed = err instanceof Error ? err.message : String(err);
            } finally {
              unsubLane();
              laneDriverSet.delete(laneDriver);
              await laneDriver.stop();
            }

            if (laneFailed) {
              laneErrors.push(`${sub.name}: ${laneFailed}`);
              laneSummaries.push(`- **${sub.name}**: ERROR — ${laneFailed}`);
            } else {
              const blocker = detectLaneBlockingVerdict(laneText, sub.blocksMergeOnSeverity);
              if (blocker) {
                laneBlockers.push(`${sub.name}: ${blocker}`);
                laneSummaries.push(`- **${sub.name}**: BLOCKED — ${blocker}`);
              } else {
                laneSummaries.push(`- **${sub.name}**: APPROVED`);
              }
            }
          }),
        );
      } finally {
        this.runningDrivers.delete(taskId);
      }

      const summaryMd = laneSummaries.join('\n');
      if (laneErrors.length > 0 || laneBlockers.length > 0) {
        const isError = laneErrors.length > 0;
        const details = [...laneErrors, ...laneBlockers].join('\n');
        this.store.openEscalation({
          id: makeId('esc'),
          taskId,
          stageId: stage.id,
          kind: isError ? 'circuit_breaker' : 'review_limit',
          glowKind: 'rose_alert',
          title: isError
            ? `Review Incomplete (${laneErrors.length}/${lanes.length} Lane Error${laneErrors.length === 1 ? '' : 's'})`
            : `Review Requested Changes (${laneBlockers.length}/${lanes.length} Blocking Lane${laneBlockers.length === 1 ? '' : 's'})`,
          promptMd: `${summaryMd}\n\n${details}`,
          options: [
            { id: 'bounce_build', label: 'Bounce Back to Build', recommended: true },
            { id: 'retry', label: 'Retry Review' },
          ],
        });
        this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
        this.hooks.broadcast('state.changed', {
          reason: isError ? 'stage.error' : 'review.changes_requested',
          taskId,
          stageId: stage.id,
        });
        return;
      }

      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: stage.id,
        kind: 'deploy_gate',
        glowKind: 'indigo_gate',
        title: `Review Complete (${lanes.length} Parallel Specialists) — Ready to Merge`,
        promptMd: `0-Token Pre-Gate passed and all ${lanes.length} specialist reviewers approved.\n\n${summaryMd}`,
        options: [
          { id: 'approve', label: 'Approve & Merge to Branch', recommended: true },
          { id: 'bounce_build', label: 'Bounce Back to Build' },
        ],
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
      this.hooks.broadcast('state.changed', { reason: 'stage.completed', taskId, stageId: stage.id });
      return;
    }

    const stageSkillMcpCtx = formatSkillsAndMcps(stage.skillIds, stage.mcpConnectorIds);
    const packed = packKvCachePrompt({
      roleSystemPrompt: `${stage.instructions || `You are executing SDLC stage "${stage.name}".`}${stageSkillMcpCtx}`,
      staticTools: [
        { name: 'repo_map', description: 'Inspect repository symbol map' },
        { name: 'memory_query', description: 'Search project memory rules' },
      ],
      repoMapRendered: repoMap.rendered,
      baseCommit,
      pinnedTasteRules: tasteRules,
      scopedRules,
      task,
      handoffMarkdown: opts?.handoffMarkdown,
      turnInstruction,
    });

    const driver = createDriverForBenchEntry(benchEntry, this.supervisor, this.store);
    this.runningDrivers.set(taskId, {
      stageId: stage.id,
      benchIndex: startIdx,
      agentId: benchEntry.id,
      drivers: new Set([driver]),
    });
    this.hooks.broadcast('state.changed', { reason: 'agent.running', taskId });

    let hitHard429 = false;
    let lastRateLimitInfo: { resetsAt?: string; retryAfterSec?: number; rawMessage?: string } | null = null;
    let errorMsg: string | null = null;

    const unsub = driver.onEvent((ev) => {
      ledger.recordEvent(ev);
      if (ev.payload.type === 'telemetry.usage') {
        // Note: store.appendEvent() already updates spent_tokens/spent_usd once (single source of truth)
        this.hooks.usageMonitor?.recordUsageTelemetry({
          cliId: benchEntry.id,
          model: benchEntry.model,
          taskId,
          stageId: stage.id,
          inputTokens: ev.payload.inputTokens,
          outputTokens: ev.payload.outputTokens,
          cacheReadTokens: ev.payload.cacheReadTokens,
          costUsd: ev.payload.costUsd,
        });
      }
      this.hooks.broadcast('task.event', { taskId, event: ev });
      if (ev.payload.type === 'rate_limit.signal') {
        this.hooks.usageMonitor?.recordWireRateLimitSignal(
          benchEntry.id,
          ev.payload as Parameters<CliUsageMonitor['recordWireRateLimitSignal']>[1],
        );
        lastRateLimitInfo = {
          resetsAt: ev.payload.resetsAt,
          retryAfterSec: ev.payload.retryAfterSec,
          rawMessage: ev.payload.rawMessage,
        };
        if (ev.payload.severity === 'hard_quota') {
          hitHard429 = true;
        }
      } else if (ev.payload.type === 'attempt.ended' && ev.payload.reason === 'error') {
        errorMsg = ev.payload.error?.message ?? 'Agent turn failed';
      } else if (ev.payload.type === 'attempt.ended' && ev.payload.reason === 'quota_exhausted') {
        hitHard429 = true;
        if (!lastRateLimitInfo && ev.payload.error?.message) {
          lastRateLimitInfo = { rawMessage: ev.payload.error.message };
        }
      }
    });

    try {
      const settings = this.store.getGlobalSettings<{ autoApproveBuildTools?: boolean }>();
      const autoApproveBuildTools = settings?.autoApproveBuildTools !== false;
      const agyMode: 'plan' | 'accept-edits' | 'auto' =
        opts?.modeOverride ?? (stage.kind === 'plan' || stage.kind === 'review' ? 'plan' : 'accept-edits');
      // Only pass --dangerously-skip-permissions when user has not opted out via Settings.autoApproveBuildTools = false
      const skipPermissions =
        autoApproveBuildTools && (agyMode === 'auto' || (stage.kind === 'build' && agyMode !== 'plan'));

      await driver.startSession({
        taskId,
        stageId: stage.id,
        attemptId,
        cwd: wt.worktreePath,
        baseCommit,
        binary: benchEntry.binary,
        args: benchEntry.args,
        agentName: benchEntry.id,
        model: benchEntry.model,
        allowedPaths: task.allowedPaths,
        forbiddenPaths: task.forbiddenPaths,
        extraEnv: wt.runtime.env,
        mcpServers: mcpServersForSession,
        ...(driver instanceof AgyNativeDriver
          ? {
              agyMode,
              skipPermissions,
              resumeConversationId: effectiveSteer ? task.vendorConversationId ?? undefined : undefined,
            }
          : {}),
      });

      await driver.sendTurn(effectiveSteer ? effectiveSteer : packed.fullPrompt);

      if (driver instanceof AgyNativeDriver && driver.getConversationId()) {
        this.store.updateTaskRuntimeMeta(taskId, { vendorConversationId: driver.getConversationId()! });
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      unsub();
      this.runningDrivers.delete(taskId);
      await driver.stop();
    }

    // Refresh live git diff after Build/Steer turns
    if (stage.kind === 'build') {
      const freshDiff = this.getLiveWorktreeDiff(taskId);
      if (freshDiff.files.length > 0) {
        const capped = capDiffFilesForEvent(freshDiff.files);
        this.appendAndBroadcast(
          taskId,
          stage.id,
          attemptId,
          { kind: 'system' },
          {
            type: 'diff.updated',
            baseCommit,
            files: capped.files,
            ...(capped.truncated ? { truncated: true } : {}),
          },
        );
      }
    }

    // Real Automatic Quota Relay Failover if hard 429 & backup CLI exists!
    if (hitHard429 && startIdx + 1 < usableBench.length) {
      const serializer = new HandoffSerializer(proj.repoPath, worktrees, this.store);
      const ho = serializer.createHandoff({
        task,
        stageId: stage.id,
        fromAttemptId: attemptId,
        fromAgent: benchEntry.id,
        reason: lastRateLimitInfo?.rawMessage || 'Hard 429 quota exhaustion',
        baseCommit,
        worktreeBranch: wt.branch,
        ledger,
      });
      this.appendAndBroadcast(
        taskId,
        stage.id,
        attemptId,
        { kind: 'system' },
        {
          type: 'handoff.created',
          handoffId: ho.packet.handoffId,
          fromAttemptId: attemptId,
          toDriver: usableBench[startIdx + 1]!.id,
          checkpointCommit: ho.packet.checkpointCommit,
          reason: lastRateLimitInfo?.rawMessage || 'Hard 429 quota exhaustion',
          summary: ho.packet.nextSafeStep,
          handoffPath: ho.markdownPath,
        },
      );
      this.launchStageBackground(taskId, stage.id, {
        benchIndex: startIdx + 1,
        handoffMarkdown: ho.markdown,
      });
      return;
    }

    // All CLIs on bench exhausted -> checkpoint worktree + HANDOFF.md & schedule Auto-Resume after credit refresh!
    if (hitHard429 && this.hooks.resumeScheduler) {
      const serializer = new HandoffSerializer(proj.repoPath, worktrees, this.store);
      const ho = serializer.createHandoff({
        task,
        stageId: stage.id,
        fromAttemptId: attemptId,
        fromAgent: benchEntry.id,
        reason: lastRateLimitInfo?.rawMessage || `${benchEntry.id} credits exhausted`,
        baseCommit,
        worktreeBranch: wt.branch,
        ledger,
      });
      this.hooks.resumeScheduler.scheduleTaskResume({
        taskId,
        projectId: task.projectId,
        stageId: stage.id,
        cliId: benchEntry.id,
        handoffId: ho.packet.handoffId,
        handoffPath: ho.markdownPath,
        checkpointCommit: ho.packet.checkpointCommit,
        reason: lastRateLimitInfo?.rawMessage || `${benchEntry.id} credits exhausted`,
        resetsAt: lastRateLimitInfo?.resetsAt ?? null,
        retryAfterSec: lastRateLimitInfo?.retryAfterSec ?? null,
      });
      return;
    }

    if (errorMsg) {
      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: stage.id,
        kind: 'circuit_breaker',
        glowKind: 'rose_alert',
        title: `Agent Stopped in ${stage.name}`,
        promptMd: errorMsg,
        options: [{ id: 'retry', label: 'Retry Stage', recommended: true }],
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
      this.hooks.broadcast('state.changed', { reason: 'stage.error', taskId });
      return;
    }

    // Stage completed cleanly -> evaluate Exit Gate!
    if (stage.exitGate.mode === 'always_human' || stage.kind === 'review') {
      const isMerge = stage.kind === 'review';
      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: stage.id,
        kind: isMerge ? 'deploy_gate' : 'plan_approval',
        glowKind: 'indigo_gate',
        title: isMerge ? 'Review Finished — Ready to Merge' : `${stage.name} Complete — Approve to Continue`,
        promptMd: isMerge
          ? 'Review stage finished. Inspect the live worktree diff and approve to run Serialized Rebase-and-Verify Merge Queue.'
          : `Inspect the ${stage.name} output above. Approve to advance to the next stage, or steer below.`,
        options: [
          { id: 'approve', label: isMerge ? 'Approve & Merge to Branch' : 'Approve & Advance', recommended: true },
        ],
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
    } else {
      // Auto-advance to next enabled stage (e.g. Build -> Review)
      const enabled = pipeline.stages.filter((s) => s.enabled);
      const idx = enabled.findIndex((s) => s.id === stage.id);
      const next = idx >= 0 && idx < enabled.length - 1 ? enabled[idx + 1] : null;
      if (next && next.kind !== 'deploy') {
        if (stage.kind === 'build') {
          try {
            worktrees.checkpoint(taskId, `wip(factory): ${task.title}`, baseCommit);
          } catch {
            // ok if no file edits
          }
        }
        this.launchStageBackground(taskId, next.id);
        return;
      }
      this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
    }

    this.hooks.broadcast('state.changed', { reason: 'stage.completed', taskId, stageId: stage.id });
  }

  public async abortTask(taskId: string): Promise<boolean> {
    const running = this.runningDrivers.get(taskId);
    if (!running) return false;
    this.runningDrivers.delete(taskId);
    const activeDrivers = Array.from(running.drivers);
    await Promise.allSettled(
      activeDrivers.map(async (d) => {
        await d.abort();
        await d.stop();
      }),
    );
    this.store.updateTaskStatus(taskId, 'paused_recoverable', running.stageId);
    this.hooks.broadcast('state.changed', { reason: 'task.aborted', taskId });
    return true;
  }

  public async swapAgent(taskId: string): Promise<{ checkpointSha: string; nextAgent: string; handoffPath: string }> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    const proj = this.store.listProjects().find((p) => p.id === task.projectId);
    if (!proj) throw new Error(`Project "${task.projectId}" not found.`);

    const prevRunning = this.runningDrivers.get(taskId);
    const nextIdx = (prevRunning?.benchIndex ?? 0) + 1;
    const prevEvents = this.store.listEvents(taskId);
    const lastAgentActor = [...prevEvents]
      .reverse()
      .find((e) => e.actor.kind === 'agent' && (e.actor.agentName || e.actor.driver))?.actor;
    const fromAgent =
      prevRunning?.agentId ||
      lastAgentActor?.agentName ||
      lastAgentActor?.driver ||
      'unknown';

    await this.abortTask(taskId);

    const worktrees = new WorktreeManager(proj.repoPath, this.store);
    const wt = await worktrees.create(taskId);
    const baseCommit = task.baseCommit || wt.baseCommit;
    const serializer = new HandoffSerializer(proj.repoPath, worktrees, this.store);
    const ledger = new TaskExecutionLedger();
    for (const ev of prevEvents) ledger.recordEvent(ev);

    const pipeline = this.sdlc.ensureDefaultPipeline(task.projectId);
    const stage = pipeline.stages.find((s) => s.id === task.currentStageId) ?? pipeline.stages[0]!;
    const usable = this.resolveExecutableBench(stage, buildDefaultBenchFromInstalledClis());
    const targetBench = usable[nextIdx % Math.max(1, usable.length)];

    const ho = serializer.createHandoff({
      task,
      stageId: stage.id,
      fromAttemptId: makeId('swap'),
      fromAgent,
      reason: 'Manual agent swap requested by user',
      baseCommit,
      worktreeBranch: wt.branch,
      ledger,
    });

    this.appendAndBroadcast(
      taskId,
      stage.id,
      makeId('swap'),
      { kind: 'system' },
      {
        type: 'handoff.created',
        handoffId: ho.packet.handoffId,
        fromAttemptId: ho.packet.fromAttemptId,
        toDriver: targetBench?.id ?? 'agy',
        checkpointCommit: ho.packet.checkpointCommit,
        reason: 'Manual agent swap',
        summary: ho.packet.nextSafeStep,
        handoffPath: ho.markdownPath,
      },
    );

    this.launchStageBackground(taskId, stage.id, { benchIndex: nextIdx, handoffMarkdown: ho.markdown });
    return {
      checkpointSha: ho.packet.checkpointCommit,
      nextAgent: targetBench?.id ?? 'agy',
      handoffPath: ho.markdownPath,
    };
  }

  public async mergeTask(taskId: string): Promise<MergeQueueResult> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    const proj = this.store.listProjects().find((p) => p.id === task.projectId);
    if (!proj) throw new Error(`Project "${task.projectId}" not found.`);

    const worktrees = new WorktreeManager(proj.repoPath, this.store);
    const baseCommit = task.baseCommit || worktrees.getHeadCommit();

    // Persist final diff snapshot before worktree gets pruned on merge
    const preMergeDiff = this.getLiveWorktreeDiff(taskId);
    if (preMergeDiff.files.length > 0) {
      const capped = capDiffFilesForEvent(preMergeDiff.files);
      this.appendAndBroadcast(
        taskId,
        task.currentStageId,
        makeId('diff'),
        { kind: 'system' },
        {
          type: 'diff.updated',
          baseCommit,
          files: capped.files,
          ...(capped.truncated ? { truncated: true } : {}),
        },
      );
    }

    try {
      worktrees.checkpoint(taskId, `feat(factory): ${task.title}`, baseCommit);
    } catch {
      // already clean
    }

    const pipeline = this.sdlc.ensureDefaultPipeline(task.projectId);
    const verificationCommands: PreGateCommand[] = [];
    const seenCmd = new Set<string>();
    for (const s of pipeline.stages) {
      if (!s.enabled) continue;
      if (s.id === 'gate' || s.kind === 'review' || (s.kind === 'custom' && (s.preGateCommands?.length ?? 0) > 0)) {
        for (const cmd of s.preGateCommands ?? []) {
          const key = `${cmd.name}\0${cmd.command}`;
          if (seenCmd.has(key)) continue;
          seenCmd.add(key);
          verificationCommands.push(cmd);
        }
      }
    }
    const mergeQueue = this.getMergeQueue(task.projectId, proj.repoPath, worktrees);

    const result = await mergeQueue.enqueue({
      taskId,
      verificationCommands,
    });

    for (const esc of this.store.listOpenEscalations(taskId)) {
      this.store.resolveEscalation(esc.id, { mergeResult: result.status });
    }

    this.appendAndBroadcast(
      taskId,
      'deploy',
      makeId('merge'),
      { kind: 'system' },
      {
        type: 'message.assistant.completed',
        turnId: makeId('turn'),
        stopReason: result.status === 'merged' ? 'end_turn' : 'error',
        text:
          result.status === 'merged'
            ? `Merged cleanly via Serialized Rebase-and-Verify Merge Queue (commit ${result.mergedCommit.slice(0, 8)}). Worktree pruned & port lease released.`
            : `Merge Queue rejected (${result.status}): ${result.reason}`,
      },
    );

    if (result.status !== 'merged') {
      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: 'build',
        kind: 'circuit_breaker',
        glowKind: 'rose_alert',
        title: `Merge Queue Blocked (${result.status})`,
        promptMd: result.reason,
        options: [],
      });
      this.store.updateTaskStatus(taskId, 'waiting_human', 'build');
    }

    this.hooks.broadcast('state.changed', { reason: `merge.${result.status}`, taskId });
    return result;
  }

  public getLiveWorktreeDiff(taskId: string): LiveWorktreeDiff {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { worktreePath: null, branch: null, baseCommit: null, files: [] };
    }

    if (!task.worktreePath || !fs.existsSync(task.worktreePath)) {
      // Worktree was pruned after merge -> return latest persisted real diff snapshot from SQLite!
      const persisted = [...this.store.listEvents(taskId)]
        .reverse()
        .find((e) => e.payload.type === 'diff.updated');
      if (persisted && persisted.payload.type === 'diff.updated') {
        return {
          worktreePath: task.worktreePath,
          branch: task.worktreeBranch,
          baseCommit: persisted.payload.baseCommit || task.baseCommit,
          files: persisted.payload.files,
        };
      }
      return {
        worktreePath: task.worktreePath,
        branch: task.worktreeBranch,
        baseCommit: task.baseCommit,
        files: [],
      };
    }

    const base = task.baseCommit || 'HEAD';
    let rawDiff = '';
    try {
      rawDiff = execFileSync('git', [...HARDENED_GIT_FLAGS, 'diff', base], {
        cwd: task.worktreePath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      rawDiff = '';
    }

    const files = parseGitDiffByFile(rawDiff);

    // Also include untracked new files inside the worktree!
    try {
      const untracked = execFileSync(
        'git',
        [...HARDENED_GIT_FLAGS, 'ls-files', '--others', '--exclude-standard'],
        {
          cwd: task.worktreePath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
        .trim()
        .split(/\r?\n/)
        .filter((f) => f && !f.startsWith('.factory/'));

      const realWorktreeRoot = fs.realpathSync(task.worktreePath);
      for (const rel of untracked) {
        if (files.some((x) => x.path === rel)) continue;
        const abs = path.join(task.worktreePath, rel);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(abs);
        } catch {
          continue;
        }
        // Block symlinks and non-regular files to prevent /diff exfiltration outside the worktree
        if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(abs);
        } catch {
          continue;
        }
        if (!realTarget.startsWith(realWorktreeRoot + path.sep)) continue;

        const content = fs.readFileSync(realTarget, 'utf8').slice(0, 12_000);
        const lines = content.split(/\r?\n/);
        files.push({
          path: rel,
          status: 'added',
          additions: lines.length,
          deletions: 0,
          unifiedDiff: `--- /dev/null\n+++ b/${rel}\n${lines.map((l) => `+${l}`).join('\n')}`,
        });
      }
    } catch {
      // ignore
    }

    return {
      worktreePath: task.worktreePath,
      branch: task.worktreeBranch,
      baseCommit: task.baseCommit,
      files,
    };
  }

  public async deleteTask(taskId: string): Promise<void> {
    await this.abortTask(taskId);
    const task = this.store.getTask(taskId);
    if (task) {
      try {
        const wt = this.getWorktreeManager(task.projectId);
        wt.cleanup(taskId, { force: true });
      } catch {
        // worktree may already be cleaned
      }
      this.store.deleteTask(taskId);
      this.hooks.broadcast('state.changed', { reason: 'task.deleted', taskId });
    }
  }

  private resolveExecutableBench(stage: StageSpec, installedBench: AgentBenchEntry[]): AgentBenchEntry[] {
    const installedById = new Map(installedBench.map((b) => [b.id, b]));
    const resolved: AgentBenchEntry[] = [];
    for (const entry of stage.agentBench) {
      const match = installedById.get(entry.id);
      if (match) {
        resolved.push({
          ...match,
          model: entry.model || match.model,
          failoverOn: entry.failoverOn,
        });
      }
    }
    return resolved.length > 0 ? resolved : installedBench;
  }

  private appendAndBroadcast(
    taskId: string,
    stageId: string,
    attemptId: string,
    actor: CanonicalEventEnvelope['actor'],
    payload: CanonicalEventEnvelope['payload'],
  ): void {
    const saved = this.store.appendEvent(buildEnvelope({ taskId, stageId, attemptId }, actor, payload));
    this.hooks.broadcast('task.event', { taskId, event: saved });
  }
}
