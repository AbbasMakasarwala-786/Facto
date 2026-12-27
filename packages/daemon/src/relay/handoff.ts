import fs from 'node:fs';
import path from 'node:path';
import {
  HandoffPacketSchema,
  type HandoffPacket,
  type TaskSpec,
} from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { makeId } from '../drivers/types.ts';
import type { WorktreeManager } from '../worktree/manager.ts';
import type { TaskExecutionLedger } from './ledger.ts';

export interface CreateHandoffInput {
  task: TaskSpec;
  stageId: string;
  fromAttemptId: string;
  fromAgent: string;
  reason: string;
  baseCommit: string;
  worktreeBranch: string;
  ledger: TaskExecutionLedger;
  activeMemoryRules?: string[];
  nextSafeStep?: string;
}

export interface SerializedHandoff {
  packet: HandoffPacket;
  markdown: string;
  markdownPath: string;
  jsonPath: string;
}

/**
 * Deterministic, Zero-LLM Handoff Serializer:
 * 1. Freezes worktree via WorktreeManager.checkpoint()
 * 2. Synthesizes canonical HandoffPacket + Markdown (including "Tried & Failed")
 * 3. Writes `.factory/handoffs/<taskId>/<handoffId>.{md,json}` + SQLite record
 */
export function sanitizeTaskIdForPath(taskId: string): string {
  const trimmed = String(taskId ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || /[/\\]/.test(trimmed)) {
    throw new Error(`Invalid taskId for handoff path: "${taskId}"`);
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!safe || safe === '.' || safe === '..' || safe.includes('..')) {
    throw new Error(`Invalid taskId for handoff path: "${taskId}"`);
  }
  return safe;
}

function atomicWriteFileSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function escapeMarkdownFences(text: string): string {
  return String(text).replace(/```/g, '``\\`');
}

export class HandoffSerializer {
  private readonly repoRoot: string;
  private readonly worktrees: WorktreeManager;
  private readonly store: FactoryStore;

  constructor(repoRoot: string, worktrees: WorktreeManager, store: FactoryStore) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktrees = worktrees;
    this.store = store;
  }

  public createHandoff(input: CreateHandoffInput): SerializedHandoff {
    const handoffId = makeId('ho');
    const checkpoint = this.worktrees.checkpoint(
      input.task.id,
      `wip(factory): checkpoint ${input.stageId} ${input.fromAttemptId} [${input.reason.slice(0, 60)}]`,
      input.baseCommit,
    );

    const snap = input.ledger.getSnapshot();
    const failingChecks = snap.checks.filter((c) => !c.passed);
    const derivedNextStep =
      input.nextSafeStep ??
      (failingChecks.length > 0
        ? `Fix failing verification check "${failingChecks[0]!.name}" without repeating the failed actions listed above, then re-run checks.`
        : checkpoint.changedFiles.length > 0
          ? `Inspect existing partial edits in [${checkpoint.changedFiles.join(', ')}] at commit ${checkpoint.commitSha.slice(0, 8)} and finish remaining acceptance criteria.`
          : `Begin implementing "${input.task.title}" inside allowed_paths [${input.task.allowedPaths.join(', ')}].`);

    const packet = HandoffPacketSchema.parse({
      schemaVersion: 1,
      handoffId,
      taskId: input.task.id,
      stageId: input.stageId,
      fromAttemptId: input.fromAttemptId,
      fromAgent: input.fromAgent,
      reason: input.reason,
      worktreeBranch: input.worktreeBranch,
      baseCommit: input.baseCommit,
      checkpointCommit: checkpoint.commitSha,
      taskTitle: input.task.title,
      taskGoal: input.task.goal,
      allowedPaths: input.task.allowedPaths,
      acceptanceCriteria: input.task.acceptanceCriteria.map((ac) => `[${ac.reqCode}] ${ac.statement}`),
      changedFilesStat: checkpoint.diffStat || (checkpoint.changedFiles.join('\n') || '(no file changes yet)'),
      recentActions: snap.recentActions.slice(-10),
      checks: snap.checks,
      triedAndFailed: snap.triedAndFailed.slice(-10),
      resolvedQa: snap.resolvedQa,
      activeMemoryRules: input.activeMemoryRules ?? [],
      nextSafeStep: derivedNextStep,
      createdAt: new Date().toISOString(),
    });

    const markdown = renderHandoffMarkdown(packet);
    const handoffsRoot = path.resolve(this.repoRoot, '.factory', 'handoffs');
    const safeTaskId = sanitizeTaskIdForPath(input.task.id);
    const dir = path.resolve(handoffsRoot, safeTaskId);
    if (!dir.startsWith(`${handoffsRoot}${path.sep}`)) {
      throw new Error(`Handoff path escapes handoffs directory for taskId: "${input.task.id}"`);
    }
    fs.mkdirSync(dir, { recursive: true });

    const markdownPath = path.join(dir, `${handoffId}.md`);
    const jsonPath = path.join(dir, `${handoffId}.json`);
    const latestPath = path.join(dir, 'HANDOFF.md');

    atomicWriteFileSync(markdownPath, markdown);
    atomicWriteFileSync(latestPath, markdown);
    atomicWriteFileSync(jsonPath, `${JSON.stringify(packet, null, 2)}\n`);

    this.store.saveHandoff(packet, markdownPath);

    return { packet, markdown, markdownPath, jsonPath };
  }
}

