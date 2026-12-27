# 06 — Initial Build Plan (Day-1 Vertical Slice)

> **Status (`v0.1.0`) — Living Design / Historical Slice Doc:** The Day-1 vertical slice described below is **shipped in `v0.1.0`** (with 19 automated tests on macOS & Ubuntu/Linux using built-in `node:sqlite` WAL + FTS5 and zero external npm dependencies). **`[Roadmap]` items not yet built:** Tier-2 Docker/MicroVM sandbox, `sqlite-vec`/RRF & Dreaming, Voice-to-Taste, Playwright UAT, Post-Deploy Grafana/Sentry Sentinel, Mobile PWA/E2EE relay, `node-pty`, React/Vite migration, and Windows support.

## Goal of the Initial Slice

Before building the full Visual Studio, PM Meeting Bot, or Grafana Sentinel, we want a **clean, testable, end-to-end vertical slice** that proves the hardest parts early:

1. **One command boots the Factory** on any local git repo or remote VM.
2. **Unified `AgentDriver`** can run a turn on at least two heterogeneous CLIs (e.g., **Claude Code `stream-json`** + **ACP native / Codex `app-server`**).
3. **Isolated Git Worktree + Port Allocator** lets tasks run cleanly without polluting the user's main checkout or colliding on ports.
4. **Lossless Checkpointing & Quota Relay (`HANDOFF.md`)** lets Task X start on Agent A, checkpoint on limit/interrupt, and resume cleanly on Agent B.
5. **Repo-Map v0 + Memory Store v0** gives every agent a token-lean codebase skeleton and verified scoped rules instead of starting from scratch.

---

## Folder Structure

```text
docs/
├── 01-vision-and-problems.md     # What we are building, why, and pain points solved
├── 02-architecture.md            # System topology, drivers, memory, token & sandbox design
├── 03-ui-ux.md                   # Desktop/Web, Mobile Control Room, Memory Inspector UX
├── 04-tasks.md                   # Full master roadmap (Phases 0–4)
├── 05-open-questions.md          # Open architectural, UX, and stack decisions
├── 06-initial-build-plan.md      # This vertical slice overview
└── initial-tasks/                # Small, single-shot starter tasks to begin building
    ├── 01-repo-scaffold-and-schemas.md
    ├── 02-agent-driver-and-first-adapters.md
    ├── 03-worktree-and-port-allocator.md
    ├── 04-handoff-checkpoint-and-quota-relay.md
    └── 05-memory-store-and-repo-map-v0.md
```

---

## Rules for Executing `initial-tasks/`

- Keep every starter task **small, self-contained, and single-shot doable** (mirroring the exact philosophy of our Software Factory).
- Do not write implementation code until the **Tech Stack** decision in [`05-open-questions.md`](./05-open-questions.md) (#1) is confirmed.
- Every task must define **explicit acceptance criteria** and **deterministic verification** (tests/lint/typecheck) before moving to the next.
