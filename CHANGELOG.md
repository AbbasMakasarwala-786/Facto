# Changelog

All notable changes to Facto are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-26

Initial open-source local-first release for **macOS and Ubuntu/Linux** with zero external npm dependencies (Node.js >= 22.18 native TypeScript + built-in `node:sqlite`).

### Added
- **Monorepo & Zero-Dep Core:** `packages/schemas` (runtime validators, event/handoff/memory contracts, Tarjan SCC workflow graph compiler), `packages/daemon` (HTTP/SSE server, SQLite WAL + FTS5 store, orchestrator), `packages/cli` (`facto up`, `doctor`, `init`, `status`, `worktrees`, `run`), and `packages/web` (zero-build dark-first control plane UI).
- **Default 6-Stage Software Factory Pipeline (`zazen_factory`):** `Intake → Spec → Build → Gate (0-Token) → Review (Parallel Sub-Agents) → Approve`, plus `solo`, `production`, and `strict` presets stored as immutable, undoable `pipeline_versions` snapshots in SQLite.
- **Zero-YAML Visual Workflow Studio:** Drag/connect stage DAG canvas, live Tarjan SCC cycle validation, quick stage templates, per-stage model/skill/MCP wiring, and sub-agent inspector.
- **Skills & MCP Connectors Registries:** SQLite-backed CRUD APIs and Settings tabs for reusable skills and `stdio`/`http` MCP connectors (env var *names* only).
- **Structured CLI Drivers:**
  - `agy-native` (`agy --output-format stream-json`, `--conversation` continuity, active `agy usage --json` quota probe).
  - `claude-native` (`claude` `stream-json` + `--permission-prompt-tool stdio`, wire-only 5h/7d `rate_limit_event` telemetry).
  - `codex-native` (`codex app-server` JSON-RPC stdio, active `account/rateLimits/read` probe + wire updates).
  - `acp-native` (`opencode acp`, `gemini --acp`, wire-only 429/rate-limit detection).
- **Cross-CLI Quota Relay & Auto-Resume:** Deterministic `HANDOFF.md` checkpoints (including *Tried & Failed*), reset-time parsing, failover across the configured agent bench, and restart-safe auto-resume scheduler backed by SQLite.
- **Isolated Git Worktrees & Runtime Ports:** Per-task git worktrees, deterministic port allocation, live unified diffs, and serialized rebase-and-verify merge queue onto `main`.
- **0-Token Pre-Gate:** Deterministic lint/typecheck/test/scope checks run before parallel LLM reviewers spend tokens.
- **PM Studio & Local Memory:** Interactive Product Manager thread backed by SQLite FTS5 memory cards and `ask_pm` escalation/dedup routing (`PmRouter`).
- **Lightweight Repo Map & KV Prompt Packer:** mtime-cached symbol/import map in SQLite and byte-stable prompt prefix packing.
- **GitHub & Jira Integrations:** GitHub Issues & PRs via `gh` CLI / `GITHUB_TOKEN` (`tokenEnvVar`), and Jira Issues & Comments via REST (`JIRA_API_TOKEN` `tokenEnvVar`, rejecting plaintext secret fields in stored settings).
- **Automated Test Suite:** 19 automated tests covering schemas, Tarjan cycle compilation, drivers, worktree isolation, quota relay, usage parsing/auto-resume, 0-token pre-gate, merge queue, daemon API, and cold-restart workflow persistence.

### Security & Hardening
- Default daemon bind changed to **`127.0.0.1:4310`** (loopback only) instead of `0.0.0.0`.
- Binding a non-loopback `--host` (e.g., `0.0.0.0`) automatically enables a **CSPRNG pairing token** (also configurable via `--token` / `FACTO_AUTH_TOKEN`) verified with timing-safe comparison on `/api/*`.
- Added **`Host` header checks**, **`Origin` CSRF checks** on state-changing `/api/*` requests, SSE client limit, and a **1 MB** HTTP request body size cap (`MAX_BODY_BYTES = 1_048_576`).
- Documented **`--dangerously-skip-permissions` risk notice** with a **Settings toggle** to disable auto-approval.
- Hardened daemon git invocations (`-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.pager=cat`), protected control-file denylist (`.git/**`, `.mcp.json`, `.github/workflows/**`, `.vscode/tasks.json`, `.claude/settings*.json`, `.factory/workflows/**`), secret-file checkpoint exclusions, sanitized zero-inheritance child environments, and `-pgid` process-group teardown with boot-time orphan reconciliation.
- Added [`SECURITY.md`](SECURITY.md) with full local-first threat model and private vulnerability reporting instructions.

### Fixed
- Workflow Studio reliability fixes: `zazen_factory` 6-stage preset set as default with sanitized debounced auto-save and lossless persistence across daemon restarts.
- Non-blocking async CLI version and `agy models` cache warmup so HTTP bootstrap never stalls the event loop.
- UI reliability improvements across agent chat views, Usage telemetry, and Settings.
- Corrected documentation claims and automated test count (`19` tests), clearly separating shipped `v0.1.0` capabilities from roadmap items.

### Known Limitations (Roadmap)
- macOS and Ubuntu/Linux only (`Windows` support planned).
- Tier-2 container/microVM sandboxing, `sqlite-vec`/RRF semantic memory, idle Dreaming consolidation, Playwright UAT, Post-Deploy Sentinel (Grafana/Prometheus/Sentry), Mobile PWA/E2EE relay, `pty-fallback` (`node-pty`), React/Vite migration, and optional cloud/team sync are **not** included in `v0.1.0`. See [`README.md`](README.md#roadmap-not-yet-built).
