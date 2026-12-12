import { TaskSpecSchema, type TaskSpec } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { makeId } from '../drivers/types.ts';
import { isTechnicalArchitectureQuestion } from './pm-router.ts';

export interface PmReplyResult {
  userMessageId: string;
  pmMessageId: string;
  replyText: string;
  bullets: string[];
  suggestedTitle: string;
  citedMemoryIds: string[];
  architectureWarning?: string;
}

/**
 * Product Studio Service:
 * Maintains one continuous, project-isolated Product Manager conversation per project.
 * Strictly focused on WHAT & WHY (user outcomes, UX flows, edge cases) — never dives into
 * code or architecture — and compiles discussions into zero-ambiguity TaskContracts.
 */
export class ProductStudioService {
  private readonly store: FactoryStore;

  constructor(store: FactoryStore) {
    this.store = store;
  }

  public sendMessage(projectId: string, userText: string): PmReplyResult {
    const clean = userText.trim();
    const userMessageId = makeId('pm-u');
    this.store.appendPmMessage({
      id: userMessageId,
      projectId,
      role: 'user',
      content: clean,
    });

    const relatedMemories = this.store
      .searchActiveMemories(clean, projectId, 4)
      .filter((m) => m.tier === 'product' || m.tier === 'taste');
    const allProductRules = this.store
      .listMemoryCards(projectId)
      .filter((m) => m.tier === 'product');

    const archLeak = isTechnicalArchitectureQuestion(clean);
    const suggestedTitle = clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;

    const bullets = [
      `User outcome: ${clean}`,
      relatedMemories.length > 0
        ? `Respects active product rule [${relatedMemories[0]!.id}]: ${relatedMemories[0]!.text}`
        : 'Preserve existing user progress and show clear, calm feedback on every edge case',
      'Failure recovery: handle timeouts or cancellations gracefully without losing user state',
    ];

    const replyText = archLeak
      ? `Noted your goal — I'll keep our product spec strictly focused on user behavior and outcomes (leaving technical implementation choices to the Planner and Builder). Based on your ${allProductRules.length} active Product Memory rule(s), here is the clear feature scope ready to delegate:`
      : `Got it. Checked against your ${allProductRules.length} active Product Memory rule(s)${
          relatedMemories.length > 0 ? ` (especially ${relatedMemories.map((m) => m.id).join(', ')})` : ''
        }. I've framed this as a clean, testable user experience scope — no code assumptions yet. Click "Launch to Factory" whenever you want downstream agents to plan and build it:`;

    const pmMessageId = makeId('pm-a');
    this.store.appendPmMessage({
      id: pmMessageId,
      projectId,
      role: 'pm',
      content: replyText,
      bullets,
      suggestedTitle,
    });

    return {
      userMessageId,
      pmMessageId,
      replyText,
      bullets,
      suggestedTitle,
      citedMemoryIds: relatedMemories.map((m) => m.id),
      architectureWarning: archLeak ? 'Stripped technical implementation phrasing from Product Contract.' : undefined,
    };
  }

  public compileTaskContract(input: {
    projectId: string;
    title: string;
    goal: string;
    bullets?: string[];
    allowedPaths?: string[];
    riskLevel?: TaskSpec['riskLevel'];
    entryStageId?: string;
    sourcePmMessageId?: string;
  }): TaskSpec {
    const now = new Date().toISOString();
    const existingCount = this.store.listTasks().length;
    const taskId = `SF-${101 + existingCount + Math.floor(Math.random() * 9)}`;
    const uniqueId = this.store.getTask(taskId) ? `SF-${Date.now().toString(36).slice(-4).toUpperCase()}` : taskId;

    const criteria = (input.bullets && input.bullets.length > 0 ? input.bullets : [input.goal]).map(
      (stmt, idx) => ({
        reqCode: `AC-${idx + 1}`,
        earsPattern: 'event_driven' as const,
        statement: stmt,
      }),
    );

    const spec = TaskSpecSchema.parse({
      id: uniqueId,
      projectId: input.projectId,
      title: input.title.trim(),
      goal: input.goal.trim(),
      acceptanceCriteria: criteria,
      allowedPaths: input.allowedPaths && input.allowedPaths.length > 0 ? input.allowedPaths : ['src/**'],
      riskLevel: input.riskLevel ?? 'low',
      status: 'queued',
      currentStageId: input.entryStageId ?? 'plan',
      createdAt: now,
      updatedAt: now,
    });

    this.store.upsertTask(spec);
    if (input.sourcePmMessageId) {
      this.store.markPmMessageLaunched(input.sourcePmMessageId, spec.id);
    }
    return spec;
  }
}
