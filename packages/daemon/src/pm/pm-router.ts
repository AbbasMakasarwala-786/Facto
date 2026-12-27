import { MemoryCardSchema, type MemoryCard } from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { makeId } from '../drivers/types.ts';

const ARCH_LEAKAGE_PATTERNS: RegExp[] = [
  /\b(zustand|redux|mobx|recoil|context api|useMemo|useCallback|useEffect)\b/i,
  /\b(sql index|b-tree|btree|foreign key|orm|drizzle|prisma|sequelize|typeorm)\b/i,
  /\b(sqlite|postgres|postgresql|mysql|mongodb|nosql|database schema|typescript|javascript)\b/i,
  /\b(redis hash|memcached|kafka topic|rabbitmq|grpc|protobuf|graphql resolver)\b/i,
  /\b(singleton|dependency injection|factory pattern|mutex|semaphore|goroutine|thread pool)\b/i,
  /\b(tailwindcss|css modules|styled-components|webpack|vite plugin|esbuild)\b/i,
];

const HIGH_RISK_DOMAIN_PATTERNS: RegExp[] = [
  /\b(billing|charge|refund|vat|tax|pricing|payment|invoice|delete account|privacy|gdpr|auth|oauth|security)\b/i,
];

export interface AskPmRequest {
  taskId: string;
  projectId: string;
  stageId: string;
  question: string;
  reversibility?: 'easily_reversible' | 'costly_to_reverse' | 'irreversible_user_impact';
  blocking?: boolean;
  candidateOptions?: Array<{ id: string; label: string; description?: string; recommended?: boolean }>;
}

export type AskPmResult =
  | {
      outcome: 'rejected_arch_question';
      message: string;
    }
  | {
      outcome: 'cached_answer' | 'auto_answered';
      answer: string;
      citations: string[];
      groundingScore: number;
    }
  | {
      outcome: 'escalated_human';
      escalationId: string;
      reason: string;
      suspendedBuilder: boolean;
    };

export function normalizeQuestion(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isTechnicalArchitectureQuestion(text: string): boolean {
  return ARCH_LEAKAGE_PATTERNS.some((rx) => rx.test(text));
}

function tokenOverlapScore(question: string, memoryText: string): number {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'should', 'when', 'what', 'how', 'into', 'our']);
  const qTokens = normalizeQuestion(question)
    .split(' ')
    .filter((w) => w.length > 2 && !stop.has(w));
  if (qTokens.length === 0) return 0;
  const mSet = new Set(normalizeQuestion(memoryText).split(' '));
  let hits = 0;
  for (const tok of qTokens) {
    if (mSet.has(tok)) hits++;
  }
  return hits / qTokens.length;
}

/**
 * Code-Enforced `ask_pm()` Router:
 * 1. Architecture Firewall (rejects code/framework questions back to Planner/Arch Memory)
 * 2. Semantic/Lexical Dedup Cache (0 tokens on repeated questions for the same task)
 * 3. Call Budget Circuit Breaker (default max 3 calls per task)
 * 4. Multi-Signal Grounding + Risk/Reversibility Threshold (never trusts raw LLM confidence)
 * 5. Async Suspend-on-Escalate (checkpoints & terminates live Builder process while awaiting human!)
 */
export class PmRouter {
  private readonly store: FactoryStore;
  private readonly maxCallsPerTask: number;

  constructor(store: FactoryStore, opts?: { maxCallsPerTask?: number }) {
    this.store = store;
    this.maxCallsPerTask = opts?.maxCallsPerTask ?? 3;
  }

  public async askPm(
    req: AskPmRequest,
    hooks?: { onSuspendForHuman?: (taskId: string) => Promise<void> },
  ): Promise<AskPmResult> {
    const qNorm = normalizeQuestion(req.question);

    // 1. Architecture Firewall
    if (isTechnicalArchitectureQuestion(req.question)) {
      const msg =
        'Rejected by PM Architecture Firewall: this is a technical implementation question, not a product/UX decision. Defer to Planner or Architecture Memory.';
      this.store.recordAskPm({
        id: makeId('apm'),
        taskId: req.taskId,
        projectId: req.projectId,
        questionNorm: qNorm,
        question: req.question,
        outcome: 'rejected_arch_question',
        answer: msg,
      });
      return { outcome: 'rejected_arch_question', message: msg };
    }

    // 2. Dedup Cache on same task
    const history = this.store.listAskPmForTask(req.taskId);
    for (const prev of history) {
      if (
        prev.answer &&
        (prev.outcome === 'auto_answered' || prev.outcome === 'escalated_resolved') &&
        (prev.questionNorm === qNorm || tokenOverlapScore(req.question, prev.question) >= 0.85)
      ) {
        return {
          outcome: 'cached_answer',
          answer: prev.answer,
          citations: prev.citations,
          groundingScore: 1.0,
        };
      }
    }

    // 3. Call Budget Circuit Breaker
    const countedCalls = history.filter((h) => h.outcome !== 'rejected_arch_question').length;
    if (countedCalls >= this.maxCallsPerTask) {
      return await this.escalateToHuman(
        req,
        qNorm,
        `ask_pm() budget reached (${countedCalls}/${this.maxCallsPerTask} calls) — human consolidation required.`,
        hooks?.onSuspendForHuman,
      );
    }

    // 4. Scoped Active Product Memory Retrieval + Grounding Score
    // Fetch a generous candidate pool before filtering by tier so product rules
    // are never dropped behind >6 higher-ranked other-tier cards.
    const hits = this.store
      .searchActiveMemories(req.question, req.projectId, 50)
      .filter((m) => m.tier === 'product');

    const best = hits[0];
    const groundingScore = best ? tokenOverlapScore(req.question, best.text) : 0;

    const isHighRisk =
      req.reversibility === 'irreversible_user_impact' ||
      HIGH_RISK_DOMAIN_PATTERNS.some((rx) => rx.test(req.question));
    const requiredScore = isHighRisk
      ? 0.55
      : req.reversibility === 'costly_to_reverse'
        ? 0.45
        : 0.35;

    if (best && groundingScore >= requiredScore) {
      const answer = `${best.text} (Cited active Product Memory ${best.id})`;
      this.store.recordAskPm({
        id: makeId('apm'),
        taskId: req.taskId,
        projectId: req.projectId,
        questionNorm: qNorm,
        question: req.question,
        outcome: 'auto_answered',
        answer,
        citations: [best.id],
      });
      return {
        outcome: 'auto_answered',
        answer,
        citations: [best.id],
        groundingScore,
      };
    }

    // 5. Escalate cleanly to human & suspend Builder process (zero resource leak while waiting!)
    return await this.escalateToHuman(
      req,
      qNorm,
      best
        ? `Low product memory grounding (${Math.round(groundingScore * 100)}% < ${Math.round(requiredScore * 100)}% threshold for this decision).`
        : 'No matching active Product Memory rule covers this product edge case.',
      hooks?.onSuspendForHuman,
    );
  }

