import fs from 'node:fs';
import path from 'node:path';
import {
  MEMORY_TIERS,
  MemoryCardSchema,
  type CanonicalEventEnvelope,
  type MemoryCard,
  type MemoryTier,
} from '../../../schemas/src/index.ts';
import type { FactoryStore } from '../db/store.ts';
import { makeId } from '../drivers/types.ts';

export interface ReflectCandidate {
  tier: MemoryTier;
  text: string;
  sourceRef: string;
  confidence: number;
  reason: string;
}

export interface ReflectResult {
  candidates: ReflectCandidate[];
  savedCards: MemoryCard[];
  tasksScanned: number;
}

export interface MemoryDuplicatePair {
  keepId: string;
  duplicateId: string;
  tier: MemoryTier;
  similarity: number;
  keepText: string;
  duplicateText: string;
}

export interface MemoryContradictionPair {
  cardAId: string;
  cardBId: string;
  cardAText: string;
  cardBText: string;
  sharedTerms: string[];
  overlap: number;
}

export interface MemoryStaleEntry {
  cardId: string;
  tier: MemoryTier;
  text: string;
  reasons: string[];
}

export interface SkillOverlapPair {
  skillAId: string;
  skillBId: string;
  skillAName: string;
  skillBName: string;
  similarity: number;
}

export interface MeditateResult {
  totalActive: number;
  duplicates: MemoryDuplicatePair[];
  contradictions: MemoryContradictionPair[];
  stale: MemoryStaleEntry[];
  skillOverlaps: SkillOverlapPair[];
  prunedCount: number;
}

export interface RuminatePattern {
  tier: MemoryTier;
  text: string;
  count: number;
  sampleSources: string[];
  confidence: number;
}

export interface RuminateResult {
  patterns: RuminatePattern[];
  savedCards: MemoryCard[];
  messagesScanned: number;
  eventsScanned: number;
}

export interface BrainExportResult {
  outputDir: string;
  indexPath: string;
  fileCount: number;
  files: string[];
}

const MAX_LESSON_CHARS = 240;
const MAX_TASKS_SCANNED = 100;
const MAX_EVENTS_PER_TASK = 500;
const MAX_REFLECT_CANDIDATES = 25;
const MAX_RUMINATE_PATTERNS = 15;
const DUPLICATE_JACCARD_THRESHOLD = 0.72;
const CONTRADICTION_OVERLAP_THRESHOLD = 0.35;
const SKILL_OVERLAP_THRESHOLD = 0.75;
const RUMINATE_CLUSTER_THRESHOLD = 0.55;
const PRINCIPLE_SKILL_IDS = ['reflect', 'meditate', 'ruminate', 'engineering-principles'] as const;

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'before', 'after', 'but', 'by',
  'for', 'from', 'had', 'has', 'have', 'if', 'in', 'into', 'is', 'it', 'its', 'just',
  'more', 'no', 'of', 'on', 'or', 'our', 'out', 'over', 'please', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'to', 'too', 'up', 'was', 'we', 'were', 'what', 'when', 'where', 'which',
  'while', 'who', 'will', 'with', 'would', 'you', 'your', 'all', 'any', 'can', 'could',
  'did', 'does', 'done', 'each', 'make', 'sure', 'also', 'very', 'only',
]);

const POLARITY_WORDS = new Set([
  'always', 'must', 'prefer', 'enable', 'allow', 'require', 'use', 'using',
  'never', 'avoid', 'dont', 'do', 'not', 'disable', 'forbid', 'block', 'stop',
  'should', 'shouldnt', 'cannot', 'cant',
]);

