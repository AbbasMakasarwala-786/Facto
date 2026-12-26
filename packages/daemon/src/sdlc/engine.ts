import {
  WorkflowConfigSchema,
  validateWorkflowGraph,
  type AgentBenchEntry,
  type CheckResult,
  type TaskSpec,
  type WorkflowConfig,
} from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { matchesAnyGlob } from '../drivers/policy.ts';
import { buildDefaultBenchFromInstalledClis } from '../drivers/registry.ts';
import { makeId } from '../drivers/types.ts';
import { runDeterministicPreGateAsync, type PreGateCommand, type PreGateReport } from './pre-gate.ts';

export interface ReviewerFinding {
  reviewerId: string;
  reviewerName: string;
  severity: 'none' | 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  file?: string;
  line?: number;
}

export interface ReviewFunnelResult {
  outcome: 'passed' | 'bounced_pre_gate' | 'changes_requested';
  preGate: PreGateReport;
  reviewerLlmCalls: number;
  reviewerTokensUsed: number;
  findings: ReviewerFinding[];
}

export interface PathConflict {
  conflictingTaskId: string;
  overlappingPattern: string;
}

export type BuiltinPipelinePreset = 'solo' | 'production' | 'strict' | 'zazen_factory';

/**
 * Generates clean, zero-YAML built-in SDLC pipeline presets validated by the Tarjan Static Graph Compiler.
 */
