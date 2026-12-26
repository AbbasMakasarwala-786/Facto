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
const AUTH_OR_MISSING_CLI_RX =
  /\b(unauthorized|unauthenticated|forbidden|401|403|invalid[_\s-]*api[_\s-]*key|api[_\s-]*key\s+(?:is\s+)?(?:invalid|missing|required|expired)|login\s+required|not\s+authenticated|please\s+(?:log\s?in|sign\s?in|authenticate)|ENOENT|command\s+not\s+found|executable\s+not\s+found|binary\s+not\s+found)\b/i;

const QUOTA_EXHAUSTION_RX =
  /\b(http\s*429|status(?:\s*code)?\s*[:=]?\s*429|too\s+many\s+requests|rate[_\s-]*limit(?:ed|\s+exceeded)?|quota[_\s-]*(?:exceeded|exhausted|limit)|usage[_\s-]*limit|resource[_\s-]*exhausted|credits?\s+(?:exhausted|depleted|exceeded)|billing\s+limit|insufficient[_\s-]*quota)\b/i;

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
        if (p.error.httpStatus === 401 || p.error.httpStatus === 403 || AUTH_OR_MISSING_CLI_RX.test(msg)) {
          return { kind: 'auth_skip', reason: p.error.message };
        }
        if (p.error.httpStatus === 429 || QUOTA_EXHAUSTION_RX.test(msg)) {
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
