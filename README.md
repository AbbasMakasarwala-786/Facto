<p align="center">
  <img src="assets/facto-banner.jpg" alt="Facto — Local-First Multi-Agent Software Factory" width="600" />
</p>

<h3 align="center">Local-first multi-agent software factory for coding CLIs.</h3>

<p align="center">
  Turn product intent into verified, serialized merges onto <code>main</code> across Antigravity (<code>agy</code>), Claude Code, Codex, OpenCode, and Gemini CLI — zero external npm dependencies, zero YAML.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34D399.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-0B0D10.svg?logo=node.js&logoColor=34D399" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/dependencies-0-34D399.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/storage-SQLite%20WAL%20%2B%20FTS5-181C22.svg" alt="SQLite WAL + FTS5" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-181C22.svg" alt="macOS and Ubuntu/Linux" />
</p>

<p align="center">
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-34D399.svg" alt="PRs Welcome" /></a>
  <a href="https://github.com/AbbasMakasarwala-786/Facto/stargazers"><img src="https://img.shields.io/github/stars/AbbasMakasarwala-786/Facto?style=flat&color=34D399" alt="GitHub Stars" /></a>
</p>

<p align="center">
  <img src="assets/launch/01-hero-overview.jpg" alt="Facto — Local-First Software Factory" width="900" />
</p>

<p align="center">
  <img src="assets/launch/02-workflow-studio.jpg" alt="Visual Workflow Studio" width="445" />
  <img src="assets/launch/03-quota-relay.jpg" alt="Quota Relay & Auto-Resume" width="445" />
</p>
<p align="center">
  <img src="assets/launch/04-gates-and-review.jpg" alt="0-Token Gates & Parallel Review" width="445" />
  <img src="assets/launch/05-connectors-and-security.jpg" alt="Connectors & Local Security" width="445" />
</p>

---

## Why Facto

Running coding agents manually breaks down as soon as you hit a rate limit mid-feature or pay reviewer models to catch broken tests. Facto focuses on two sharp wedges:

1. **Cross-CLI Quota Relay + Auto-Resume** — When a coding CLI hits a hard `429` or quota limit, Facto atomically checkpoints the git worktree, writes a deterministic `HANDOFF.md` (including what was tried and failed), hands off to the next configured CLI on your bench, or schedules an automatic resume after the reset window — surviving daemon restarts.
2. **Zero-YAML Visual 0-Token Gates** — Edit your SDLC pipeline (`Intake → Spec → Build → Gate → Review → Approve`) on an interactive DAG canvas backed by a Tarjan SCC cycle compiler and undoable SQLite snapshots. Deterministic build/lint/test commands run at **0 LLM tokens** before parallel reviewers ever start.

## What's Built Today (`v0.1.0`)

- **Product Manager Studio** — Interactive PM thread backed by persistent SQLite FTS5 Product Memory; delegate approved specs directly into tasks.
- **Visual Workflow Studio** — Default 6-stage Software Factory preset (`zazen_factory`), plus `solo`, `production`, and `strict` presets, with live Tarjan SCC cycle checks, debounced auto-save, and O(1) undo.
- **Isolated Worktree Execution** — Each task runs in its own git worktree with deterministic per-worktree port allocation, live SSE transcripts, unified git diffs, and serialized rebase-and-verify merges onto `main`.
- **Skills & MCP Connectors Registries** — SQLite-backed CRUD registries wired into workflow stages and managed from Settings (secrets remain environment-variable-only).
- **GitHub & Jira Integrations** — Connect **GitHub** (Issues & PRs via `gh` CLI / `GITHUB_TOKEN`) and **Jira** (Issues & Comments via REST with `JIRA_API_TOKEN` env var) — plaintext secret fields are rejected from persisted settings.
- **Repo Map & KV-Cache-Friendly Prompt Packer** — Lightweight mtime-cached symbol/import index stored in SQLite (`repo-map.ts`) with a byte-stable prompt prefix across turns.
- **Local Developer Control Plane UI** — Zero-build dark-first web UI (`packages/web`, vanilla HTML/CSS/JS) with task board, live agent chat, diff viewer, Usage telemetry, Memory inspector, Settings, and visual Workflow Studio.

## Pipeline Flow

```text
PM Studio (Intent + FTS5 Product Memory)
        │
        ▼
  ┌────────┐   ┌──────┐   ┌───────────────────┐   ┌────────────────┐   ┌─────────────────┐   ┌─────────┐
  │ Intake │──▶│ Spec │──▶│  Build (Worktree) │──▶│ 0-Token Gate   │──▶│ Parallel Review │──▶│ Approve │──▶ Serialized Merge ──▶ main
  └────────┘   └──────┘   └───────────────────┘   └────────────────┘   └─────────────────┘   └─────────┘
                                  │
                                  └── Quota Exhausted? Checkpoint + HANDOFF.md + Relay / Auto-Resume
```