const NEGATIVE_POLARITY_RE = /\b(?:never|avoid|don't|do\s+not|must\s+not|should\s+not|cannot|can't|disable|forbid|block|stop)\b/i;
const POSITIVE_POLARITY_RE = /\b(?:always|must|prefer|enable|allow|require|use)\b/i;
const DIRECTIVE_OR_FAILURE_RE = /\b(?:always|never|avoid|must|should|don't|do\s+not|prefer|keep|use|ensure|require|stop|fix|fail(?:ed|ing|ure)?|error|broken|timeout|lint|typecheck|test(?:s|ing)?|regress(?:ion)?|missing|instead|remember|forbid|disable|enable|allow|block)\b/i;
const GATE_FAIL_RE = /(?:pre-gate|quality\s+gate)\s*\(failed\)/i;

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[`*_>#]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s'/-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(raw: string, excludePolarity = false): Set<string> {
  const norm = normalizeText(raw).replace(/'/g, '');
  const tokens = new Set<string>();
  for (const part of norm.split(/\s+/)) {
    if (part.length < 2) continue;
    if (STOPWORDS.has(part)) continue;
    if (excludePolarity && POLARITY_WORDS.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isDuplicateText(a: string, b: string, threshold = DUPLICATE_JACCARD_THRESHOLD): boolean {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const polA = detectPolarity(normA);
  const polB = detectPolarity(normB);
  if (polA !== 'neutral' && polB !== 'neutral' && polA !== polB) return false;
  const shorterLen = Math.min(normA.length, normB.length);
  if (shorterLen >= 16 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }
  return jaccardSimilarity(tokenize(normA), tokenize(normB)) >= threshold;
}

function capLesson(raw: string, maxLen = MAX_LESSON_CHARS): string {
  const clean = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen - 3);
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = lastSpace > maxLen * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${trimmed.replace(/[,;:.\s]+$/, '')}...`;
}

function formatImperative(raw: string): string {
  const stripped = raw
    .replace(/^(?:please|hey|note|fyi|reminder)\s*[:,]?\s+/i, '')
    .trim();
  const capped = capLesson(stripped);
  if (!capped) return '';
  return capped[0]!.toUpperCase() + capped.slice(1);
}

function classifyTier(text: string, fallback: MemoryTier): MemoryTier {
  const lower = text.toLowerCase();
  if (/\b(?:pre-gate|lint|typecheck|test|ci|build|timeout|crash|exception|error|stall|fail(?:ed|ure)?|regression)\b/.test(lower)) {
    return 'incident';
  }
  if (/\b(?:schema|sqlite|fts|worktree|api|endpoint|module|architecture|migration|database|concurrency|queue|symlink|security|idempoten|boundary)\b/.test(lower)) {
    return 'architecture';
  }
  if (/\b(?:user|ux|ui|screen|button|modal|onboarding|copy|workflow|feature|spec|requirement|product|escalation)\b/.test(lower)) {
    return 'product';
  }
  if (/\b(?:prefer|style|tone|concise|format|naming|never|always|avoid|don't|do not|taste)\b/.test(lower)) {
    return 'taste';
  }
  return fallback;
}

function detectPolarity(text: string): 'positive' | 'negative' | 'neutral' {
  if (NEGATIVE_POLARITY_RE.test(text)) return 'negative';
  if (POSITIVE_POLARITY_RE.test(text)) return 'positive';
  return 'neutral';
}

function extractGateFailureLessons(text: string): string[] {
  const lessons: string[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (GATE_FAIL_RE.test(line)) continue;
    if (/fail|error|exit\s+[1-9]|lint|typecheck|test|denied|violation|missing/i.test(line)) {
      const lesson = formatImperative(`Fix recurring gate check before review: ${line}`);
      if (lesson) lessons.push(lesson);
    }
  }
  if (lessons.length === 0) {
    const first = lines.find((l) => !GATE_FAIL_RE.test(l));
    if (first) {
      const lesson = formatImperative(`Resolve pre-gate failure before review: ${first}`);
      if (lesson) lessons.push(lesson);
    }
  }
  return lessons.slice(0, 3);
}

function saveMemoryCandidate(
  store: FactoryStore,
  input: {
    projectId: string;
    tier: MemoryTier;
    text: string;
    sourceRef: string;
    confidence: number;
    sourceTrust: 'pm_digest' | 'human_feedback';
    now: string;
  },
): MemoryCard {
  const card = MemoryCardSchema.parse({
    id: makeId('M'),
    projectId: input.projectId,
    tier: input.tier,
    text: capLesson(input.text),
    scopeGlobs: ['**'],
    citations: [{ path: input.sourceRef, commitSha: 'HEAD', status: 'verified' }],
    confidence: Math.min(1, Math.max(0, Number(input.confidence.toFixed(2)))),
    pinned: false,
    status: 'active',
    sourceTrust: input.sourceTrust,
    validFrom: input.now,
    validTo: null,
    supersededById: null,
    createdAt: input.now,
    updatedAt: input.now,
  });
  store.upsertMemoryCard(card);
  return card;
}

function getProjectTasks(store: FactoryStore, projectId: string, taskId?: string) {
  if (taskId) {
    const single = store.getTask(taskId);
    if (!single || single.projectId !== projectId) return [];
    return [single];
  }
  return store.listTasks().filter((t) => t.projectId === projectId).slice(0, MAX_TASKS_SCANNED);
}

function getBoundedEvents(store: FactoryStore, taskId: string): CanonicalEventEnvelope[] {
  const events = store.listEvents(taskId, 0);
  return events.length > MAX_EVENTS_PER_TASK ? events.slice(-MAX_EVENTS_PER_TASK) : events;
}

function slugify(value: string, fallback = 'entry'): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/**
 * Deterministic, zero-LLM-token reflection pass.
 * Extracts durable lessons from task events (failed gates, escalations, human steers,
 * ask_pm resolutions, and merged outcomes), deduplicating against active SQLite memory cards.
 */
export function reflectProjectMemory(
  store: FactoryStore,
  input: { projectId: string; taskId?: string; save?: boolean },
): ReflectResult {
  const tasks = getProjectTasks(store, input.projectId, input.taskId);
  const existingActive = store.listMemoryCards(input.projectId, false);
  const candidates: ReflectCandidate[] = [];
  const candidateTrust = new Map<number, 'pm_digest' | 'human_feedback'>();

  const tryAddCandidate = (
    cand: ReflectCandidate,
    trust: 'pm_digest' | 'human_feedback',
  ): void => {
    if (candidates.length >= MAX_REFLECT_CANDIDATES) return;
    const text = formatImperative(cand.text);
    if (!text || text.length < 10) return;
    if (existingActive.some((card) => isDuplicateText(text, card.text))) return;
    if (candidates.some((prev) => isDuplicateText(text, prev.text))) return;

    const idx = candidates.length;
    candidates.push({
      ...cand,
      text,
      confidence: Math.min(1, Math.max(0, Number(cand.confidence.toFixed(2)))),
    });
    candidateTrust.set(idx, trust);
  };

  for (const task of tasks) {
    const events = getBoundedEvents(store, task.id);
    let sawFailureOrSteer = false;
    let sawMerged = false;

    for (const ev of events) {
      const payload = ev.payload;
      const sourceRef = `task:${task.id}#seq:${ev.seq}`;

      if (payload.type === 'message.assistant.completed' && GATE_FAIL_RE.test(payload.text)) {
        sawFailureOrSteer = true;
        for (const lesson of extractGateFailureLessons(payload.text)) {
          tryAddCandidate(
            {
              tier: 'incident',
              text: lesson,
              sourceRef,
              confidence: 0.85,
              reason: 'Failed deterministic pre-gate check',
            },
            'pm_digest',
          );
        }
        continue;
      }

      if (payload.type === 'message.assistant.completed' && /merged cleanly/i.test(payload.text)) {
        sawMerged = true;
        continue;
      }

      if (payload.type === 'message.user') {
        const isSteer = payload.steeringMode === 'live_steer' || payload.steeringMode === 'diff_annotation';
        const hasDirective = DIRECTIVE_OR_FAILURE_RE.test(payload.text);
        if (isSteer || (ev.actor.kind === 'user' && hasDirective)) {
          sawFailureOrSteer = true;
          tryAddCandidate(
            {
              tier: classifyTier(payload.text, 'taste'),
              text: payload.text,
              sourceRef,
              confidence: isSteer ? 0.9 : 0.78,
              reason: isSteer ? `Human ${payload.steeringMode} instruction` : 'Human task directive',
            },
            'human_feedback',
          );
        }
        continue;
      }

      if (payload.type === 'permission.resolved' && payload.decision === 'deny' && payload.feedback) {
        sawFailureOrSteer = true;
        tryAddCandidate(
          {
            tier: classifyTier(payload.feedback, 'taste'),
            text: `Respect denied action rule: ${payload.feedback}`,
            sourceRef,
            confidence: 0.88,
            reason: 'Human denied permission with feedback',
          },
          'human_feedback',
        );
        continue;
      }

      if (payload.type === 'handoff.created' && (payload.toDriver === 'human_escalation' || /escalat|stall|fail|error/i.test(payload.reason))) {
        sawFailureOrSteer = true;
        const summary = payload.summary || payload.reason;
        tryAddCandidate(
          {
            tier: classifyTier(summary, 'incident'),
            text: `Prevent escalation (${payload.reason}): ${summary}`,
            sourceRef,
            confidence: 0.8,
            reason: 'Task escalation handoff',
          },
          'pm_digest',
        );
        continue;
      }

      if (payload.type === 'attempt.ended' && (payload.reason === 'error' || payload.reason === 'stall_detected') && payload.error?.message) {
        sawFailureOrSteer = true;
        tryAddCandidate(
          {
            tier: 'incident',
            text: `Avoid ${payload.reason}: ${payload.error.message}`,
            sourceRef,
            confidence: 0.76,
            reason: `Attempt ended with ${payload.reason}`,
          },
          'pm_digest',
        );
        continue;
      }

      if (payload.type === 'tool.completed' && payload.status === 'error' && payload.outputSummary.trim().length >= 16) {
        sawFailureOrSteer = true;
        tryAddCandidate(
          {
            tier: 'incident',
            text: `Check tool failure cause before retry: ${payload.outputSummary}`,
            sourceRef,
            confidence: 0.7,
            reason: 'Tool execution failed',
          },
          'pm_digest',
        );
      }
    }

    for (const esc of store.listOpenEscalations(task.id)) {
      sawFailureOrSteer = true;
      const body = `${esc.title}: ${esc.promptMd}`.trim();
      tryAddCandidate(
        {
          tier: classifyTier(body, 'product'),
          text: `Clarify before execution: ${esc.title}`,
          sourceRef: `escalation:${esc.id}`,
          confidence: 0.82,
          reason: 'Open human escalation',
        },
        'pm_digest',
      );
    }

    for (const apm of store.listAskPmForTask(task.id)) {
      if (!apm.answer || !apm.answer.trim()) continue;
      if (apm.outcome === 'escalated_resolved' || apm.outcome === 'answered') {
        tryAddCandidate(
          {
            tier: classifyTier(apm.answer, 'product'),
            text: apm.answer,
            sourceRef: `ask_pm:${apm.id}`,
            confidence: apm.outcome === 'escalated_resolved' ? 0.92 : 0.78,
            reason: `ask_pm resolution (${apm.outcome})`,
          },
          apm.outcome === 'escalated_resolved' ? 'human_feedback' : 'pm_digest',
        );
      }
    }

    if (sawMerged && sawFailureOrSteer) {
      tryAddCandidate(
        {
          tier: 'architecture',
          text: `Verify fixes and gates end-to-end before merge for tasks like: ${task.title}`,
          sourceRef: `task:${task.id}#merged`,
          confidence: 0.72,
          reason: 'Merged cleanly after prior failures or steering',
        },
        'pm_digest',
      );
    }
  }

  const savedCards: MemoryCard[] = [];
  if (input.save) {
    const now = new Date().toISOString();
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      const trust = candidateTrust.get(i) ?? 'pm_digest';
      savedCards.push(
        saveMemoryCandidate(store, {
          projectId: input.projectId,
          tier: cand.tier,
          text: cand.text,
          sourceRef: cand.sourceRef,
          confidence: cand.confidence,
          sourceTrust: trust,
          now,
        }),
      );
    }
  }

  return {
    candidates,
    savedCards,
    tasksScanned: tasks.length,
  };
}

function compareCardPriority(a: MemoryCard, b: MemoryCard): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const timeA = Date.parse(a.updatedAt) || 0;
  const timeB = Date.parse(b.updatedAt) || 0;
  if (timeA !== timeB) return timeB - timeA;
  return a.id.localeCompare(b.id);
}

