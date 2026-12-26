# 07 — Orchestration, PM Memory, Orca Patterns & Hard Failure Modes

> **Status (`v0.1.0`) — Living Design / Vision Doc:** **Shipped in `v0.1.0`:** zero-dep Node.js >= 22.18 TypeScript monorepo (`node:sqlite` WAL + FTS5, zero npm dependencies), structured drivers (`agy-native`, `claude-native`, `codex-native`, `acp-native`), Zero-LLM Quota Relay + `HANDOFF.md` + auto-resume scheduler, `PmRouter` firewall/dedup/suspend-on-escalate, immutable SQLite `pipeline_versions` with Tarjan cycle guard, hardened git flags, protected control-file denylist, `-pgid` teardown, and Serialized Merge Queue. **`[Roadmap]` (not yet built):** `sqlite-vec`/RRF semantic recall, bi-temporal cascade sweeps, Dreaming consolidation, Voice-to-Taste, Playwright UAT & Design Mode, `node-pty` fallback, Tier-2 Docker/MicroVM sandbox, Post-Deploy Grafana/Sentry Sentinel, Mobile PWA/E2EE relay, and Fastify/Hono/React 19/Vite/Tailwind v4 migration.

> Reconciles [02-architecture.md](./02-architecture.md) and [05-open-questions.md](./05-open-questions.md) with deep 2025–2026 research across Letta/MemFS, Zep/Graphiti, STALE/Raw-RAG, Orca ADE, Zed ACP, Claude Code `stream-json`, Codex `app-server`, and real-world multi-agent failure modes.

---

## 1. Connecting TUI Agents (Structured-First — Never Regex-Scraping PTYs)

Modern orchestrators (including **Orca**, Zed ACP, Vibe Kanban, and Happy Coder) do **not** power structured chat/diff UIs by regex-stripping ANSI codes from a PTY. They use **structured bidirectional stdio JSON protocols** as Tier-1 primary drivers and reserve PTYs strictly as a legacy escape hatch:

1. **Claude Code Native (`stream-json` + Control Channel):** `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` — native `can_use_tool`, `interrupt`, `set_permission_mode`, `rewind_files`, `total_cost_usd`, and `api_error_status: 429`.
2. **Codex CLI Native (`codex app-server --listen stdio://`):** JSON-RPC *(wire quirk: omits `"jsonrpc":"2.0"` header)* — best-in-class live mid-turn **`turn/steer`**, live `turn/diff/updated`, `account/rateLimits/updated`, and typed `codexErrorInfo` + `willRetry`.
3. **ACP Native (`@agentclientprotocol/sdk`):** Universal JSON-RPC 2.0 `stdio` driver covering `opencode acp`, `gemini --acp`, `agy acp`, and future ACP agents with standardized `session/request_permission` and `mcpServers` injection.
4. **PTY Fallback (`node-pty` optionalDependency + headless VT `ghostty-web`/`@xterm/headless`):** Strictly for legacy TUIs without structured protocols and on-demand raw shell inspection.

### Orca Patterns We Adopt & Elevate
- **Persistent Headless Daemon (`factoryd`):** Single source of truth in SQLite WAL (`task_events` with monotonic `after_seq` replay) — avoiding dual SDK-vs-PTY conversation desyncs.
- **Structured Chat Timeline + Inline Diff Annotations:** Collapsible Stage Accordions, Parallel Sub-Agent Swimlanes, inline diff line comments (elevated with 1-click *"Also pin to User Taste?"*), and **Playwright UAT + Design Mode** element picker.
- **Zero-LLM Lossless Quota Relay:** Continuous rolling SQLite `TaskExecutionLedger` + atomic git checkpoint + deterministic `HANDOFF.md` including **`Tried & Failed (DO NOT REPEAT)`** (never depends on a dead `429` model to summarize).
- **Remote & Mobile Access:** Direct LAN / `tailscale serve` HTTPS (required for iOS PWA Web Push & Voice) + optional outbound E2EE WebSocket relay (zero open ports).

---

## 2. Project-Level PM Memory (3-Layer Hybrid in Local SQLite)

The PM agent stays strictly on **WHAT & WHY** (features, user journeys, edge cases, observable outputs — enforced by an **Architecture Leakage Linter** that rejects code/framework prescriptions).

Stored in a single local-first **SQLite WAL** database using **`better-sqlite3` + `FTS5` + `sqlite-vec`** (pure C with `PARTITION KEY` per `project_id`; **do not use deprecated `sqlite-vss`**):

1. **Canonical Living Spec Tree (Pinned Core + Sharded EARS Specs):** Pinned ~3k-token KV-cached prefix (`Constitution`, `Domain Glossary`, `Business Invariants`, compact `Spec Index`, `Open Questions`) + lazy-loaded feature shards written in **EARS** notation with explicit `[NEEDS CLARIFICATION]` blockers.
2. **Bi-Temporal Decision & Dependency Ledger (Zep/Graphiti semantics in SQLite):** Non-destructive Product Decision Records (**PDRs**), atomic EARS `requirements`, and `entity_edges` tracking `(valid_from, valid_to, recorded_at, invalidated_at, superseded_by_id)`. Changing a product decision (*Apple Pay → Stripe Link*) triggers a **Dependency-Aware Cascade Sweep** that flags dependent Safari/FaceID shards as `needs_review` instead of letting them silently rot (**STALE** implicit conflict mitigation).
3. **Immutable Raw Recall Archive (FTS5 + `sqlite-vec` + RRF $k=60$):** Preserves verbatim timestamped user dialogue so subtle constraints are never lost to lossy summarization.

All canonical product updates flow through a **Propose-Diff-Approve ("Memory Digest")** gate. Downstream `ask_pm()` calls pass through a **code-enforced router** (Architecture Firewall rejector + semantic dedup cache + call budget breaker + grounding/entailment verifier weighted by reversibility) with **async suspend-on-escalate** (checkpointing and freeing the Builder PID while awaiting human input).

---

## 3. Zero-YAML Visual SDLC Configuration & Tech Stack Decision

- **No YAML Files:** Global Settings (connectors, auth/quotas, theme, remote pairing, safety caps) and Per-Stage Settings (Agent Bench & failover, Parallel Sub-Agents, stage prompt, 3-layer progressive `SKILL.md` & scoped MCP tools, 5-hook Instrumentation Envelope, and typed AST gates) are edited visually and stored as **immutable `pipeline_versions` snapshots** in SQLite WAL with O(1) Undo/Redo and a **Static Graph Compiler** (Tarjan cycle guards).
- **Recommended Stack:** **100% TypeScript (`pnpm` monorepo, Node.js 22+ LTS)** sharing Zod schemas across `packages/schemas`, `packages/daemon` (Fastify/Hono + `ws` + `better-sqlite3` + `web-tree-sitter` WASM + `@agentclientprotocol/sdk` + `@modelcontextprotocol/sdk`), `packages/cli`, and `packages/web` (React 19 + Vite + Tailwind v4).
- **Day-1 Security Non-Negotiables:** Hardened daemon git flags (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`), protected control-file denylist (`.git/**`, `.mcp.json`, `.github/workflows/**`), `--strict-mcp-config`, OS process-group isolation (`detached: true`, `-pgid` teardown + boot-time crash reconciliation), and serialized Rebase-and-Verify Merge Queue.
