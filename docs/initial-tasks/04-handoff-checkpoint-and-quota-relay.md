# Starter Task 04 — `HANDOFF.md` Checkpoint & Quota Relay Failover

## Goal
Enable lossless mid-task handoff when an agent hits a rate limit (`429`), exceeds a retry budget, or is manually swapped by the user.

## Deliverables
- `RateLimitClassifier`: parses `AgentEvent` errors to distinguish transient backoff (`retry-after`) from hard quota exhaustion or repeated identical error loops.
- `HandoffSerializer`:
  - Freezes worktree via `WorktreeManager.checkpoint()`.
  - Writes `.factory/handoffs/<taskId>.md` + JSON state containing: Task Spec, git diff summary, checks passed/failed (with bounded stderr), resolved Q&A, and next safe step.
- `QuotaRelayRunner`:
  - Executes a task against an ordered **Agent Bench** (e.g., `[claude, codex, opencode]`).
  - On hard `429` or circuit-breaker trip, serializes the handoff packet and automatically boots the next agent in the bench with a deterministic resume prompt.

## Out of Scope
- Cross-machine relay or mobile push notifications.

## Acceptance Criteria
- Automated test simulates Agent A writing partial code and emitting a hard `429` mid-task → verifies git checkpoint + `HANDOFF.md` creation → verifies Agent B starts on the same worktree and sees the exact checkpoint & next step.
