import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FactoryStore } from '../db/store.ts';
import { HARDENED_GIT_FLAGS } from '../worktree/manager.ts';

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 15_000;
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_BAD_RE = /\s|\.\.|[\x00-\x1f~^:?*[\\]/;

const SECRET_FIELD_KEYS = new Set([
  'token',
  'apikey',
  'api_key',
  'secret',
  'password',
  'passwd',
  'pat',
  'accesstoken',
  'access_token',
  'bearer',
  'authtoken',
  'auth_token',
  'credentials',
]);

export class IntegrationError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'IntegrationError';
    this.statusCode = statusCode;
  }
}

export function assertNoSecretFields(body: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(body)) {
    const lower = key.toLowerCase();
    if (SECRET_FIELD_KEYS.has(lower)) {
      throw new IntegrationError(
        400,
        `Refused to store plaintext secret field "${key}" in ${label} settings. Set tokenEnvVar to an environment variable name instead (e.g. "GITHUB_TOKEN" or "JIRA_API_TOKEN").`,
      );
    }
  }
}

export interface StoredGithubConfig {
  tokenEnvVar: string;
  defaultRepo: string;
  baseBranch: string;
  autoPushOnMerge: boolean;
  lastError: string | null;
}

export interface GithubStatus {
  configured: boolean;
  authMode: 'gh_cli' | 'env_token' | 'none';
  tokenEnvVar: string;
  hasToken: boolean;
  defaultRepo: string;
  baseBranch: string;
  autoPushOnMerge: boolean;
  lastError: string | null;
}

export interface GithubIssueItem {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: string[];
}

export interface GithubPrItem {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
}

