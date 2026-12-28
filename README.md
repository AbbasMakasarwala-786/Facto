<p align="center">
  <img src="assets/launch/01-hero-overview.jpg" alt="Facto — Local-First Software Factory" width="900" />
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
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-34D399.svg" alt="PRs Welcome" /></a>
  <a href="https://github.com/AbbasMakasarwala-786/Facto/stargazers"><img src="https://img.shields.io/github/stars/AbbasMakasarwala-786/Facto?style=flat&color=34D399" alt="GitHub Stars" /></a>
</p>

---

## Why Facto

Running coding agents manually breaks down as soon as you hit a rate limit mid-feature or spend reviewer tokens catching broken tests. **Facto** gives you a single local control plane:

- **Product Manager Studio** — Define *what* and *why* in an interactive PM thread backed by persistent SQLite FTS5 Product Memory, then delegate specs straight into tasks.
- **Memory Loop & Obsidian Vault Export** — Deterministic `reflect`, `meditate`, and `ruminate` tools (plus a starter engineering principles pack inspired by MIT `poteto/brainmaxxing`) keep SQLite memory clean, surface contradictions/duplicates, and export a one-way `[[wikilink]]` vault to `.factory/brain/`.
- **Visual Workflow Studio** — Drag, connect, and tune your pipeline with zero hand-written YAML.
- **Isolated Worktrees & 0-Token Gates** — Run every task in its own git worktree and catch failing tests before spending reviewer tokens.
- **Cross-CLI Quota Relay & Auto-Resume** — Checkpoint worktrees, write `HANDOFF.md`, relay to another CLI, or auto-resume when credits refresh.
- **GitHub, Jira & Local-First Security** — Import issues, open PRs, keep secrets in environment variables only, and run with no forced login.

---

## Visual Workflow Studio

<p align="center">
  <img src="assets/launch/02-workflow-studio.jpg" alt="Facto Visual Workflow Studio — Zero YAML pipeline canvas" width="840" />
</p>

Configure your entire SDLC pipeline (`Intake → Spec → Build → Gate → Review → Approve`) directly on an interactive canvas backed by a **Tarjan SCC cycle compiler**, debounced auto-save, and undoable SQLite snapshots — **zero YAML**. Ships with the default 6-stage Software Factory preset (`zazen_factory`), plus `solo`, `production`, and `strict` presets.

---

## Cross-CLI Quota Relay & Auto-Resume

<p align="center">
  <img src="assets/launch/03-quota-relay.jpg" alt="Facto Quota Relay & Auto-Resume across coding CLIs" width="840" />
</p>

When a coding CLI hits a hard `429` or rate limit mid-task, Facto atomically checkpoints the git worktree, writes a deterministic `HANDOFF.md` (including what was already tried and failed), hands off cleanly to the next CLI on your bench, or schedules an automatic resume after the reset window — surviving daemon restarts.

---

## 0-Token Gates & Parallel Review

<p align="center">
  <img src="assets/launch/04-gates-and-review.jpg" alt="Facto 0-Token Pre-Gate, Parallel Review & Serialized Merge Queue" width="840" />
</p>

Every task runs in its own isolated git worktree with deterministic port allocation and live SSE transcripts. Deterministic build, lint, test, and scope-audit checks execute at **0 LLM tokens** before parallel review lanes (`Security`, `Code`, `Test`) run. Verified branches land sequentially onto `main` through a per-project serialized merge queue.

---

## Integrations & Local-First Security

<p align="center">
  <img src="assets/launch/05-connectors-and-security.jpg" alt="Facto Connectors (GitHub, Jira, MCP & Skills) & Local-First Security" width="840" />
</p>

- **GitHub** — Browse Issues and PRs, import issues into tasks, and push/open PRs via the local `gh` CLI or `tokenEnvVar` (defaults to `GITHUB_TOKEN`).
- **Jira** — List/import Issues and post comments via REST (`baseUrl`, `email`, `projectKey`, `jql`, and `tokenEnvVar` defaulting to `JIRA_API_TOKEN`); plaintext secret fields are rejected from settings.
- **MCP Connectors & Skills** — SQLite-backed CRUD registries configurable per stage in Settings; only environment variable *names* (`envKeys`) are stored.
- **Loopback default & pairing token:** Binds to `127.0.0.1:4310` with no forced login. Explicitly passing `--host 0.0.0.0` automatically enables a CSPRNG pairing token enforced via timing-safe checks on `/api/*`.
- **HTTP & worktree hardening:** `Host` validation, `Origin` CSRF checks, 1 MB JSON body cap, SSE client cap, hardened git flags (`core.hooksPath=/dev/null`, `core.fsmonitor=false`), protected control-file denylist, and secret-file exclusions on checkpoints.
- **`--dangerously-skip-permissions` warning:** When running `agy` in `build`/`auto` mode with skip-permissions enabled, tool calls execute without interactive prompts. Review carefully on untrusted repositories and disable it via Settings (`autoApproveBuildTools`) when stricter confirmation is required.

Read [`SECURITY.md`](SECURITY.md) for the full threat model and vulnerability reporting instructions.

---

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

```bash
./bin/facto up --host 0.0.0.0 --port 4310
```

Facto automatically generates a CSPRNG pairing token on non-loopback binds (or pass `--token <secret>` / `FACTO_AUTH_TOKEN`). See [`SECURITY.md`](SECURITY.md) before exposing the port beyond localhost.