export function createDefaultPipelineConfig(
  preset: BuiltinPipelinePreset = 'zazen_factory',
  benchOverride?: AgentBenchEntry[],
): WorkflowConfig {
  const detectedBench = buildDefaultBenchFromInstalledClis();
  const defaultBench: AgentBenchEntry[] =
    benchOverride && benchOverride.length > 0
      ? benchOverride
      : detectedBench.length > 0
        ? detectedBench
        : [
            { id: 'agy', driver: 'agy-native', binary: 'agy', args: [], model: 'gemini-4-neon-high', failoverOn: ['hard_429', 'stuck_loop', 'crash'] },
            { id: 'claude', driver: 'claude-native', binary: 'claude', args: [], model: 'claude-sonnet-4-6', failoverOn: ['hard_429', 'stuck_loop', 'crash'] },
            { id: 'codex', driver: 'codex-native', binary: 'codex', args: [], model: 'gpt-5.2-codex', failoverOn: ['hard_429', 'stuck_loop', 'crash'] },
          ];

  if (preset === 'zazen_factory') {
    return WorkflowConfigSchema.parse({
      schemaVersion: 1,
      id: 'wf-zazen-factory',
      name: 'Software Factory (6-Stage)',
      preset: 'zazen_factory',
      entryStageId: 'intake',
      stages: [
        {
          id: 'intake',
          name: 'Intake',
          kind: 'plan',
          order: 0,
          enabled: true,
          executionMode: 'single',
          agentBench: defaultBench,
          subagents: [],
          instructions:
            'Triage the incoming issue/request. Extract problem statement, constraints, acceptance criteria, and any clarifying questions without editing code.',
          skillIds: ['repo-map', 'memory-lookup'],
          mcpConnectorIds: ['factory-mcp', 'github-mcp'],
          canAskPm: true,
          sandboxTier: 1,
          maxLoops: 2,
          maxTokens: 20_000,
          maxUsd: 0.4,
          entryGate: { mode: 'auto' },
          exitGate: { mode: 'auto' },
          position: { x: 40, y: 120 },
        },
        {
          id: 'spec',
          name: 'Spec',
          kind: 'plan',
          order: 1,
          enabled: true,
          executionMode: 'single',
          agentBench: defaultBench,
          subagents: [],
          instructions:
            'Produce a tight technical specification: exact files to touch (allowed_paths), architecture invariants, edge cases, and automated test plan.',
          skillIds: ['repo-map', 'memory-lookup'],
          mcpConnectorIds: ['factory-mcp'],
          canAskPm: true,
          sandboxTier: 1,
          maxLoops: 2,
          maxTokens: 28_000,
          maxUsd: 0.6,
          entryGate: { mode: 'auto' },
          exitGate: { mode: 'always_human' },
          position: { x: 310, y: 120 },
        },
        {
          id: 'build',
          name: 'Build',
          kind: 'build',
          order: 2,
          enabled: true,
          executionMode: 'single',
          agentBench: defaultBench,
          subagents: [],
          instructions:
            'Implement the approved spec cleanly inside the isolated git worktree strictly within allowed_paths. Write focused tests and keep commits minimal.',
          skillIds: ['repo-map', 'code-edit', 'unit-test'],
          mcpConnectorIds: ['factory-mcp'],
          canAskPm: true,
          sandboxTier: 1,
          maxLoops: 3,
          maxTokens: 60_000,
          maxUsd: 2.0,
          entryGate: { mode: 'auto' },
          exitGate: { mode: 'auto' },
          position: { x: 580, y: 120 },
        },
        {
          id: 'gate',
          name: 'Gate',
          // `kind: 'custom'` with preGateCommands executes deterministically with 0 LLM tokens in RealTaskExecutor
          kind: 'custom',
          order: 3,
          enabled: true,
          executionMode: 'single',
          agentBench: defaultBench,
          subagents: [],
          instructions:
            'Deterministic 0-token quality gate: run lint, typecheck, unit tests, and allowed_paths scope audit before spending any reviewer tokens.',
          skillIds: ['pre-gate'],
          mcpConnectorIds: [],
          preGateCommands: [
            { name: 'Unit Tests', command: 'npm test' },
          ],
          canAskPm: false,
          sandboxTier: 1,
          maxLoops: 3,
          maxTokens: 12_000,
          maxUsd: 0.2,
          entryGate: { mode: 'auto' },
          exitGate: { mode: 'auto' },
          position: { x: 850, y: 120 },
        },
        {
          id: 'review',
          name: 'Review',
          kind: 'review',
          order: 4,
          enabled: true,
          executionMode: 'parallel_subagents',
          agentBench: [...defaultBench].reverse(),
          subagents: [
            {
              id: 'rev-quality',
              name: 'Code Quality Reviewer',
              enabled: true,
              instructions: 'Audit diff for readability, edge cases, maintainability, and adherence to the Spec.',
              contextScope: 'diff_and_contract',
              skillIds: ['diff-audit'],
              mcpConnectorIds: ['factory-mcp'],
              blocksMergeOnSeverity: 'high',
            },
            {
              id: 'rev-security',
              name: 'Security Reviewer',
              enabled: true,
              instructions: 'Check auth, secret hygiene, injection vectors, and untrusted input boundaries.',
              contextScope: 'diff_only',
              skillIds: ['security-audit'],
              mcpConnectorIds: ['factory-mcp'],
              blocksMergeOnSeverity: 'high',
            },
            {
              id: 'rev-ux',
              name: 'UI / UX Reviewer',
              enabled: true,
              instructions: 'Verify UI hierarchy, visual polish, accessibility, and interactive flows.',
              contextScope: 'full_worktree',
              skillIds: ['playwright-uat'],
              mcpConnectorIds: ['playwright-mcp'],
              blocksMergeOnSeverity: 'medium',
            },
          ],
          instructions:
            'Fan out specialist sub-agents (Code Quality, Security, UI/UX) over the verified diff. Bounce back to Build on blocking findings.',
          skillIds: ['diff-audit', 'security-audit', 'playwright-uat'],
          mcpConnectorIds: ['factory-mcp', 'playwright-mcp'],
          canAskPm: false,
          sandboxTier: 1,
          maxLoops: 3,
          maxTokens: 40_000,
          maxUsd: 1.2,
          entryGate: { mode: 'auto' },
          exitGate: { mode: 'auto' },
          position: { x: 1120, y: 120 },
        },
        {
          id: 'approve',
          name: 'Approve',
          kind: 'deploy',
          order: 5,
          enabled: true,
          executionMode: 'single',
          agentBench: defaultBench,
          subagents: [],
          instructions:
            'Final human approval gate. Open/verify PR and land cleanly onto main via Serialized Rebase-and-Verify Merge Queue.',
          skillIds: ['merge-queue'],
          mcpConnectorIds: ['github-mcp'],
          canAskPm: false,
          sandboxTier: 2,
          maxLoops: 1,
          maxTokens: 15_000,
          maxUsd: 0.4,
          entryGate: { mode: 'always_human' },
          exitGate: { mode: 'auto' },
          position: { x: 1390, y: 120 },
        },
      ],
      edges: [
        { id: 'e-intake-spec', fromStageId: 'intake', toStageId: 'spec', condition: 'on_pass', priority: 0 },
        { id: 'e-spec-build', fromStageId: 'spec', toStageId: 'build', condition: 'on_pass', priority: 0 },
        { id: 'e-build-gate', fromStageId: 'build', toStageId: 'gate', condition: 'on_pass', priority: 0 },
        { id: 'e-gate-bounce', fromStageId: 'gate', toStageId: 'build', condition: 'on_fail_retryable', priority: 0 },
        { id: 'e-gate-exhausted', fromStageId: 'gate', toStageId: '__escalate__', condition: 'on_exhausted', priority: 1 },
        { id: 'e-gate-review', fromStageId: 'gate', toStageId: 'review', condition: 'on_pass', priority: 2 },
        { id: 'e-review-bounce', fromStageId: 'review', toStageId: 'build', condition: 'on_fail_retryable', priority: 0 },
        { id: 'e-review-exhausted', fromStageId: 'review', toStageId: '__escalate__', condition: 'on_exhausted', priority: 1 },
        { id: 'e-review-approve', fromStageId: 'review', toStageId: 'approve', condition: 'on_pass', priority: 2 },
        { id: 'e-approve-done', fromStageId: 'approve', toStageId: '__complete__', condition: 'on_pass', priority: 0 },
      ],
    });
  }

  const isSolo = preset === 'solo';
  const isStrict = preset === 'strict';

  return WorkflowConfigSchema.parse({
    schemaVersion: 1,
    id: `wf-${preset}`,
    name: preset === 'solo' ? 'Solo Fast Track' : preset === 'strict' ? 'Strict High-Trust' : 'Production Team',
    preset,
    entryStageId: 'plan',
    stages: [
      {
        id: 'plan',
        name: 'Plan',
        kind: 'plan',
        order: 0,
        enabled: true,
        executionMode: 'single',
        agentBench: defaultBench,
        subagents: [],
        instructions:
          'Read the Task Contract, Repo Map, and verified Memory rules. Produce a concise <=5-bullet execution plan, explicit allowed_paths, and test plan without modifying code.',
        skillIds: ['repo-map', 'memory-lookup'],
        mcpConnectorIds: ['factory-mcp'],
        canAskPm: true,
        sandboxTier: 1,
        maxLoops: 2,
        maxTokens: 24_000,
        maxUsd: 0.5,
        entryGate: { mode: 'auto' },
        exitGate: { mode: isSolo ? 'auto' : 'always_human' },
      },
      {
        id: 'build',
        name: 'Build',
        kind: 'build',
        order: 1,
        enabled: true,
        executionMode: 'single',
        agentBench: defaultBench,
        subagents: [],
        instructions:
          'Implement the approved plan cleanly inside the isolated git worktree strictly within allowed_paths. Invoke ask_pm() if a product/UX requirement is ambiguous.',
        skillIds: ['repo-map', 'code-edit', 'unit-test'],
        mcpConnectorIds: ['factory-mcp'],
        canAskPm: true,
        sandboxTier: isStrict ? 2 : 1,
        maxLoops: 3,
        maxTokens: 60_000,
        maxUsd: 2.0,
        entryGate: { mode: 'auto' },
        exitGate: { mode: 'auto' },
      },
      {
        id: 'review',
        name: 'Review',
        kind: 'review',
        order: 2,
        enabled: true,
        executionMode: 'parallel_subagents',
        agentBench: [...defaultBench].reverse(),
        subagents: [
          {
            id: 'rev-quality',
            name: 'Code Quality Reviewer',
            enabled: true,
            instructions: 'Audit diff for clarity, maintainability, edge-case handling, and User Taste rules.',
            contextScope: 'diff_and_contract',
            skillIds: ['diff-audit'],
            mcpConnectorIds: ['factory-mcp'],
            blocksMergeOnSeverity: 'high',
          },
          {
            id: 'rev-security',
            name: 'Security Reviewer',
            enabled: true,
            instructions: 'Check auth, secret handling, injection risks, and billing/webhook signature verification.',
            contextScope: 'diff_only',
            skillIds: ['security-audit'],
            mcpConnectorIds: ['factory-mcp'],
            blocksMergeOnSeverity: 'high',
          },
          {
            id: 'rev-ui',
            name: 'UI / Playwright Reviewer',
            enabled: !isSolo,
            instructions: 'Verify visual layout, accessibility tree, and mobile/desktop viewports on the worktree port.',
            contextScope: 'full_worktree',
            skillIds: ['playwright-uat'],
            mcpConnectorIds: ['playwright-mcp'],
            blocksMergeOnSeverity: 'medium',
          },
        ],
        instructions:
          'Run 0-token deterministic pre-gate (lint, typecheck, tests, path audit) FIRST. Only if all pass, fan out fresh-context parallel sub-agents.',
        skillIds: ['pre-gate', 'diff-audit', 'playwright-uat'],
        mcpConnectorIds: ['factory-mcp', 'playwright-mcp'],
        canAskPm: false,
        sandboxTier: isStrict ? 2 : 1,
        maxLoops: 3,
        maxTokens: 35_000,
        maxUsd: 1.0,
        entryGate: { mode: 'auto' },
        exitGate: { mode: isSolo ? 'conditional_human' : 'always_human', riskThreshold: 'medium' },
      },
      {
        id: 'deploy',
        name: 'Deploy & Watch',
        kind: 'deploy',
        order: 3,
        enabled: true,
        executionMode: 'single',
        agentBench: defaultBench,
        subagents: [],
        instructions:
          'Land verified commit through Serialized Rebase-and-Verify Merge Queue and monitor Sentry/Grafana telemetry.',
        skillIds: ['merge-queue', 'post-deploy-watch'],
        mcpConnectorIds: ['grafana-mcp', 'sentry-mcp'],
        canAskPm: false,
        sandboxTier: 2,
        maxLoops: 1,
        maxTokens: 15_000,
        maxUsd: 0.4,
        entryGate: { mode: isStrict ? 'always_human' : 'conditional_human', riskThreshold: 'medium' },
        exitGate: { mode: 'auto' },
      },
    ],
    edges: [
      { id: 'e-plan-build', fromStageId: 'plan', toStageId: 'build', condition: 'on_pass', priority: 0 },
      { id: 'e-build-review', fromStageId: 'build', toStageId: 'review', condition: 'on_pass', priority: 0 },
      { id: 'e-review-bounce', fromStageId: 'review', toStageId: 'build', condition: 'on_fail_retryable', priority: 0 },
      { id: 'e-review-exhausted', fromStageId: 'review', toStageId: '__escalate__', condition: 'on_exhausted', priority: 1 },
      { id: 'e-review-deploy', fromStageId: 'review', toStageId: 'deploy', condition: 'on_pass', priority: 2 },
      { id: 'e-deploy-done', fromStageId: 'deploy', toStageId: '__complete__', condition: 'on_pass', priority: 0 },
    ],
  });
}

