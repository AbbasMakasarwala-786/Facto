# 02 — System Architecture

> **Status (`v0.1.0`) — Living Design / Vision Doc:** Preserves the target architecture. **Shipped in `v0.1.0`:** structured stdio drivers (`agy-native`, `claude-native`, `codex-native`, `acp-native`), git worktrees + port allocator + Tier-1 policy/git hardening, Quota Relay + `HANDOFF.md` + auto-resume scheduler, 0-Token Pre-Gate, Serialized Merge Queue, SQLite WAL + FTS5 store, lightweight mtime-cached `repo-map.ts`, KV-prefix prompt packer, and GitHub/Jira integrations. **`[Roadmap]`:** `node-pty` fallback, Tier-2 Docker/MicroVM sandbox + secret-injecting proxy, `sqlite-vec`/RRF & Dreaming consolidation, Tree-sitter/SCIP indexer, Playwright UAT, Post-Deploy Grafana/Sentry Sentinel, and Mobile PWA/E2EE relay.

## High-Level Topology

```text
+-------------------------------------------------------------------+
|  Clients: Web Dashboard  |  Mobile PWA / App  |  Local CLI (TUI)  |
+-----------------------------+-------------------------------------+
                              |  HTTP / WebSocket (Local or VM Relay)
+-----------------------------v-------------------------------------+
|                Factory Daemon & Deterministic Orchestrator         |
|  - Customizable SDLC DAG Engine & Stage Gates                     |
|  - Task Scheduler, Loop Budgets & Risk Policy Engine              |
|  - Rate-Limit Triage & Lossless Cross-Agent Handoff ("Quota Relay")|
+----+------------------+------------------+-------------------+----+
     |                  |                  |                   |
     v                  v                  v                   v
+---------+      +-------------+    +-------------+     +-----------+
| Unified |      | Workspace & |    | Anti-Rot    |     | Repo Map  |
| Agent   |      | Runtime     |    | Mega Memory |     | & Symbol  |
| Drivers |      | Manager     |    | Engine      |     | Indexer   |
+----+----+      +------+------+    +------+------+     +-----+-----+
     |                  |                  |                  |
     v                  v                  v                  v
[Claude stream-json] [Git Worktrees]  [Hot Taste]        [Tree-sitter]
[Codex app-server]   [Port/DB Alloc]  [Glob Rules]       [SCIP / LSP]
[OpenCode/Gemini ACP][Sandbox/VM]     [Product/PM]       [KV-Cache
[PTY Fallback]       [Secret Proxy]   [Episodic Fix]      Packer]
```

---

## 1. Unified Agent Driver Layer (`AgentDriver`)

Rather than scraping terminal ANSI sequences, the daemon communicates with each CLI via its structured stdio protocol behind one normalized event/control interface:

- **Interface Contract:** `startSession()`, `sendTurn()`, `streamEvents()` (text, tool calls, diffs, token/cost telemetry), `handlePermissionRequest()`, `interrupt()`, `stop()`.
- **Adapters:**
  - **ACP Native:** OpenCode (`opencode acp`), Gemini CLI (`--acp`), Antigravity (`agy`), and any registry ACP agent.
  - **Claude Code:** `claude -p --input-format stream-json --output-format stream-json` (plus optional `@agentclientprotocol/claude-agent-acp`).
  - **Codex CLI:** `codex app-server --listen stdio://` (plus optional `@agentclientprotocol/codex-acp`).
  - **PTY Fallback:** For legacy interactive TUIs without JSON-RPC/ACP.
- **Unified MCP & Instruction Injection:**
  - Injects Factory MCP tools (Memory query, `ask_pm`, Repo Map/LSP lookup) uniformly via ACP `mcpServers` or per-driver config projection.
  - Projects scoped instructions into `AGENTS.md` / session prompts—and **rejects unapproved `.mcp.json`/hook changes** introduced inside untrusted branches.

---

## 2. Lossless Cross-Agent Checkpointing & Failover ("Quota Relay")

Because native thread IDs cannot transfer between Claude, Codex, OpenCode, and `agy`:

1. **429 / Stall Classifier:** Distinguishes transient `retry-after` throttling (backoff + retry) from hard quota/spend exhaustion or repeated identical error loops (trip circuit breaker).
2. **State Freeze:** Commits partial work in the task's git worktree (`checkpoint: wip`) and captures test/lint status.
3. **Canonical Handoff Packet (`HANDOFF.md` + JSON state):**
   - Original task spec & acceptance criteria
   - Exact git diff / last checkpoint commit
   - Verified checks (passing vs. failing with concise stderr)
   - Resolved Builder↔PM Q&A and active scoped memory rules
   - Explicit **next safe step**
4. **Bench Failover:** Picks the next configured driver in the role's **Agent Bench** (e.g., `Claude Code → Codex → OpenCode`) and boots it cleanly from the handoff packet.

---

## 3. Customizable SDLC Pipeline & Agent Roles

Users start with a smart default pipeline and can customize stages, model/agent assignments, permissions, and human gates per stage:

