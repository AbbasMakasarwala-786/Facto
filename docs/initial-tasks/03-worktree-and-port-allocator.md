# Starter Task 03 — Ephemeral Git Worktree & Port Allocator

## Goal
Ensure every coding task runs in an isolated git worktree with zero port or runtime collisions and automatic cleanup so the user's repo never rots.

## Deliverables
- `WorktreeManager`:
  - `create(taskId, baseBranch)` → creates `.factory/worktrees/<taskId>` on branch `factory/<taskId>`.
  - `checkpoint(taskId, message)` → stages and commits WIP state cleanly.
  - `cleanup(taskId)` → removes worktree and runs `git worktree prune` safely (refusing to delete unmerged work unless forced).
  - `listOrphans()` → detects stale worktrees from crashed runs.
- `RuntimePortAllocator`:
  - Deterministically reserves free localhost ports (`PORT`, `VITE_PORT`, `API_PORT`) per active worktree and tracks leases in local state to prevent cross-agent port hijacking.
- Dependency cache hook (symlinks or configures shared `pnpm`/`npm`/`uv` cache env vars when safe).

## Out of Scope
- Full Docker/microVM Tier 2 sandbox (covered in Phase 4).

## Acceptance Criteria
- Two concurrent tasks create separate worktrees, receive distinct non-colliding port allocations, make edits without touching the main checkout, and leave zero leftover worktrees after `cleanup()`.
