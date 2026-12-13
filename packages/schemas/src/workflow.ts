import { s, type Infer } from './validator.ts';

export const DRIVER_KINDS = [
  'agy-native',
  'claude-native',
  'codex-native',
  'acp-native',
  'pty-fallback',
] as const;
export type DriverKind = (typeof DRIVER_KINDS)[number];

export const STAGE_KINDS = ['plan', 'build', 'review', 'deploy', 'custom'] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

export const FAILOVER_TRIGGERS = [
  'hard_429',
  'retry_after_gt_60s',
  'stuck_loop',
  'crash',
] as const;
export type FailoverTrigger = (typeof FAILOVER_TRIGGERS)[number];

export const AgentBenchEntrySchema = s.object({
  id: s.string({ nonEmpty: true }),
  driver: s.enumOf(DRIVER_KINDS),
  binary: s.string({ nonEmpty: true }),
  args: s.array(s.string()).default([]),
  model: s.string().optional(),
  failoverOn: s.array(s.enumOf(FAILOVER_TRIGGERS)).default(['hard_429', 'stuck_loop', 'crash']),
});
export type AgentBenchEntry = Infer<typeof AgentBenchEntrySchema>;

export const SubAgentSpecSchema = s.object({
  id: s.string({ nonEmpty: true }),
  name: s.string({ nonEmpty: true }),
  enabled: s.boolean().default(true),
  model: s.string().optional(),
  cliId: s.string().optional(),
  instructions: s.string().default(''),
  contextScope: s.enumOf(['diff_only', 'diff_and_contract', 'full_worktree'] as const).default('diff_and_contract'),
  skillIds: s.array(s.string()).default([]),
  mcpConnectorIds: s.array(s.string()).default([]),
  blocksMergeOnSeverity: s.enumOf(['critical', 'high', 'medium', 'none'] as const).default('high'),
}).passthrough();
export type SubAgentSpec = Infer<typeof SubAgentSpecSchema>;

export const SkillSpecSchema = s.object({
  id: s.string({ nonEmpty: true }),
  name: s.string({ nonEmpty: true }),
  description: s.string().default(''),
  instructions: s.string().default(''),
  sourcePath: s.string().optional(),
  tags: s.array(s.string()).default([]),
  enabled: s.boolean().default(true),
  builtIn: s.boolean().default(false),
  createdAt: s.string().optional(),
  updatedAt: s.string().optional(),
}).passthrough();
export type SkillSpec = Infer<typeof SkillSpecSchema>;

export const McpConnectorSpecSchema = s.object({
  id: s.string({ nonEmpty: true }),
  name: s.string({ nonEmpty: true }),
  description: s.string().default(''),
  transport: s.enumOf(['stdio', 'http'] as const).default('stdio'),
  command: s.string().optional(),
  args: s.array(s.string()).default([]),
  url: s.string().optional(),
  envKeys: s.array(s.string()).default([]),
  enabled: s.boolean().default(true),
  builtIn: s.boolean().default(false),
  createdAt: s.string().optional(),
  updatedAt: s.string().optional(),
}).passthrough();
export type McpConnectorSpec = Infer<typeof McpConnectorSpecSchema>;

export const GateRuleSchema = s.object({
  mode: s.enumOf(['auto', 'always_human', 'conditional_human'] as const).default('auto'),
  riskThreshold: s.enumOf(['low', 'medium', 'high', 'critical'] as const).optional(),
});
export type GateRule = Infer<typeof GateRuleSchema>;

export const StageSpecSchema = s.object({
  id: s.string({ nonEmpty: true }),
  name: s.string({ nonEmpty: true }),
  kind: s.enumOf(STAGE_KINDS),
  order: s.number({ int: true, min: 0 }),
  enabled: s.boolean().default(true),
  executionMode: s.enumOf(['single', 'parallel_subagents'] as const).default('single'),
  agentBench: s.array(AgentBenchEntrySchema, { min: 1 }),
  subagents: s.array(SubAgentSpecSchema).default([]),
  instructions: s.string().default(''),
  skillIds: s.array(s.string()).default([]),
  mcpConnectorIds: s.array(s.string()).default([]),
  preGateCommands: s.array(s.object({
    name: s.string({ nonEmpty: true }),
    command: s.string({ nonEmpty: true }),
  })).default([]),
  canAskPm: s.boolean().default(true),
  sandboxTier: s.number({ int: true, min: 1, max: 2 }).default(1),
  maxLoops: s.number({ int: true, min: 1, max: 5 }).default(3),
  maxTokens: s.number({ int: true, min: 1000 }).default(60_000),
  maxUsd: s.number({ min: 0.01 }).default(2.0),
  entryGate: GateRuleSchema.default(() => ({ mode: 'auto' as const })),
  exitGate: GateRuleSchema.default(() => ({ mode: 'auto' as const })),
  position: s.object({
    x: s.number(),
    y: s.number(),
  }).optional(),
}).passthrough();
export type StageSpec = Infer<typeof StageSpecSchema>;

export const RoutingEdgeSchema = s.object({
  id: s.string({ nonEmpty: true }),
  fromStageId: s.string({ nonEmpty: true }),
  toStageId: s.string({ nonEmpty: true }), // stageId | '__complete__' | '__escalate__' | '__failed__'
  condition: s.enumOf(['on_pass', 'on_fail_retryable', 'on_exhausted', 'always'] as const).default('on_pass'),
  priority: s.number({ int: true, min: 0 }).default(0),
});
export type RoutingEdge = Infer<typeof RoutingEdgeSchema>;