## Supported Platforms

- **macOS** and **Ubuntu/Linux** only in `v0.1.0`.
- **Windows** support is planned on the roadmap (current process-group teardown and shell probes assume POSIX semantics).

## CLI Driver Support & Telemetry Honesty

Facto drives coding CLIs over structured stdio protocols rather than scraping ANSI terminal output:

| CLI | Driver | Protocol | Quota / Usage Tracking in `v0.1.0` |
|---|---|---|---|
| **Antigravity (`agy`)** | `agy-native` | `--output-format stream-json` + `--conversation` | **Active probe** (`agy usage --json`) + wire `rate_limit.signal` + local token ledger. Optional `--dangerously-skip-permissions` toggle in Settings. |
| **Claude Code (`claude`)** | `claude-native` | `stream-json` + `--permission-prompt-tool stdio` | **Wire-only telemetry** (`rate_limit_event` / `rate_limits` 5h/7d windows captured during live turns) + local token/cost ledger. No standalone idle quota probe. |
| **Codex CLI (`codex`)** | `codex-native` | `codex app-server` (JSON-RPC stdio) | **Active probe** (`account/rateLimits/read`) + wire `account/rateLimits/updated` + local token ledger. |
| **OpenCode (`opencode`)** | `acp-native` | ACP (`opencode acp`) | **Wire-only telemetry** (429/rate-limit error detection + local token ledger). No standalone quota probe. |
| **Gemini CLI (`gemini`)** | `acp-native` | ACP (`gemini --acp`) | **Wire-only telemetry** (429/rate-limit error detection + local token ledger). No standalone quota probe. |
| Legacy TUIs (`pty-fallback`) | *Roadmap* | Optional `node-pty` | Not implemented in `v0.1.0` (throws a deferral error). |

> Model catalogs are queried live from `agy models` when available; static fallback entries are listed for `claude`, `codex`, `gemini`, and `opencode` when those binaries are detected on `PATH`.

## Quick Start

Requires **Node.js >= 22.18** (native TypeScript execution + built-in `node:sqlite`), **git**, and at least one installed coding CLI (`agy`, `claude`, `codex`, `opencode`, or `gemini`) on **macOS or Ubuntu/Linux**.

```bash
git clone https://github.com/AbbasMakasarwala-786/Facto.git
cd Facto

# Check Node runtime, git, and connected coding CLIs
./bin/facto doctor

# Start the local daemon and developer control plane UI (loopback default)
./bin/facto up --port 4310
```

Open `http://127.0.0.1:4310` in your browser.

### LAN / Remote Access

By default, `./bin/facto up` binds strictly to **`127.0.0.1:4310`** (loopback only). If you explicitly bind to all interfaces for LAN or remote VM access:

```bash
./bin/facto up --host 0.0.0.0 --port 4310
```

Facto **automatically generates a CSPRNG pairing token** when binding to a non-loopback address such as `0.0.0.0` (you can also supply `--token <secret>` or `FACTO_AUTH_TOKEN`), and `/api/*` routes require it via timing-safe comparison. See [`SECURITY.md`](SECURITY.md) before exposing the port beyond localhost.

## CLI Commands

| Command | Description |
|---|---|
| `./bin/facto up [--port 4310] [--host 127.0.0.1] [--token <secret>] [--repo <path>]` | Start the local HTTP/SSE daemon and web control plane (non-loopback `--host` auto-generates a CSPRNG pairing token; also accepts `FACTO_AUTH_TOKEN`) |
| `./bin/facto doctor [--json]` | Inspect Node runtime, git, and connected coding CLIs |
| `./bin/facto init [repoPath]` | Initialize `.factory/` SQLite WAL database, PATH snapshot, and crash recovery |
| `./bin/facto status [repoPath]` | Print active tasks, leased worktrees/ports, and orphan worktrees |
| `./bin/facto worktrees [repoPath] [--prune]` | Inspect (and optionally prune) orphaned git worktrees |
| `./bin/facto run "<prompt>" [options]` | Run a task in an isolated worktree across the detected CLI bench (`--paths`, `--task-id`, `--repo`) |
| `./bin/facto --version` | Print CLI version |
| `npm test` | Run the automated verification suite (**19 tests** across schemas, drivers, worktrees, quota relay, auto-resume, SDLC gates, and workflow persistence) |

