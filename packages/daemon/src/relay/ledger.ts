import crypto from 'node:crypto';
import type {
  CanonicalEventEnvelope,
  CheckResult,
  ResolvedQa,
  TriedAndFailedEntry,
} from '../../../schemas/src/index.ts';

function normalizeForHash(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function hashErrorSignature(action: string, stderr: string): string {
  return crypto
    .createHash('sha256')
    .update(`${action}::${normalizeForHash(stderr)}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Continuous Zero-LLM Rolling Execution Ledger.
 * Records what every attempt read, edited, ran, and FAILED — preserving
 * "negative knowledge" (Tried & Failed) so Quota Relay handoffs never depend
 * on asking a dead/429-exhausted model to summarize its own work.
 */
export class TaskExecutionLedger {
  private readonly toolMap = new Map<string, { name: string; summary: string }>();
  private readonly filesRead = new Set<string>();
  private readonly filesModified = new Set<string>();
  private readonly recentActions: string[] = [];
  private readonly triedAndFailed: TriedAndFailedEntry[] = [];
  private readonly checks: CheckResult[] = [];
  private readonly resolvedQa: ResolvedQa[] = [];

  private lastErrorHash: string | null = null;
  private consecutiveErrorCount = 0;

  public recordEvent(event: CanonicalEventEnvelope): { consecutiveError?: { hash: string; count: number } } {
    const p = event.payload;

    if (p.type === 'tool.started') {
      const target = p.paths?.length
        ? p.paths.join(', ')
        : typeof p.input.command === 'string'
          ? p.input.command.slice(0, 80)
          : '';
      const label = target ? `${p.name} (${target})` : p.name;
      this.toolMap.set(p.toolCallId, { name: p.name, summary: label });

      if (p.kind === 'read' && p.paths) {
        for (const f of p.paths) this.filesRead.add(f);
      } else if (p.kind === 'edit' && p.paths) {
        for (const f of p.paths) this.filesModified.add(f);
      }
      return {};
    }

    if (p.type === 'tool.completed') {
      const started = this.toolMap.get(p.toolCallId);
      const actionLabel = started?.summary ?? `tool:${p.toolCallId}`;
      const statusText = p.status === 'success' ? 'ok' : `${p.status} (exit ${p.exitCode ?? 1})`;
      this.pushAction(`${actionLabel} -> ${statusText}`);

      if (p.status === 'error' || p.status === 'denied') {
        const excerpt = (p.outputSummary || 'Tool execution failed').slice(0, 320);
        const errorHash = hashErrorSignature(actionLabel, excerpt);
        this.triedAndFailed.push({
          ts: event.ts,
          attemptId: event.attemptId,
          agentName: event.actor.agentName ?? event.actor.driver ?? 'agent',
          action: actionLabel,
          errorExcerpt: excerpt,
          errorHash,
        });

        if (this.lastErrorHash === errorHash) {
          this.consecutiveErrorCount++;
        } else {
          this.lastErrorHash = errorHash;
          this.consecutiveErrorCount = 1;
        }
        return { consecutiveError: { hash: errorHash, count: this.consecutiveErrorCount } };
      }

      // Reset consecutive error streak on successful tool execution
      this.lastErrorHash = null;
      this.consecutiveErrorCount = 0;
      return {};
    }

    if (p.type === 'diff.updated') {
      for (const f of p.files) this.filesModified.add(f.path);
    }

    return {};
  }

  public recordCheck(check: CheckResult): void {
    const idx = this.checks.findIndex((c) => c.name === check.name);
    if (idx >= 0) this.checks[idx] = check;
    else this.checks.push(check);
  }

  public recordResolvedQa(qa: ResolvedQa): void {
    this.resolvedQa.push(qa);
  }

  private pushAction(line: string): void {
    this.recentActions.push(line);
    if (this.recentActions.length > 20) {
      this.recentActions.shift();
    }
  }

  public getSnapshot(): {
    filesRead: string[];
    filesModified: string[];
    recentActions: string[];
    triedAndFailed: TriedAndFailedEntry[];
    checks: CheckResult[];
    resolvedQa: ResolvedQa[];
  } {
    return {
      filesRead: [...this.filesRead],
      filesModified: [...this.filesModified],
      recentActions: [...this.recentActions],
      triedAndFailed: [...this.triedAndFailed],
      checks: [...this.checks],
      resolvedQa: [...this.resolvedQa],
    };
  }
}
