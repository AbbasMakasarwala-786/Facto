import crypto from 'node:crypto';
import type {
  AgentEventPayload,
  CanonicalEventEnvelope,
  DriverKind,
  EventActor,
} from '../../../schemas/src/index.ts';

export interface PermissionDecision {
  decision: 'allow_once' | 'allow_task' | 'deny';
  resolvedBy: 'policy' | 'user' | 'timeout';
  feedback?: string;
}

export interface PermissionRequestContext {
  approvalId: string;
  vendorRequestId: string;
  toolName: string;
  summary: string;
  input: Record<string, unknown>;
  paths: string[];
  riskLevel: 'low' | 'medium' | 'high';
}

export interface McpServerInjection {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface DriverSessionConfig {
  taskId: string;
  stageId: string;
  attemptId: string;
  laneId?: string;
  cwd: string;
  baseCommit: string;
  binary: string;
  args?: string[];
  agentName: string;
  model?: string;
  allowedPaths: string[];
  forbiddenPaths?: string[];
  extraEnv?: Record<string, string>;
  mcpServers?: McpServerInjection[];
  resumedFromHandoffId?: string;
  permissionTimeoutMs?: number;
  onPermissionRequest?: (req: PermissionRequestContext) => Promise<PermissionDecision>;
}

export interface SendTurnOptions {
  liveSteer?: boolean;
}

export interface AgentDriver {
  readonly driverKind: DriverKind;
  startSession(config: DriverSessionConfig): Promise<{ vendorSessionId?: string }>;
  sendTurn(prompt: string, opts?: SendTurnOptions): Promise<void>;
  onEvent(listener: (event: CanonicalEventEnvelope) => void): () => void;
  approvePermission(approvalId: string, decision: PermissionDecision): Promise<void>;
  abort(): Promise<void>;
  stop(): Promise<void>;
}

export function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

export function buildEnvelope(
  cfg: Pick<DriverSessionConfig, 'taskId' | 'stageId' | 'attemptId' | 'laneId'>,
  actor: EventActor,
  payload: AgentEventPayload,
): CanonicalEventEnvelope {
  return {
    seq: 0,
    eventId: makeId('ev'),
    ts: new Date().toISOString(),
    taskId: cfg.taskId,
    stageId: cfg.stageId,
    attemptId: cfg.attemptId,
    laneId: cfg.laneId ?? 'main',
    actor,
    payload,
  };
}

export function extractCandidatePaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const addPath = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    let val = raw.trim();
    if (!val) return;
    if (val.startsWith('file://')) {
      try {
        val = decodeURIComponent(val.slice('file://'.length));
      } catch {
        val = val.slice('file://'.length);
      }
    }
    if (val && !seen.has(val)) {
      seen.add(val);
      paths.push(val);
    }
  };

  for (const key of [
    'file_path',
    'filePath',
    'path',
    'target_file',
    'targetFile',
    'filename',
    'target',
    'dest',
    'uri',
    'new_path',
    'AbsolutePath',
    'TargetFile',
  ]) {
    addPath(input[key]);
  }

  for (const arrKey of ['files', 'paths', 'changes']) {
    const arr = input[arrKey];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (typeof entry === 'string') {
        addPath(entry);
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        for (const k of ['path', 'file_path', 'filePath', 'new_path', 'target', 'dest', 'uri']) {
          addPath(obj[k]);
        }
      }
    }
  }

  return paths;
}
