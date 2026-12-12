import { s, type Infer } from './validator.ts';
import { DRIVER_KINDS } from './workflow.ts';

export const ActorSchema = s.object({
  kind: s.enumOf(['system', 'user', 'pm', 'agent'] as const),
  driver: s.enumOf(DRIVER_KINDS).optional(),
  agentName: s.string().optional(),
  model: s.string().optional(),
});
export type EventActor = Infer<typeof ActorSchema>;

export const StructuredErrorSchema = s.object({
  code: s.string({ nonEmpty: true }),
  message: s.string({ nonEmpty: true }),
  httpStatus: s.number({ int: true }).optional(),
  retryAfterSec: s.number().optional(),
  willRetry: s.boolean().optional(),
}).passthrough();
export type StructuredError = Infer<typeof StructuredErrorSchema>;

export const DiffFileEntrySchema = s.object({
  path: s.string({ nonEmpty: true }),
  status: s.enumOf(['added', 'modified', 'deleted', 'renamed'] as const),
  additions: s.number({ int: true, min: 0 }).default(0),
  deletions: s.number({ int: true, min: 0 }).default(0),
  unifiedDiff: s.string().default(''),
});
export type DiffFileEntry = Infer<typeof DiffFileEntrySchema>;

export const PermissionOptionSchema = s.object({
  id: s.string({ nonEmpty: true }),
  label: s.string({ nonEmpty: true }),
  scope: s.enumOf(['once', 'task', 'deny'] as const),
});

