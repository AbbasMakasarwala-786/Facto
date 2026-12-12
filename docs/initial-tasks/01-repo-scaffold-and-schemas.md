# Starter Task 01 — Repo Scaffold & Canonical Schemas

## Goal
Initialize the base repository structure, tooling (formatter, linter, typecheck, test runner), and canonical data schemas shared across the orchestrator, drivers, memory store, and UI.

## Deliverables
- Monorepo / package layout (exact runtime TBD once Question #1 in `05-open-questions.md` is locked).
- Canonical schemas/types for:
  - `TaskSpec` (id, title, goal, `allowed_paths`, acceptance criteria, status, budget)
  - `WorkflowConfig` (stages, agent bench, permissions, retry limits, gates)
  - `AgentEvent` (normalized stream events: text, tool_call, diff, usage, rate_limit, error, completed)
  - `HandoffPacket` (task id, git checkpoint sha, verified checks, failing stderr, next safe step)
  - `MemoryCard` (id, tier, text, scope globs, citations, confidence, pinned, timestamps)
- CLI skeleton command (`factory init` / `factory doctor`) that detects installed agent binaries (`claude`, `codex`, `opencode`, `gemini`, `agy`) and `git`.

## Out of Scope
- Running actual agent turns or building the web UI.

## Acceptance Criteria
- `factory doctor` detects locally available CLIs and prints their version/protocol capability.
- Schema validation + unit tests pass cleanly with strict typecheck and lint enabled.