export function renderHandoffMarkdown(p: HandoffPacket): string {
  const lines: string[] = [
    `# FACTORY HANDOFF PACKET (v1)`,
    `- Task ID: ${p.taskId} | Stage: ${p.stageId} | Handoff: ${p.handoffId}`,
    `- Previous Attempt: ${p.fromAgent} (${p.fromAttemptId}) -> Stopped: ${p.reason}`,
    `- Worktree Branch: ${p.worktreeBranch} | Base: ${p.baseCommit.slice(0, 8)} | Checkpoint HEAD: ${p.checkpointCommit.slice(0, 8)}`,
    '',
    `## 1. Task Contract & Acceptance Criteria (Immutable)`,
    `- Title: ${p.taskTitle}`,
    `- Goal: ${p.taskGoal}`,
    `- Allowed Paths: ${p.allowedPaths.map((x) => `\`${x}\``).join(', ')}`,
  ];

  if (p.acceptanceCriteria.length > 0) {
    lines.push('- Acceptance Criteria:');
    for (const ac of p.acceptanceCriteria) lines.push(`  - ${ac}`);
  }

  lines.push('', `## 2. Exact Workspace State (Git Ground Truth)`, '```text', escapeMarkdownFences(p.changedFilesStat), '```');

  if (p.recentActions.length > 0) {
    lines.push('- Recent Tool Actions:');
    p.recentActions.forEach((act, idx) => lines.push(`  ${idx + 1}. ${escapeMarkdownFences(act)}`));
  }

  lines.push('', `## 3. Deterministic Verification Ledger`);
  if (p.checks.length === 0) {
    lines.push('- No verification checks recorded yet.');
  } else {
    for (const c of p.checks) {
      lines.push(`- \`${c.command}\` (${c.name}): **${c.passed ? 'PASS' : 'FAIL'}** (exit ${c.exitCode})`);
      if (!c.passed && c.stderrExcerpt) {
        lines.push('  ```text', `  ${escapeMarkdownFences(c.stderrExcerpt.trim())}`, '  ```');
      }
    }
  }

  lines.push('', `## 4. Tried & Failed (DO NOT REPEAT)`);
  if (p.triedAndFailed.length === 0) {
    lines.push('- None.');
  } else {
    for (const f of p.triedAndFailed) {
      lines.push(`- [${f.agentName}] \`${f.action}\` failed (hash \`${f.errorHash}\`): ${f.errorExcerpt}`);
    }
  }

  if (p.resolvedQa.length > 0 || p.activeMemoryRules.length > 0) {
    lines.push('', `## 5. Resolved Decisions & Active Scoped Rules`);
    for (const qa of p.resolvedQa) {
      lines.push(`- **Q:** ${qa.question} -> **A (${qa.answeredBy}):** ${qa.answer}`);
    }
    for (const rule of p.activeMemoryRules) {
      lines.push(`- ${rule}`);
    }
  }

  lines.push(
    '',
    `## 6. Next Safe Step (Start Here — Do NOT Redo Completed Work)`,
    p.nextSafeStep,
    '',
  );

  return lines.join('\n');
}