## CLI Commands

| Command | Description |
|---|---|
| `./bin/facto up [--port 4310] [--host 127.0.0.1] [--token <secret>] [--repo <path>]` | Start the local HTTP/SSE daemon and web control plane |
| `./bin/facto doctor [--json]` | Inspect Node runtime, git, and connected coding CLIs |
| `./bin/facto init [repoPath]` | Initialize `.factory/` SQLite WAL database, PATH snapshot, and crash recovery |
| `./bin/facto status [repoPath]` | Print active tasks, leased worktrees/ports, and orphan worktrees |
| `./bin/facto worktrees [repoPath] [--prune]` | Inspect (and optionally prune) orphaned git worktrees |
| `./bin/facto run "<prompt>" [options]` | Run a task in an isolated worktree across the detected CLI bench (`--paths`, `--task-id`, `--repo`) |
| `./bin/facto --version` | Print CLI version |
| `npm run check` | Syntax-check web UI scripts |
| `npm test` | Run the automated verification suite (**25 tests** across schemas, drivers, worktrees, quota relay, auto-resume, SDLC gates, workflow persistence, and the Memory Loop) |

`./bin/factory` is provided as a compatibility alias for `./bin/facto`.

## Supported Platforms & CLI Telemetry

- **Supported in `v0.1.0`:** **macOS** and **Ubuntu/Linux** only.
- **Windows:** Planned on the roadmap (POSIX process-group teardown and shell probes today).

| CLI | Driver | Protocol | Quota / Usage Tracking in `v0.1.0` |
|---|---|---|---|
| **Antigravity (`agy`)** | `agy-native` | `--output-format stream-json` + `--conversation` | **Active probe** (`agy usage --json`) + wire `rate_limit.signal` + local token ledger. |
| **Claude Code (`claude`)** | `claude-native` | `stream-json` + `--permission-prompt-tool stdio` | **Wire-only telemetry** (`rate_limit_event` / 5h & 7d windows during live turns) + local token ledger. |
| **Codex CLI (`codex`)** | `codex-native` | `codex app-server` (JSON-RPC stdio) | **Active probe** (`account/rateLimits/read`) + wire `account/rateLimits/updated` + local token ledger. |
| **OpenCode (`opencode`)** | `acp-native` | ACP (`opencode acp`) | **Wire-only telemetry** (429/rate-limit detection + local token ledger). |
| **Gemini CLI (`gemini`)** | `acp-native` | ACP (`gemini --acp`) | **Wire-only telemetry** (429/rate-limit detection + local token ledger). |
| Legacy TUIs (`pty-fallback`) | *Roadmap* | Optional `node-pty` | Not implemented in `v0.1.0`. |

> Model catalogs are queried live from `agy models` when available; static fallback entries are listed for `claude`, `codex`, `gemini`, and `opencode` when detected on `PATH`.

## Roadmap (Not Yet Built)

The planning docs in [`docs/`](docs/) describe a broader long-term vision. These items are **not** shipped in `v0.1.0`:

- **Electron desktop apps** for **macOS and Windows** (system tray, native repo picker, signed installers, auto-updates)
- **Windows** platform support for CLI detection, worktrees, and process teardown
- Tier-2 **container / microVM sandboxing** and outbound secret-injecting HTTP proxy
- **Vector memory (`sqlite-vec` + RRF)**, bi-temporal cascade sweeps, and idle "Dreaming" consolidation
- **Playwright browser UAT** runner and visual diff screenshot artifacts
- **Post-Deploy Sentinel** (Grafana, Prometheus, Sentry health watchers & auto-incident tasks)
- **Mobile PWA**, push notifications, Voice-to-Taste steering, and E2EE remote WebSocket relay
- **`pty-fallback`** driver (`node-pty`) for legacy interactive TUIs
- **React / Vite** frontend migration (current UI is zero-build vanilla HTML/CSS/JS)
- Optional **cloud account / team sync**

## Architecture

| Package | Responsibility |
|---|---|
| `packages/schemas` | Zero-dep runtime validators, workflow DAG + Tarjan SCC cycle compiler, event/handoff/memory contracts |
| `packages/daemon` | SQLite WAL + FTS5 store, CLI drivers, git worktree manager, port allocator, process supervisor, quota relay, auto-resume scheduler, 0-token pre-gate, merge queue, GitHub/Jira integrations, HTTP/SSE server |
| `packages/web` | Zero-build dark-first developer control plane UI, live agent chats, Usage view, Memory inspector, Settings, and visual Workflow Studio |
| `packages/cli` | Local CLI (`facto up`, `doctor`, `init`, `status`, `worktrees`, `run`) |

Living design specs live in [`docs/`](docs/) and [`DESIGN.md`](DESIGN.md). Release notes are in [`CHANGELOG.md`](CHANGELOG.md).

## Contributing & Community (`v0.1.0`)

**Facto `v0.1.0`** is our first open-source release — built in the open and welcoming contributions from the community.

- If Facto saves you time across coding CLIs, **give the repo a star on GitHub** to help other developers discover it.
- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup, PR guidelines, and high-impact areas where help is most welcome — including **Electron desktop apps (macOS & Windows)**, **Windows CLI/worktree support**, **real MCP injection**, **CLI driver testing**, **UI/E2E tests**, and **docs**.

## License

[MIT](LICENSE) © 2026 Abbas Saifee Makasarwala
