import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
import { buildEnvelope, makeId, type AgentDriver } from '../drivers/types.ts';
import type { ProcessSupervisor } from '../process/supervisor.ts';
import { HandoffSerializer } from '../relay/handoff.ts';
import { TaskExecutionLedger } from '../relay/ledger.ts';
import { HARDENED_GIT_FLAGS, WorktreeManager } from '../worktree/manager.ts';
import type { CliUsageMonitor } from '../usage/quota-monitor.ts';
import type { QuotaResumeScheduler } from '../usage/resume-scheduler.ts';
import type { SdlcEngine } from './engine.ts';
import { SerializedMergeQueue, type MergeQueueResult } from './merge-queue.ts';
import { runDeterministicPreGate } from './pre-gate.ts';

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
export class RealPmAgentService {
  private readonly store: FactoryStore;
  private readonly supervisor: ProcessSupervisor;
  private readonly hooks: RealExecutorHooks;
  private readonly activePmRuns = new Map<
    string,
    { driver: AgentDriver | null; startedAt: string; phase: string; model: string; liveText: string; aborted: boolean }
  >();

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
  private readonly runningDrivers = new Map<string, { driver: AgentDriver; stageId: string; benchIndex: number }>();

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
      void this.executeStage(taskId, entryStage.id);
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

