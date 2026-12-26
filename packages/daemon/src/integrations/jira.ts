import type { FactoryStore } from '../db/store.ts';
import { IntegrationError, assertNoSecretFields } from './github.ts';

const FETCH_TIMEOUT_MS = 15_000;
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/i;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/i;

export interface StoredJiraConfig {
  baseUrl: string;
  email: string;
  projectKey: string;
  jql: string;
  tokenEnvVar: string;
  lastError: string | null;
}

export interface JiraStatus {
  configured: boolean;
  baseUrl: string;
  email: string;
  projectKey: string;
  jql: string;
  tokenEnvVar: string;
  hasToken: boolean;
  lastError: string | null;
}

export interface JiraIssueItem {
  key: string;
  summary: string;
  description: string;
  status: string;
  url: string;
  priority: string;
  issueType: string;
}

interface GlobalSettingsWithIntegrations {
  integrations?: {
    github?: Record<string, unknown>;
    jira?: Partial<StoredJiraConfig>;
  };
  [key: string]: unknown;
}

const DEFAULT_JIRA_CONFIG: StoredJiraConfig = {
  baseUrl: '',
  email: '',
  projectKey: '',
  jql: '',
  tokenEnvVar: 'JIRA_API_TOKEN',
  lastError: null,
};

export function getJiraConfig(store: FactoryStore): StoredJiraConfig {
  const settings = store.getGlobalSettings<GlobalSettingsWithIntegrations>() ?? {};
  const raw = settings.integrations?.jira ?? {};
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : DEFAULT_JIRA_CONFIG.baseUrl,
    email: typeof raw.email === 'string' ? raw.email : DEFAULT_JIRA_CONFIG.email,
    projectKey: typeof raw.projectKey === 'string' ? raw.projectKey : DEFAULT_JIRA_CONFIG.projectKey,
    jql: typeof raw.jql === 'string' ? raw.jql : DEFAULT_JIRA_CONFIG.jql,
    tokenEnvVar:
      typeof raw.tokenEnvVar === 'string' && ENV_VAR_RE.test(raw.tokenEnvVar)
        ? raw.tokenEnvVar
        : DEFAULT_JIRA_CONFIG.tokenEnvVar,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
  };
}

function saveJiraConfig(store: FactoryStore, next: StoredJiraConfig): void {
  const settings = store.getGlobalSettings<GlobalSettingsWithIntegrations>() ?? {};
  const integrations = settings.integrations ?? {};
  store.saveGlobalSettings({
    ...settings,
    integrations: {
      ...integrations,
      jira: {
        baseUrl: next.baseUrl,
        email: next.email,
        projectKey: next.projectKey,
        jql: next.jql,
        tokenEnvVar: next.tokenEnvVar,
        lastError: next.lastError,
      },
    },
  });
}

function setJiraLastError(store: FactoryStore, msg: string | null): void {
  try {
    const cur = getJiraConfig(store);
    if (cur.lastError === msg) return;
    saveJiraConfig(store, { ...cur, lastError: msg });
  } catch {
    // ignore if store closed
  }
}

function getJiraToken(cfg: StoredJiraConfig): string | null {
  const val = process.env[cfg.tokenEnvVar];
  return val && val.trim().length > 0 ? val.trim() : null;
}

export function getJiraStatus(store: FactoryStore): JiraStatus {
  const cfg = getJiraConfig(store);
  const hasToken = getJiraToken(cfg) !== null;
  return {
    configured: Boolean(cfg.baseUrl && hasToken),
    baseUrl: cfg.baseUrl,
    email: cfg.email,
    projectKey: cfg.projectKey,
    jql: cfg.jql,
    tokenEnvVar: cfg.tokenEnvVar,
    hasToken,
    lastError: cfg.lastError,
  };
}

