# Starter Task 02 — `AgentDriver` Interface & First Two Adapters

## Goal
Build the unified headless `AgentDriver` abstraction and prove it works across at least two different agent protocols without PTY scraping.

## Deliverables
- `AgentDriver` interface (`startSession`, `sendTurn`, `streamEvents`, `approvePermission`, `abort`, `stop`).
- **Adapter 1 (Claude Code):** Wraps `claude -p --input-format stream-json --output-format stream-json --verbose` and translates `control_request` / `control_response` + token usage into normalized `AgentEvent`s.
- **Adapter 2 (ACP Native):** Wraps ACP stdio JSON-RPC (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/request_permission`) for `opencode acp` / `gemini --acp` / ACP adapters.
- **Adapter 3 (Codex `app-server` — optional or follow-up):** JSON-RPC client for `codex app-server --listen stdio://`.

## Out of Scope
- Multi-stage SDLC orchestration, UI, or PTY fallback.

## Acceptance Criteria
- Integration test / mock harness runs the exact same prompt-and-permission test suite against both Adapter 1 and Adapter 2 and produces identical normalized `AgentEvent` structures.
- Clean process tree cleanup on `abort()` / `stop()` (no orphaned child processes).