/**
 * Audits active SQLite memory cards and enabled skills for duplicates, contradictions,
 * stale entries, and overlapping skill instructions.
 * When `apply: true`, only marks duplicate losers as `superseded` — never hard-deletes
 * and never auto-modifies contradictions.
 */
export function meditateProjectMemory(
  store: FactoryStore,
  input: { projectId: string; apply?: boolean },
): MeditateResult {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const allCards = store.listMemoryCards(input.projectId, true);

  const liveActive = allCards.filter((c) => c.status === 'active' && c.validTo === null);
  const duplicates: MemoryDuplicatePair[] = [];
  const prunedIds = new Set<string>();
  const duplicatePairKeys = new Set<string>();

  for (let i = 0; i < liveActive.length; i++) {
    const a = liveActive[i]!;
    if (prunedIds.has(a.id)) continue;

    for (let j = i + 1; j < liveActive.length; j++) {
      const b = liveActive[j]!;
      if (prunedIds.has(b.id)) continue;
      if (a.tier !== b.tier && a.projectId !== b.projectId) continue;

      const polA = detectPolarity(a.text);
      const polB = detectPolarity(b.text);
      if (polA !== 'neutral' && polB !== 'neutral' && polA !== polB) continue;

      const normA = normalizeText(a.text);
      const normB = normalizeText(b.text);
      const exact = Boolean(normA) && normA === normB;
      const similarity = exact ? 1 : jaccardSimilarity(tokenize(normA), tokenize(normB));

      if (exact || similarity >= DUPLICATE_JACCARD_THRESHOLD) {
        const [winner, loser] = compareCardPriority(a, b) <= 0 ? [a, b] : [b, a];
        duplicates.push({
          keepId: winner.id,
          duplicateId: loser.id,
          tier: loser.tier,
          similarity: Number(similarity.toFixed(3)),
          keepText: winner.text,
          duplicateText: loser.text,
        });
        prunedIds.add(loser.id);
        duplicatePairKeys.add([a.id, b.id].sort().join('::'));
        if (loser.id === a.id) break;
      }
    }
  }

  const contradictions: MemoryContradictionPair[] = [];
  for (let i = 0; i < liveActive.length; i++) {
    const a = liveActive[i]!;
    const polA = detectPolarity(a.text);
    if (polA === 'neutral') continue;
    const topicA = tokenize(a.text, true);
    if (topicA.size === 0) continue;

    for (let j = i + 1; j < liveActive.length; j++) {
      const b = liveActive[j]!;
      const pairKey = [a.id, b.id].sort().join('::');
      if (duplicatePairKeys.has(pairKey)) continue;

      const polB = detectPolarity(b.text);
      if (polB === 'neutral' || polA === polB) continue;

      const topicB = tokenize(b.text, true);
      if (topicB.size === 0) continue;

      const sharedTerms: string[] = [];
      for (const token of topicA) {
        if (topicB.has(token)) sharedTerms.push(token);
      }
      const overlap = jaccardSimilarity(topicA, topicB);

      if (sharedTerms.length >= 2 || (sharedTerms.length >= 1 && overlap >= CONTRADICTION_OVERLAP_THRESHOLD)) {
        sharedTerms.sort();
        contradictions.push({
          cardAId: a.id,
          cardBId: b.id,
          cardAText: a.text,
          cardBText: b.text,
          sharedTerms,
          overlap: Number(overlap.toFixed(3)),
        });
      }
    }
  }

  const stale: MemoryStaleEntry[] = [];
  for (const card of allCards) {
    if (card.status === 'superseded' || card.status === 'archived') continue;
    const reasons: string[] = [];
    if (card.status === 'needs_review') {
      reasons.push('needs_review');
    }
    if (card.status === 'active' && card.validTo !== null) {
      const validToMs = Date.parse(card.validTo);
      if (!Number.isNaN(validToMs) && validToMs <= nowMs) {
        reasons.push('valid_to_expired');
      }
    }
    if (card.status === 'active' && card.citations.some((c) => c.status === 'stale' || c.status === 'invalidated')) {
      reasons.push('citation_stale_or_invalidated');
    }
    if (reasons.length > 0) {
      stale.push({
        cardId: card.id,
        tier: card.tier,
        text: card.text,
        reasons,
      });
    }
  }

  const enabledSkills = store.listSkills(true);
  const skillOverlaps: SkillOverlapPair[] = [];
  for (let i = 0; i < enabledSkills.length; i++) {
    const a = enabledSkills[i]!;
    const tokA = tokenize(a.instructions);
    if (tokA.size === 0) continue;
    for (let j = i + 1; j < enabledSkills.length; j++) {
      const b = enabledSkills[j]!;
      const tokB = tokenize(b.instructions);
      if (tokB.size === 0) continue;
      const similarity = jaccardSimilarity(tokA, tokB);
      if (similarity >= SKILL_OVERLAP_THRESHOLD) {
        skillOverlaps.push({
          skillAId: a.id,
          skillBId: b.id,
          skillAName: a.name,
          skillBName: b.name,
          similarity: Number(similarity.toFixed(3)),
        });
      }
    }
  }

  let prunedCount = 0;
  if (input.apply) {
    const byId = new Map(liveActive.map((c) => [c.id, c]));
    for (const dup of duplicates) {
      const loser = byId.get(dup.duplicateId);
      if (!loser) continue;
      const updated = MemoryCardSchema.parse({
        ...loser,
        status: 'superseded',
        supersededById: dup.keepId,
        validTo: nowIso,
        pinned: false,
        updatedAt: nowIso,
      });
      store.upsertMemoryCard(updated);
      prunedCount++;
    }
  }

  return {
    totalActive: liveActive.length,
    duplicates,
    contradictions,
    stale,
    skillOverlaps,
    prunedCount,
  };
}