export function updateJiraConfig(store: FactoryStore, body: Record<string, unknown>): JiraStatus {
  assertNoSecretFields(body, 'Jira');
  const cur = getJiraConfig(store);
  const next: StoredJiraConfig = { ...cur, lastError: null };

  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== 'string') {
      throw new IntegrationError(400, 'baseUrl must be a string.');
    }
    const rawUrl = body.baseUrl.trim();
    if (rawUrl) {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new IntegrationError(400, 'baseUrl must be a valid http:// or https:// URL.');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new IntegrationError(400, 'baseUrl must use http: or https: protocol.');
      }
      next.baseUrl = rawUrl.replace(/\/+$/, '');
    } else {
      next.baseUrl = '';
    }
  }

  if (body.email !== undefined) {
    if (typeof body.email !== 'string') {
      throw new IntegrationError(400, 'email must be a string.');
    }
    next.email = body.email.trim();
  }

  if (body.projectKey !== undefined) {
    if (typeof body.projectKey !== 'string') {
      throw new IntegrationError(400, 'projectKey must be a string.');
    }
    next.projectKey = body.projectKey.trim().toUpperCase();
  }

  if (body.jql !== undefined) {
    if (typeof body.jql !== 'string') {
      throw new IntegrationError(400, 'jql must be a string.');
    }
    next.jql = body.jql.trim();
  }

  if (body.tokenEnvVar !== undefined) {
    if (typeof body.tokenEnvVar !== 'string' || !ENV_VAR_RE.test(body.tokenEnvVar.trim())) {
      throw new IntegrationError(
        400,
        'tokenEnvVar must be a valid environment variable name (matching /^[A-Z_][A-Z0-9_]*$/i).',
      );
    }
    next.tokenEnvVar = body.tokenEnvVar.trim();
  }

  saveJiraConfig(store, next);
  return getJiraStatus(store);
}

function buildJiraAuthHeaders(cfg: StoredJiraConfig, token: string): Record<string, string> {
  const auth = cfg.email
    ? `Basic ${Buffer.from(`${cfg.email}:${token}`, 'utf8').toString('base64')}`
    : `Bearer ${token}`;
  return {
    Authorization: auth,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

function requireJiraConnection(store: FactoryStore): { cfg: StoredJiraConfig; token: string } {
  const cfg = getJiraConfig(store);
  if (!cfg.baseUrl) {
    throw new IntegrationError(
      400,
      'Jira baseUrl is not configured. Save your Jira URL in Settings -> Integrations.',
    );
  }
  const token = getJiraToken(cfg);
  if (!token) {
    throw new IntegrationError(
      400,
      `Jira token environment variable "${cfg.tokenEnvVar}" is not set. Export ${cfg.tokenEnvVar} before starting Facto.`,
    );
  }
  return { cfg, token };
}

function extractAdfText(node: unknown): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractAdfText).filter(Boolean).join('');
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    const type = typeof obj.type === 'string' ? obj.type : '';
    const inner = extractAdfText(obj.content);
    if (type === 'paragraph' || type === 'heading' || type === 'listItem' || type === 'blockquote') {
      return inner ? `${inner}\n` : '';
    }
    if (type === 'hardBreak') return '\n';
    return inner;
  }
  return '';
}

function mapJiraIssue(baseUrl: string, raw: Record<string, unknown>): JiraIssueItem {
  const key = String(raw.key ?? '');
  const fields = (raw.fields ?? {}) as Record<string, unknown>;
  const statusObj = (fields.status ?? {}) as Record<string, unknown>;
  const priorityObj = (fields.priority ?? {}) as Record<string, unknown>;
  const typeObj = (fields.issuetype ?? {}) as Record<string, unknown>;
  return {
    key,
    summary: String(fields.summary ?? ''),
    description: extractAdfText(fields.description).trim(),
    status: String(statusObj.name ?? ''),
    url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
    priority: String(priorityObj.name ?? ''),
    issueType: String(typeObj.name ?? ''),
  };
}

