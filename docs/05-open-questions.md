# 05 — Open Questions & Brainstorming Topics

> **Status (`v0.1.0`) — Living Design / Vision Doc:** Tracks settled and open architectural questions. **Settled & shipped in `v0.1.0`:** zero-dep Node.js >= 22.18 TypeScript monorepo using built-in `node:sqlite` (WAL + FTS5), Tier-1 local isolation (worktrees, path/hook guards, sanitized env), loopback `127.0.0.1:4310` default with CSPRNG pairing token on `0.0.0.0`, and Zero-YAML Visual Workflow Studio (`zazen_factory` 6-stage default). **`[Roadmap]` / still open:** Tier-2 Docker/MicroVM sandbox + secret proxy, `sqlite-vec`/RRF & Dreaming, PM meeting ingestion, Mobile PWA/E2EE relay & Voice-to-Taste, Playwright UAT, Post-Deploy Grafana/Sentry Sentinel, `node-pty`, React/Vite migration, and Windows support.

> Unresolved design, product, and technical choices to align on before writing production code.

---

## 1. Core Stack & Packaging *(LOCKED)*
- **Daemon & Orchestrator Language:** **TypeScript (`pnpm` monorepo on Node.js 22.18+ / 24 LTS)** — shares canonical schemas across `packages/schemas`, `packages/daemon`, `packages/cli`, and the Web/Mobile UI; Tier-1 native compatibility with MCP/ACP SDKs and zero-friction `npx software-factory` onboarding.
- **Local DB:** Embedded **SQLite in WAL mode** (`node:sqlite` / `better-sqlite3` with built-in **FTS5** + pure-C **`sqlite-vec`** for semantic recall). Zero external DB dependencies.

## 2. Sandbox & Runtime Isolation Strategy
- Should v1 support **two explicit modes** per task/workflow:
  - *Local Fast Mode:* Git worktree + path allowlist + env secret stripping?
  - *Unattended Mode:* Docker / microVM `tmpfs` overlay + secret-injecting HTTP proxy (required before enabling `"Auto-Deploy without Human Review"`)?
- How should isolated per-worktree databases work across diverse user stacks (e.g., Docker Compose project per worktree, SQLite copy, or user-provided `factory.runtime.sh` hook)?

## 3. Agent Bench, Auth & Quota Relay Policy
- How should users configure their **Agent Bench** per SDLC role (e.g., *Planner*: `Claude Opus → Codex`, *Builder*: `Claude Code → Codex → OpenCode`, *Reviewer*: `Codex + Gemini ACP`)?
- What is the exact failover trigger policy?
  - Instant failover on hard quota `429` vs. waiting for `retry-after <= 60s`?
  - Auto-failover on "stuck loop" (3 identical test/compiler errors) — should it switch to a stronger model or ask the user first?
- How should we protect users against **consumer OAuth pooling** (e.g., capping max parallel workers on subscription OAuth vs. API keys)?

## 4. Memory Governance, Privacy & Cross-Project Taste
- **Storage split:** Confirmed split between repo-local `.factory/memory/` (team-shared Product & Architecture memory) and user-global `~/.factory/memory/` (private User Taste)?
- **PM Meeting Ingestion:**
  - Which meeting sources first? (Local audio/transcript upload, Zoom/Meet/Recall bot, or MCP integration with tools like Granola/Fireflies?)
  - Confirming **Digest Diff Gate**: PM always proposes a Memory Digest for 1-click user approval before committing meeting insights to Product Memory?
- **Cold Start:** When connecting a brand-new repo, should a 1-time **"Factory Onboarding Scan"** bootstrap initial Architecture Memory cards (and let the user prune them in the Memory Inspector)?

## 5. Workflow Customization UX
- Should users configure workflows exclusively through the Visual UI (no YAML files required)?
- What presets should ship on Day 1? (e.g., *Solo Indie Fast Track*, *Strict Production Team*, *Bug-Fix / Incident Loop*)

## 6. Mobile & Remote VM Connectivity
- How should the Mobile app/PWA connect to a user's laptop or remote VM securely? (Tailscale/WireGuard, relay pairing like Orca, or Cloudflare Tunnel?)
- Should Mobile include a **Read-Only "Walkie-Talkie" Mode** (Voice-to-Taste steering + 1-tap approvals + screenshot previews) without exposing raw terminal typing at all unless explicitly opened?

## 7. Open-Source Wedge & v1 Scope Cut
- Which **smallest Day-1 vertical slice** proves the magic immediately?
  - Candidate v1 Wedge: *1-command CLI/Web board that takes a prompt → PM/Planner → isolated Git Worktree Builder (Claude/Codex/OpenCode via unified driver) → deterministic test gate + 1 fresh-context Reviewer → seamless `HANDOFF.md` Quota Relay on `429` + initial Taste/Citation Memory.*
