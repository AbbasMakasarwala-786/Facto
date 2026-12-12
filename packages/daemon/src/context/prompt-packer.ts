import crypto from 'node:crypto';
import type { MemoryCard, TaskSpec } from '../../../schemas/src/index.ts';

export interface StaticToolSchema {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface PromptPackInput {
  roleSystemPrompt: string;
  staticTools: StaticToolSchema[];
  repoMapRendered: string;
  baseCommit: string;
  pinnedTasteRules: MemoryCard[];
  // Dynamic tail (varies per turn/task without busting KV cache prefix!)
  scopedRules: MemoryCard[];
  task: TaskSpec;
  handoffMarkdown?: string;
  turnInstruction: string;
  maxScopedMemoryTokens?: number;
}

export interface PackedPrompt {
  /** Byte-exact cacheable prefix across turns 1..N for the same baseCommit & role. */
  staticPrefix: string;
  /** SHA-256 hash of staticPrefix for deterministic KV-cache stability verification. */
  prefixHash: string;
  /** Dynamic per-turn suffix (glob-matched rules, task contract, handoff, turn prompt). */
  dynamicTail: string;
  /** Combined prompt ready to transmit. */
  fullPrompt: string;
  estimatedStaticTokens: number;
  estimatedDynamicTokens: number;
  injectedMemoryIds: string[];
}

/**
 * KV-Cache-First Prompt Packer:
 * Strictly places immutable data first (`Role -> Sorted Static Tools -> Repo Map@baseCommit -> Pinned Taste <=25`)
 * and dynamic/per-turn data last (`Scoped Arch/Product Rules <=1200 tok -> Task Contract -> Handoff -> Turn`).
 * Never inserts timestamps or random IDs into `staticPrefix`.
 */
export function packKvCachePrompt(input: PromptPackInput): PackedPrompt {
  const sortedTools = [...input.staticTools].sort((a, b) => a.name.localeCompare(b.name));
  const sortedTaste = [...input.pinnedTasteRules]
    .filter((m) => m.tier === 'taste' && m.status === 'active' && m.validTo === null)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 25);

  const staticParts: string[] = [
    '## SYSTEM ROLE',
    input.roleSystemPrompt.trim(),
    '',
    '## STATIC TOOL SCHEMAS (SORTED)',
    ...sortedTools.map((t) => `- ${t.name}: ${t.description}`),
    '',
    `## REPO MAP (PINNED @ ${input.baseCommit.slice(0, 12)})`,
    input.repoMapRendered.trim(),
    '',
    '## USER TASTE CONSTITUTION (PINNED)',
    ...(sortedTaste.length > 0
      ? sortedTaste.map((m) => `- [${m.id}] ${m.text}`)
      : ['- Keep changes minimal, clean, and well-tested.']),
  ];

  const staticPrefix = staticParts.join('\n');
  const prefixHash = crypto.createHash('sha256').update(staticPrefix, 'utf8').digest('hex');

  // Dynamic suffix strictly capped for scoped memories (default <= 1200 tokens)
  const maxMemChars = (input.maxScopedMemoryTokens ?? 1200) * 4;
  const scopedLines: string[] = [];
  const injectedMemoryIds: string[] = sortedTaste.map((m) => m.id);
  let memChars = 0;

  for (const m of input.scopedRules) {
    if (m.status !== 'active' || m.validTo !== null) continue;
    // Skip rules whose citations are marked stale/invalidated
    if (m.citations.some((c) => c.status !== 'verified')) continue;
    const line = `- [${m.id}|${m.tier}|${m.scopeGlobs.join(',')}] ${m.text}`;
    if (memChars + line.length + 1 > maxMemChars) break;
    scopedLines.push(line);
    injectedMemoryIds.push(m.id);
    memChars += line.length + 1;
  }

  const dynamicParts: string[] = [
    '## SCOPED ACTIVE MEMORY RULES',
    ...(scopedLines.length > 0 ? scopedLines : ['- (none matched for current paths)']),
    '',
    '## TASK CONTRACT',
    `- ID: ${input.task.id}`,
    `- Title: ${input.task.title}`,
    `- Goal: ${input.task.goal}`,
    `- Allowed Paths: ${input.task.allowedPaths.join(', ')}`,
    ...(input.task.acceptanceCriteria.length > 0
      ? [
          '- Acceptance Criteria:',
          ...input.task.acceptanceCriteria.map((ac) => `  - [${ac.reqCode}] ${ac.statement}`),
        ]
      : []),
  ];

  if (input.handoffMarkdown) {
    dynamicParts.push('', '## ACTIVE HANDOFF PACKET', input.handoffMarkdown.trim());
  }

  dynamicParts.push('', '## TURN INSTRUCTION', input.turnInstruction.trim());

  const dynamicTail = dynamicParts.join('\n');
  const fullPrompt = `${staticPrefix}\n\n---\n\n${dynamicTail}`;

  return {
    staticPrefix,
    prefixHash,
    dynamicTail,
    fullPrompt,
    estimatedStaticTokens: Math.ceil(staticPrefix.length / 4),
    estimatedDynamicTokens: Math.ceil(dynamicTail.length / 4),
    injectedMemoryIds: Array.from(new Set(injectedMemoryIds)),
  };
}
