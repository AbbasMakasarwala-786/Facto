# Security Policy

Facto is a **local-first** multi-agent software factory designed to run on **macOS and Ubuntu/Linux** with **no forced login or cloud account**. Because Facto orchestrates coding CLIs that can read files, execute shell commands, and modify git worktrees, please read this threat model before running unattended tasks or exposing the daemon beyond localhost.

## Supported Versions

| Version | Supported | Target OS |
|---|---|---|
| `0.1.x` | Yes | macOS, Ubuntu/Linux |
| Windows | Not yet supported (roadmap) | — |

## Threat Model & Current Scope

Facto `v0.1.0` uses **Tier-1 local isolation** (git worktrees, path/control-file policy guards, hardened git flags, sanitized child environments, and OS process-group teardown). It is intended for trusted local developer machines and controlled remote VMs.

**Out of scope / not yet shipped in `v0.1.0`:**
- Container or microVM **Tier-2 sandboxing** (`tmpfs` overlay + outbound secret-injecting proxy) is on the roadmap.
- Running untrusted third-party repositories or prompt-injection-prone inputs fully unattended without OS-level containerization is **not** guaranteed safe under Tier-1 isolation alone.

## Built-In Security Controls

### 1. Network Binding & Pairing Token
- **Loopback default:** `./bin/facto up` binds to **`127.0.0.1:4310`** by default so the daemon and control plane UI are reachable only from the local machine.
- **LAN / remote binding (`--host 0.0.0.0`):** Explicitly binding to a non-loopback address such as `0.0.0.0` **automatically enables a CSPRNG pairing token** (or pass `--token <secret>` / `FACTO_AUTH_TOKEN`). All `/api/*` endpoints enforce timing-safe token validation when active (`/health` remains a minimal public liveness probe). Never expose port `4310` directly to the public internet without a trusted VPN/tunnel (e.g., Tailscale/WireGuard) and TLS.

### 2. HTTP Request Hardening
- **`Host` and `Origin` CSRF checks:** The daemon validates `Host` headers (restricting loopback bindings to `127.0.0.1`, `localhost`, `::1`, or the bound host) and blocks cross-origin state-changing `/api/*` requests (`POST`, `PUT`, `PATCH`, `DELETE`) whose `Origin` does not match.
- **Request body size cap:** Incoming JSON request bodies are capped at **1 MB** (`MAX_BODY_BYTES = 1_048_576`) to prevent accidental or malicious memory exhaustion.
- **SSE client cap:** `/api/stream` enforces a maximum concurrent client limit to prevent connection exhaustion.

### 3. Secrets Handling (Env-Var Only)
- **Zero-inheritance child environment:** `ProcessSupervisor` (`packages/daemon/src/process/supervisor.ts`) constructs child CLI environments from an explicit safe allowlist (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, proxy vars, etc.) plus *only* the API key environment variable belonging to that specific driver (`GEMINI_API_KEY`/`GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). Unrelated host secrets (such as AWS keys) are stripped.
- **GitHub & Jira credentials:** GitHub uses your local `gh` CLI authentication or `tokenEnvVar` (default: `GITHUB_TOKEN`). Jira uses REST config (`baseUrl`, `email`, `projectKey`, `jql`) plus `tokenEnvVar` (default: `JIRA_API_TOKEN`). Integration settings explicitly **refuse plaintext secret fields** — credentials are never stored in `.factory/factory.db` or committed to git.
- **MCP connector secrets:** The SQLite MCP connector registry stores only environment variable *names* (`envKeys`), not raw secret values.
- **Checkpoint secret exclusion:** Worktree checkpointing skips secret file patterns (`.env`, `.env.*`, `.pem`, `.key`, `id_rsa`, `id_ed25519`), while allowing `.env.example` / `.env.template`.

### 4. Git, Worktree & Agent Policy Guards
- **Hardened git flags:** All daemon git invocations pass `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.pager=cat` to prevent poisoned repository hooks or `fsmonitor` scripts from executing arbitrary commands on the host.
- **Protected control-file denylist:** Policy evaluation (`packages/daemon/src/drivers/policy.ts`) blocks agent writes to:
  - `.git/**`
  - `.mcp.json`
  - `.claude/settings*.json`
  - `.vscode/tasks.json`
  - `.github/workflows/**`
  - `.factory/workflows/**`
- **Path traversal & command checks:** Paths escaping the task worktree (`../` or absolute paths outside the worktree) and obvious destructive shell patterns targeting `.git/hooks`, `.git/config`, `.mcp.json`, or `rm -rf ~` / `rm -rf /` are denied.
- **Permission SLA timeout:** Interactive permission handshakes time out (default 30s) and fail closed (`deny`) so agents cannot deadlock.
- **Process-group isolation:** Spawned agent processes run in isolated OS process groups (`-pgid` teardown) with boot-time orphan reconciliation to prevent runaway grandchild processes.

## `--dangerously-skip-permissions` Risk Notice

When invoking Antigravity (`agy`), passing `--dangerously-skip-permissions` disables interactive tool approval prompts inside the task worktree.

- **What this means:** The agent can execute file edits and shell commands without pausing for per-command human confirmation. While Facto still applies its own worktree isolation, hardened git flags, and sanitized environment, an agent running with skip-permissions enabled has broader autonomy inside your local user account than a prompted session.
- **When to turn it off:** Always disable skip-permissions when working in untrusted repositories, handling untrusted issues/PRs/external text (prompt injection risk), or operating near sensitive local files.
- **How to disable it:**
  1. Open **Settings** in the Facto control plane UI and turn off the `--dangerously-skip-permissions` toggle.
  2. For read-only exploration, planning, or reviews, select `plan` mode on the stage/composer so `skipPermissions` is not applied.
  3. On `claude`, `codex`, and ACP drivers (`opencode`, `gemini`), Facto routes permission requests through its deterministic policy evaluator (`packages/daemon/src/drivers/policy.ts`).

## Reporting a Vulnerability

If you discover a security issue in Facto, please **do not** open a public GitHub issue with exploit details.

1. Use GitHub's **private vulnerability reporting** (Security → Advisories → *Report a vulnerability*) on [`AbbasMakasarwala-786/Facto`](https://github.com/AbbasMakasarwala-786/Facto/security/advisories).
2. Include:
   - Affected version / commit hash and OS (`macOS` or `Ubuntu/Linux`)
   - Clear reproduction steps or minimal proof of concept
   - Impact assessment (e.g., CSRF bypass, secret leak, path traversal, hook execution, pairing token bypass)
3. We will acknowledge receipt, work on a fix privately, and coordinate disclosure once a patch is available.