/**
 * Mines historical PM user messages and task events for repeated imperative corrections
 * or failure directives (>= 2 occurrences) not yet captured by active memory cards.
 */
export function ruminateProjectHistory(
  store: FactoryStore,
  input: { projectId: string; save?: boolean },
): RuminateResult {
  const existingActive = store.listMemoryCards(input.projectId, false);
  const pmMessages = store.listPmMessages(input.projectId).filter((m) => m.role === 'user');
  const tasks = getProjectTasks(store, input.projectId);

  const observations: Array<{ text: string; source: string; tierHint: MemoryTier }> = [];
  let eventsScanned = 0;

  for (const msg of pmMessages) {
    const lines = msg.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (DIRECTIVE_OR_FAILURE_RE.test(line) && line.length >= 10) {
        observations.push({
          text: formatImperative(line),
          source: `pm:${msg.id}`,
          tierHint: classifyTier(line, 'product'),
        });
      }
    }
  }

  for (const task of tasks) {
    const events = getBoundedEvents(store, task.id);
    eventsScanned += events.length;

    for (const ev of events) {
      const payload = ev.payload;
      const source = `task:${task.id}#seq:${ev.seq}`;

      if (payload.type === 'message.user') {
        const isSteer = payload.steeringMode === 'live_steer' || payload.steeringMode === 'diff_annotation';
        if (isSteer || DIRECTIVE_OR_FAILURE_RE.test(payload.text)) {
          const text = formatImperative(payload.text);
          if (text.length >= 10) {
            observations.push({
              text,
              source,
              tierHint: classifyTier(text, 'taste'),
            });
          }
        }
      } else if (payload.type === 'permission.resolved' && payload.feedback && payload.feedback.trim().length >= 10) {
        observations.push({
          text: formatImperative(payload.feedback),
          source,
          tierHint: classifyTier(payload.feedback, 'taste'),
        });
      } else if (payload.type === 'handoff.created' && (payload.toDriver === 'human_escalation' || /escalat|stall|fail|error/i.test(payload.reason))) {
        const text = formatImperative(payload.summary || payload.reason);
        if (text.length >= 10) {
          observations.push({
            text,
            source,
            tierHint: classifyTier(text, 'incident'),
          });
        }
      } else if (payload.type === 'message.assistant.completed' && GATE_FAIL_RE.test(payload.text)) {
        for (const lesson of extractGateFailureLessons(payload.text)) {
          observations.push({
            text: lesson,
            source,
            tierHint: 'incident',
          });
        }
      } else if (payload.type === 'attempt.ended' && (payload.reason === 'error' || payload.reason === 'stall_detected') && payload.error?.message) {
        observations.push({
          text: formatImperative(`Avoid ${payload.reason}: ${payload.error.message}`),
          source,
          tierHint: 'incident',
        });
      }
    }

    for (const apm of store.listAskPmForTask(task.id)) {
      if (apm.answer && apm.answer.trim().length >= 10) {
        observations.push({
          text: formatImperative(apm.answer),
          source: `ask_pm:${apm.id}`,
          tierHint: classifyTier(apm.answer, 'product'),
        });
      }
    }
  }

  interface Cluster {
    representative: string;
    norm: string;
    tokens: Set<string>;
    tier: MemoryTier;
    count: number;
    sampleSources: string[];
  }

  const clusters: Cluster[] = [];
  for (const obs of observations) {
    if (!obs.text) continue;
    const norm = normalizeText(obs.text);
    if (!norm) continue;
    const tokens = tokenize(norm);
    if (tokens.size === 0) continue;

    let matched: Cluster | null = null;
    for (const cluster of clusters) {
      if (cluster.norm === norm || jaccardSimilarity(cluster.tokens, tokens) >= RUMINATE_CLUSTER_THRESHOLD) {
        matched = cluster;
        break;
      }
    }

    if (matched) {
      matched.count++;
      if (matched.sampleSources.length < 5 && !matched.sampleSources.includes(obs.source)) {
        matched.sampleSources.push(obs.source);
      }
    } else {
      clusters.push({
        representative: obs.text,
        norm,
        tokens,
        tier: obs.tierHint,
        count: 1,
        sampleSources: [obs.source],
      });
    }
  }

  const patterns: RuminatePattern[] = clusters
    .filter((c) => c.count >= 2)
    .filter((c) => !existingActive.some((card) => isDuplicateText(c.representative, card.text)))
    .map((c) => ({
      tier: c.tier,
      text: capLesson(c.representative),
      count: c.count,
      sampleSources: c.sampleSources,
      confidence: Number(Math.min(0.95, 0.65 + c.count * 0.08).toFixed(2)),
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return a.text.localeCompare(b.text);
    })
    .slice(0, MAX_RUMINATE_PATTERNS);

  const savedCards: MemoryCard[] = [];
  if (input.save) {
    const now = new Date().toISOString();
    for (const pattern of patterns) {
      savedCards.push(
        saveMemoryCandidate(store, {
          projectId: input.projectId,
          tier: pattern.tier,
          text: pattern.text,
          sourceRef: pattern.sampleSources[0] ?? `ruminate:${input.projectId}`,
          confidence: pattern.confidence,
          sourceTrust: 'pm_digest',
          now,
        }),
      );
    }
  }

  return {
    patterns,
    savedCards,
    messagesScanned: pmMessages.length,
    eventsScanned,
  };
}