export async function listJiraIssues(
  store: FactoryStore,
  opts?: { jql?: string },
): Promise<{ items: JiraIssueItem[] }> {
  const { cfg, token } = requireJiraConnection(store);
  const jql =
    opts?.jql?.trim() ||
    cfg.jql ||
    (cfg.projectKey ? `project = "${cfg.projectKey.replace(/"/g, '')}" ORDER BY updated DESC` : 'ORDER BY updated DESC');

  const headers = buildJiraAuthHeaders(cfg, token);
  const fields = ['summary', 'description', 'status', 'priority', 'issuetype'];

  try {
    // Try Jira Cloud v3 /rest/api/3/search/jql first
    let res = await fetch(`${cfg.baseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jql, maxResults: 50, fields }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    // Fallback to /rest/api/2/search for Jira Server / Data Center / older Cloud
    if (res.status === 404 || res.status === 405 || res.status === 410) {
      const params = new URLSearchParams({
        jql,
        maxResults: '50',
        fields: fields.join(','),
      });
      res = await fetch(`${cfg.baseUrl}/rest/api/2/search?${params.toString()}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new IntegrationError(502, `Jira API returned ${res.status}: ${text.slice(0, 300)}`);
    }

    const payload = (await res.json()) as { issues?: Array<Record<string, unknown>> };
    const items = (payload.issues ?? []).map((it) => mapJiraIssue(cfg.baseUrl, it));
    setJiraLastError(store, null);
    return { items };
  } catch (err) {
    if (err instanceof IntegrationError) {
      setJiraLastError(store, err.message);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setJiraLastError(store, msg);
    throw new IntegrationError(502, `Failed to reach Jira API: ${msg}`);
  }
}

export async function getJiraIssue(store: FactoryStore, issueKey: string): Promise<JiraIssueItem> {
  const cleanKey = issueKey.trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(cleanKey)) {
    throw new IntegrationError(400, `Invalid Jira issue key "${issueKey}". Expected format like "PROJ-123".`);
  }
  const { cfg, token } = requireJiraConnection(store);
  const headers = buildJiraAuthHeaders(cfg, token);
  const fields = 'summary,description,status,priority,issuetype';

  let res = await fetch(
    `${cfg.baseUrl}/rest/api/3/issue/${encodeURIComponent(cleanKey)}?fields=${fields}`,
    { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
  );
  if (res.status === 404) {
    // Also try v2 endpoint in case of older Jira Server
    const v2Res = await fetch(
      `${cfg.baseUrl}/rest/api/2/issue/${encodeURIComponent(cleanKey)}?fields=${fields}`,
      { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    );
    if (v2Res.status === 404) {
      throw new IntegrationError(404, `Jira issue "${cleanKey}" not found.`);
    }
    res = v2Res;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const msg = `Jira API returned ${res.status}: ${text.slice(0, 300)}`;
    setJiraLastError(store, msg);
    throw new IntegrationError(502, msg);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  setJiraLastError(store, null);
  return mapJiraIssue(cfg.baseUrl, raw);
}

export async function postJiraComment(
  store: FactoryStore,
  issueKey: string,
  commentBody: string,
): Promise<{ ok: true }> {
  const cleanKey = issueKey.trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(cleanKey)) {
    throw new IntegrationError(400, `Invalid Jira issue key "${issueKey}". Expected format like "PROJ-123".`);
  }
  const text = commentBody.trim();
  if (!text) {
    throw new IntegrationError(400, 'Comment body is required.');
  }
  const { cfg, token } = requireJiraConnection(store);
  const headers = buildJiraAuthHeaders(cfg, token);

  try {
    // Jira Cloud v3 expects Atlassian Document Format (ADF)
    let res = await fetch(`${cfg.baseUrl}/rest/api/3/issue/${encodeURIComponent(cleanKey)}/comment`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text }],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status === 400 || res.status === 404 || res.status === 415) {
      res = await fetch(`${cfg.baseUrl}/rest/api/2/issue/${encodeURIComponent(cleanKey)}/comment`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body: text }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new IntegrationError(502, `Jira API comment returned ${res.status}: ${errText.slice(0, 300)}`);
    }

    setJiraLastError(store, null);
    return { ok: true };
  } catch (err) {
    if (err instanceof IntegrationError) {
      setJiraLastError(store, err.message);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setJiraLastError(store, msg);
    throw new IntegrationError(502, `Failed to post Jira comment: ${msg}`);
  }
}