1. **Product Manager (PM) Stage**
   - Holds long-lived **Product Memory** (goals, domain rules, user flows, meeting digests).
   - Can ingest meeting/client call transcripts and propose structured diffs to Product Memory for approval.
   - Breaks features into **small, single-shot tasks** with explicit `allowed_paths` and acceptance criteria.
2. **Planner Stage**
   - Reads Repo Map + relevant code + User Taste rules; writes a concise implementation plan.
   - Optional human approval gate (with 1-tap approve or steering feedback).
3. **Builder Stage**
   - Executes inside an isolated worktree (single-threaded writer per task to prevent semantic conflicts).
   - Can invoke **`ask_pm(question, context, blocking)`** when requirements are ambiguous; PM answers from Product Memory or escalates to the user if confidence is low or UX scope changes.
4. **Review Funnel Stage**
   - **Layer 1 (0-token Deterministic Pre-Gate):** Format, lint, typecheck, unit/integration tests, static security scan, diff/path policy check. Failures bounce directly back to Builder without calling LLM reviewers.
   - **Layer 2 (Parallel Fresh-Context Reviewers):** Configurable specialist agents (Code Quality, Security, Performance, UI/Accessibility via Playwright screenshots/DOM). Each receives *only* `Task Spec + Git Diff + Scoped Rules` and emits structured findings (`severity`, `file:line`, `evidence`, `fix`).
   - **Layer 3 (Aggregator & Loop Budget):** Deduplicates findings, enforces max retry cap (e.g., 2–3 cycles), and escalates to human if unresolved.
5. **Merge, Deploy & Post-Deploy Sentinel**
   - **Risk Scorer:** Scores blast radius (auth, billing, DB migrations, infra, LOC changed).
   - **Configurable Auto-Deploy:** Auto-merges/deploys to UAT/Staging (or Prod if policy allows and Risk == Low); otherwise requests 1-tap approval.
   - **Post-Deploy Watcher:** Polls connected observability tools (Grafana, Prometheus, Sentry, health endpoints) for an observation window; regressions open a fix/rollback task and log an **Episodic Incident Memory**.

---

## 4. Workspace, Runtime & Sandbox Isolation

- **Git Worktrees (Default):** Every active task gets a dedicated git worktree branched from target base, deleted and pruned automatically after merge/close. Shared package caches (`pnpm` store, `uv`, Cargo target) minimize disk bloat.
- **Ephemeral Runtime Allocation:** Deterministic per-worktree `PORT` / `VITE_PORT` / DB schema / Docker Compose project name so multiple tasks run dev servers and Playwright UAT concurrently without port or DB collisions.
- **Two-Tier Sandbox Policy:**
  - *Tier 1 (Local Fast):* Worktree path allowlist + hook validation + secret env stripping.
  - *Tier 2 (Unattended / Auto-Deploy):* Ephemeral container or microVM (`tmpfs` overlay) + outbound secret-injecting proxy so autonomous commands (`rm -rf`, prompt injections) cannot touch host files or raw credentials.

---

## 5. Anti-Rot "Mega Memory" Architecture

Memory is separated from raw code and split into four typed stores (stored in `.factory/memory/` for repo-shared knowledge and `~/.factory/memory/` for cross-project User Taste):

| Store | What Lives Here | Anti-Rot Mechanism |
| :--- | :--- | :--- |
| **User Taste** | Coding style, naming preferences, abstraction limits, UI taste learned from plan rejections & PR edits. | Distilled as short imperative rules; tracks `times_applied` vs. `times_overridden`. |
| **Product Memory (PM)** | Product intent, user personas, business invariants, meeting transcript decisions. | Versioned with provenance (meeting timestamp / user approval); conflicts flagged as a diff. |
| **Scoped Architecture Rules** | Invariants & gotchas tied to modules (e.g., *"Use `verifyWebhook()` in `src/billing/**`"*). | **Glob/AST triggers** + **JIT git citation checks** (`commit_sha`, `file:symbol`) before prompt injection. |
| **Episodic Incident Log** | Past build failures, semantic merge bugs, prod regressions & verified root causes. | Bi-temporal invalidation (`valid_at` / `invalid_at`) + TTL decay; pin critical invariants. |

Idle **"Dreaming" Consolidation** periodically merges duplicates, flags stale citations when touched files change, and proposes clean Memory PRs/Digests rather than silently mutating rules.

---

## 6. Token & Performance Optimization Pipeline

1. **Pre-Indexed Repo Map:** Tree-sitter AST/CST symbol graph + Personalized PageRank (or SCIP/LSP lookups) generates compact 1k–4k token codebase maps per task, avoiding blind multi-turn `grep`/`cat` exploration.
2. **KV-Cache-First Context Packing:** Static prefix order (`System → Taste Constitution → Sorted Static Tool Schemas → Repo Map`) stays byte-identical across turns and sibling workers; illegal tools are masked rather than removed.
3. **Observation Masking:** Outside the active rolling window, verbose historical tool outputs are masked with short references at compaction boundaries.
4. **Tiered Model Routing (at Stage Boundaries):** Fast/cheap models handle task splitting, triage, and lint fixes; frontier models handle PM specs, complex architecture, and high-risk review—without breaking mid-session caches.
