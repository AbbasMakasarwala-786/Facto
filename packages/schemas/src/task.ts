import { s, type Infer } from './validator.ts';

export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const TASK_STATUSES = [
  'draft',
  'queued',
  'running',
  'waiting_human',
  'waiting_quota_reset',
  'paused_recoverable',
  'blocked',
  'watching',
  'shipped',
  'cancelled',
  'failed',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const EARS_PATTERNS = [
  'ubiquitous',
  'event_driven',
  'state_driven',
  'unwanted_behavior',
] as const;
export type EarsPattern = (typeof EARS_PATTERNS)[number];

export const AcceptanceCriterionSchema = s.object({
  reqCode: s.string({ nonEmpty: true }),
  earsPattern: s.enumOf(EARS_PATTERNS).default('event_driven'),
  statement: s.string({ nonEmpty: true }),
  verifiableOracle: s.string().optional(),
});
export type AcceptanceCriterion = Infer<typeof AcceptanceCriterionSchema>;

export const TaskBudgetSchema = s.object({
  maxTokens: s.number({ int: true, min: 1000 }).default(60_000),
  maxUsd: s.number({ min: 0.01 }).default(2.0),
  maxLoops: s.number({ int: true, min: 1, max: 5 }).default(3),
  maxWallTimeSec: s.number({ int: true, min: 30 }).default(1800),
});
export type TaskBudget = Infer<typeof TaskBudgetSchema>;

/**
 * Canonical TaskSpec / TaskContract compiled by PM or CLI `factory run`.
 */
export const TaskSpecSchema = s.object({
  id: s.string({ nonEmpty: true }),
  projectId: s.string({ nonEmpty: true }).default('default'),
  title: s.string({ nonEmpty: true }),
  goal: s.string({ nonEmpty: true }),
  nonGoals: s.array(s.string()).default([]),
  acceptanceCriteria: s.array(AcceptanceCriterionSchema).default([]),
  allowedPaths: s.array(s.string()).default(['**']),
  forbiddenPaths: s.array(s.string()).default([]),
  verificationCommands: s.array(s.string()).default([]),
  openQuestions: s.array(s.string()).default([]),
  riskLevel: s.enumOf(RISK_LEVELS).default('low'),
  status: s.enumOf(TASK_STATUSES).default('queued'),
  currentStageId: s.string({ nonEmpty: true }).default('build'),
  budget: TaskBudgetSchema.default(() => ({
    maxTokens: 60_000,
    maxUsd: 2.0,
    maxLoops: 3,
    maxWallTimeSec: 1800,
  })),
  specSnapshotVersion: s.number({ int: true, min: 1 }).default(1),
  createdAt: s.string({ nonEmpty: true }),
  updatedAt: s.string({ nonEmpty: true }),
}).passthrough();

export type TaskSpec = Infer<typeof TaskSpecSchema>;
