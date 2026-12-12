import { s, type Infer } from './validator.ts';

export const CheckResultSchema = s.object({
  name: s.string({ nonEmpty: true }),
  command: s.string({ nonEmpty: true }),
  passed: s.boolean(),
  exitCode: s.number({ int: true }).default(0),
  stderrExcerpt: s.string().default(''),
  durationMs: s.number({ min: 0 }).default(0),
});
export type CheckResult = Infer<typeof CheckResultSchema>;

export const TriedAndFailedEntrySchema = s.object({
  ts: s.string({ nonEmpty: true }),
  attemptId: s.string({ nonEmpty: true }),
  agentName: s.string({ nonEmpty: true }),
  action: s.string({ nonEmpty: true }),
  errorExcerpt: s.string({ nonEmpty: true }),
  errorHash: s.string({ nonEmpty: true }),
});
export type TriedAndFailedEntry = Infer<typeof TriedAndFailedEntrySchema>;

export const ResolvedQaSchema = s.object({
  question: s.string({ nonEmpty: true }),
  answer: s.string({ nonEmpty: true }),
  answeredBy: s.enumOf(['pm_memory', 'user'] as const),
  citations: s.array(s.string()).default([]),
});
export type ResolvedQa = Infer<typeof ResolvedQaSchema>;

export const HandoffPacketSchema = s.object({
  schemaVersion: s.literal(1).default(1),
  handoffId: s.string({ nonEmpty: true }),
  taskId: s.string({ nonEmpty: true }),
  stageId: s.string({ nonEmpty: true }),
  fromAttemptId: s.string({ nonEmpty: true }),
  fromAgent: s.string({ nonEmpty: true }),
  reason: s.string({ nonEmpty: true }),
  worktreeBranch: s.string({ nonEmpty: true }),
  baseCommit: s.string({ nonEmpty: true }),
  checkpointCommit: s.string({ nonEmpty: true }),
  taskTitle: s.string({ nonEmpty: true }),
  taskGoal: s.string({ nonEmpty: true }),
  allowedPaths: s.array(s.string()).default(['**']),
  acceptanceCriteria: s.array(s.string()).default([]),
  changedFilesStat: s.string().default(''),
  recentActions: s.array(s.string()).default([]),
  checks: s.array(CheckResultSchema).default([]),
  triedAndFailed: s.array(TriedAndFailedEntrySchema).default([]),
  resolvedQa: s.array(ResolvedQaSchema).default([]),
  activeMemoryRules: s.array(s.string()).default([]),
  nextSafeStep: s.string({ nonEmpty: true }),
  createdAt: s.string({ nonEmpty: true }),
}).passthrough();

export type HandoffPacket = Infer<typeof HandoffPacketSchema>;