/**
 * Path-Ownership Scheduler:
 * Detects overlapping allowed_paths globs between a candidate task and currently running tasks
 * so parallel Builders never race on overlapping files.
 */
export function findPathOwnershipConflict(
  candidatePaths: string[],
  activeTasks: Array<{ id: string; allowedPaths: string[] }>,
): PathConflict | null {
  const sampleFromGlob = (g: string): string =>
    g.replace(/^\.\//, '').replace(/\*\*/g, 'sample/file.ts').replace(/\*/g, 'file');

  for (const active of activeTasks) {
    for (const cGlob of candidatePaths) {
      for (const aGlob of active.allowedPaths) {
        if (
          cGlob === aGlob ||
          cGlob === '**' ||
          aGlob === '**' ||
          matchesAnyGlob(sampleFromGlob(cGlob), [aGlob]) ||
          matchesAnyGlob(sampleFromGlob(aGlob), [cGlob])
        ) {
          return { conflictingTaskId: active.id, overlappingPattern: `${cGlob} <-> ${aGlob}` };
        }
      }
    }
  }
  return null;
}

export class SdlcEngine {
  private readonly store: FactoryStore;

  constructor(store: FactoryStore) {
    this.store = store;
  }

  public ensureDefaultPipeline(projectId: string, preset: BuiltinPipelinePreset = 'zazen_factory'): WorkflowConfig {
    const existing = this.store.getActivePipelineVersion<WorkflowConfig>(projectId);
    if (existing) return existing.config;

    const config = createDefaultPipelineConfig(preset);
    this.store.savePipelineVersion({
      id: makeId('pv'),
      projectId,
      changeSummary: `Initialized ${config.name} pipeline`,
      config,
      parentVersionId: null,
    });
    return config;
  }

  public saveVisualPipeline(
    projectId: string,
    rawConfig: unknown,
    changeSummary: string,
  ): { ok: true; versionNum: number; config: WorkflowConfig } | { ok: false; errors: string[] } {
    const parsed = WorkflowConfigSchema.safeParse(rawConfig);
    if (!parsed.success) {
      return { ok: false, errors: parsed.issues.map((i) => `${i.path}: ${i.message}`) };
    }
    const graphErrors = validateWorkflowGraph(parsed.data);
    if (graphErrors.length > 0) {
      return { ok: false, errors: graphErrors.map((e) => `[${e.code}] ${e.message}`) };
    }
    const saved = this.store.savePipelineVersion({
      id: makeId('pv'),
      projectId,
      changeSummary,
      config: parsed.data,
    });
    return { ok: true, versionNum: saved.versionNum, config: parsed.data };
  }

  /**
   * 3-Layer Verify & Review Funnel:
   * Layer 1 (0-Token Deterministic Pre-Gate) runs FIRST.
   * If Layer 1 fails, bounces directly back to Build with ZERO reviewer LLM calls/tokens!
   * Only when Layer 1 passes does Layer 2 fan out parallel fresh-context Reviewers.
   */
  public async runReviewFunnel(input: {
    task: TaskSpec;
    worktreePath: string;
    baseCommit: string;
    preGateCommands: PreGateCommand[];
    extraEnv?: Record<string, string>;
    runSubAgentReviewer: (subAgent: { id: string; name: string; instructions: string }) => Promise<{
      findings: ReviewerFinding[];
      tokensUsed: number;
    }>;
  }): Promise<ReviewFunnelResult> {
    const preGate = await runDeterministicPreGateAsync({
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      allowedPaths: input.task.allowedPaths,
      forbiddenPaths: input.task.forbiddenPaths,
      commands: input.preGateCommands,
      extraEnv: input.extraEnv,
    });

    // Layer-1 failure: immediate 0-token bounce back to Build!
    if (!preGate.allPassed) {
      this.store.updateTaskStatus(input.task.id, 'running', 'build');
      return {
        outcome: 'bounced_pre_gate',
        preGate,
        reviewerLlmCalls: 0,
        reviewerTokensUsed: 0,
        findings: [],
      };
    }

    // Layer 2: Parallel fresh-context sub-agent reviewers
    const pipeline = this.ensureDefaultPipeline(input.task.projectId);
    const reviewStage = pipeline.stages.find((s) => s.id === 'review' || s.kind === 'review');
    const activeReviewers = (reviewStage?.subagents ?? []).filter((r) => r.enabled);

    const results = await Promise.all(
      activeReviewers.map((sub) =>
        input.runSubAgentReviewer({
          id: sub.id,
          name: sub.name,
          instructions: sub.instructions,
        }),
      ),
    );

    const allFindings: ReviewerFinding[] = [];
    let totalTokens = 0;
    for (const r of results) {
      allFindings.push(...r.findings);
      totalTokens += r.tokensUsed;
    }

    const hasBlocker = allFindings.some((f) => f.severity === 'high' || f.severity === 'critical');
    if (hasBlocker) {
      this.store.updateTaskStatus(input.task.id, 'running', 'build');
      return {
        outcome: 'changes_requested',
        preGate,
        reviewerLlmCalls: results.length,
        reviewerTokensUsed: totalTokens,
        findings: allFindings,
      };
    }

    return {
      outcome: 'passed',
      preGate,
      reviewerLlmCalls: results.length,
      reviewerTokensUsed: totalTokens,
      findings: allFindings,
    };
  }
}

export type { CheckResult };