function assertNoSymlinkPath(baseDir: string, targetPath: string): void {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Invalid brain export path outside repository root: ${rel}`);
  }
  let current = baseDir;
  const segments = rel.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    current = path.join(current, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to traverse symlink during brain export: ${current}`);
    }
  }
}

function resolveSafeOutputDir(repoRoot: string, rawSubdir?: string): { realRoot: string; outputDir: string } {
  const subdir = (rawSubdir ?? '.factory/brain').trim();
  if (!subdir || subdir.includes('\0')) {
    throw new Error('Invalid brain export subdir.');
  }
  if (path.isAbsolute(subdir)) {
    throw new Error('Invalid brain export subdir: absolute paths are not allowed.');
  }
  const segments = subdir.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '..')) {
    throw new Error('Invalid brain export subdir: path traversal is not allowed.');
  }

  const resolvedRoot = path.resolve(repoRoot);
  const outputDir = path.resolve(resolvedRoot, ...segments);
  if (!outputDir.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Invalid brain export subdir: output directory must stay inside repoRoot.');
  }

  assertNoSymlinkPath(resolvedRoot, outputDir);
  const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  fs.mkdirSync(outputDir, { recursive: true });
  const realOutput = fs.realpathSync(outputDir);
  if (!realOutput.startsWith(realRoot + path.sep)) {
    throw new Error('Invalid brain export subdir: resolved path escapes repoRoot.');
  }

  return { realRoot, outputDir: realOutput };
}