interface GlobalSettingsWithIntegrations {
  integrations?: {
    github?: Partial<StoredGithubConfig>;
    jira?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

const DEFAULT_GITHUB_CONFIG: StoredGithubConfig = {
  tokenEnvVar: 'GITHUB_TOKEN',
  defaultRepo: '',
  baseBranch: 'main',
  autoPushOnMerge: false,
  lastError: null,
};

let ghAuthCache: { checkedAt: number; authed: boolean } | null = null;
const GH_CACHE_TTL_MS = 30_000;

export function getGithubConfig(store: FactoryStore): StoredGithubConfig {
  const settings = store.getGlobalSettings<GlobalSettingsWithIntegrations>() ?? {};
  const raw = settings.integrations?.github ?? {};
  return {
    tokenEnvVar:
      typeof raw.tokenEnvVar === 'string' && ENV_VAR_RE.test(raw.tokenEnvVar)
        ? raw.tokenEnvVar
        : DEFAULT_GITHUB_CONFIG.tokenEnvVar,
    defaultRepo: typeof raw.defaultRepo === 'string' ? raw.defaultRepo : DEFAULT_GITHUB_CONFIG.defaultRepo,
    baseBranch: typeof raw.baseBranch === 'string' && raw.baseBranch.trim() ? raw.baseBranch.trim() : DEFAULT_GITHUB_CONFIG.baseBranch,
    autoPushOnMerge: Boolean(raw.autoPushOnMerge),
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
  };
}

function saveGithubConfig(store: FactoryStore, next: StoredGithubConfig): void {
  const settings = store.getGlobalSettings<GlobalSettingsWithIntegrations>() ?? {};
  const integrations = settings.integrations ?? {};
  store.saveGlobalSettings({
    ...settings,
    integrations: {
      ...integrations,
      github: {
        tokenEnvVar: next.tokenEnvVar,
        defaultRepo: next.defaultRepo,
        baseBranch: next.baseBranch,
        autoPushOnMerge: next.autoPushOnMerge,
        lastError: next.lastError,
      },
    },
  });
}

function setGithubLastError(store: FactoryStore, msg: string | null): void {
  try {
    const cur = getGithubConfig(store);
    if (cur.lastError === msg) return;
    saveGithubConfig(store, { ...cur, lastError: msg });
  } catch {
    // ignore if store closed
  }
}

export async function isGhCliAuthenticated(force = false): Promise<boolean> {
  if (!force && ghAuthCache && Date.now() - ghAuthCache.checkedAt < GH_CACHE_TTL_MS) {
    return ghAuthCache.authed;
  }
  try {
    await execFileAsync('gh', ['auth', 'status'], {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    });
    ghAuthCache = { checkedAt: Date.now(), authed: true };
    return true;
  } catch {
    ghAuthCache = { checkedAt: Date.now(), authed: false };
    return false;
  }
}

export async function getGithubStatus(store: FactoryStore, repoRoot?: string): Promise<GithubStatus> {
  const cfg = getGithubConfig(store);
  const envVal = process.env[cfg.tokenEnvVar];
  const hasToken = Boolean(envVal && envVal.trim().length > 0);
  const ghAuthed = await isGhCliAuthenticated();
  const authMode: GithubStatus['authMode'] = ghAuthed ? 'gh_cli' : hasToken ? 'env_token' : 'none';
  let defaultRepo = cfg.defaultRepo;
  if (!defaultRepo && repoRoot) {
    defaultRepo = (await inferGitHubRepoFromGit(repoRoot)) ?? '';
  }
  return {
    configured: authMode !== 'none',
    authMode,
    tokenEnvVar: cfg.tokenEnvVar,
    hasToken,
    defaultRepo,
    baseBranch: cfg.baseBranch,
    autoPushOnMerge: cfg.autoPushOnMerge,
    lastError: cfg.lastError,
  };
}

export async function updateGithubConfig(
  store: FactoryStore,
  body: Record<string, unknown>,
  repoRoot?: string,
): Promise<GithubStatus> {
  assertNoSecretFields(body, 'GitHub');
  const cur = getGithubConfig(store);
  const next: StoredGithubConfig = { ...cur, lastError: null };

  if (body.tokenEnvVar !== undefined) {
    if (typeof body.tokenEnvVar !== 'string' || !ENV_VAR_RE.test(body.tokenEnvVar.trim())) {
      throw new IntegrationError(
        400,
        'tokenEnvVar must be a valid environment variable name (matching /^[A-Z_][A-Z0-9_]*$/i).',
      );
    }
    next.tokenEnvVar = body.tokenEnvVar.trim();
  }

  if (body.defaultRepo !== undefined) {
    if (typeof body.defaultRepo !== 'string') {
      throw new IntegrationError(400, 'defaultRepo must be a string.');
    }
    const repo = body.defaultRepo.trim();
    if (repo && !REPO_RE.test(repo)) {
      throw new IntegrationError(400, 'defaultRepo must be in "owner/repo" format.');
    }
    next.defaultRepo = repo;
  }

  if (body.baseBranch !== undefined) {
    if (typeof body.baseBranch !== 'string') {
      throw new IntegrationError(400, 'baseBranch must be a string.');
    }
    const branch = body.baseBranch.trim();
    if (branch && BRANCH_BAD_RE.test(branch)) {
      throw new IntegrationError(400, 'baseBranch contains invalid characters.');
    }
    next.baseBranch = branch || 'main';
  }

  if (body.autoPushOnMerge !== undefined) {
    if (typeof body.autoPushOnMerge !== 'boolean') {
      throw new IntegrationError(400, 'autoPushOnMerge must be a boolean.');
    }
    next.autoPushOnMerge = body.autoPushOnMerge;
  }

  saveGithubConfig(store, next);
  return getGithubStatus(store, repoRoot);
}

export function parseGitHubRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  // https://github.com/owner/repo(.git)
  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@]+@)?github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  if (httpsMatch?.[1]) return httpsMatch[1];
  // git@github.com:owner/repo(.git)
  const scpMatch = trimmed.match(/^git@github\.com:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  if (scpMatch?.[1]) return scpMatch[1];
  // ssh://git@github.com/owner/repo(.git)
  const sshMatch = trimmed.match(/^ssh:\/\/git@github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  if (sshMatch?.[1]) return sshMatch[1];
  return null;
}

export async function inferGitHubRepoFromGit(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...HARDENED_GIT_FLAGS, 'remote', 'get-url', 'origin'],
      {
        cwd: repoPath,
        timeout: 5_000,
        maxBuffer: 64 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
    return parseGitHubRemoteUrl(stdout);
  } catch {
    return null;
  }
}

