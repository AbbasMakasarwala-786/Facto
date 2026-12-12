import type { CanonicalEventEnvelope } from '../../../schemas/src/index.ts';

export type ClassificationAction =
  | { kind: 'none' }
  | { kind: 'transient_backoff'; retryAfterSec: number; reason: string }
  | { kind: 'quota_relay'; reason: string; cooldownSec: number }
  | { kind: 'auth_skip'; reason: string }
  | { kind: 'doom_loop_break'; errorHash: string; count: number; reason: string };

export interface ClassifierOptions {
  maxShortRetryAfterSec?: number;
  maxTransientRetries?: number;
  identicalErrorThreshold?: number;
  defaultCooldownSec?: number;
}

/**
 * Deterministic 429 / Quota / Auth / Doom-Loop Classifier.
 * Protects warm KV caches by retrying short transient backoffs on the current agent,
 * while immediately triggering Quota Relay failover on hard quota exhaustion or
 * repeated identical error loops.
 */
export class RateLimitClassifier {
  private readonly maxShortRetryAfterSec: number;
  private readonly maxTransientRetries: number;
  private readonly identicalErrorThreshold: number;
  private readonly defaultCooldownSec: number;
  private transientRetries = 0;

  constructor(opts?: ClassifierOptions) {
    this.maxShortRetryAfterSec = opts?.maxShortRetryAfterSec ?? 60;
    this.maxTransientRetries = opts?.maxTransientRetries ?? 2;
    this.identicalErrorThreshold = opts?.identicalErrorThreshold ?? 3;
    this.defaultCooldownSec = opts?.defaultCooldownSec ?? 900;
  }

  public resetAttemptCounters(): void {
    this.transientRetries = 0;
  }

  public classifyEvent(
    event: CanonicalEventEnvelope,
    consecutiveError?: { hash: string; count: number },
  ): ClassificationAction {
    if (consecutiveError && consecutiveError.count >= this.identicalErrorThreshold) {
      return {
        kind: 'doom_loop_break',
        errorHash: consecutiveError.hash,
        count: consecutiveError.count,
        reason: `Identical tool/check error repeated ${consecutiveError.count}x (hash ${consecutiveError.hash.slice(0, 8)})`,
      };
    }

    const p = event.payload;

    if (p.type === 'rate_limit.signal') {
      if (p.severity === 'warning') return { kind: 'none' };

      if (
        p.severity === 'transient' &&
        p.retryAfterSec !== undefined &&
        p.retryAfterSec <= this.maxShortRetryAfterSec &&
        this.transientRetries < this.maxTransientRetries
      ) {
        this.transientRetries++;
        return {
          kind: 'transient_backoff',
          retryAfterSec: p.retryAfterSec,
          reason: `Transient throttle (${p.retryAfterSec}s) — staying on current agent to preserve KV cache`,
        };
      }

      const cooldown = p.resetsAt
        ? Math.max(60, Math.round((Date.parse(p.resetsAt) - Date.now()) / 1000))
        : this.defaultCooldownSec;

      return {
        kind: 'quota_relay',
        reason: p.rawMessage || `Hard quota exhaustion (${p.rawCode ?? '429'})`,
        cooldownSec: Number.isFinite(cooldown) ? cooldown : this.defaultCooldownSec,
      };
    }

    if (p.type === 'attempt.ended') {
      if (p.reason === 'quota_exhausted') {
        return {
          kind: 'quota_relay',
          reason: p.error?.message || 'Agent exhausted quota',
          cooldownSec: this.defaultCooldownSec,
        };
      }

      if (p.reason === 'rate_limited') {
        const retryAfter = p.error?.retryAfterSec;
        if (
          retryAfter !== undefined &&
          retryAfter <= this.maxShortRetryAfterSec &&
          this.transientRetries < this.maxTransientRetries
        ) {
          this.transientRetries++;
          return {
            kind: 'transient_backoff',
            retryAfterSec: retryAfter,
            reason: `Transient 429 retry-after ${retryAfter}s`,
          };
        }
        return {
          kind: 'quota_relay',
          reason: p.error?.message || 'Rate limit exceeded',
          cooldownSec: this.defaultCooldownSec,
        };
      }

      if (p.reason === 'error' && p.error) {
        const msg = `${p.error.code} ${p.error.message}`;
        if (/unauthorized|ENOENT|not found|invalid api key|auth/i.test(msg)) {
          return { kind: 'auth_skip', reason: p.error.message };
        }
        if (/429|rate.?limit|quota|usageLimit|contextWindow/i.test(msg)) {
          return {
            kind: 'quota_relay',
            reason: p.error.message,
            cooldownSec: this.defaultCooldownSec,
          };
        }
      }
    }

    return { kind: 'none' };
  }
}
