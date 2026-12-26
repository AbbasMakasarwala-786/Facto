# 04 — Master Task List & Roadmap

> **Status (`v0.1.0`) — Living Design / Vision Doc:** Historical phase checklist kept for context. **Shipped in `v0.1.0` (macOS & Ubuntu/Linux):** schemas & Tarjan compiler, structured drivers (`agy`, `claude`, `codex`, `opencode`, `gemini`), worktree/port isolation, Quota Relay + Auto-Resume, 0-Token Pre-Gate, Serialized Merge Queue, SQLite WAL + FTS5 memory, lightweight `repo-map.ts`, web control plane UI, Visual Workflow Studio, Skills/MCP CRUD, GitHub/Jira integrations, and 19 automated tests. **`[Roadmap]`:** `node-pty` fallback, Tree-sitter/SCIP repo maps, `sqlite-vec`/RRF, Dreaming consolidation, PM meeting ingestion, Voice-to-Taste, Playwright UAT, Mobile PWA/E2EE relay, Tier-2 Docker/MicroVM sandbox, Post-Deploy Grafana/Sentry Sentinel, React/Vite migration, and Windows support.

> Living roadmap across phases. Small, immediate starter tasks live in [`./initial-tasks/`](./initial-tasks/).

## Phase 0 — Decisions & Foundations (Current)
- [ ] Lock down open architecture & stack decisions ([`05-open-questions.md`](./05-open-questions.md))
- [ ] Scaffold repository structure, package layout, and CLI entrypoint
- [ ] Define canonical JSON schemas (`Task`, `WorkflowConfig`, `HandoffPacket`, `MemoryCard`, `AgentEvent`, `ReviewFinding`)

## Phase 1 — Unified Agent Harness & Worktree Isolation (MVP Core)
- [ ] Implement `AgentDriver` interface with normalized event/permission/telemetry stream
- [ ] Build native drivers:
  - [ ] ACP driver (`opencode acp`, `gemini --acp`, `agy` / ACP registry)
  - [ ] Claude Code `stream-json` driver (plus permission `control_request`/`control_response`)
  - [ ] Codex `app-server` JSON-RPC driver
  - [ ] PTY fallback wrapper for legacy TUIs
- [ ] Build Git Worktree Manager (create, clean teardown, prune, shared cache config)
- [ ] Build deterministic Port & Runtime Env Allocator per worktree
- [ ] Build `429`/stall detector + `HANDOFF.md` checkpointing + **Quota Relay** auto-failover across drivers

## Phase 2 — Deterministic SDLC Engine & Token Optimization
- [ ] Implement deterministic Workflow DAG runner with per-stage permissions & loop budgets
- [ ] Build Tree-sitter Repo-Map + PageRank generator (with local SQLite `mtime` cache)
- [ ] Add KV-cache-stable prompt packer & observation masking at compaction boundaries
- [ ] Implement Stage 1–3 pipeline: PM → Task Splitter (with `allowed_paths`) → Planner (approval gate) → Builder (`ask_pm` tool)
- [ ] Implement Review Funnel:
  - [ ] Layer 1 deterministic pre-gate (lint, typecheck, tests, SAST, path policy)
  - [ ] Layer 2 parallel diff-scoped Reviewers (Quality, Security, Performance, UI/Playwright)
  - [ ] Layer 3 deduplication & retry budget escalation

## Phase 3 — Anti-Rot "Mega Memory" & PM Meeting Ingestion
- [ ] Build 4-tier Memory Store (`~/.factory/memory/` + `.factory/memory/`) with SQLite + FTS5/vector search
- [ ] Implement JIT git-citation verification (`commit_sha`, `file:symbol`) and glob-triggered rule injection
- [ ] Build Taste extraction pipeline from Plan Rejections, PR comments, and Voice Steering
- [ ] Build PM Meeting Transcript ingestion → "Meeting Digest Diff" approval flow
- [ ] Implement idle "Dreaming" consolidation job (dedup, decay, stale-citation flagging)

## Phase 4 — Web/Mobile Control Room, Sandbox Tier 2 & Post-Deploy Sentinel
- [ ] Build Web Dashboard: Factory Assembly Line Kanban, Diff Viewer, Visual Workflow Studio, Memory Inspector
- [ ] Build Mobile Control Room (PWA / app): Decisions Inbox, Push Notifications, Risk Badges, Playwright Preview Cards, Voice-to-Taste Steering
- [ ] Build Tier 2 Sandbox (container/microVM overlay + secret-redacting outbound proxy)
- [ ] Implement Risk Scorer + configurable Auto-Deploy PR/Merge policy
- [ ] Build Post-Deploy Sentinel (Grafana, Prometheus, Sentry MCP/webhooks → auto-incident task + Episodic Memory writeback)