export async function resolveGithubRepo(
  store: FactoryStore,
  explicitRepo: string | undefined,
  repoRoot: string,
): Promise<string> {
  const candidate = explicitRepo?.trim() || getGithubConfig(store).defaultRepo || (await inferGitHubRepoFromGit(repoRoot)) || '';
  if (!candidate) {
    throw new IntegrationError(
      400,
      'No GitHub repository configured. Pass ?repo=owner/repo, set defaultRepo in GitHub integration settings, or add a GitHub "origin" remote.',
    );
  }
  if (!REPO_RE.test(candidate)) {
    throw new IntegrationError(400, `Invalid GitHub repository "${candidate}". Expected "owner/repo".`);
  }
  return candidate;
}

function getEnvToken(cfg: StoredGithubConfig): string | null {
  const val = process.env[cfg.tokenEnvVar];
  return val && val.trim().length > 0 ? val.trim() : null;
}

function githubRestHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'facto-daemon',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

function notConnectedError(tokenEnvVar: string): IntegrationError {
  return new IntegrationError(
    400,
    `GitHub is not connected. Either authenticate the GitHub CLI (\`gh auth login\`) or set the ${tokenEnvVar} environment variable before starting Facto.`,
  );
}

function normalizeState(raw: string | undefined): 'open' | 'closed' | 'all' {
  const v = (raw ?? 'open').trim().toLowerCase();
  if (v === 'open' || v === 'closed' || v === 'all') return v;
  throw new IntegrationError(400, `Invalid state "${raw}". Expected "open", "closed", or "all".`);
}

function mapLabels(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((l) => {
      if (typeof l === 'string') return l;
      if (l && typeof l === 'object' && 'name' in l) return String((l as { name: unknown }).name);
      return '';
    })
    .filter(Boolean);
}

