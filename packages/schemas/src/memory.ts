import { s, type Infer } from './validator.ts';

export const MEMORY_TIERS = ['taste', 'product', 'architecture', 'incident'] as const;
export type MemoryTier = (typeof MEMORY_TIERS)[number];

export const MemoryCitationSchema = s.object({
  path: s.string({ nonEmpty: true }),
  symbol: s.string().optional(),
  astSignatureHash: s.string().optional(),
  commitSha: s.string({ nonEmpty: true }),
  status: s.enumOf(['verified', 'stale', 'invalidated'] as const).default('verified'),
});
export type MemoryCitation = Infer<typeof MemoryCitationSchema>;

export const MemoryCardSchema = s.object({
  id: s.string({ nonEmpty: true }),
  projectId: s.string().nullable().default(null), // null = global User Taste
  tier: s.enumOf(MEMORY_TIERS),
  text: s.string({ nonEmpty: true }),
  scopeGlobs: s.array(s.string()).default(['**']),
  citations: s.array(MemoryCitationSchema).default([]),
  confidence: s.number({ min: 0, max: 1 }).default(0.9),
  pinned: s.boolean().default(false),
  status: s.enumOf(['active', 'needs_review', 'superseded', 'archived'] as const).default('active'),
  sourceTrust: s.enumOf(['human_feedback', 'pm_digest', 'tool_output', 'untrusted_repo'] as const).default('human_feedback'),
  validFrom: s.string({ nonEmpty: true }),
  validTo: s.string().nullable().default(null),
  supersededById: s.string().nullable().default(null),
  createdAt: s.string({ nonEmpty: true }),
  updatedAt: s.string({ nonEmpty: true }),
}).passthrough();

export type MemoryCard = Infer<typeof MemoryCardSchema>;
