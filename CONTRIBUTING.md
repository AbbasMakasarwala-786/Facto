# Contributing to Facto

Thank you for checking out **Facto**! `v0.1.0` is our first open-source release, and we're actively welcoming issues, ideas, and pull requests from the community.

If Facto is useful to you, consider giving the repo a **star** — it helps other developers discover the project and fuels future releases.

---

## High-Impact Areas Where You Can Help

- **Desktop apps (Electron)** — Build signed, native desktop wrappers for **macOS** and **Windows** with a system tray, repo picker, and auto-updater.
- **Windows platform support** — Cross-platform CLI detection (`where` / `PATH`), process-tree teardown, and git hook/path handling on Windows.
- **CLI driver reliability & real-world testing** — Verify and improve stdio protocol handling for `claude`, `codex`, `agy`, `opencode`, and `gemini`, plus real quota-reset edge cases.
- **Full MCP & Skill runtime injection** — Wire configured stdio/HTTP MCP connectors directly into agent sessions where drivers support them.
- **Sandbox isolation** — Optional container/microVM runner (Docker/devcontainer) for unattended builds.
- **UI polish & automated browser tests** — Accessibility, responsive layouts, Playwright E2E coverage, and breaking up `packages/web/app.js` cleanly.
- **Docs & quickstarts** — Tutorials, workflow presets, troubleshooting guides, and CLI setup recipes.

---

## Local Development Setup

### Prerequisites
- **Node.js `>= 22.18.0`** (uses native TypeScript execution and built-in `node:sqlite`)
- **git**
- **macOS** or **Ubuntu/Linux** (Windows support is open for contribution!)
- At least one coding CLI (`agy`, `claude`, `codex`, `opencode`, or `gemini`) — optional if you're only running tests or working on UI/docs

### Run Locally

```bash
git clone https://github.com/AbbasMakasarwala-786/Facto.git
cd Facto

# Check detected coding CLIs, git, and Node runtime
./bin/facto doctor

# Start the local daemon and control plane on loopback (127.0.0.1:4310)
./bin/facto up --port 4310
```

### Verify Your Changes

```bash
# Syntax check web UI scripts
npm run check

# Run the automated test suite (25 tests)
npm test
```

GitHub Actions runs both `npm run check` and `npm test` on Ubuntu and macOS across Node 22 and 24 (`.github/workflows/ci.yml`).

---

## Architecture Overview

| Package | Responsibility |
|---|---|
| `packages/schemas` | Zero-dependency runtime validators, workflow graph compiler (Tarjan SCC), event/handoff/memory contracts |
| `packages/daemon` | SQLite WAL + FTS5 store, CLI drivers, git worktree manager, port allocator, process supervisor, quota relay, auto-resume scheduler, 0-token pre-gate, merge queue, GitHub/Jira integrations, HTTP/SSE server |
| `packages/web` | Zero-build dark-first developer control plane UI (HTML/CSS/ES modules) and visual Workflow Studio |
| `packages/cli` | Local CLI (`facto up`, `doctor`, `init`, `status`, `worktrees`, `run`) |

See [`DESIGN.md`](DESIGN.md) for visual craft rules (OKLCH monochrome, flat hairline surfaces, no nested card soup).

---

## Pull Request Guidelines

1. **Keep it focused & zero-dep** — Facto intentionally avoids external npm dependencies unless there is a compelling reason discussed in an issue first.
2. **Test honestly** — Include targeted unit/integration tests for new behavior and run `npm run check && npm test` before opening a PR.
3. **Never commit secrets or local DB state** — Do not commit `.factory/`, `.env`, tokens, or plaintext credentials. See [`SECURITY.md`](SECURITY.md) for our threat model.
4. **Match repo style** — Keep commits clear and concise (e.g. `feat(...)`, `fix(...)`, `docs(...)`).
5. **Respect honesty in docs** — Only mark features as shipped once they are wired end-to-end; mark planned ideas under Roadmap.

---

## Reporting Bugs & Security Issues

- **Bugs & feature requests:** Open a GitHub Issue with your OS, Node version (`node -v`), CLI output (`./bin/facto doctor`), and reproduction steps.
- **Security vulnerabilities:** Please do **not** file a public issue — follow the private reporting steps in [`SECURITY.md`](SECURITY.md).

## License

By contributing to Facto, you agree that your contributions will be licensed under the [MIT License](LICENSE).