export async function listGithubIssues(
  store: FactoryStore,
  opts: { repo?: string; state?: string; repoRoot: string },
): Promise<{ items: GithubIssueItem[]; source: 'gh_cli' | 'rest' }> {
  const cfg = getGithubConfig(store);
  const repo = await resolveGithubRepo(store, opts.repo, opts.repoRoot);
  const state = normalizeState(opts.state);

  if (await isGhCliAuthenticated()) {
    try {
      const { stdout } = await execFileAsync(
        'gh',
        [
          'issue',
          'list',
          '--repo',
          repo,
          '--state',
          state,
          '--limit',
          '50',
          '--json',
          'number,title,body,url,state,labels',
        ],
        {
          timeout: EXEC_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        },
      );
      const parsed = JSON.parse(stdout || '[]') as Array<Record<string, unknown>>;
      const items: GithubIssueItem[] = parsed.map((it) => ({
        number: Number(it.number),
        title: String(it.title ?? ''),
        body: String(it.body ?? ''),
        url: String(it.url ?? ''),
        state: String(it.state ?? '').toLowerCase(),
        labels: mapLabels(it.labels),
      }));
      setGithubLastError(store, null);
      return { items, source: 'gh_cli' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!getEnvToken(cfg)) {
        setGithubLastError(store, msg);
        throw new IntegrationError(502, `GitHub CLI error: ${msg}`);
      }
      // Fall back to REST API if token env var is available
    }
  }

  const token = getEnvToken(cfg);
  if (!token) throw notConnectedError(cfg.tokenEnvVar);

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/issues?state=${encodeURIComponent(state)}&per_page=50`,
      {
        headers: githubRestHeaders(token),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new IntegrationError(502, `GitHub API returned ${res.status}: ${text.slice(0, 300)}`);
    }
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    const items: GithubIssueItem[] = raw
      .filter((it) => !('pull_request' in it))
      .map((it) => ({
        number: Number(it.number),
        title: String(it.title ?? ''),
        body: String(it.body ?? ''),
        url: String(it.html_url ?? it.url ?? ''),
        state: String(it.state ?? '').toLowerCase(),
        labels: mapLabels(it.labels),
      }));
    setGithubLastError(store, null);
    return { items, source: 'rest' };
  } catch (err) {
    if (err instanceof IntegrationError) {
      setGithubLastError(store, err.message);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setGithubLastError(store, msg);
    throw new IntegrationError(502, `Failed to reach GitHub API: ${msg}`);
  }
}

export async function getGithubIssue(
  store: FactoryStore,
  opts: { repo?: string; issueNumber: number; repoRoot: string },
): Promise<GithubIssueItem> {
  if (!Number.isInteger(opts.issueNumber) || opts.issueNumber <= 0) {
    throw new IntegrationError(400, 'issueNumber must be a positive integer.');
  }
  const cfg = getGithubConfig(store);
  const repo = await resolveGithubRepo(store, opts.repo, opts.repoRoot);

  if (await isGhCliAuthenticated()) {
    try {
      const { stdout } = await execFileAsync(
        'gh',
        [
          'issue',
          'view',
          String(opts.issueNumber),
          '--repo',
          repo,
          '--json',
          'number,title,body,url,state,labels',
        ],
        {
          timeout: EXEC_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        },
      );
      const it = JSON.parse(stdout) as Record<string, unknown>;
      setGithubLastError(store, null);
      return {
        number: Number(it.number),
        title: String(it.title ?? ''),
        body: String(it.body ?? ''),
        url: String(it.url ?? ''),
        state: String(it.state ?? '').toLowerCase(),
        labels: mapLabels(it.labels),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!getEnvToken(cfg)) {
        setGithubLastError(store, msg);
        throw new IntegrationError(502, `GitHub CLI error: ${msg}`);
      }
    }
  }

  const token = getEnvToken(cfg);
  if (!token) throw notConnectedError(cfg.tokenEnvVar);

  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${opts.issueNumber}`, {
    headers: githubRestHeaders(token),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404) {
    throw new IntegrationError(404, `GitHub issue #${opts.issueNumber} not found in ${repo}.`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const msg = `GitHub API returned ${res.status}: ${text.slice(0, 300)}`;
    setGithubLastError(store, msg);
    throw new IntegrationError(502, msg);
  }
  const it = (await res.json()) as Record<string, unknown>;
  setGithubLastError(store, null);
  return {
    number: Number(it.number),
    title: String(it.title ?? ''),
    body: String(it.body ?? ''),
    url: String(it.html_url ?? it.url ?? ''),
    state: String(it.state ?? '').toLowerCase(),
    labels: mapLabels(it.labels),
  };
}

export async function listGithubPrs(
  store: FactoryStore,
  opts: { repo?: string; state?: string; repoRoot: string },
): Promise<{ items: GithubPrItem[] }> {
  const cfg = getGithubConfig(store);
  const repo = await resolveGithubRepo(store, opts.repo, opts.repoRoot);
  const state = normalizeState(opts.state);

  if (await isGhCliAuthenticated()) {
    try {
      const { stdout } = await execFileAsync(
        'gh',
        [
          'pr',
          'list',
          '--repo',
          repo,
          '--state',
          state,
          '--limit',
          '50',
          '--json',
          'number,title,url,state,headRefName,baseRefName,isDraft',
        ],
        {
          timeout: EXEC_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        },
      );
      const parsed = JSON.parse(stdout || '[]') as Array<Record<string, unknown>>;
      const items: GithubPrItem[] = parsed.map((it) => ({
        number: Number(it.number),
        title: String(it.title ?? ''),
        url: String(it.url ?? ''),
        state: String(it.state ?? '').toLowerCase(),
        headRefName: String(it.headRefName ?? ''),
        baseRefName: String(it.baseRefName ?? ''),
        isDraft: Boolean(it.isDraft),
      }));
      setGithubLastError(store, null);
      return { items };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!getEnvToken(cfg)) {
        setGithubLastError(store, msg);
        throw new IntegrationError(502, `GitHub CLI error: ${msg}`);
      }
    }
  }

  const token = getEnvToken(cfg);
  if (!token) throw notConnectedError(cfg.tokenEnvVar);

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=50`,
      {
        headers: githubRestHeaders(token),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new IntegrationError(502, `GitHub API returned ${res.status}: ${text.slice(0, 300)}`);
    }
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    const items: GithubPrItem[] = raw.map((it) => {
      const head = (it.head ?? {}) as Record<string, unknown>;
      const base = (it.base ?? {}) as Record<string, unknown>;
      return {
        number: Number(it.number),
        title: String(it.title ?? ''),
        url: String(it.html_url ?? it.url ?? ''),
        state: String(it.state ?? '').toLowerCase(),
        headRefName: String(head.ref ?? ''),
        baseRefName: String(base.ref ?? ''),
        isDraft: Boolean(it.draft),
      };
    });
    setGithubLastError(store, null);
    return { items };
  } catch (err) {
    if (err instanceof IntegrationError) {
      setGithubLastError(store, err.message);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setGithubLastError(store, msg);
    throw new IntegrationError(502, `Failed to reach GitHub API: ${msg}`);
  }
}

export async function pushBranchAndCreatePr(
  store: FactoryStore,
  opts: {
    repoPath: string;
    branch: string;
    title: string;
    body: string;
    baseBranch?: string;
    draft?: boolean;
    repo?: string;
  },
): Promise<{ ok: true; prUrl: string; prNumber: number | null; branch: string }> {
  const cfg = getGithubConfig(store);
  const branch = opts.branch.trim();
  if (!branch || BRANCH_BAD_RE.test(branch)) {
    throw new IntegrationError(400, `Invalid branch name "${opts.branch}".`);
  }
  const baseBranch = (opts.baseBranch?.trim() || cfg.baseBranch || 'main');
  if (BRANCH_BAD_RE.test(baseBranch)) {
    throw new IntegrationError(400, `Invalid base branch "${baseBranch}".`);
  }
  const title = opts.title.trim();
  if (!title) {
    throw new IntegrationError(400, 'Pull request title is required.');
  }
  const repo = await resolveGithubRepo(store, opts.repo, opts.repoPath);

  // Push branch safely without shell invocation
  try {
    await execFileAsync(
      'git',
      [...HARDENED_GIT_FLAGS, 'push', '-u', 'origin', branch],
      {
        cwd: opts.repoPath,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setGithubLastError(store, `git push failed: ${msg}`);
    throw new IntegrationError(502, `Failed to push branch "${branch}" to origin: ${msg}`);
  }

  if (await isGhCliAuthenticated()) {
    try {
      const ghArgs = [
        'pr',
        'create',
        '--repo',
        repo,
        '--head',
        branch,
        '--base',
        baseBranch,
        '--title',
        title,
        '--body',
        opts.body,
      ];
      if (opts.draft) ghArgs.push('--draft');
      const { stdout } = await execFileAsync('gh', ghArgs, {
        cwd: opts.repoPath,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      });
      const prUrl = stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
      const numMatch = prUrl.match(/\/pull\/(\d+)/);
      setGithubLastError(store, null);
      return {
        ok: true,
        prUrl,
        prNumber: numMatch ? Number(numMatch[1]) : null,
        branch,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!getEnvToken(cfg)) {
        setGithubLastError(store, msg);
        throw new IntegrationError(502, `GitHub CLI PR creation failed: ${msg}`);
      }
    }
  }

  const token = getEnvToken(cfg);
  if (!token) throw notConnectedError(cfg.tokenEnvVar);

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
      method: 'POST',
      headers: githubRestHeaders(token),
      body: JSON.stringify({
        title,
        body: opts.body,
        head: branch,
        base: baseBranch,
        draft: Boolean(opts.draft),
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new IntegrationError(502, `GitHub API PR creation returned ${res.status}: ${text.slice(0, 300)}`);
    }
    const created = (await res.json()) as Record<string, unknown>;
    setGithubLastError(store, null);
    return {
      ok: true,
      prUrl: String(created.html_url ?? ''),
      prNumber: typeof created.number === 'number' ? created.number : null,
      branch,
    };
  } catch (err) {
    if (err instanceof IntegrationError) {
      setGithubLastError(store, err.message);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setGithubLastError(store, msg);
    throw new IntegrationError(502, `Failed to create PR via GitHub API: ${msg}`);
  }
}
