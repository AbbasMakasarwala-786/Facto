# 03 — UI / UX Design

> **Status (`v0.1.0`) — Living Design / Vision Doc:** **Shipped in `v0.1.0`:** zero-build desktop web control plane (`packages/web`, vanilla HTML/CSS/JS) with task board, live agent chats, diff viewer, Usage telemetry, Memory inspector, Settings (Skills, MCP, `--dangerously-skip-permissions` toggle), and Zero-YAML Visual Workflow Studio (`zazen_factory` 6-stage default). **`[Roadmap]`:** Mobile PWA & Decisions Inbox push notifications, Voice-to-Taste steering, Playwright UAT screenshot previews, Post-Deploy Grafana/Sentry sparklines, Dreaming Digest banner, and React/Vite migration.

## Core UX Philosophy

1. **Assembly Line Over Terminal Chaos:** Users should never have to watch 10 scrolling terminal panes. The default interface is a clean **SDLC Assembly Line** where raw agent streams are one click away when you want to inspect, not forced in your face.
2. **Mobile = High-Leverage Triage & Steering; Desktop/Web = Full Control Room:** Never expect users to review 300-line diffs on a phone screen. Mobile focuses on **decisions, risk badges, visual previews, cost meters, and voice steering**.
3. **60-Second Day-1 Magic:** `npx software-factory` (or opening the app) auto-detects installed CLIs (`claude`, `codex`, `opencode`, `agy`), initializes a sensible default pipeline, and lets the user ship their first task immediately before customizing anything.

---

## 1. Primary Views

### A. Factory Assembly Line (Home Board)
Columns follow the active SDLC workflow (customizable):
`PM / Backlog` → `Planning` → `Building` → `Checks & Reviewers` → `Your Gate / Ready to Merge` → `Deployed / Watching`

Each **Task Card** surfaces at a glance:
- Active stage + currently attached agent badge (e.g., `Builder · Claude Code` or `Failover → Codex`)
- **Live Budget & Loop Meter:** tokens/cost spent vs. cap, retry count (`1/3`), elapsed time
- **Status Signal:** `Running`, `Waiting on PM`, `Needs Your Decision` (highlighted), or `Blocked / Circuit-Broken`
- Quick actions: **Inspect Diff**, **Open Live Preview**, **Swap Agent**, **Pause / Abort**

### B. Mobile Control Room (Phone-First Triage)
Designed for fast, safe async supervision from anywhere:
- **"Decisions Inbox" (Default Mobile Tab):** Only surfaces items needing human input:
  1. **Plan Approvals** (concise 5-bullet plan + files in scope + `Approve` / `Voice Steer`)
  2. **Escalated PM Doubts** (Builder question + PM context + 2-3 suggested options)
  3. **Review & Deploy Gates** (Risk Score badge, deterministic check pass/fail, **Playwright before/after screenshots** or live preview link, AI-summarized diff bullets, `Approve & Merge` / `Request Changes`)
  4. **Alerts** (Rate-limit failover notice, circuit breaker trip, post-deploy Grafana/Sentry spike)
- **Voice-to-Taste Steering:** Hold-to-talk on any plan or review card (*"Inline that helper and don't add a new dependency"*). The UI both sends the revision to the Builder **and** shows a preview card of the new **User Taste rule** it learned—1 tap to `Save to Taste` or `One-Time Only`.
- **Reliable Mobile Input:** Native-friendly composer/triage controls without cursor-reset/IME bugs.

### C. Visual Workflow & Permission Studio
- Drag-and-drop / graph view of SDLC stages (and graphical UI configuration).
- Click any stage node to configure:
  - **Agent Bench** (primary agent/model + ordered failover agents on `429`/stall)
  - **Parallelism & Subagents** (e.g., fan out `UI Reviewer`, `Security Reviewer`, `Perf Reviewer` in parallel)
  - **Tool & Contact Permissions** (can Builder call `ask_pm`? Can PM escalate to user? Sandbox tier? Auto-approve vs. require human?)
  - **Budget & Circuit Breakers** (max tokens, max cost, max fix iterations)

### D. Graphical "Mega Memory" Inspector
Makes learning transparent, auditable, and editable instead of a black box:
- **4 Tabs:** `User Taste` | `Product (PM)` | `Architecture Rules` | `Incident Log`
- **Every Memory Card Shows:**
  - Rule/fact text + scope badge (Global vs. Repo vs. `src/auth/**` glob)
  - **Citation Health Pill:** `Verified @ abc123` (green) vs. `Referenced file changed — review` (amber)
  - **Provenance Link:** Origin PR comment, plan rejection, meeting call timestamp, or production incident
  - **Controls:** `Pin` (never decay), `Edit`, `Snooze / Expire`, `Delete`
- **"Dreaming Digest" Banner:** Periodic review queue of newly distilled taste rules or meeting takeaways waiting for 1-click approval.
- **"Why Did It Do That?" Inline Trace:** Clicking any line in a Plan or Review Finding highlights which Memory Cards were injected into that agent turn.

### E. Live Preview, Observability & Agent Terminal Drawer
- **UAT Preview Tab:** Auto-wired to the task's isolated worktree server/port, showing live desktop/mobile viewport frames and Playwright verification artifacts.
- **Post-Deploy Watch Card:** Mini Grafana/Sentry sparkline (error rate, p95 latency, health status) during the post-deploy observation window.
- **Raw Stream / Terminal Drawer (On Demand):** Collapsible structured event stream (tool calls, diffs, `ask_pm` threads, raw CLI output) for power users who want to peek under the hood.

---

## 2. Lovability Moments We Should Prioritize

- **Zero-Panic Failover Toast:** *"Claude hit rate limit on Task #12 — checkpointed at commit `a91f3` and handed off cleanly to Codex. Zero context lost."*
- **Instant Taste Feedback Loop:** Rejecting a plan shows *"Learned preference: Prefer Drizzle queries over raw SQL in `src/db/**` — [Pin] [This time only]"*.
- **Clean Stop & Rewind:** One-click rollback to any stage checkpoint if an agent goes down the wrong path.
