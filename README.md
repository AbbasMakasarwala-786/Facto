<p align="center">
  <img src="assets/facto-banner.jpg" alt="Facto — Local-First Multi-Agent Software Factory" width="600" />
</p>

<h3 align="center">Local-first multi-agent software factory for coding CLIs.</h3>

<p align="center">
  Turn product intent into verified, serialized merges onto <code>main</code> across Claude Code, Codex, Antigravity (<code>agy</code>), OpenCode, and Gemini CLI — with zero external dependencies and zero YAML.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34D399.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-0B0D10.svg?logo=node.js&logoColor=34D399" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/dependencies-0-34D399.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/storage-SQLite%20WAL%20%2B%20FTS5-181C22.svg" alt="SQLite WAL + FTS5" />
</p>

---

## Why Facto

Running coding agents manually breaks down as soon as you coordinate multiple stages, models, and rate limits. **Facto** gives you a single local control plane:

- **Product Manager Studio** — Define *what* and *why* in an interactive PM thread backed by persistent Product Memory (SQLite FTS5), then delegate directly into structured tasks.
- **Visual Workflow Studio** — Drag, connect, and customize your factory stages (`Plan → Build → Pre-Gate → Parallel Review → Merge`) on an interactive DAG canvas — zero hand-written YAML.
- **Isolated Worktree Execution** — Every task runs in its own git worktree with per-stage CLI/model routing, live streaming agent transcripts, and unified git diffs.
- **0-Token Pre-Gate & Serialized Merge Queue** — Deterministic build/lint/test commands run before reviewer tokens are spent, and verified branches rebase and land cleanly onto `main`.
- **Live Quota Monitor & Auto-Resume** — Tracks connected CLI usage across Claude Code, Codex, and `agy`, checkpoints worktrees on exhaustion, and automatically resumes after credit refresh.

## Pipeline Flow

```text
PM Studio (Intent + Product Memory)
        │
        ▼
  ┌───────────┐    ┌──────────────────┐    ┌────────────────┐    ┌─────────────────┐
  │   Plan    │───▶│  Build (Worktree)│───▶│ 0-Token Pre-Gate│──▶│ Parallel Review │───▶ Serialized Merge ──▶ main
  └───────────┘    └──────────────────┘    └────────────────┘    └─────────────────┘
                             │                                            ▲
                             └──── Quota Exhausted? Checkpoint + Auto-Resume ──┘
```

## Quick Start

Requires **Node.js >= 22.18** (native TypeScript execution + built-in `node:sqlite`) and at least one installed coding CLI (`claude`, `codex`, `agy`, `opencode`, or `gemini`).

```bash
git clone https://github.com/AbbasMakasarwala-786/Facto.git
cd Facto

# Check detected coding CLIs and local environment
./bin/facto doctor

# Start the local daemon and developer control plane UI
./bin/facto up --port 4310
```

Open `http://127.0.0.1:4310` in your browser.

## CLI Commands

| Command | Description |
|---|---|
| `./bin/facto up [--port 4310] [--host 0.0.0.0]` | Start the local HTTP/SSE daemon and web control plane |
| `./bin/facto doctor` | Inspect Node runtime, git, and connected coding CLIs |
| `./bin/facto init [repoPath]` | Initialize `.factory/` SQLite WAL database and recovery state |
| `./bin/facto status [repoPath]` | Print active projects, tasks, and worktree health |
| `npm test` | Run the full 17-test automated verification suite |

## Architecture

| Package | Responsibility |
|---|---|
| `packages/schemas` | Zero-dep runtime validators, workflow DAG + Tarjan cycle compiler, event/memory contracts |
| `packages/daemon` | SQLite WAL + FTS5 store, CLI drivers, worktree manager, quota relay, auto-resume scheduler, HTTP/SSE server |
| `packages/web` | Dark-first developer control plane UI, per-agent live chats, Usage telemetry, and visual Workflow Studio |
| `packages/cli` | Local CLI (`facto up`, `doctor`, `init`, `status`) |

Deep-dive specs live in [`docs/`](docs/) and [`DESIGN.md`](DESIGN.md).

## License

[MIT](LICENSE) © 2026 Abbas Saifee Makasarwala