    // Review stage: ALWAYS run 0-Token Deterministic Pre-Gate FIRST!
    if (stage.kind === 'review') {
      const preGate = runDeterministicPreGate({
        worktreePath: wt.worktreePath,
        baseCommit,
        allowedPaths: task.allowedPaths,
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
          text: `0-Token Deterministic Pre-Gate (${preGate.allPassed ? 'PASSED' : 'FAILED'}):\n${summaryLines.join('\n')}`,
        },
      );

      if (!preGate.allPassed) {
        this.store.openEscalation({
          id: makeId('esc'),
          taskId,
          stageId: stage.id,
          kind: 'review_limit',
          glowKind: 'rose_alert',
          title: 'Pre-Gate Failed (0 Reviewer Tokens Spent)',
          promptMd: preGate.failedSummary.slice(0, 1400),
          options: [
            { id: 'bounce_build', label: 'Send Failures Back to Build', recommended: true },
          ],
        });
        this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
        this.hooks.broadcast('state.changed', { reason: 'pregate.failed', taskId });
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
                .map((s) => `- **${s.name}** (\`${s.id}\`): ${s.instructions || s.description}`)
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
            '## Enabled MCP Connectors\n' +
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

    // Parallel Sub-Agent Review Lanes (fresh-context reviewers running side-by-side)
    const enabledSubagents = (stage.subagents ?? []).filter((s) => s.enabled);
    if (
      stage.kind === 'review' &&
      stage.executionMode === 'parallel_subagents' &&
      enabledSubagents.length > 0 &&
      !effectiveSteer
    ) {
      const lanes = enabledSubagents.slice(0, 4);
      const laneErrors: string[] = [];
      await Promise.all(
        lanes.map(async (sub) => {
          const requestedSubModel = sub.model || (sub as { modelOverride?: string }).modelOverride;
          const laneBench: AgentBenchEntry = requestedSubModel
            ? { ...benchEntry, model: requestedSubModel }
            : benchEntry;
          const laneDriver = createDriverForBenchEntry(laneBench, this.supervisor, this.store);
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

          const unsubLane = laneDriver.onEvent((ev) => {
            ledger.recordEvent(ev);
            if (ev.payload.type === 'telemetry.usage') {
              const total = ev.payload.inputTokens + ev.payload.outputTokens;
              this.store.addTaskUsage(taskId, total, ev.payload.costUsd ?? 0);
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
            }
            this.hooks.broadcast('task.event', { taskId, event: ev });
            if (ev.payload.type === 'attempt.ended' && ev.payload.reason === 'error') {
              laneErrors.push(`${sub.name}: ${ev.payload.error?.message ?? 'failed'}`);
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
              ...(laneDriver instanceof AgyNativeDriver ? { agyMode: 'plan' as const, skipPermissions: false } : {}),
            });
            await laneDriver.sendTurn(lanePacked.fullPrompt);
          } catch (err) {
            laneErrors.push(`${sub.name}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            unsubLane();
            await laneDriver.stop();
          }
        }),
      );

      if (laneErrors.length === lanes.length) {
        this.store.openEscalation({
          id: makeId('esc'),
          taskId,
          stageId: stage.id,
          kind: 'circuit_breaker',
          glowKind: 'rose_alert',
          title: 'Parallel Review Sub-Agents Failed',
          promptMd: laneErrors.join('\n'),
          options: [{ id: 'retry', label: 'Retry Review', recommended: true }],
        });
        this.store.updateTaskStatus(taskId, 'waiting_human', stage.id);
        this.hooks.broadcast('state.changed', { reason: 'stage.error', taskId });
        return;
      }

      this.store.openEscalation({
        id: makeId('esc'),
        taskId,
        stageId: stage.id,
        kind: 'deploy_gate',
        glowKind: 'indigo_gate',
        title: `Review Complete (${lanes.length} Parallel Specialists) — Ready to Merge`,
        promptMd:
          '0-Token Pre-Gate passed and parallel specialist reviewers finished inspecting the diff. Approve to run Serialized Rebase-and-Verify Merge Queue.',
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
    this.runningDrivers.set(taskId, { driver, stageId: stage.id, benchIndex: startIdx });
    this.hooks.broadcast('state.changed', { reason: 'agent.running', taskId });

    let hitHard429 = false;
    let lastRateLimitInfo: { resetsAt?: string; retryAfterSec?: number; rawMessage?: string } | null = null;
    let errorMsg: string | null = null;

    const unsub = driver.onEvent((ev) => {
      ledger.recordEvent(ev);
      if (ev.payload.type === 'telemetry.usage') {
        const total = ev.payload.inputTokens + ev.payload.outputTokens;
        this.store.addTaskUsage(taskId, total, ev.payload.costUsd ?? 0);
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
      const agyMode: 'plan' | 'accept-edits' | 'auto' =
        opts?.modeOverride ?? (stage.kind === 'plan' || stage.kind === 'review' ? 'plan' : 'accept-edits');
      const skipPermissions =
        agyMode === 'auto' || (stage.kind === 'build' && agyMode !== 'plan');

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
        this.appendAndBroadcast(
          taskId,
          stage.id,
          attemptId,
          { kind: 'system' },
          { type: 'diff.updated', baseCommit, files: freshDiff.files },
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
      void this.executeStage(taskId, stage.id, {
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
        void this.executeStage(taskId, next.id);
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
    await running.driver.abort();
    await running.driver.stop();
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
    await this.abortTask(taskId);

    const worktrees = new WorktreeManager(proj.repoPath, this.store);
    const wt = await worktrees.create(taskId);
    const baseCommit = task.baseCommit || wt.baseCommit;
    const serializer = new HandoffSerializer(proj.repoPath, worktrees, this.store);
    const ledger = new TaskExecutionLedger();
    for (const ev of this.store.listEvents(taskId)) ledger.recordEvent(ev);

    const pipeline = this.sdlc.ensureDefaultPipeline(task.projectId);
    const stage = pipeline.stages.find((s) => s.id === task.currentStageId) ?? pipeline.stages[0]!;
    const usable = this.resolveExecutableBench(stage, buildDefaultBenchFromInstalledClis());
    const targetBench = usable[nextIdx % Math.max(1, usable.length)];

    const ho = serializer.createHandoff({
      task,
      stageId: stage.id,
      fromAttemptId: makeId('swap'),
      fromAgent: 'previous-agent',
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

    void this.executeStage(taskId, stage.id, { benchIndex: nextIdx, handoffMarkdown: ho.markdown });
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
      this.appendAndBroadcast(
        taskId,
        task.currentStageId,
        makeId('diff'),
        { kind: 'system' },
        { type: 'diff.updated', baseCommit, files: preMergeDiff.files },
      );
    }

    try {
      worktrees.checkpoint(taskId, `feat(factory): ${task.title}`, baseCommit);
    } catch {
      // already clean
    }

    const pipeline = this.sdlc.ensureDefaultPipeline(task.projectId);
    const reviewStage = pipeline.stages.find((s) => s.kind === 'review');
    const mergeQueue = new SerializedMergeQueue(proj.repoPath, worktrees, this.store);

    const result = await mergeQueue.enqueue({
      taskId,
      verificationCommands: reviewStage?.preGateCommands ?? [],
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

      for (const rel of untracked) {
        if (files.some((x) => x.path === rel)) continue;
        const abs = `${task.worktreePath}/${rel}`;
        const content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').slice(0, 12_000) : '';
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