export const AgentEventPayloadMap = {
  'stage.transition': s.object({
    type: s.literal('stage.transition'),
    fromStage: s.string().optional(),
    toStage: s.string({ nonEmpty: true }),
    artifactRef: s.string().optional(),
  }).passthrough(),

  'attempt.started': s.object({
    type: s.literal('attempt.started'),
    vendorSessionId: s.string().optional(),
    resumedFromHandoffId: s.string().optional(),
    baseCommit: s.string({ nonEmpty: true }),
  }).passthrough(),

  'attempt.ended': s.object({
    type: s.literal('attempt.ended'),
    reason: s.enumOf([
      'completed',
      'interrupted',
      'rate_limited',
      'quota_exhausted',
      'stall_detected',
      'error',
    ] as const),
    headCommit: s.string().default(''),
    error: StructuredErrorSchema.optional(),
  }).passthrough(),

  'handoff.created': s.object({
    type: s.literal('handoff.created'),
    handoffId: s.string({ nonEmpty: true }),
    fromAttemptId: s.string({ nonEmpty: true }),
    toDriver: s.string({ nonEmpty: true }),
    checkpointCommit: s.string({ nonEmpty: true }),
    reason: s.string({ nonEmpty: true }),
    summary: s.string({ nonEmpty: true }),
    handoffPath: s.string({ nonEmpty: true }),
  }).passthrough(),

  'message.user': s.object({
    type: s.literal('message.user'),
    text: s.string(),
    steeringMode: s.enumOf(['new_turn', 'live_steer', 'diff_annotation'] as const).default('new_turn'),
  }).passthrough(),

  'thinking.delta': s.object({
    type: s.literal('thinking.delta'),
    turnId: s.string({ nonEmpty: true }),
    text: s.string(),
  }).passthrough(),

  'message.assistant.delta': s.object({
    type: s.literal('message.assistant.delta'),
    turnId: s.string({ nonEmpty: true }),
    text: s.string(),
  }).passthrough(),

  'message.assistant.completed': s.object({
    type: s.literal('message.assistant.completed'),
    turnId: s.string({ nonEmpty: true }),
    text: s.string(),
    stopReason: s.enumOf(['end_turn', 'tool_use', 'max_tokens', 'cancelled', 'error'] as const).default('end_turn'),
  }).passthrough(),

  'tool.started': s.object({
    type: s.literal('tool.started'),
    toolCallId: s.string({ nonEmpty: true }),
    name: s.string({ nonEmpty: true }),
    kind: s.enumOf(['read', 'edit', 'shell', 'search', 'mcp', 'other'] as const).default('other'),
    input: s.record(s.unknown()).default(() => ({})),
    paths: s.array(s.string()).optional(),
  }).passthrough(),

  'tool.output.delta': s.object({
    type: s.literal('tool.output.delta'),
    toolCallId: s.string({ nonEmpty: true }),
    stream: s.enumOf(['stdout', 'stderr'] as const).default('stdout'),
    chunk: s.string(),
  }).passthrough(),

  'tool.completed': s.object({
    type: s.literal('tool.completed'),
    toolCallId: s.string({ nonEmpty: true }),
    status: s.enumOf(['success', 'error', 'denied'] as const),
    outputSummary: s.string().default(''),
    exitCode: s.number({ int: true }).optional(),
    durationMs: s.number().optional(),
  }).passthrough(),

  'diff.updated': s.object({
    type: s.literal('diff.updated'),
    baseCommit: s.string().default('HEAD'),
    files: s.array(DiffFileEntrySchema),
  }).passthrough(),

  'permission.requested': s.object({
    type: s.literal('permission.requested'),
    approvalId: s.string({ nonEmpty: true }),
    vendorRequestId: s.string({ nonEmpty: true }),
    toolName: s.string({ nonEmpty: true }),
    riskLevel: s.enumOf(['low', 'medium', 'high'] as const).default('medium'),
    summary: s.string({ nonEmpty: true }),
    input: s.record(s.unknown()).default(() => ({})),
    options: s.array(PermissionOptionSchema).default([]),
  }).passthrough(),

  'permission.resolved': s.object({
    type: s.literal('permission.resolved'),
    approvalId: s.string({ nonEmpty: true }),
    decision: s.enumOf(['allow_once', 'allow_task', 'deny'] as const),
    resolvedBy: s.enumOf(['policy', 'user', 'timeout'] as const),
    feedback: s.string().optional(),
  }).passthrough(),

  'telemetry.usage': s.object({
    type: s.literal('telemetry.usage'),
    inputTokens: s.number({ int: true, min: 0 }).default(0),
    outputTokens: s.number({ int: true, min: 0 }).default(0),
    cacheReadTokens: s.number({ int: true, min: 0 }).optional(),
    cacheWriteTokens: s.number({ int: true, min: 0 }).optional(),
    costUsd: s.number({ min: 0 }).optional(),
    contextWindowUsedPct: s.number({ min: 0, max: 100 }).optional(),
  }).passthrough(),

  'rate_limit.signal': s.object({
    type: s.literal('rate_limit.signal'),
    severity: s.enumOf(['transient', 'hard_quota', 'warning'] as const),
    retryAfterSec: s.number().optional(),
    resetsAt: s.string().optional(),
    usedPercent: s.number().optional(),
    rawCode: s.string().optional(),
    rawMessage: s.string(),
  }).passthrough(),

  'checkpoint.created': s.object({
    type: s.literal('checkpoint.created'),
    commitSha: s.string({ nonEmpty: true }),
    message: s.string({ nonEmpty: true }),
    checksStatus: s.enumOf(['unknown', 'passing', 'failing'] as const).default('unknown'),
  }).passthrough(),
};

export type AgentEventPayload = {
  [K in keyof typeof AgentEventPayloadMap]: Infer<(typeof AgentEventPayloadMap)[K]>;
}[keyof typeof AgentEventPayloadMap];

export const AgentEventPayloadSchema = s.discriminatedUnion('type', AgentEventPayloadMap);

export const CanonicalEventEnvelopeSchema = s.object({
  seq: s.number({ int: true, min: 0 }).default(0),
  eventId: s.string({ nonEmpty: true }),
  ts: s.string({ nonEmpty: true }),
  taskId: s.string({ nonEmpty: true }),
  stageId: s.string({ nonEmpty: true }),
  attemptId: s.string({ nonEmpty: true }),
  laneId: s.string({ nonEmpty: true }).default('main'),
  actor: ActorSchema,
  payload: AgentEventPayloadSchema,
}).passthrough();

export type CanonicalEventEnvelope = Infer<typeof CanonicalEventEnvelopeSchema>;