`./bin/factory` is provided as a compatibility alias for `./bin/facto`.

## Integrations

- **GitHub** — Read/manage Issues and PRs via the local `gh` CLI or `tokenEnvVar` (defaults to `GITHUB_TOKEN`).
- **Jira** — Sync Issues and Comments via REST (`baseUrl`, `email`, `projectKey`, `jql`, and `tokenEnvVar` defaulting to `JIRA_API_TOKEN`); plaintext secret fields are rejected from settings.
- **MCP Connectors** — Configure built-in or custom `stdio`/`http` MCP connectors per stage in Settings; only environment variable *names* (`envKeys`) are stored in the registry.

## Security Posture

Facto is **local-first with no forced login or cloud account**:

- **Loopback default:** Binds to `127.0.0.1:4310`; `--host 0.0.0.0` automatically enables a CSPRNG pairing token.
- **HTTP hardening:** `Host` header validation, `Origin` CSRF checks on state-changing `/api/*` requests, timing-safe pairing-token checks when enabled, SSE client cap, and a **1 MB** JSON request body size cap.
- **Worktree & git hardening:** Daemon git operations run with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, a protected control-file denylist (`.git/**`, `.mcp.json`, `.github/workflows/**`, `.vscode/tasks.json`, `.claude/settings*.json`, `.factory/workflows/**`), and secret-file exclusions on checkpoints.
- **Sanitized child env & env-var-only secrets:** Child CLI processes inherit an explicit allowlist of safe environment variables plus only the matching driver's API key; GitHub, Jira, and MCP secrets stay in environment variables only.
- **`--dangerously-skip-permissions` warning:** When running `agy` in `build`/`auto` mode with skip-permissions enabled, tool calls run without interactive approval prompts. Review carefully on untrusted repositories and disable it via the Settings toggle (or run in `plan` mode) when stricter confirmation is required.

Read [`SECURITY.md`](SECURITY.md) for the full threat model and reporting instructions, and [`CHANGELOG.md`](CHANGELOG.md) for release notes.

## Roadmap (Not Yet Built)

The planning docs in [`docs/`](docs/) describe a broader long-term vision. These items are **not** shipped in `v0.1.0`:

- Tier-2 **container / microVM sandboxing** and outbound secret-injecting HTTP proxy
- **Vector memory (`sqlite-vec` + RRF)**, bi-temporal cascade sweeps, and idle "Dreaming" consolidation
- **Playwright browser UAT** runner and visual diff screenshot artifacts
- **Post-Deploy Sentinel** (Grafana, Prometheus, Sentry health watchers & auto-incident tasks)
- **Mobile PWA**, push notifications, Voice-to-Taste steering, and E2EE remote WebSocket relay
- **`pty-fallback`** driver (`node-pty`) for legacy interactive TUIs
- **Electron desktop apps** for **macOS and Windows** (system tray, native repo picker, signed installers, auto-updates)
- **Windows** platform support for CLI detection, worktrees, and process teardown
- **React / Vite** frontend migration (current UI is zero-build vanilla HTML/CSS/JS)
- Optional **cloud account / team sync**

## Architecture

| Package | Responsibility |
|---|---|
| `packages/schemas` | Zero-dep runtime validators, workflow DAG + Tarjan SCC cycle compiler, event/handoff/memory contracts |
| `packages/daemon` | SQLite WAL + FTS5 store, CLI drivers, git worktree manager, port allocator, process supervisor, quota relay, auto-resume scheduler, 0-token pre-gate, merge queue, GitHub/Jira helpers, HTTP/SSE server |
| `packages/web` | Zero-build dark-first developer control plane UI, live agent chats, Usage view, Memory inspector, Settings, and visual Workflow Studio |
| `packages/cli` | Local CLI (`facto up`, `doctor`, `init`, `status`, `worktrees`, `run`) |

Living design and architecture specs live in [`docs/`](docs/) and [`DESIGN.md`](DESIGN.md). See [`CHANGELOG.md`](CHANGELOG.md) and [`SECURITY.md`](SECURITY.md) for release history and security details.

## Contributing & Community (`v0.1.0`)

**Facto `v0.1.0`** is our first open-source release — built in the open and welcoming contributions from the community.

- If Facto saves you time or work across coding CLIs, **give the repo a star on GitHub** to help others find it!
- Want to jump in? Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup, PR guidelines, and high-impact areas where help is most welcome — including **Electron desktop apps (macOS & Windows)**, **Windows CLI/worktree support**, **real MCP injection**, **CLI driver testing**, **UI/E2E tests**, and **docs**.

## License

[MIT](LICENSE) © 2026 Abbas Saifee Makasarwala