  private async escalateToHuman(
    req: AskPmRequest,
    qNorm: string,
    reason: string,
    onSuspendForHuman?: (taskId: string) => Promise<void>,
  ): Promise<Extract<AskPmResult, { outcome: 'escalated_human' }>> {
    let suspendedBuilder = false;
    if (onSuspendForHuman) {
      await onSuspendForHuman(req.taskId);
      suspendedBuilder = true;
    }

    const escalationId = makeId('esc');
    const options =
      req.candidateOptions && req.candidateOptions.length > 0
        ? req.candidateOptions
        : [
            {
              id: 'opt_safe',
              label: 'Choose safest user-preserving behavior (Recommended)',
              description: 'Avoid data loss or unexpected charges; surface clear status message.',
              recommended: true,
            },
            {
              id: 'opt_strict',
              label: 'Block and prompt the user explicitly',
              description: 'Fail closed with a clear recovery button.',
            },
          ];

    this.store.openEscalation({
      id: escalationId,
      taskId: req.taskId,
      stageId: req.stageId,
      kind: 'pm_escalation',
      glowKind: 'amber_decision',
      title: 'PM Escalation — Product Input Needed',
      promptMd: `${req.question}\n\n*Why PM escalated:* ${reason}`,
      options,
    });

    this.store.recordAskPm({
      id: makeId('apm'),
      taskId: req.taskId,
      projectId: req.projectId,
      questionNorm: qNorm,
      question: req.question,
      outcome: 'escalated_human',
    });

    this.store.updateTaskStatus(req.taskId, 'waiting_human', req.stageId);

    return {
      outcome: 'escalated_human',
      escalationId,
      reason,
      suspendedBuilder,
    };
  }

  /**
   * Closed-loop memory write-back when human resolves a PM escalation:
   * commits the decision as an active Product Memory card so future agents auto-answer it!
   */
  public resolveEscalation(input: {
    escalationId: string;
    taskId: string;
    projectId: string;
    question: string;
    answer: string;
    saveToProductMemory?: boolean;
  }): { memoryCard: MemoryCard | null } {
    const existing = this.store.getEscalation(input.escalationId);
    if (!existing) {
      throw new Error(`Escalation "${input.escalationId}" not found.`);
    }
    if (existing.status !== 'open') {
      throw new Error(`Escalation "${input.escalationId}" is already ${existing.status}.`);
    }

    this.store.resolveEscalation(input.escalationId, {
      answer: input.answer,
      savedToMemory: input.saveToProductMemory !== false,
    });

    let memoryCard: MemoryCard | null = null;
    if (input.saveToProductMemory !== false) {
      const now = new Date().toISOString();
      memoryCard = MemoryCardSchema.parse({
        id: makeId('M'),
        projectId: input.projectId,
        tier: 'product',
        text: input.answer,
        scopeGlobs: ['**'],
        citations: [{ path: 'Product Memory', commitSha: 'HEAD', status: 'verified' }],
        confidence: 1.0,
        pinned: true,
        status: 'active',
        sourceTrust: 'human_feedback',
        validFrom: now,
        createdAt: now,
        updatedAt: now,
      });
      this.store.upsertMemoryCard(memoryCard);
    }

    this.store.recordAskPm({
      id: makeId('apm'),
      taskId: input.taskId,
      projectId: input.projectId,
      questionNorm: normalizeQuestion(input.question),
      question: input.question,
      outcome: 'escalated_resolved',
      answer: input.answer,
      citations: memoryCard ? [memoryCard.id] : [],
    });

    return { memoryCard };
  }
}