export const WorkflowConfigSchema = s.object({
  schemaVersion: s.literal(1).default(1),
  id: s.string({ nonEmpty: true }),
  name: s.string({ nonEmpty: true }),
  preset: s.enumOf(['solo', 'production', 'strict', 'zazen_factory', 'custom'] as const).default('production'),
  entryStageId: s.string({ nonEmpty: true }),
  stages: s.array(StageSpecSchema, { min: 1 }),
  edges: s.array(RoutingEdgeSchema).default([]),
}).passthrough();
export type WorkflowConfig = Infer<typeof WorkflowConfigSchema>;

export interface GraphValidationError {
  code:
    | 'MISSING_ENTRY'
    | 'UNKNOWN_EDGE_NODE'
    | 'UNREACHABLE_STAGE'
    | 'NO_TERMINAL_PATH'
    | 'UNGUARDED_CYCLE';
  message: string;
  stageIds: string[];
}

const TERMINAL_NODES = new Set(['__complete__', '__escalate__', '__failed__']);

/**
 * Static Graph Compiler (Zero-YAML Visual DAG Guard):
 * - Ensures entry stage exists & all enabled stages are reachable
 * - Detects cycles via Tarjan's Strongly Connected Components algorithm
 * - Blocks activation if any cycle lacks bounded maxLoops <= 5 OR an on_exhausted exit edge
 */
export function validateWorkflowGraph(config: WorkflowConfig): GraphValidationError[] {
  const errors: GraphValidationError[] = [];
  const enabledStages = config.stages.filter((st) => st.enabled);
  const stageMap = new Map<string, StageSpec>(enabledStages.map((st) => [st.id, st]));

  if (!stageMap.has(config.entryStageId)) {
    errors.push({
      code: 'MISSING_ENTRY',
      message: `Entry stage "${config.entryStageId}" does not exist or is disabled.`,
      stageIds: [config.entryStageId],
    });
    return errors;
  }

  const adj = new Map<string, RoutingEdge[]>();
  for (const id of stageMap.keys()) adj.set(id, []);

  for (const edge of config.edges) {
    if (!stageMap.has(edge.fromStageId)) {
      errors.push({
        code: 'UNKNOWN_EDGE_NODE',
        message: `Edge "${edge.id}" references unknown source stage "${edge.fromStageId}".`,
        stageIds: [edge.fromStageId],
      });
      continue;
    }
    if (!TERMINAL_NODES.has(edge.toStageId) && !stageMap.has(edge.toStageId)) {
      errors.push({
        code: 'UNKNOWN_EDGE_NODE',
        message: `Edge "${edge.id}" references unknown target stage "${edge.toStageId}".`,
        stageIds: [edge.toStageId],
      });
      continue;
    }
    adj.get(edge.fromStageId)!.push(edge);
  }

  // 1. Reachability BFS from entryStageId
  const visited = new Set<string>();
  const queue: string[] = [config.entryStageId];
  visited.add(config.entryStageId);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of adj.get(cur) ?? []) {
      if (!TERMINAL_NODES.has(edge.toStageId) && !visited.has(edge.toStageId)) {
        visited.add(edge.toStageId);
        queue.push(edge.toStageId);
      }
    }
  }

  for (const id of stageMap.keys()) {
    if (!visited.has(id)) {
      errors.push({
        code: 'UNREACHABLE_STAGE',
        message: `Stage "${id}" is unreachable from entry stage "${config.entryStageId}".`,
        stageIds: [id],
      });
    }
  }

  // 2. Tarjan's Strongly Connected Components (Cycle detection)
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const edge of adj.get(v) ?? []) {
      const w = edge.toStageId;
      if (TERMINAL_NODES.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      sccs.push(component);
    }
  };

  for (const id of stageMap.keys()) {
    if (!indices.has(id)) strongConnect(id);
  }

  for (const comp of sccs) {
    const isSelfLoop =
      comp.length === 1 &&
      (adj.get(comp[0]!) ?? []).some((e) => e.toStageId === comp[0]!);
    if (comp.length > 1 || isSelfLoop) {
      const compSet = new Set(comp);
      const bounded = comp.every((id) => {
        const st = stageMap.get(id)!;
        return st.maxLoops >= 1 && st.maxLoops <= 5;
      });
      const hasExhaustedExit = comp.some((id) =>
        (adj.get(id) ?? []).some(
          (e) =>
            e.condition === 'on_exhausted' &&
            (TERMINAL_NODES.has(e.toStageId) || !compSet.has(e.toStageId)),
        ),
      );
      if (!bounded || !hasExhaustedExit) {
        errors.push({
          code: 'UNGUARDED_CYCLE',
          message: `Cycle [${comp.join(' <-> ')}] must have maxLoops <= 5 on all stages and an explicit "on_exhausted" exit edge.`,
          stageIds: comp,
        });
      }
    }
  }

  // 3. Ensure every reachable stage can reach a terminal node
  const canReachTerminal = new Set<string>(TERMINAL_NODES);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of stageMap.keys()) {
      if (canReachTerminal.has(id)) continue;
      if ((adj.get(id) ?? []).some((e) => canReachTerminal.has(e.toStageId))) {
        canReachTerminal.add(id);
        changed = true;
      }
    }
  }
  for (const id of visited) {
    if (!canReachTerminal.has(id)) {
      errors.push({
        code: 'NO_TERMINAL_PATH',
        message: `Stage "${id}" has no path to a terminal node (__complete__, __escalate__, or __failed__).`,
        stageIds: [id],
      });
    }
  }

  return errors;
}
