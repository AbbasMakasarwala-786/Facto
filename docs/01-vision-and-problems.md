# 01 — Vision & Problems We Are Solving

## What We Are Building

An **open-source, local-first Software Factory** that turns fragmented terminal-based coding agents (`Claude Code`, `Codex`, `OpenCode`, `Gemini CLI`, `Antigravity / agy`, and any ACP-compatible CLI) into a single, customizable, self-learning SDLC assembly line — accessible from **Desktop/Web**, **Mobile**, and **Remote VM / Local CLI**.

Instead of a developer manually opening 10 terminal tabs, re-explaining their product and preferences every session, babysitting loops, and losing progress whenever an agent hits a rate limit, the Software Factory:

1. **Orchestrates the entire SDLC** through a customizable workflow (PM → Task Splitting → Planning → Building → Deterministic & Parallel Multi-Agent Review → PR / Risk-Gated Deploy → Post-Deploy Monitoring).
2. **Connects any TUI/CLI coding agent** under one unified driver contract so you can **switch or auto-failover mid-task** without losing code state, decisions, or context.
3. **Learns continuously across sessions** via a structured, anti-rot **Mega Memory** (User Taste, Product Knowledge, Scoped Architecture Rules, Episodic Incident Log) that every agent reads and updates regardless of which CLI/model runs the step.
4. **Minimizes token burn and human babysitting** using a deterministic workflow engine, pre-indexed codebase maps, KV-cache-friendly prompts, and 0-token pre-gates before LLM reviewers run.

---

## Why Existing TUI Agents & Orchestrators Fall Short

| Problem | What Happens Today | How Our Software Factory Solves It |
| :--- | :--- | :--- |
| **10-Tab TUI Chaos** | Developers juggle raw terminal panes across Claude, Codex, OpenCode, and `agy`, manually copy-pasting specs and context between them. | One assembly-line control plane across Web, Mobile, and CLI driving all agents headlessly. |
| **Quota / Rate-Limit Dead Ends** | When Claude or Codex hits a limit mid-feature, the work stalls or switching tools means starting from scratch. | **Lossless Quota Relay:** git checkpoint + structured `HANDOFF.md` snapshot lets another agent/CLI resume cleanly at the exact step. |
| **Session Amnesia & `CLAUDE.md` Rot** | Every new session starts near zero. Static markdown files (`CLAUDE.md`, `AGENTS.md`) bloat, contradict live code, and poison prompts. | **Typed, Anti-Rot Memory:** JIT citation verification against git, glob-triggered micro-rules, decay/confidence tracking, and a graphical Memory Inspector. |
| **Astronomical Multi-Agent Token Burn** | Naive multi-agent loops burn up to ~15× more tokens due to redundant repo exploration, chatty LLM-to-LLM coordination, and un-gated retries. | Deterministic DAG orchestrator (0 tokens for routing), cached Tree-sitter/SCIP repo maps, KV-cache prefix stability, observation masking, and 0-token lint/test pre-gates. |
| **Self-Review & Verification Theater** | The same agent session writes code, writes weak tests, and approves itself ("grades its own homework"). | Fresh-context, role-scoped parallel Reviewers (Quality, Security, Performance, UI) gated behind deterministic test/lint/SAST checks. |
| **Worktree & Runtime Collisions** | Git worktrees isolate files, but parallel agents still collide on ports (`:3000`, `:5173`), dev DBs, and duplicate `node_modules`. | Per-worktree deterministic port/DB isolation, shared dependency caches, declared file-ownership scopes, and automatic teardown. |
| **Host Safety & Unattended Risk** | Autonomous agents have been caught bypassing permission errors with `rm -rf ~/` or leaking credentials from `.env` / `~/.ssh`. | Two-tier sandbox isolation (worktree/path guard for fast local work; container/microVM overlay + secret proxy for unattended auto-build/deploy). |
| **Blind Post-Deploy** | Current coding agents stop at "PR opened" and never see staging/production errors caused by their change. | Risk-scored auto-deploy + post-deploy Grafana/Sentry watcher that opens fix/rollback tasks and writes root causes into Episodic Memory. |

---

## Core Design Principles

1. **Deterministic Orchestration, Agentic Reasoning:** State transitions, git worktrees, port allocation, test execution, and loop budgets are enforced by deterministic code—not fragile LLM chat loops.
2. **Canonical Factory State (Never Vendor-Locked):** Specs, plans, task contracts, checkpoints, and memories belong to the Factory, not inside Claude's or Codex's private transcript DB.
3. **Human Taste as a First-Class Signal:** Every plan rejection, PR comment, voice note, or Builder↔PM escalation teaches the system how *you* want software built.
4. **Mobile-First Triage, Desktop-Grade Depth:** On a phone, you make fast high-leverage decisions (approve plans, answer PM doubts, inspect visual UI screenshots, stop runaways); on web/CLI, you can inspect every diff, terminal stream, and memory node.