function cleanStaleMarkdownFiles(dirPath: string, realOutput: string, expectedNames: Set<string>): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to manage non-directory or symlink path: ${dirPath}`);
  }
  const realDir = fs.realpathSync(dirPath);
  if (!realDir.startsWith(realOutput + path.sep)) {
    throw new Error(`Managed subdirectory escaped output directory: ${dirPath}`);
  }
  for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.md')) continue;
    if (expectedNames.has(entry.name)) continue;
    const entryPath = path.join(realDir, entry.name);
    const entryStat = fs.lstatSync(entryPath);
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
    fs.unlinkSync(entryPath);
  }
}

function buildTitleFromText(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= 72) return clean;
  const slice = clean.slice(0, 69);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).replace(/[,;:.\s]+$/, '')}...`;
}

/**
 * One-way export from SQLite (single source of truth) into a clean markdown brain vault
 * inside `repoRoot/<subdir>` (default `.factory/brain`). Pure Node JS — macOS & Linux safe.
 */
export function exportBrainVault(
  store: FactoryStore,
  input: {
    projectId: string;
    repoRoot: string;
    subdir?: string;
    includePrinciples?: boolean;
  },
): BrainExportResult {
  const includePrinciples = input.includePrinciples !== false;
  const { outputDir } = resolveSafeOutputDir(input.repoRoot, input.subdir);

  const cards = store
    .listMemoryCards(input.projectId, false)
    .filter((c) => c.projectId === input.projectId || (c.projectId === null && c.tier === 'taste'));

  const files: string[] = [];
  const sections: Array<{ heading: string; entries: Array<{ link: string; summary: string }> }> = [];

  for (const tier of MEMORY_TIERS) {
    const tierDir = path.join(outputDir, tier);
    assertNoSymlinkPath(outputDir, tierDir);
    fs.mkdirSync(tierDir, { recursive: true });

    const tierCards = cards
      .filter((c) => c.tier === tier)
      .sort((a, b) => a.text.localeCompare(b.text) || a.id.localeCompare(b.id));

    const expectedNames = new Set<string>();
    const entries: Array<{ link: string; summary: string }> = [];

    for (const card of tierCards) {
      const idSuffix = slugify(card.id, 'card').slice(-8);
      const baseSlug = slugify(buildTitleFromText(card.text), tier);
      const slug = `${baseSlug}-${idSuffix}`;
      const filename = `${slug}.md`;
      expectedNames.add(filename);

      const filePath = path.join(tierDir, filename);
      assertNoSymlinkPath(outputDir, filePath);

      const citations = card.citations.length > 0
        ? card.citations.map((c) => c.path).join(', ')
        : 'none';
      const markdown = [
        `# ${buildTitleFromText(card.text)}`,
        '',
        `- Tier: \`${card.tier}\``,
        `- Scope: \`${card.projectId ?? 'global'}\``,
        `- Trust: \`${card.sourceTrust}\` | Confidence: \`${card.confidence}\` | Pinned: \`${card.pinned ? 'yes' : 'no'}\``,
        `- Paths: \`${card.scopeGlobs.join(', ')}\``,
        `- Source: ${citations}`,
        '',
        card.text.trim(),
        '',
      ].join('\n');

      fs.writeFileSync(filePath, markdown, 'utf8');
      files.push(`${tier}/${filename}`);
      entries.push({
        link: `${tier}/${slug}`,
        summary: buildTitleFromText(card.text),
      });
    }

    cleanStaleMarkdownFiles(tierDir, outputDir, expectedNames);
    entries.sort((a, b) => a.link.localeCompare(b.link));
    sections.push({
      heading: tier[0]!.toUpperCase() + tier.slice(1),
      entries,
    });
  }

  if (includePrinciples) {
    const principlesDir = path.join(outputDir, 'principles');
    assertNoSymlinkPath(outputDir, principlesDir);
    fs.mkdirSync(principlesDir, { recursive: true });

    const expectedNames = new Set<string>();
    const entries: Array<{ link: string; summary: string }> = [];

    for (const skillId of PRINCIPLE_SKILL_IDS) {
      const skill = store.getSkill(skillId);
      if (!skill) continue;

      const slug = slugify(skill.id, 'principle');
      const filename = `${slug}.md`;
      expectedNames.add(filename);

      const filePath = path.join(principlesDir, filename);
      assertNoSymlinkPath(outputDir, filePath);

      const markdown = [
        `# ${skill.name}`,
        '',
        `- Skill ID: \`${skill.id}\``,
        `- Tags: ${skill.tags.length > 0 ? skill.tags.map((t) => `\`${t}\``).join(', ') : 'none'}`,
        '',
        skill.description.trim(),
        '',
        '## Instructions',
        '',
        skill.instructions.trim(),
        '',
      ].join('\n');

      fs.writeFileSync(filePath, markdown, 'utf8');
      files.push(`principles/${filename}`);
      entries.push({
        link: `principles/${slug}`,
        summary: skill.description.trim() || skill.name,
      });
    }

    cleanStaleMarkdownFiles(principlesDir, outputDir, expectedNames);
    entries.sort((a, b) => a.link.localeCompare(b.link));
    sections.push({
      heading: 'Principles',
      entries,
    });
  }

  const indexLines: string[] = [
    '# Facto Brain Vault',
    '',
    'One-way read-only export from SQLite (`factory.db` remains the single source of truth).',
    '',
  ];

  for (const section of sections) {
    indexLines.push(`## ${section.heading}`, '');
    if (section.entries.length === 0) {
      indexLines.push('- _(none)_', '');
      continue;
    }
    for (const entry of section.entries) {
      indexLines.push(`- [[${entry.link}]] — ${entry.summary}`);
    }
    indexLines.push('');
  }

  const indexPath = path.join(outputDir, 'index.md');
  assertNoSymlinkPath(outputDir, indexPath);
  fs.writeFileSync(indexPath, indexLines.join('\n'), 'utf8');
  files.push('index.md');
  files.sort((a, b) => a.localeCompare(b));

  return {
    outputDir,
    indexPath,
    fileCount: files.length,
    files,
  };
}
