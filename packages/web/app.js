/**
 * Facto — Live Developer Control Plane UI
 * 100% real data backed by TypeScript Daemon + SQLite WAL + real CLI agents (`agy`, `claude`, `codex`, `acp`) + real git worktrees.
 * Seamless full-viewport Orca-style split panes adhering to Impeccable craft-floor rules.
 */

import {
  bindWorkflowCanvasInteractions,
  computeAutoLayout,
  ensureStagePositions,
  fitWorkflowCanvas,
  renderWorkflowCanvasMarkup,
  validateDraftGraph,
} from './workflow-canvas.js';

const STAGE_ONBOARD_TEMPLATES = {
  intake: {
    name: 'Intake',
    kind: 'plan',
    instructions: 'Triage the incoming issue/request. Extract problem statement, constraints, acceptance criteria, and clarifying questions without editing code.',
    skillIds: ['repo-map', 'memory-lookup'],
    mcpConnectorIds: ['factory-mcp', 'github-mcp'],
    preGateCommands: [],
    exitGate: { mode: 'auto' },
  },
  spec: {
    name: 'Spec',
    kind: 'plan',
    instructions: 'Produce a concise technical specification: exact files to touch (allowed_paths), architecture invariants, edge cases, and automated test plan.',
    skillIds: ['repo-map', 'memory-lookup'],
    mcpConnectorIds: ['factory-mcp'],
    preGateCommands: [],
    exitGate: { mode: 'always_human' },
  },
  build: {
    name: 'Build',
    kind: 'build',
    instructions: 'Implement the approved spec cleanly inside the isolated git worktree strictly within allowed_paths. Add focused automated tests and verify they pass.',
    skillIds: ['repo-map', 'code-edit', 'unit-test'],
    mcpConnectorIds: ['factory-mcp'],
    preGateCommands: [],
    exitGate: { mode: 'auto' },
  },
  gate: {
    name: 'Gate',
    kind: 'custom',
    instructions: 'Run 0-token deterministic quality checks (lint, typecheck, unit tests, path scope audit) before spending reviewer tokens.',
    skillIds: ['pre-gate'],
    mcpConnectorIds: [],
    preGateCommands: [{ name: 'Unit Tests', command: 'npm test' }],
    exitGate: { mode: 'auto' },
  },
  review: {
    name: 'Review',
    kind: 'review',
    executionMode: 'parallel_subagents',
    instructions: 'Fan out specialist sub-agents over the verified diff. Bounce back to Build on blocking findings.',
    skillIds: ['diff-audit', 'security-audit', 'playwright-uat'],
    mcpConnectorIds: ['factory-mcp', 'playwright-mcp'],
    preGateCommands: [],
    exitGate: { mode: 'auto' },
    subagents: [
      {
        id: 'rev-quality',
        name: 'Code Quality Reviewer',
        enabled: true,
        instructions: 'Audit diff for readability, edge cases, maintainability, and adherence to the Spec.',
        contextScope: 'diff_and_contract',
        skillIds: ['diff-audit'],
        mcpConnectorIds: ['factory-mcp'],
        blocksMergeOnSeverity: 'high',
      },
      {
        id: 'rev-security',
        name: 'Security Reviewer',
        enabled: true,
        instructions: 'Check auth, secret hygiene, injection vectors, and untrusted input boundaries.',
        contextScope: 'diff_only',
        skillIds: ['security-audit'],
        mcpConnectorIds: ['factory-mcp'],
        blocksMergeOnSeverity: 'high',
      },
    ],
  },
  approve: {
    name: 'Approve',
    kind: 'deploy',
    instructions: 'Final human approval gate. Verify checks and land cleanly onto main via Serialized Rebase-and-Verify Merge Queue.',
    skillIds: ['merge-queue'],
    mcpConnectorIds: ['github-mcp'],
    preGateCommands: [],
    entryGate: { mode: 'always_human' },
    exitGate: { mode: 'auto' },
  },
};

function getSkillCatalog() {
  return ui.data?.skills || [];
}

function getMcpCatalog() {
  return ui.data?.mcpConnectors || [];
}

const SVG_GEAR = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke-linecap="round"/></svg>`;
const SVG_BACK = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M10 3.5L5.5 8 10 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_BRANCH = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 2.5-3 3-7 3"/></svg>`;
const SVG_STOP = `<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.2"/></svg>`;
const SVG_CHEVRON = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3.5L10.5 8 6 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_RAIL = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.5" y="2" width="13" height="12" rx="1.5"/><line x1="5.5" y1="2" x2="5.5" y2="14"/></svg>`;
const SVG_TERM = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4.5L6.5 8 3 11.5M8 11.5h5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_EDIT = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M11 2.5l2.5 2.5-7.5 7.5H3.5V10L11 2.5z" stroke-linejoin="round"/></svg>`;
const SVG_FILE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2h5.5L13 5.5V14H4V2z" stroke-linejoin="round"/><path d="M9.5 2v3.5H13"/></svg>`;
const SVG_SEARCH = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.2"/><path d="M10.5 10.5L14 14" stroke-linecap="round"/></svg>`;
const SVG_CHECK = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.2 8.2L6.5 11.5 13 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_DIFF = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 3v4M3 5h4M3 11.5h4M10 3.5h3.5v9H10z" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_CLOSE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>`;
const SVG_FLOW = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.5" y="2.5" width="4.5" height="4" rx="0.8"/><rect x="10" y="2.5" width="4.5" height="4" rx="0.8"/><rect x="5.8" y="10" width="4.5" height="4" rx="0.8"/><path d="M6 4.5h4M12.2 6.5v2.2c0 1.2-1 1.8-2 2.2M3.8 6.5v2.2c0 1.2 1 1.8 2 2.2"/></svg>`;
const SVG_REFLECT = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 4h11M2.5 8h6.5M2.5 12h4.5" stroke-linecap="round"/><path d="M11.8 9.2v4.3M9.7 11.4H14" stroke-linecap="round"/></svg>`;
const SVG_MEDITATE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M5.6 8.2l1.6 1.6 3.2-3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_RUMINATE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 8a5 5 0 0 1 8.5-3.5L13 6M13 8a5 5 0 0 1-8.5 3.5L3 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 3.2V6h-2.8M3 12.8V10h2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_VAULT = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.2 4.2a1 1 0 0 1 1-1h3l1.4 1.5h5.2a1 1 0 0 1 1 1v6.1a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V4.2z" stroke-linejoin="round"/><path d="M8 7.2v3.6M6.5 9.3L8 10.8l1.5-1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const FACTO_VERSION = 'v0.1.0';
const PAIRING_TOKEN_KEY = 'facto.pairingToken';
const MAX_TASK_EVENTS = 500;

const CLI_INSTALL_GUIDE = [
  { id: 'claude', name: 'Claude Code', cmd: 'npm install -g @anthropic-ai/claude-code' },
  { id: 'codex', name: 'OpenAI Codex CLI', cmd: 'npm install -g @openai/codex' },
  { id: 'agy', name: 'Antigravity CLI (agy)', cmd: 'curl -fsSL https://antigravity.google/install.sh | sh' },
  { id: 'opencode', name: 'OpenCode', cmd: 'npm install -g opencode-ai' },
  { id: 'gemini', name: 'Gemini CLI', cmd: 'npm install -g @google/gemini-cli' },
];

// Capture ?token=... on boot into sessionStorage ONLY and strip from address bar
(function capturePairingTokenFromUrl() {
  try {
    const url = new URL(window.location.href);
    const tok = url.searchParams.get('token');
    if (tok && tok.trim()) {
      window.sessionStorage.setItem(PAIRING_TOKEN_KEY, tok.trim());
      url.searchParams.delete('token');
      const next = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState(null, '', next);
    }
  } catch {
    // ignore URL parse issues
  }
})();

function getPairingToken() {
  try {
    return window.sessionStorage.getItem(PAIRING_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function setPairingToken(token) {
  try {
    if (token && token.trim()) {
      window.sessionStorage.setItem(PAIRING_TOKEN_KEY, token.trim());
    } else {
      window.sessionStorage.removeItem(PAIRING_TOKEN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function safeExternalUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {
    // invalid URL
  }
  return '';
}

function diffAnchorId(filePath) {
  const str = String(filePath || '');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const slug = str
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'file';
  return `diff-file-${slug}-${(h >>> 0).toString(36)}`;
}

function escapeCssAttr(val) {
  const s = String(val ?? '');
  if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
    return window.CSS.escape(s);
  }
  return s.replace(/["\\]/g, '\\$&');
}

function getEventKey(ev) {
  if (!ev) return '';
  if (ev.id !== undefined && ev.id !== null) return `id:${ev.id}`;
  if (ev.seq !== undefined && ev.seq !== null) return `seq:${ev.seq}`;
  return `fb:${ev.ts || ''}|${ev.stageId || ''}|${ev.laneId || ''}|${ev.payload?.type || ''}|${ev.payload?.turnId || ev.payload?.toolCallId || ''}`;
}

function dedupeAndCapEvents(events) {
  const seen = new Set();
  const deduped = [];
  for (const ev of events || []) {
    const key = getEventKey(ev);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    deduped.push(ev);
  }
  const totalCount = deduped.length;
  if (totalCount > MAX_TASK_EVENTS) {
    return {
      events: deduped.slice(totalCount - MAX_TASK_EVENTS),
      totalCount,
      truncated: totalCount - MAX_TASK_EVENTS,
    };
  }
  return { events: deduped, totalCount, truncated: 0 };
}

const ui = {
  data: null,
  activeProjectId: null,
  boardProjectFilter: 'all',
  onlyNeedsYou: false,
  projectSearch: '',
  showAddRepo: false,
  pmOpen: true,
  pmMessages: [],
  pmProductMemories: [],
  pmThinking: false,
  pmLiveBuffer: '',
  pmPhase: '',
  pmStartedAt: null,
  page: { kind: 'workspace' }, // 'workspace' | 'task' | 'stage' (Visual Workflow Studio) | 'settings'
  settingsTab: 'repos', // 'repos' | 'clis' | 'skills' | 'mcps' | 'integrations' | 'memory' | 'appearance'
  inspectorOpen: false, // Diff / Inspector drawer CLOSED by default for full-focus chat
  taskSideTab: 'diff', // 'diff' | 'checks' | 'contract' | 'askpm'
  sessionRailOpen: true,
  stageAccordions: {}, // `${taskId}:${stageId}` -> boolean
  composerModel: '',
  composerMode: 'accept-edits',
  activeDiffComment: null, // { filePath, lineNumber }
  taskEvents: [],
  taskEventsTotalCount: 0,
  taskEventsTruncated: 0,
  taskEscalations: [],
  taskLiveDiff: null,
  taskCreatedPrs: {}, // taskId -> { prUrl, prNumber, branch }
  tasteProposal: null,
  memLoopResult: { kind: null, data: null, loading: false, projectId: null },
  offlineError: null,
  authRequired: false,
  integrations: null, // { github: {...}, jira: {...} }
  integrationsLoading: false,
  integrationsError: null,
  githubIssues: [],
  githubIssuesRepo: '',
  githubIssuesLoading: false,
  githubIssuesError: null,
  githubPrs: [],
  githubPrsLoading: false,
  githubPrsError: null,
  jiraIssues: [],
  jiraIssuesLoading: false,
  jiraIssuesError: null,
  importModalTab: 'github', // 'github' | 'jira'
  importTargetProjectId: null,
  wfDraft: null, // { projectId, versionNum, config, dirty }
  wfCanvas: {
    panX: 28,
    panY: 48,
    zoom: 0.9,
    selectedStageId: null,
    selectedEdgeId: null,
    inspectorOpen: true,
  },
};

function getSelectedWorkflowStage() {
  if (!ui.wfDraft || !ui.wfCanvas.selectedStageId) return null;
  return ui.wfDraft.config.stages.find((s) => s.id === ui.wfCanvas.selectedStageId) || null;
}

function getSelectedWorkflowEdge() {
  if (!ui.wfDraft || !ui.wfCanvas.selectedEdgeId) return null;
  return ui.wfDraft.config.edges.find((e) => e.id === ui.wfCanvas.selectedEdgeId) || null;
}

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, tone = 'ok', opts = {}) {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const el = document.createElement('div');
  el.className = `toast ${tone === 'warn' ? 'warn' : tone === 'err' ? 'err' : ''}`;
  el.textContent = msg;
  const safeHref = opts.href ? safeExternalUrl(opts.href) : '';
  if (safeHref) {
    const space = document.createTextNode(' ');
    const a = document.createElement('a');
    a.href = safeHref;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = opts.linkLabel || 'Open';
    el.appendChild(space);
    el.appendChild(a);
  }
  region.appendChild(el);
  setTimeout(() => el.remove(), opts.durationMs || 4500);
}

let confirmResolver = null;
function showConfirmDialog({ title = 'Confirm Action', message = '', confirmLabel = 'Confirm', danger = true } = {}) {
  const modal = document.getElementById('confirm-modal');
  const titleEl = document.getElementById('confirm-modal-title');
  const msgEl = document.getElementById('confirm-modal-message');
  const okBtn = document.getElementById('btn-ok-confirm');
  if (!modal || !titleEl || !msgEl || !okBtn) {
    return Promise.resolve(false);
  }
  if (confirmResolver) {
    const prev = confirmResolver;
    confirmResolver = null;
    prev(false);
  }
  titleEl.textContent = title;
  msgEl.textContent = message;
  okBtn.textContent = confirmLabel;
  okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;
  modal.classList.remove('hidden');
  okBtn.focus();
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function closeConfirmDialog(result) {
  document.getElementById('confirm-modal')?.classList.add('hidden');
  if (confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(Boolean(result));
  }
}

function openPairingTokenModal(errorMsg = '') {
  const modal = document.getElementById('pairing-token-modal');
  const errEl = document.getElementById('pairing-token-error');
  const input = document.getElementById('pairing-token-input');
  if (!modal) return;
  if (errEl) {
    errEl.textContent = errorMsg;
    errEl.classList.toggle('hidden', !errorMsg);
  }
  modal.classList.remove('hidden');
  input?.focus();
}

function closePairingTokenModal() {
  document.getElementById('pairing-token-modal')?.classList.add('hidden');
  const errEl = document.getElementById('pairing-token-error');
  if (errEl) errEl.classList.add('hidden');
}

function setOfflineBanner(message) {
  ui.offlineError = message || null;
  const banner = document.getElementById('offline-banner');
  const textEl = document.getElementById('offline-banner-text');
  if (!banner || !textEl) return;
  if (ui.offlineError) {
    textEl.textContent = ui.offlineError;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function setSseIndicator(state, label) {
  const dot = document.getElementById('live-status-dot') || document.querySelector('#live-indicator .dot');
  const txt = document.getElementById('live-status-text');
  if (dot) {
    dot.className = `dot ${state === 'ok' ? 'ok' : state === 'warn' ? 'warn' : 'err'}`;
  }
  if (txt) {
    txt.textContent = label;
  }
}

async function api(url, opts = {}) {
  const token = getPairingToken();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    ...opts,
    headers,
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    ui.authRequired = true;
    openPairingTokenModal(body.error || 'Enter a valid pairing token to access this daemon.');
    const err = new Error(body.error || 'Pairing token required (HTTP 401)');
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || (Array.isArray(body.errors) ? body.errors.join('; ') : `HTTP ${res.status}`));
    err.status = res.status;
    throw err;
  }
  return body;
}

function renderInlineMd(raw) {
  let s = esc(raw);
  // Inline code spans
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Markdown links [label](url) -> clean code/label
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<code>$1</code>');
  // Bold & italic
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  return s;
}

/**
 * Safe zero-dependency Markdown renderer (Orca chat & PM Studio).
 * Escapes all HTML first, renders fenced code blocks with Copy buttons, headings, lists, and blockquotes.
 */
function renderMarkdown(rawText) {
  const src = String(rawText || '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';

  const fenceToken = String.fromCharCode(96, 96, 96);
  const parts = src.split(fenceToken);
  let out = '';

  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (i % 2 === 1) {
      const nlIdx = seg.indexOf('\n');
      const lang = nlIdx >= 0 ? seg.slice(0, nlIdx).trim() : '';
      const code = nlIdx >= 0 ? seg.slice(nlIdx + 1) : seg;
      const encoded = encodeURIComponent(code);
      out += `<div class="md-code-block"><div class="md-code-head"><span>${esc(lang || 'text')}</span><button class="btn ghost" style="height:20px;padding:0 6px;font-size:11px;" data-copy-code="${encoded}" type="button">Copy</button></div><pre><code>${esc(code)}</code></pre></div>`;
      continue;
    }

    const lines = seg.split('\n');
    let inUl = false;
    let inOl = false;
    const closeLists = () => {
      if (inUl) { out += '</ul>'; inUl = false; }
      if (inOl) { out += '</ol>'; inOl = false; }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        closeLists();
        continue;
      }
      if (/^#{1,4}\s+/.test(trimmed)) {
        closeLists();
        const headingText = trimmed.replace(/^#{1,4}\s+/, '');
        out += `<h4>${renderInlineMd(headingText)}</h4>`;
      } else if (/^[-*•]\s+/.test(trimmed)) {
        if (inOl) { out += '</ol>'; inOl = false; }
        if (!inUl) { out += '<ul>'; inUl = true; }
        out += `<li>${renderInlineMd(trimmed.replace(/^[-*•]\s+/, ''))}</li>`;
      } else if (/^\d+\.\s+/.test(trimmed)) {
        if (inUl) { out += '</ul>'; inUl = false; }
        if (!inOl) { out += '<ol>'; inOl = true; }
        out += `<li>${renderInlineMd(trimmed.replace(/^\d+\.\s+/, ''))}</li>`;
      } else if (trimmed.startsWith('> ')) {
        closeLists();
        out += `<blockquote>${renderInlineMd(trimmed.slice(2))}</blockquote>`;
      } else {
        closeLists();
        out += `<p>${renderInlineMd(trimmed)}</p>`;
      }
    }
    closeLists();
  }

  return `<div class="md-body">${out}</div>`;
}

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatCountdown(iso) {
  if (!iso) return '';
  const diffSec = Math.max(0, Math.floor((Date.parse(iso) - Date.now()) / 1000));
  if (diffSec === 0) return 'refreshing now';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function formatElapsed(iso) {
  if (!iso) return '0s';
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function tickLiveCountdowns() {
  document.querySelectorAll('[data-countdown-iso]').forEach((el) => {
    const iso = el.getAttribute('data-countdown-iso');
    const prefix = el.getAttribute('data-countdown-prefix') || '';
    el.textContent = `${prefix}${formatCountdown(iso)}`;
  });
  document.querySelectorAll('[data-elapsed-since]').forEach((el) => {
    const iso = el.getAttribute('data-elapsed-since');
    el.textContent = formatElapsed(iso);
  });
}

function getProject(id) {
  return ui.data?.projects?.find((p) => p.id === id) || null;
}

let taskDetailSeq = 0;
let activeEventSource = null;
let pmDeltaRaf = null;
let pmDeltaPendingScroll = false;

function cancelPmDeltaRaf() {
  if (pmDeltaRaf !== null) {
    window.cancelAnimationFrame(pmDeltaRaf);
    pmDeltaRaf = null;
  }
  pmDeltaPendingScroll = false;
}

function schedulePmDeltaPaint() {
  if (pmDeltaRaf !== null) return;
  pmDeltaRaf = window.requestAnimationFrame(() => {
    pmDeltaRaf = null;
    const liveEl = document.getElementById('pm-live-stream');
    const phaseEl = document.getElementById('pm-live-phase');
    if (phaseEl && ui.pmPhase) phaseEl.textContent = ui.pmPhase;
    if (liveEl) {
      const feed = document.getElementById('pm-chat-feed');
      const nearBottom = !feed || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 96;
      liveEl.innerHTML = renderMarkdown(ui.pmLiveBuffer);
      if (feed && (nearBottom || pmDeltaPendingScroll)) {
        feed.scrollTop = feed.scrollHeight;
      }
      pmDeltaPendingScroll = false;
    } else if (ui.page.kind === 'workspace') {
      render();
    }
  });
}

async function loadBootstrap({ skipIfEditingWorkflow = false } = {}) {
  try {
    const data = await api('/api/bootstrap');
    ui.data = data;
    ui.authRequired = false;
    setOfflineBanner(null);
    if (!ui.activeProjectId || !ui.data.projects.some((p) => p.id === ui.activeProjectId)) {
      ui.activeProjectId = ui.data.projects[0]?.id || null;
    }
    document.documentElement.setAttribute('data-theme', ui.data.settings?.theme || 'dark');
    if (ui.activeProjectId) {
      await loadPmThread(ui.activeProjectId);
    } else {
      ui.pmMessages = [];
      ui.pmProductMemories = [];
      ui.pmThinking = false;
      ui.pmLiveBuffer = '';
      ui.pmPhase = '';
      ui.pmStartedAt = null;
    }
    if (ui.page.kind === 'task' && ui.page.taskId) {
      await loadTaskDetail(ui.page.taskId);
    }
    if (skipIfEditingWorkflow && isEditingWorkflowInspector()) {
      renderTopbar();
      return;
    }
    render();
  } catch (err) {
    if (err?.status === 401) {
      setSseIndicator('err', 'auth');
      return;
    }
    const msg = `Cannot reach Facto daemon: ${err?.message || 'network error'}`;
    setOfflineBanner(msg);
    setSseIndicator('err', 'offline');
    if (!ui.data) {
      renderOfflineFallback();
    }
  }
}

function renderOfflineFallback() {
  const root = document.getElementById('root-view');
  if (!root) return;
  const metaEl = document.getElementById('topbar-repo-meta');
  if (metaEl) metaEl.textContent = 'Daemon unreachable';
  root.innerHTML = `
    <div class="onboarding-panel">
      <div>
        <h2>Daemon unreachable</h2>
        <p class="muted" style="margin:0;">Facto web UI could not connect to the local daemon. Make sure <span class="font-mono">facto up</span> is running, then retry.</p>
      </div>
      <div class="row">
        <button class="btn primary" id="btn-offline-fallback-retry" type="button">Retry Connection</button>
      </div>
    </div>
  `;
}

async function loadPmThread(projectId) {
  if (!projectId) return;
  try {
    const pm = await api(`/api/projects/${encodeURIComponent(projectId)}/pm`);
    if (projectId !== ui.activeProjectId) return;
    ui.pmMessages = pm.messages || [];
    ui.pmProductMemories = pm.productMemories || [];
    ui.pmThinking = Boolean(pm.thinking);
    if (ui.pmThinking && pm.pmState) {
      ui.pmStartedAt = pm.pmState.startedAt || ui.pmStartedAt || new Date().toISOString();
      ui.pmPhase = pm.pmState.phase || ui.pmPhase || 'Connecting to CLI…';
      if (pm.pmState.liveText && pm.pmState.liveText.length > ui.pmLiveBuffer.length) {
        ui.pmLiveBuffer = pm.pmState.liveText;
      }
    } else {
      cancelPmDeltaRaf();
      ui.pmLiveBuffer = '';
      ui.pmPhase = '';
      ui.pmStartedAt = null;
    }
  } catch (err) {
    if (err?.status !== 401) {
      toast(`Failed to load PM thread: ${err.message}`, 'warn');
    }
  }
}

async function loadTaskDetail(taskId) {
  if (!taskId) return;
  const seq = ++taskDetailSeq;
  try {
    const [evRes, diffRes] = await Promise.all([
      api(`/api/tasks/${encodeURIComponent(taskId)}/events`),
      api(`/api/tasks/${encodeURIComponent(taskId)}/diff`),
    ]);
    if (seq !== taskDetailSeq) return;
    if (ui.page.kind !== 'task' || ui.page.taskId !== taskId) return;
    const capped = dedupeAndCapEvents(evRes.events || []);
    ui.taskEvents = capped.events;
    ui.taskEventsTotalCount = capped.totalCount;
    ui.taskEventsTruncated = capped.truncated;
    ui.taskEscalations = evRes.escalations || [];
    ui.taskLiveDiff = diffRes;
  } catch (err) {
    if (seq !== taskDetailSeq) return;
    if (err?.status !== 401) {
      toast(`Failed to load task ${taskId}: ${err.message}`, 'warn');
    }
  }
}

async function loadIntegrations({ silent = false } = {}) {
  ui.integrationsLoading = true;
  ui.integrationsError = null;
  if (!silent && ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
  try {
    ui.integrations = await api('/api/integrations');
    if (ui.integrations?.github?.defaultRepo && !ui.githubIssuesRepo) {
      ui.githubIssuesRepo = ui.integrations.github.defaultRepo;
    }
  } catch (err) {
    ui.integrationsError = err.message;
    if (!silent && err?.status !== 401) toast(`Integrations: ${err.message}`, 'warn');
  } finally {
    ui.integrationsLoading = false;
    if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
    if (!document.getElementById('import-issue-modal')?.classList.contains('hidden')) {
      renderImportIssueModalBody();
    }
  }
}

async function fetchGithubIssues(repoOverride) {
  const repo = repoOverride !== undefined ? repoOverride : (ui.githubIssuesRepo || ui.integrations?.github?.defaultRepo || '');
  ui.githubIssuesLoading = true;
  ui.githubIssuesError = null;
  if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
  if (!document.getElementById('import-issue-modal')?.classList.contains('hidden')) renderImportIssueModalBody();
  try {
    const qs = new URLSearchParams({ state: 'open' });
    if (repo.trim()) qs.set('repo', repo.trim());
    const res = await api(`/api/integrations/github/issues?${qs.toString()}`);
    ui.githubIssues = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    ui.githubIssuesError = err.message;
  } finally {
    ui.githubIssuesLoading = false;
    if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
    if (!document.getElementById('import-issue-modal')?.classList.contains('hidden')) renderImportIssueModalBody();
  }
}

async function fetchGithubPrs(repoOverride) {
  const repo = repoOverride !== undefined ? repoOverride : (ui.githubIssuesRepo || ui.integrations?.github?.defaultRepo || '');
  ui.githubPrsLoading = true;
  ui.githubPrsError = null;
  if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
  try {
    const qs = new URLSearchParams({ state: 'open' });
    if (repo.trim()) qs.set('repo', repo.trim());
    const res = await api(`/api/integrations/github/prs?${qs.toString()}`);
    ui.githubPrs = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    ui.githubPrsError = err.message;
  } finally {
    ui.githubPrsLoading = false;
    if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
  }
}

async function fetchJiraIssues(jqlOverride) {
  const jql = jqlOverride !== undefined ? jqlOverride : (ui.integrations?.jira?.jql || '');
  ui.jiraIssuesLoading = true;
  ui.jiraIssuesError = null;
  if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
  if (!document.getElementById('import-issue-modal')?.classList.contains('hidden')) renderImportIssueModalBody();
  try {
    const qs = new URLSearchParams();
    if (jql.trim()) qs.set('jql', jql.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await api(`/api/integrations/jira/issues${suffix}`);
    ui.jiraIssues = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    ui.jiraIssuesError = err.message;
  } finally {
    ui.jiraIssuesLoading = false;
    if (ui.page.kind === 'settings' && ui.settingsTab === 'integrations') render();
    if (!document.getElementById('import-issue-modal')?.classList.contains('hidden')) renderImportIssueModalBody();
  }
}

function isEditingWorkflowInspector() {
  if (ui.page.kind !== 'stage') return false;
  if (ui.wfDraft?.dirty || wfSaveInFlight) return true;
  const active = document.activeElement;
  if (active && active.closest && active.closest('.wf-inspector')) {
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  }
  return false;
}

function connectSse() {
  if (activeEventSource) {
    try {
      activeEventSource.close();
    } catch {
      // ignore
    }
    activeEventSource = null;
  }
  try {
    const token = getPairingToken();
    const url = token ? `/api/stream?token=${encodeURIComponent(token)}` : '/api/stream';
    const es = new EventSource(url);
    activeEventSource = es;
    es.onopen = () => {
      setSseIndicator('ok', 'live');
    };
    es.addEventListener('connected', () => {
      setSseIndicator('ok', 'live');
    });
    es.addEventListener('pm.status', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.projectId === ui.activeProjectId) {
          ui.pmThinking = Boolean(d.thinking);
          if (d.startedAt) ui.pmStartedAt = d.startedAt;
          if (d.phase) ui.pmPhase = d.phase;
          const phaseEl = document.getElementById('pm-live-phase');
          if (phaseEl && d.phase) {
            phaseEl.textContent = d.phase;
          } else {
            render();
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('pm.delta', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.projectId === ui.activeProjectId) {
          ui.pmThinking = true;
          if (d.phase) ui.pmPhase = d.phase;
          ui.pmLiveBuffer += d.delta || '';
          schedulePmDeltaPaint();
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('pm.updated', () => {
      cancelPmDeltaRaf();
      void loadBootstrap({ skipIfEditingWorkflow: true });
    });
    es.addEventListener('task.event', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (ui.page.kind === 'task' && d.taskId === ui.page.taskId && d.event) {
          const newKey = getEventKey(d.event);
          const alreadyExists = newKey && ui.taskEvents.some((x) => getEventKey(x) === newKey);
          if (!alreadyExists) {
            ui.taskEvents.push(d.event);
            ui.taskEventsTotalCount = Math.max(ui.taskEventsTotalCount + 1, ui.taskEvents.length);
            if (ui.taskEvents.length > MAX_TASK_EVENTS) {
              const drop = ui.taskEvents.length - MAX_TASK_EVENTS;
              ui.taskEvents = ui.taskEvents.slice(drop);
              ui.taskEventsTruncated += drop;
            }
          }
          render();
          return;
        }
      } catch {
        // fallback full reload
      }
      void loadBootstrap({ skipIfEditingWorkflow: true });
    });
    es.addEventListener('state.changed', () => void loadBootstrap({ skipIfEditingWorkflow: true }));
    es.addEventListener('pipeline.updated', () => {
      void loadBootstrap({ skipIfEditingWorkflow: true });
    });
    es.addEventListener('usage.updated', () => void loadBootstrap({ skipIfEditingWorkflow: true }));
    es.addEventListener('quota.scheduled', () => void loadBootstrap({ skipIfEditingWorkflow: true }));
    es.addEventListener('quota.resumed', () => {
      toast('CLI credits refreshed — Facto auto-resumed work');
      void loadBootstrap({ skipIfEditingWorkflow: true });
    });
    es.onerror = () => {
      if (ui.authRequired) {
        setSseIndicator('err', 'auth');
      } else if (es.readyState === EventSource.CLOSED) {
        setSseIndicator('err', 'offline');
      } else {
        setSseIndicator('warn', 'reconnecting');
      }
    };
  } catch {
    setSseIndicator('err', 'local');
  }
}

function renderTopbar() {
  const projects = ui.data?.projects || [];
  const proj = getProject(ui.activeProjectId);
  const metaEl = document.getElementById('topbar-repo-meta');
  if (metaEl && ui.data) {
    const cliCount = (ui.data.detectedClis || []).filter((c) => c.driver !== 'runtime' && c.found).length;
    if (proj) {
      const branch = proj.git?.branch ? `${proj.git.branch}@${proj.git.headSha || ''}` : 'no git';
      metaEl.textContent = `${proj.name} (${branch}) · ${cliCount} CLI ready`;
    } else if (projects.length === 0) {
      metaEl.textContent = `No repository connected · ${cliCount} CLI ready`;
    } else {
      metaEl.textContent = `${cliCount} CLI ready`;
    }
  }

  const tasks = ui.data?.tasks || [];
  const needsCount = tasks.filter((t) => t.needsHuman).length;
  const needsBtn = document.getElementById('btn-needs-filter');
  const needsLbl = document.getElementById('needs-count-label');
  if (needsBtn && needsLbl) {
    needsBtn.classList.toggle('hidden', needsCount === 0);
    needsBtn.classList.toggle('is-active', ui.onlyNeedsYou && ui.page.kind === 'workspace');
    needsLbl.textContent = `${needsCount} needs input`;
  }

  const usageBtn = document.getElementById('btn-usage-status');
  const usageDot = document.getElementById('usage-status-dot');
  const usageLbl = document.getElementById('usage-status-label');
  if (usageBtn && usageDot && usageLbl) {
    const cliUsage = ui.data?.cliUsage || [];
    const activeScheds = (ui.data?.quotaSchedules || []).filter(
      (s) => s.status === 'scheduled' || s.status === 'verifying',
    );
    const connected = cliUsage.filter((c) => c.found);
    if (activeScheds.length > 0) {
      const next = activeScheds[0];
      usageBtn.classList.add('warn');
      usageDot.className = 'dot warn';
      usageLbl.setAttribute('data-countdown-iso', next.resumeAt);
      usageLbl.setAttribute('data-countdown-prefix', `${next.cliId} refresh · `);
      usageLbl.textContent = `${next.cliId} refresh · ${formatCountdown(next.resumeAt)}`;
    } else {
      usageBtn.classList.remove('warn');
      usageLbl.removeAttribute('data-countdown-iso');
      usageLbl.removeAttribute('data-countdown-prefix');
      const hasExhausted = connected.some((c) => c.status === 'exhausted');
      const hasLow = connected.some((c) => c.status === 'low');
      usageDot.className = `dot ${hasExhausted ? 'err' : hasLow ? 'warn' : 'ok'}`;
      const parts = connected.map((c) => {
        if (c.windows.length > 0) return `${c.id} ${Math.round(c.windows[0].remainingPercent)}%`;
        return `${c.id} ${formatTokens(c.ledger?.totalTokens || 0)}`;
      });
      usageLbl.textContent = parts.length > 0 ? parts.join(' · ') : '0 CLIs';
    }
  }
}

/* ============================================================================
   PAGE 1: SEAMLESS 2-PANE SPLIT WORKSPACE (50% PM Studio + SDLC Assembly Line)
   ============================================================================ */

function renderWorkspacePage() {
  const projects = ui.data.projects || [];
  const search = ui.projectSearch.trim().toLowerCase();
  const matchedProjects = projects.filter(
    (p) => !search || p.name.toLowerCase().includes(search) || p.repoPath.toLowerCase().includes(search),
  );
  const activeProj = getProject(ui.activeProjectId);
  const pipeProjId = ui.boardProjectFilter !== 'all' ? ui.boardProjectFilter : ui.activeProjectId;
  const pipeEntry = ui.data.pipelines[pipeProjId] || Object.values(ui.data.pipelines)[0];
  const stages = (pipeEntry?.config?.stages || []).filter((s) => s.enabled);

  let tasks = ui.data.tasks || [];
  if (ui.boardProjectFilter !== 'all') {
    tasks = tasks.filter((t) => t.projectId === ui.boardProjectFilter);
  }
  if (ui.onlyNeedsYou) {
    tasks = tasks.filter((t) => t.needsHuman);
  }

  const models = ui.data.availableModels || [];
  const selectedPmModel = ui.data.settings?.pmModel || models[0]?.id || '';

  const pmHtml = `
    <section class="pm-pane ${ui.pmOpen ? '' : 'is-collapsed'}" aria-label="Product Manager">
      <div class="pane-bar">
        <div class="row">
          <h2>Product Manager</h2>
          <button class="tag font-mono" style="cursor:pointer;" data-action="open-settings-memory" type="button" title="Open Product & Mega Memory">${ui.pmProductMemories.length} rules</button>
        </div>
        <div class="row">
          <select id="pm-model-select" style="width:auto;height:24px;padding:0 6px;font-size:11.5px;" title="Live PM Model">
            ${
              models.length > 0
                ? models
                    .map(
                      (m) =>
                        `<option value="${esc(m.id)}" ${m.id === selectedPmModel ? 'selected' : ''}>${esc(m.label)}</option>`,
                    )
                    .join('')
                : '<option value="">No CLI models detected</option>'
            }
          </select>
        </div>
      </div>

      <div class="pm-project-strip">
        ${
          projects.length > 3
            ? `<input type="text" id="pm-project-search" value="${esc(ui.projectSearch)}" placeholder="Filter repositories..." />`
            : ''
        }
        <div class="row-between" style="min-width:0;">
          <div class="proj-tabs">
            ${matchedProjects
              .map(
                (p) => `
              <button class="proj-tab ${p.id === ui.activeProjectId ? 'is-active' : ''}" data-select-project="${esc(p.id)}" type="button" title="${esc(p.repoPath)}">
                ${SVG_BRANCH}
                <span>${esc(p.name)}</span>
                ${p.git?.branch ? `<span class="font-mono subtle">${esc(p.git.branch)}</span>` : ''}
              </button>
            `,
              )
              .join('')}
          </div>
          <button class="btn ghost" style="height:24px;padding:0 7px;flex-shrink:0;" data-action="toggle-add-repo" type="button">+ Repo</button>
        </div>
      </div>

      ${
        ui.showAddRepo
          ? `
          <form class="inline-add-repo" id="add-repo-form">
            <input type="text" name="repoPath" class="font-mono" required placeholder="/absolute/path/to/local/git/repo" />
            <input type="text" name="name" style="max-width:150px;" placeholder="Display name" />
            <button class="btn primary" type="submit">Add</button>
            <button class="btn ghost" data-action="toggle-add-repo" type="button">Cancel</button>
          </form>
        `
          : ''
      }

      <div class="pm-feed" id="pm-chat-feed">
        ${
          !activeProj
            ? `
            <div class="pm-turn">
              <div class="pm-turn-body muted">
                No repository connected yet.<br/><br/>
                Add a local git repository using <strong>+ Repo</strong> above (or connect GitHub / Jira in Settings → Integrations) to start talking with the Product Manager.
              </div>
            </div>
          `
            : ui.pmMessages.length === 0 && !ui.pmThinking
              ? `
            <div class="pm-turn">
              <div class="pm-turn-body muted">
                Connected to <span class="font-mono" style="color:var(--fg);">${esc(activeProj.repoPath || activeProj.name)}</span>.<br/><br/>
                Describe what you want to build and why it matters. The Product Manager stays focused on features, user flows, and expected outcomes—then delegates scoped tasks into isolated git worktrees on your Assembly Line.
              </div>
            </div>
          `
              : ui.pmMessages
                .map(
                  (m) => `
              <div class="pm-turn ${m.role === 'user' ? 'is-user' : ''}">
                <div class="pm-turn-head">
                  <strong>${m.role === 'user' ? 'You' : `PM · ${esc(activeProj?.name || '')}`}</strong>
                  <span class="font-mono">${esc((m.createdAt || '').slice(11, 16))}</span>
                </div>
                <div class="pm-turn-body">${m.role === 'pm' ? renderMarkdown(m.content) : esc(m.content)}</div>
                ${
                  m.role === 'pm'
                    ? m.launchedTaskId
                      ? `<div><button class="tag ok" style="cursor:pointer;" data-open-task="${esc(m.launchedTaskId)}" type="button">Task ${esc(m.launchedTaskId)} →</button></div>`
                      : `<div><button class="btn" data-launch-pm="${esc(m.id)}" type="button">Delegate to Assembly Line →</button></div>`
                    : ''
                }
              </div>
            `,
                )
                .join('')
        }
        ${
          ui.pmThinking
            ? `
            <div class="pm-turn">
              <div class="pm-turn-head">
                <span class="row">
                  <span class="spinner"></span>
                  <strong id="pm-live-phase">${esc(ui.pmPhase || `Starting ${selectedPmModel}…`)}</strong>
                  <span class="font-mono subtle" data-elapsed-since="${esc(ui.pmStartedAt || new Date().toISOString())}">${formatElapsed(ui.pmStartedAt)}</span>
                </span>
                <button class="btn danger" style="height:22px;padding:0 7px;font-size:11px;" data-action="abort-pm" type="button">${SVG_STOP}<span>Stop</span></button>
              </div>
              <div class="pm-turn-body" id="pm-live-stream">${
                ui.pmLiveBuffer
                  ? renderMarkdown(ui.pmLiveBuffer)
                  : `<span class="subtle font-mono" style="font-size:11.5px;">Connected to ${esc(selectedPmModel || 'CLI')} · tip: use gemini-3.8-flash-medium for faster PM turns</span>`
              }</div>
            </div>
          `
            : ''
        }
      </div>

      <form class="pm-composer" id="pm-chat-form">
        <textarea
          name="text"
          id="pm-chat-input"
          rows="2"
          required
          ${ui.pmThinking || !activeProj ? 'disabled' : ''}
          placeholder="${activeProj ? `Discuss product requirements, user flows, or edge cases for ${esc(activeProj.name)}...` : 'Add a git repository first to chat with the PM...'}"
        ></textarea>
        <div class="row-between">
          <span class="subtle" style="font-size:11px;">${activeProj ? 'Runs real CLI agent in read-only plan mode' : 'Waiting for repository'}</span>
          <button class="btn primary" type="submit" ${ui.pmThinking || !activeProj ? 'disabled' : ''}>${ui.pmThinking ? 'Running...' : 'Send to PM'}</button>
        </div>
      </form>
    </section>
  `;

  const detectedList = ui.data.detectedClis || [];
  const realCliCount = detectedList.filter((c) => c.driver !== 'runtime' && c.found).length;

  const cliOnboardingRowsHtml = CLI_INSTALL_GUIDE.map((item) => {
    const match = detectedList.find((c) => c.id === item.id || String(c.name || '').toLowerCase().includes(item.id));
    const found = Boolean(match?.found);
    return `
      <div class="cli-install-row">
        <div class="row" style="gap:8px;min-width:0;">
          <span class="dot ${found ? 'ok' : ''}"></span>
          <strong>${esc(item.name)}</strong>
          <span class="tag ${found ? 'ok' : ''} font-mono">${found ? esc(match?.version || 'installed') : 'not found'}</span>
        </div>
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          ${found ? '' : `<code class="cli-cmd-code">${esc(item.cmd)}</code><button class="btn ghost" style="height:22px;font-size:11px;" data-copy-text="${esc(item.cmd)}" type="button">Copy</button>`}
        </div>
      </div>
    `;
  }).join('');

  const onboardingHtml = `
    <div class="onboarding-panel">
      <div>
        <h2>Welcome to Facto <span class="font-mono subtle" style="font-size:12px;font-weight:400;">${FACTO_VERSION}</span></h2>
        <p class="muted" style="margin:0;">Connect a local git repository and at least one coding CLI to start orchestrating tasks from Product Manager intent to verified merges.</p>
      </div>
      <div class="row wrap" style="gap:8px;">
        <button class="btn primary" data-action="onboarding-add-repo" type="button">Add Git Repository</button>
        <button class="btn" data-open-settings-tab="integrations" type="button">Connect GitHub / Jira</button>
        <button class="btn ghost" data-open-settings-tab="clis" type="button">CLIs &amp; Usage</button>
      </div>
      <div class="onboarding-section">
        <div class="row-between">
          <h3>Coding CLIs (${realCliCount} ready)</h3>
          <button class="btn ghost" style="height:22px;font-size:11px;" data-action="refresh-models" type="button">Re-scan</button>
        </div>
        <div>${cliOnboardingRowsHtml}</div>
      </div>
    </div>
  `;

  const boardHtml =
    projects.length === 0
      ? `
    <section class="board-pane" aria-label="Getting Started">
      <div class="pane-bar">
        <div class="row">
          <h2>SDLC Assembly Line</h2>
        </div>
        <div class="row">
          <button class="btn ghost" style="height:24px;" data-open-settings-tab="integrations" type="button">Integrations</button>
        </div>
      </div>
      ${onboardingHtml}
    </section>
  `
      : `
    <section class="board-pane" aria-label="SDLC Assembly Line">
      <div class="pane-bar">
        <div class="row">
          <h2>SDLC Assembly Line</h2>
          <span class="font-mono subtle" style="font-size:11px;">${tasks.length} active</span>
          ${
            projects.length > 1
              ? `
            <div class="proj-tabs">
              <button class="proj-tab ${ui.boardProjectFilter === 'all' ? 'is-active' : ''}" data-board-project="all" type="button">All repos</button>
              <button class="proj-tab ${ui.boardProjectFilter === ui.activeProjectId ? 'is-active' : ''}" data-board-project="${esc(ui.activeProjectId)}" type="button">Active repo</button>
            </div>
          `
              : ''
          }
        </div>
        <div class="row">
          <button class="btn ghost" style="height:24px;" data-action="open-import-issue" type="button" title="Import issue from GitHub or Jira">Import Issue</button>
          <span class="font-mono subtle" style="font-size:11px;">v${pipeEntry?.versionNum ?? 1}</span>
          ${
            pipeEntry?.canUndo
              ? `<button class="btn ghost" style="height:24px;" data-action="undo-pipeline" data-project="${esc(pipeProjId)}" type="button">Undo</button>`
              : ''
          }
          <button class="btn" style="height:24px;" data-open-stage="${esc(stages[0]?.id || 'plan')}" data-project="${esc(pipeProjId)}" type="button" title="Open visual diagrammatic Factory Workflow builder">
            ${SVG_FLOW}<span>Workflow</span>
          </button>
        </div>
      </div>

      ${
        realCliCount === 0
          ? `
          <div class="inline-notice">
            <span>No coding CLIs detected (claude, codex, agy, opencode, gemini). Install one to run live agent turns.</span>
            <button class="btn" style="height:22px;font-size:11px;" data-open-settings-tab="clis" type="button">Setup CLIs</button>
          </div>
        `
          : ''
      }

      <div class="board-columns">
        ${stages
          .map((stage, colIdx) => {
            const colTasks = tasks
              .filter((t) => t.currentStageId === stage.id)
              .sort((a, b) => Number(b.needsHuman) - Number(a.needsHuman));
            const primary = stage.agentBench?.[0];
            return `
              <div class="stage-col">
                <div class="stage-col-head">
                  <div class="stage-col-title">
                    <span>${esc(stage.name)}</span>
                    <span class="font-mono subtle">${colTasks.length}</span>
                  </div>
                  <div class="row">
                    <span class="font-mono subtle" style="font-size:10.5px;">${esc(primary?.model || primary?.id || '')}</span>
                    <button
                      class="icon-btn"
                      data-open-stage="${esc(stage.id)}"
                      data-project="${esc(pipeProjId)}"
                      type="button"
                      title="Configure ${esc(stage.name)}"
                      aria-label="Configure ${esc(stage.name)}"
                    >${SVG_GEAR}</button>
                  </div>
                </div>

                <div class="stage-col-list" data-stage-col="${esc(stage.id || colIdx)}">
                  ${
                    colTasks.length === 0
                      ? `<div class="empty-cell">No tasks in ${esc(stage.name)}</div>`
                      : colTasks.map(renderTaskRow).join('')
                  }
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;

  return `<div class="split-root">${pmHtml}${boardHtml}</div>`;
}

function renderTaskRow(task) {
  const stateCls =
    task.glowKind === 'amber_decision'
      ? 'state-warn'
      : task.glowKind === 'rose_alert'
        ? 'state-err'
        : task.glowKind === 'indigo_gate'
          ? 'state-accent'
          : '';

  const proj = getProject(task.projectId);
  const escTitle = task.openEscalations?.[0]?.title;

  return `
    <button class="task-row ${stateCls}" data-open-task="${esc(task.id)}" type="button">
      <div class="task-row-meta">
        <span class="row">
          ${task.isLiveRunning ? '<span class="spinner"></span>' : `<span class="dot ${task.needsHuman ? 'warn' : task.status === 'shipped' ? 'ok' : ''}"></span>`}
          <span class="font-mono" style="color:var(--fg);">${esc(task.id)}</span>
          <span class="tag">${esc(proj?.name || task.projectId)}</span>
        </span>
        <span class="font-mono">${task.ports?.PORT ? `:${task.ports.PORT}` : esc(task.status)}</span>
      </div>

      <p class="task-row-title">${esc(task.title)}</p>

      ${
        task.quotaSchedule
          ? `<div class="row font-mono" style="font-size:11px;color:var(--warn);font-weight:500;" data-countdown-iso="${esc(task.quotaSchedule.resumeAt)}" data-countdown-prefix="Auto-resumes (${esc(task.quotaSchedule.cliId)}) in ">Auto-resumes (${esc(task.quotaSchedule.cliId)}) in ${formatCountdown(task.quotaSchedule.resumeAt)}</div>`
          : escTitle
            ? `<div class="row" style="font-size:11.5px;color:${task.glowKind === 'amber_decision' ? 'var(--warn)' : task.glowKind === 'rose_alert' ? 'var(--err)' : 'var(--accent)'};font-weight:500;">${esc(escTitle)}</div>`
            : ''
      }

      <div class="task-row-meta font-mono">
        <span>${esc(task.activeModel || task.activeAgent || 'queued')}</span>
        <span>${task.spentTokens ? `${(task.spentTokens / 1000).toFixed(1)}k tok` : `${task.eventCount || 0} ev`}</span>
      </div>
    </button>
  `;
}

/* ============================================================================
   PAGE 2: ORCA-GRADE LIVE TASK SESSION
   3-Zone Flush IDE Surface: Task Switcher Rail | Stage Accordions & Chat | Diff & Checks
   ============================================================================ */

function summarizeToolTarget(name, input) {
  if (!input || typeof input !== 'object') return name;
  const cmd = input.CommandLine || input.command || input.cmd;
  if (typeof cmd === 'string' && cmd.trim()) return cmd.trim();
  const filePath = input.Path || input.path || input.file_path || input.filePath || input.TargetFile;
  if (typeof filePath === 'string' && filePath.trim()) {
    const parts = filePath.split('/');
    return parts.slice(-3).join('/');
  }
  const query = input.Query || input.query || input.Pattern || input.pattern;
  if (typeof query === 'string' && query.trim()) return `"${query.trim()}"`;
  if (name === 'update_steps' && Array.isArray(input.steps)) {
    const done = input.steps.filter((s) => s.status === 'done').length;
    return `Checklist (${done}/${input.steps.length} done)`;
  }
  return name;
}

function toolIconSvg(kind) {
  if (kind === 'shell') return SVG_TERM;
  if (kind === 'edit') return SVG_EDIT;
  if (kind === 'search') return SVG_SEARCH;
  return SVG_FILE;
}

function toolVerb(name, kind) {
  const lower = String(name || '').toLowerCase();
  if (lower === 'update_steps') return 'Plan steps';
  if (kind === 'shell') return 'Run';
  if (lower.includes('write') || lower.includes('create')) return 'Write';
  if (kind === 'edit') return 'Edit';
  if (kind === 'search') return 'Search';
  if (kind === 'read') return 'Read';
  return name || 'Tool';
}

function isExplorationTool(tool) {
  return (tool.kind === 'read' || tool.kind === 'search') && tool.name !== 'update_steps';
}

function isInternalNoiseTool(name, outputSummary) {
  const n = String(name || '').toLowerCase();
  const out = String(outputSummary || '').toLowerCase();
  if (n === 'update_steps' || n === 'manage_task' || n === 'system_message') return true;
  if (out.startsWith('system_message (')) return true;
  return false;
}

function buildOrcaTimelineBlocks(events) {
  // 1. Pair tool.started with tool.completed, drop internal plumbing noise, coalesce deltas & thoughts
  const blocks = [];
  const toolMap = new Map();

  for (const ev of events) {
    const p = ev.payload;
    if (p.type === 'attempt.started' || p.type === 'diff.updated' || p.type === 'telemetry.usage') {
      continue;
    }
    if (p.type === 'attempt.ended' && (p.reason === 'completed' || p.reason === 'interrupted')) {
      continue;
    }

    if (p.type === 'thinking.delta') {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'thinking' && prev.turnId === p.turnId) {
        prev.text += p.text;
        continue;
      }
      blocks.push({ kind: 'thinking', turnId: p.turnId, text: p.text, ev });
      continue;
    }

    if (p.type === 'message.assistant.delta') {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'delta' && prev.turnId === p.turnId) {
        prev.text += p.text;
        continue;
      }
      blocks.push({ kind: 'delta', turnId: p.turnId, text: p.text, ev });
      continue;
    }

    if (p.type === 'message.assistant.completed') {
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].kind === 'delta' && blocks[i].turnId === p.turnId) {
          blocks.splice(i, 1);
          break;
        }
      }
      blocks.push({ kind: 'assistant', text: p.text, ev });
      continue;
    }

    if (p.type === 'message.user') {
      const raw = String(p.text || '');
      // Hide internal automated KV-packed stage prompts; show genuine user & steering turns cleanly
      if (raw.includes('## REPOSITORY MAP') || raw.includes('## TASK CONTRACT') || raw.includes('## SYSTEM ROLE')) {
        continue;
      }
      blocks.push({ kind: 'user', text: raw, ev });
      continue;
    }

    if (p.type === 'tool.started') {
      if (isInternalNoiseTool(p.name, '')) continue;
      const tObj = {
        kind: 'tool',
        toolCallId: p.toolCallId,
        name: p.name,
        toolKind: p.kind,
        input: p.input || {},
        status: 'running',
        outputSummary: '',
        exitCode: undefined,
        durationMs: undefined,
        ev,
      };
      toolMap.set(p.toolCallId, tObj);
      blocks.push(tObj);
      continue;
    }

    if (p.type === 'tool.completed') {
      const existing = toolMap.get(p.toolCallId);
      if (existing) {
        existing.status = p.status;
        existing.outputSummary = p.outputSummary || '';
        existing.exitCode = p.exitCode;
        existing.durationMs = p.durationMs;
      }
      // Ignore orphan tool.completed without a matching tool.started (e.g. legacy system_message frames)
      continue;
    }

    if (p.type === 'handoff.created') {
      blocks.push({ kind: 'relay', ev });
      continue;
    }

    if (p.type === 'attempt.ended' && p.error?.message && p.error.message !== 'interrupted') {
      blocks.push({ kind: 'error', text: p.error.message, ev });
    }
  }

  // 2. Group consecutive tool calls into ONE calm Antigravity / Orca collapsible activity run
  const grouped = [];
  for (const blk of blocks) {
    if (blk.kind === 'tool') {
      const prev = grouped[grouped.length - 1];
      if (prev && prev.kind === 'activity_run') {
        prev.items.push(blk);
        continue;
      }
      grouped.push({ kind: 'activity_run', items: [blk] });
    } else {
      grouped.push(blk);
    }
  }

  return grouped;
}

function renderActivityStepRow(t) {
  const verb = toolVerb(t.name, t.toolKind);
  const target = summarizeToolTarget(t.name, t.input);
  const dur = t.durationMs ? `${(t.durationMs / 1000).toFixed(1)}s` : '';
  const isErr = t.status === 'error';
  const isWrite = t.toolKind === 'edit';
  const rawFile = t.input?.Path || t.input?.path || t.input?.file_path || t.input?.filePath || t.input?.TargetFile || '';
  const diffTargetPath = typeof rawFile === 'string' ? rawFile.replace(/\\/g, '/').trim() : '';
  const detailsKey = `step:${t.toolCallId || `${t.ev?.seq || ''}:${t.name}`}`;

  const parts = [];
  if (t.input && Object.keys(t.input).length > 0 && t.toolKind === 'shell') {
    parts.push(`$ ${target}`);
  }
  if (t.outputSummary && !t.outputSummary.endsWith('(DONE)')) {
    parts.push(t.outputSummary);
  }
  const detailBody = parts.join('\n\n');

  return `
    <details class="ag-step" data-details-key="${esc(detailsKey)}" ${isErr ? 'open' : ''}>
      <summary>
        <span class="orca-tool-left">
          ${t.status === 'running' ? '<span class="spinner"></span>' : toolIconSvg(t.toolKind)}
          <span class="orca-tool-label">
            <span class="ag-verb">${esc(verb)}</span>
            <span class="ag-target font-mono">${esc(target)}</span>
          </span>
        </span>
        <span class="row">
          ${isWrite && diffTargetPath ? `<button class="ag-diff-link" data-open-file-diff="${esc(diffTargetPath)}" type="button">Diff →</button>` : ''}
          ${dur ? `<span class="font-mono subtle" style="font-size:10.5px;">${esc(dur)}</span>` : ''}
          ${isErr ? `<span class="tag err font-mono">exit ${t.exitCode ?? 1}</span>` : ''}
        </span>
      </summary>
      ${detailBody ? `<div class="orca-tool-body">${esc(detailBody)}</div>` : ''}
    </details>
  `;
}

function renderOrcaBlock(blk) {
  if (blk.kind === 'thinking') {
    const thinkKey = `think:${blk.turnId || blk.ev?.seq || blk.ev?.ts || ''}`;
    return `
      <details class="orca-think" data-details-key="${esc(thinkKey)}">
        <summary>
          <span class="orca-tool-left">${SVG_CHEVRON}<span>Thought process</span></span>
          <span class="font-mono subtle" style="font-size:10.5px;">${blk.text.length} chars</span>
        </summary>
        <div class="orca-think-body">${esc(blk.text)}</div>
      </details>
    `;
  }

  if (blk.kind === 'activity_run') {
    const items = blk.items;
    const running = items.some((t) => t.status === 'running');
    const reads = items.filter((t) => t.toolKind === 'read' || t.toolKind === 'search').length;
    const edits = items.filter((t) => t.toolKind === 'edit').length;
    const shells = items.filter((t) => t.toolKind === 'shell').length;
    const totalMs = items.reduce((acc, t) => acc + (t.durationMs || 0), 0);
    const runKey = `run:${items[0]?.toolCallId || items[0]?.ev?.seq || items.length}`;

    // If only 1-2 steps, render directly on the quiet vertical rail without an extra wrapper
    if (items.length <= 2) {
      return `<div class="ag-activity"><div class="ag-rail">${items.map(renderActivityStepRow).join('')}</div></div>`;
    }

    const summaryParts = [];
    if (edits) summaryParts.push(`${edits} file${edits === 1 ? '' : 's'} edited`);
    if (shells) summaryParts.push(`${shells} command${shells === 1 ? '' : 's'}`);
    if (reads) summaryParts.push(`${reads} read${reads === 1 ? '' : 's'}`);
    const summaryLine = summaryParts.join(' · ') || `${items.length} steps`;
    const durLabel = totalMs > 0 ? `${(totalMs / 1000).toFixed(1)}s` : '';

    return `
      <div class="ag-activity">
        <details class="ag-summary-toggle" data-details-key="${esc(runKey)}" ${running ? 'open' : ''}>
          <summary>
            <span class="orca-tool-left">
              ${running ? '<span class="spinner"></span>' : SVG_CHEVRON}
              <span>${running ? 'Working…' : `Worked through ${items.length} steps`} · <span class="font-mono">${esc(summaryLine)}</span></span>
            </span>
            ${durLabel ? `<span class="font-mono subtle" style="font-size:11px;">${esc(durLabel)}</span>` : ''}
          </summary>
          <div class="ag-rail">${items.map(renderActivityStepRow).join('')}</div>
        </details>
      </div>
    `;
  }

  if (blk.kind === 'user') {
    const isDiffComment = blk.text.startsWith('Inline Diff Review Comment');
    return `
      <div class="orca-user-turn">
        <div class="orca-turn-meta">
          <strong style="color:var(--fg-muted);">${isDiffComment ? 'Inline Diff Comment' : 'You'}</strong>
          <span class="font-mono">${esc((blk.ev.ts || '').slice(11, 16))}</span>
        </div>
        ${renderMarkdown(blk.text)}
      </div>
    `;
  }

  if (blk.kind === 'delta') {
    return `
      <div class="orca-agent-turn">
        <div class="orca-turn-meta">
          <span class="row"><span class="spinner"></span><strong>${esc(blk.ev.actor.agentName || 'Agent')}</strong><span class="font-mono">${esc(blk.ev.actor.model || '')}</span></span>
          <span class="font-mono">streaming</span>
        </div>
        ${renderMarkdown(blk.text)}
      </div>
    `;
  }

  if (blk.kind === 'assistant') {
    const isSystem = blk.ev.actor.kind === 'system';
    if (isSystem) {
      const isFail = blk.text.includes('(FAILED)') || blk.text.includes('rejected');
      return `
        <div class="orca-milestone ${isFail ? 'is-err' : 'is-ok'}">
          <span class="dot ${isFail ? 'err' : 'ok'}" style="margin-top:5px;"></span>
          <div style="flex:1;white-space:pre-wrap;">${esc(blk.text)}</div>
        </div>
      `;
    }
    return `
      <div class="orca-agent-turn">
        <div class="orca-turn-meta">
          <span class="row">
            <strong style="color:var(--fg-muted);">${esc(blk.ev.actor.agentName || 'Agent')}</strong>
            ${blk.ev.actor.model ? `<span class="font-mono">${esc(blk.ev.actor.model)}</span>` : ''}
          </span>
          <span class="font-mono">${esc((blk.ev.ts || '').slice(11, 16))}</span>
        </div>
        ${renderMarkdown(blk.text)}
      </div>
    `;
  }

  if (blk.kind === 'relay') {
    const p = blk.ev.payload;
    return `
      <div class="orca-milestone is-relay">
        <span class="dot warn" style="margin-top:5px;"></span>
        <div style="flex:1;">
          <strong>Quota Relay → ${esc(p.toDriver)}</strong> <span class="font-mono subtle">(${esc(p.checkpointCommit.slice(0, 8))})</span>
          <div style="margin-top:2px;">${esc(p.summary)}</div>
        </div>
      </div>
    `;
  }

  if (blk.kind === 'error') {
    return `
      <div class="orca-milestone is-err">
        <span class="dot err" style="margin-top:5px;"></span>
        <div class="font-mono" style="flex:1;font-size:11.5px;white-space:pre-wrap;">${esc(blk.text)}</div>
      </div>
    `;
  }

  return '';
}

function renderInteractiveDiffFile(file, taskId) {
  const lines = String(file.unifiedDiff || '').split('\n');
  let newLineNum = 0;

  const rowsHtml = lines
    .map((line) => {
      const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (hunkMatch) {
        newLineNum = Number(hunkMatch[1]) - 1;
        return `<div class="diff-line is-hunk"><span class="diff-gutter">…</span><span class="diff-text">${esc(line)}</span></div>`;
      }
      if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        return `<div class="diff-line is-hunk"><span class="diff-gutter"></span><span class="diff-text">${esc(line)}</span></div>`;
      }

      const isAdd = line.startsWith('+');
      const isDel = line.startsWith('-');
      if (!isDel) newLineNum += 1;
      const lineNo = !isDel ? newLineNum : '';
      const cls = isAdd ? 'is-add' : isDel ? 'is-del' : '';
      const textCls = isAdd ? 'diff-add' : isDel ? 'diff-del' : '';

      const isCommenting =
        ui.activeDiffComment &&
        ui.activeDiffComment.filePath === file.path &&
        ui.activeDiffComment.lineNumber === newLineNum &&
        !isDel;

      const commentBox = isCommenting
        ? `
          <form class="diff-inline-comment" id="diff-comment-form" data-task="${esc(taskId)}" data-file="${esc(file.path)}" data-line="${newLineNum}">
            <div class="row-between">
              <span class="font-mono" style="font-size:11px;color:var(--accent);">Comment on ${esc(file.path)}:${newLineNum}</span>
              <button class="btn ghost" style="height:20px;padding:0 5px;font-size:11px;" data-action="cancel-diff-comment" type="button">Cancel</button>
            </div>
            <textarea name="text" rows="2" required placeholder="Ask the Builder to adjust this line or pattern..."></textarea>
            <div class="row-between">
              <span class="subtle" style="font-size:11px;">Steers agent in this worktree</span>
              <button class="btn primary" type="submit">Send Comment</button>
            </div>
          </form>
        `
        : '';

      return `
        <div class="diff-line ${cls}">
          <span class="diff-gutter">
            ${
              !isDel && lineNo
                ? `<button class="diff-comment-btn" data-open-diff-comment="${esc(file.path)}" data-diff-line="${lineNo}" type="button" title="Comment on line ${lineNo}">+</button>`
                : ''
            }
            <span>${lineNo}</span>
          </span>
          <span class="diff-text ${textCls}">${esc(line)}</span>
        </div>
        ${commentBox}
      `;
    })
    .join('');

  return `
    <div class="diff-file-block" id="${esc(diffAnchorId(file.path))}">
      <div class="diff-file-head font-mono">
        <span>${esc(file.path)}</span>
        <span><span class="diff-add">+${file.additions}</span> <span class="diff-del">-${file.deletions}</span></span>
      </div>
      <div class="diff-lines">${rowsHtml}</div>
    </div>
  `;
}

function renderTaskSessionPage() {
  const task = ui.data.tasks.find((t) => t.id === ui.page.taskId);
  if (!task) {
    return `<div class="full-page"><div class="sub-topbar"><h1>Task not found</h1><button class="btn" data-go-home type="button">${SVG_BACK} Back</button></div></div>`;
  }

  const pipe = ui.data.pipelines[task.projectId]?.config;
  const stages = (pipe?.stages || []).filter((s) => s.enabled);
  const curIdx = stages.findIndex((s) => s.id === task.currentStageId);
  const diffFiles = ui.taskLiveDiff?.files || [];
  const models = ui.data.availableModels || [];
  const activeStageSpec = stages.find((s) => s.id === task.currentStageId);
  const activeComposerModel =
    ui.composerModel || task.activeModel || activeStageSpec?.agentBench?.[0]?.model || models[0]?.id || '';
  const defaultMode = task.currentStageId === 'plan' || task.currentStageId === 'review' ? 'plan' : 'accept-edits';
  const activeComposerMode = ui.composerMode || defaultMode;

  // Group task events chronologically by SDLC stage for Orca Collapsible Stage Accordions
  const stageBuckets = [];
  const bucketByStage = new Map();
  for (const ev of ui.taskEvents) {
    const sid = ev.stageId || 'build';
    let b = bucketByStage.get(sid);
    if (!b) {
      const stageMeta = stages.find((s) => s.id === sid);
      b = {
        stageId: sid,
        stageName: stageMeta?.name || (sid === 'deploy' ? 'Deploy & Merge' : sid),
        events: [],
        toolCount: 0,
        tokens: 0,
        cacheTokens: 0,
        agentLabel: '',
      };
      bucketByStage.set(sid, b);
      stageBuckets.push(b);
    }
    b.events.push(ev);
    if (ev.payload.type === 'tool.started') b.toolCount += 1;
    if (ev.payload.type === 'telemetry.usage') {
      b.tokens += (ev.payload.inputTokens || 0) + (ev.payload.outputTokens || 0);
      b.cacheTokens += ev.payload.cacheReadTokens || 0;
    }
    if (ev.actor.kind === 'agent' && (ev.actor.model || ev.actor.agentName)) {
      b.agentLabel = ev.actor.model || ev.actor.agentName;
    }
  }

  const accordionsHtml = stageBuckets
    .map((bucket, idx) => {
      const accKey = `${task.id}:${bucket.stageId}`;
      const isLast = idx === stageBuckets.length - 1;
      const isCurrent = bucket.stageId === task.currentStageId;
      const defaultOpen = isCurrent || isLast;
      const isOpen = ui.stageAccordions[accKey] !== undefined ? ui.stageAccordions[accKey] : defaultOpen;
      const isDone = task.status === 'shipped' || (!isCurrent && !isLast);

      // Separate main-lane events vs parallel sub-agent lanes (e.g. concurrent Review specialists)
      const laneIds = [...new Set(bucket.events.map((e) => e.laneId || 'main'))];
      const subLanes = laneIds.filter((id) => id !== 'main');

      let bodyContent = '';
      if (isOpen) {
        const mainEvents = bucket.events.filter((e) => (e.laneId || 'main') === 'main');
        const mainBlocks = buildOrcaTimelineBlocks(mainEvents);
        bodyContent += mainBlocks.map(renderOrcaBlock).join('');

        if (subLanes.length > 0) {
          bodyContent += `
            <div class="subagent-lanes">
              ${subLanes
                .map((lid) => {
                  const lEvs = bucket.events.filter((e) => e.laneId === lid);
                  const agentEv = lEvs.find((e) => e.actor.kind === 'agent');
                  const laneBlocks = buildOrcaTimelineBlocks(lEvs);
                  const hasCompleted = lEvs.some((e) => e.payload.type === 'message.assistant.completed');
                  return `
                    <div class="subagent-lane">
                      <div class="subagent-lane-head">
                        <span class="row">
                          ${hasCompleted ? `<span class="dot ok"></span>` : '<span class="spinner"></span>'}
                          <strong>${esc(agentEv?.actor.agentName || lid)}</strong>
                        </span>
                        <span class="font-mono subtle" style="font-size:10.5px;">${esc(agentEv?.actor.model || '')}</span>
                      </div>
                      <div class="subagent-lane-body">
                        ${laneBlocks.map(renderOrcaBlock).join('') || '<div class="muted" style="font-size:12px;">Running review lane...</div>'}
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          `;
        }
      }

      return `
        <section class="stage-section ${isOpen ? 'is-open' : ''}">
          <div class="stage-divider-row">
            <button class="stage-divider-btn" data-toggle-stage-acc="${esc(accKey)}" type="button">
              <span class="stage-chev">${SVG_CHEVRON}</span>
              ${
                isCurrent && task.isLiveRunning
                  ? '<span class="spinner"></span>'
                  : isDone
                    ? `<span style="color:var(--ok);display:inline-flex;">${SVG_CHECK}</span>`
                    : '<span class="dot accent"></span>'
              }
              <strong style="color:var(--fg);">${esc(bucket.stageName)}</strong>
              ${bucket.agentLabel ? `<span class="font-mono">${esc(bucket.agentLabel)}</span>` : ''}
              ${bucket.tokens > 0 ? `<span class="font-mono subtle">· ${(bucket.tokens / 1000).toFixed(1)}k tok</span>` : ''}
            </button>
          </div>
          ${isOpen ? bodyContent : ''}
        </section>
      `;
    })
    .join('');

  const escalationsHtml = ui.taskEscalations
    .map((escObj) => {
      const tone = escObj.glowKind === 'amber_decision' ? 'warn' : escObj.glowKind === 'rose_alert' ? 'err' : 'accent';
      return `
        <div class="escalation-strip ${tone}">
          <div class="row-between">
            <strong>${esc(escObj.title)}</strong>
            <span class="tag font-mono">${esc(escObj.kind)}</span>
          </div>
          <div style="white-space:pre-wrap;font-size:12.5px;">${esc(escObj.promptMd)}</div>
          <div class="row wrap">
            ${(escObj.options || [])
              .map((opt) => {
                if (opt.id === 'approve') {
                  return `<button class="btn primary" data-task-action="approve_advance" data-task="${esc(task.id)}" type="button">${esc(opt.label)}</button>`;
                }
                if (opt.id === 'bounce_build') {
                  return `<button class="btn" data-task-action="bounce_build" data-task="${esc(task.id)}" type="button">${esc(opt.label)}</button>`;
                }
                if (opt.id === 'retry') {
                  return `<button class="btn primary" data-task-action="retry_stage" data-task="${esc(task.id)}" type="button">${esc(opt.label)}</button>`;
                }
                if (opt.id === 'resume_quota_now') {
                  return `<button class="btn primary" data-task-action="resume_quota_now" data-task="${esc(task.id)}" type="button">${esc(opt.label)}</button>`;
                }
                if (opt.id === 'cancel_auto_resume') {
                  return `<button class="btn ghost" data-task-action="cancel_auto_resume" data-task="${esc(task.id)}" type="button">${esc(opt.label)}</button>`;
                }
                return `<button class="btn primary" data-resolve-esc="${esc(escObj.id)}" data-task="${esc(task.id)}" data-answer="${esc(opt.label)}" type="button">${esc(opt.label)}</button>`;
              })
              .join('')}
            ${
              escObj.kind === 'quota_reset' && task.quotaSchedule
                ? `<span class="tag warn font-mono" data-countdown-iso="${esc(task.quotaSchedule.resumeAt)}" data-countdown-prefix="Auto-resumes in ">Auto-resumes in ${formatCountdown(task.quotaSchedule.resumeAt)}</span>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  const tasteStrip = ui.tasteProposal
    ? `
      <div class="escalation-strip accent">
        <div class="row-between">
          <span>Pin steering preference to global User Taste? <strong>“${esc(ui.tasteProposal)}”</strong></span>
          <div class="row">
            <button class="btn primary" data-action="save-taste-proposal" type="button">Pin to Taste</button>
            <button class="btn ghost" data-action="dismiss-taste-proposal" type="button">Dismiss</button>
          </div>
        </div>
      </div>
    `
    : '';

  // Checks & Shell Verification Tab
  const shellRuns = [];
  const startedTools = new Map();
  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  const preGateMsgs = [];
  for (const ev of ui.taskEvents) {
    if (ev.payload.type === 'tool.started') {
      startedTools.set(ev.payload.toolCallId, ev.payload);
    } else if (ev.payload.type === 'tool.completed') {
      const st = startedTools.get(ev.payload.toolCallId);
      if (st?.kind === 'shell') {
        shellRuns.push({
          cmd: summarizeToolTarget(st.name, st.input),
          status: ev.payload.status,
          exitCode: ev.payload.exitCode ?? 0,
          durationMs: ev.payload.durationMs,
          output: ev.payload.outputSummary || '',
        });
      }
    } else if (ev.payload.type === 'telemetry.usage') {
      totalIn += ev.payload.inputTokens || 0;
      totalOut += ev.payload.outputTokens || 0;
      totalCache += ev.payload.cacheReadTokens || 0;
    } else if (
      ev.actor.kind === 'system' &&
      ev.payload.type === 'message.assistant.completed' &&
      ev.payload.text.startsWith('0-Token Deterministic Pre-Gate')
    ) {
      preGateMsgs.push(ev.payload.text);
    }
  }

  let sideBodyHtml = '';
  if (ui.taskSideTab === 'diff') {
    sideBodyHtml =
      diffFiles.length === 0
        ? `<div class="empty-cell">No file changes recorded for <span class="font-mono">${esc(task.worktreeBranch || task.id)}</span> yet.<br/><br/><button class="btn" data-action="refresh-diff" data-task="${esc(task.id)}" type="button">Refresh git diff</button></div>`
        : `
          <div class="diff-summary-bar">
            ${diffFiles
              .map(
                (f) => `
              <button class="diff-file-chip font-mono" data-jump-diff="${esc(diffAnchorId(f.path))}" type="button">
                <span>${esc(f.path.split('/').pop())}</span>
                <span class="diff-add">+${f.additions}</span>
                ${f.deletions ? `<span class="diff-del">-${f.deletions}</span>` : ''}
              </button>
            `,
              )
              .join('')}
          </div>
          ${diffFiles.map((f) => renderInteractiveDiffFile(f, task.id)).join('')}
        `;
  } else if (ui.taskSideTab === 'checks') {
    sideBodyHtml = `
      <div class="settings-section" style="padding:14px;">
        <h2>Telemetry Summary</h2>
        <div class="flat-table-row"><span class="muted">Input / Output Tokens</span><span class="font-mono">${totalIn.toLocaleString()} / ${totalOut.toLocaleString()}</span></div>
        <div class="flat-table-row"><span class="muted">KV Cache Read Tokens</span><span class="font-mono">${totalCache.toLocaleString()}</span></div>
        <div class="flat-table-row"><span class="muted">Events Recorded</span><span class="font-mono">${ui.taskEvents.length}</span></div>
      </div>
      <div class="settings-section" style="padding:14px;">
        <h2>0-Token Pre-Gate Checks (${preGateMsgs.length})</h2>
        ${
          preGateMsgs.length === 0
            ? '<div class="muted" style="font-size:12px;">Pre-Gate runs automatically on entry to Review.</div>'
            : preGateMsgs.map((m) => `<pre class="orca-tool-body" style="margin:0;">${esc(m)}</pre>`).join('')
        }
      </div>
      <div class="settings-section" style="padding:14px;">
        <h2>Shell Commands Executed (${shellRuns.length})</h2>
        ${
          shellRuns.length === 0
            ? '<div class="muted" style="font-size:12px;">No shell commands run yet.</div>'
            : shellRuns
                .map(
                  (r, idx) => `
              <details class="orca-tool" data-details-key="${esc(`shell:${idx}:${r.cmd}`)}">
                <summary>
                  <span class="orca-tool-left">${SVG_TERM}<span class="font-mono orca-tool-label">${esc(r.cmd)}</span></span>
                  <span class="tag ${r.status === 'error' ? 'err' : 'ok'} font-mono">exit ${r.exitCode}</span>
                </summary>
                <div class="orca-tool-body">${esc(r.output)}</div>
              </details>
            `,
                )
                .join('')
        }
      </div>
    `;
  } else if (ui.taskSideTab === 'contract') {
    sideBodyHtml = `
      <div class="settings-section" style="padding:14px;">
        <h2>Task Contract</h2>
        ${renderMarkdown(task.goal)}
        ${
          Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length > 0
            ? `
          <div style="margin-top:6px;">
            <strong style="font-size:12px;">Acceptance Criteria</strong>
            ${task.acceptanceCriteria
              .map(
                (ac) => `<div class="flat-table-row"><span class="tag font-mono">${esc(ac.reqCode)}</span><span style="flex:1;font-size:12px;">${esc(ac.statement)}</span></div>`,
              )
              .join('')}
          </div>
        `
            : ''
        }
        <div class="flat-table-row"><span class="muted">Worktree</span><span class="font-mono" style="font-size:11px;">${esc(task.worktreePath || 'pruned after merge')}</span></div>
        <div class="flat-table-row"><span class="muted">Branch</span><span class="font-mono">${esc(task.worktreeBranch || '-')}</span></div>
        <div class="flat-table-row"><span class="muted">Base Commit</span><span class="font-mono">${esc((task.baseCommit || '').slice(0, 10) || '-')}</span></div>
        <div class="flat-table-row"><span class="muted">Allocated Port</span><span class="font-mono">${task.ports?.PORT ? `:${task.ports.PORT}` : '-'}</span></div>
        <div class="flat-table-row"><span class="muted">Allowed Paths</span><span class="font-mono">${esc((task.allowedPaths || []).join(', '))}</span></div>
        <div style="padding-top:8px;">
          <button class="btn danger" data-action="delete-task" data-task="${esc(task.id)}" type="button">Delete Task &amp; Prune Worktree</button>
        </div>
      </div>
    `;
  } else {
    sideBodyHtml = `
      <div class="settings-section" style="padding:14px;">
        <h2>Ask Product Manager (ask_pm)</h2>
        <p class="muted" style="margin:0;font-size:12px;">Code-enforced PM Router: technical architecture questions are blocked by the Architecture Firewall; product ambiguities check Product Memory or suspend the Builder and escalate cleanly to human review.</p>
        <form id="ask-pm-test-form" data-task="${esc(task.id)}" style="display:flex;flex-direction:column;gap:8px;">
          <input type="text" name="question" required placeholder="Ask a product question..." />
          <button class="btn primary" type="submit">Invoke ask_pm()</button>
        </form>
      </div>
    `;
  }

  const railTasks = ui.data.tasks || [];
  const activeAgentLabel = task.activeAgent || activeStageSpec?.agentBench?.[0]?.id || 'agy';
  const activeModelLabel = task.activeModel || activeStageSpec?.agentBench?.[0]?.model || activeComposerModel || 'default';
  const createdPr = ui.taskCreatedPrs[task.id] || (task.prUrl ? { prUrl: task.prUrl, prNumber: task.prNumber, branch: task.worktreeBranch } : null);
  const safePrHref = createdPr?.prUrl ? safeExternalUrl(createdPr.prUrl) : '';

  return `
    <div class="full-page">
      <div class="sub-topbar">
        <div class="row wrap" style="min-width:0;">
          <button class="btn ghost" data-go-home type="button">${SVG_BACK}<span>Board</span></button>
          <button class="icon-btn" data-action="toggle-session-rail" type="button" title="Toggle task list sidebar" aria-label="Toggle task list sidebar">${SVG_RAIL}</button>
          <span class="sep">/</span>
          <span class="font-mono subtle">${esc(task.id)}</span>
          <h1>${esc(task.title)}</h1>
          <span class="agent-identity-pill" title="Active coding agent and model">
            ${task.isLiveRunning ? '<span class="spinner"></span>' : `<span class="dot ${task.status === 'shipped' ? 'ok' : task.needsHuman ? 'warn' : 'ok'}"></span>`}
            <strong>${esc(activeAgentLabel)}</strong>
            <span class="sep">·</span>
            <span class="model-name">${esc(activeModelLabel)}</span>
          </span>
          ${task.worktreeBranch ? `<span class="tag font-mono">${SVG_BRANCH} ${esc(task.worktreeBranch)}</span>` : ''}
        </div>
        <div class="row wrap">
          ${
            task.worktreeBranch
              ? `<button class="btn" data-action="open-create-pr" data-task="${esc(task.id)}" type="button">Create GitHub PR</button>`
              : ''
          }
          <button
            class="btn ${ui.inspectorOpen && ui.taskSideTab === 'diff' ? 'is-active' : ''}"
            data-toggle-inspector="diff"
            type="button"
            title="Open or close Diff & Inspector drawer"
          >
            ${SVG_DIFF}<span>Diff (${diffFiles.length})</span>
          </button>
          <button
            class="btn ghost ${ui.inspectorOpen && ui.taskSideTab !== 'diff' ? 'is-active' : ''}"
            data-toggle-inspector="checks"
            type="button"
            title="Open Checks, Contract & ask_pm()"
          >Details</button>
          ${
            !task.isLiveRunning && task.status !== 'shipped'
              ? `<button class="btn" data-task-action="retry_stage" data-task="${esc(task.id)}" type="button">Run Stage</button>`
              : ''
          }
          ${
            task.status !== 'shipped'
              ? `
            <button class="btn primary" data-task-action="approve_advance" data-task="${esc(task.id)}" type="button">
              ${task.currentStageId === 'review' ? 'Approve & Merge' : 'Advance →'}
            </button>
          `
              : '<span class="tag ok">Merged</span>'
          }
        </div>
      </div>

      <div class="session-split">
        <aside class="session-rail ${ui.sessionRailOpen ? '' : 'is-collapsed'}" aria-label="Task Switcher">
          <div class="session-rail-head">
            <span>Sessions (${railTasks.length})</span>
          </div>
          <div class="session-rail-list">
            ${railTasks
              .map((t) => {
                const active = t.id === task.id;
                const warn = t.needsHuman && !active;
                return `
                  <button class="rail-task-item ${active ? 'is-active' : ''} ${warn ? 'is-warn' : ''}" data-open-task="${esc(t.id)}" type="button">
                    <div class="row-between font-mono" style="font-size:10.5px;">
                      <span class="row">
                        ${t.isLiveRunning ? '<span class="spinner"></span>' : `<span class="dot ${t.needsHuman ? 'warn' : t.status === 'shipped' ? 'ok' : ''}"></span>`}
                        <span>${esc(t.id)}</span>
                      </span>
                      <span class="subtle">${esc(t.currentStageId)}</span>
                    </div>
                    <span class="rail-task-title">${esc(t.title)}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </aside>

        <section class="session-main">
          <div class="session-stream" id="session-stream">
            <div class="chat-canvas">
              ${
                safePrHref
                  ? `<div class="pr-banner"><span>GitHub PR ${createdPr.prNumber ? `#${esc(createdPr.prNumber)}` : ''} created${createdPr.branch ? ` from <span class="font-mono">${esc(createdPr.branch)}</span>` : ''}</span><a href="${esc(safePrHref)}" target="_blank" rel="noopener noreferrer">View Pull Request →</a></div>`
                  : ''
              }
              ${
                ui.taskEventsTruncated > 0
                  ? `<div class="events-cap-notice font-mono">Showing latest ${ui.taskEvents.length} of ${ui.taskEventsTotalCount} events (${ui.taskEventsTruncated} older events hidden for performance)</div>`
                  : ''
              }
              ${escalationsHtml}
              ${tasteStrip}
              ${accordionsHtml || '<div class="empty-cell">No messages yet. Type below to prompt or steer this agent in its isolated git worktree.</div>'}
            </div>
          </div>

          <div class="orca-composer-wrap">
            <form class="orca-composer-box" id="task-steer-form" data-task="${esc(task.id)}">
              <textarea
                name="text"
                id="task-steer-input"
                rows="2"
                required
                placeholder="${task.isLiveRunning ? `Steer ${esc(activeAgentLabel)} (${esc(activeModelLabel)})… (Cmd+Enter)` : `Message ${esc(activeAgentLabel)} (${esc(activeModelLabel)})… (Cmd+Enter)`}"
              ></textarea>
              <div class="orca-composer-bar">
                <div class="row wrap">
                  <select id="composer-model-select" class="composer-select font-mono" title="Model for next turn">
                    ${
                      models.length > 0
                        ? models
                            .map(
                              (m) =>
                                `<option value="${esc(m.id)}" ${m.id === activeComposerModel ? 'selected' : ''}>${esc(m.label)}</option>`,
                            )
                            .join('')
                        : `<option value="${esc(activeComposerModel)}">${esc(activeComposerModel || 'default')}</option>`
                    }
                  </select>
                  <select id="composer-mode-select" class="composer-select font-mono" title="Execution mode">
                    <option value="plan" ${activeComposerMode === 'plan' ? 'selected' : ''}>Plan</option>
                    <option value="accept-edits" ${activeComposerMode === 'accept-edits' ? 'selected' : ''}>Accept Edits</option>
                    <option value="auto" ${activeComposerMode === 'auto' ? 'selected' : ''}>Auto</option>
                  </select>
                  <button class="btn ghost" style="height:24px;font-size:11.5px;" data-task-action="swap_agent" data-task="${esc(task.id)}" type="button" title="Checkpoint worktree and hand off to next CLI">Swap CLI</button>
                </div>
                <div class="row">
                  ${
                    task.isLiveRunning
                      ? `<button class="btn danger" data-task-action="abort" data-task="${esc(task.id)}" type="button">${SVG_STOP}<span>Stop</span></button>`
                      : ''
                  }
                  <button class="btn primary" type="submit">${task.isLiveRunning ? 'Steer' : 'Send'}</button>
                </div>
              </div>
            </form>
          </div>
        </section>

        <aside class="session-side ${ui.inspectorOpen ? '' : 'is-closed'}" aria-label="Diff & Inspector Drawer">
          <div class="side-tabs">
            <div class="row">
              <button class="side-tab ${ui.taskSideTab === 'diff' ? 'is-active' : ''}" data-task-side-tab="diff" type="button">Diff (${diffFiles.length})</button>
              <button class="side-tab ${ui.taskSideTab === 'checks' ? 'is-active' : ''}" data-task-side-tab="checks" type="button">Checks (${shellRuns.length})</button>
              <button class="side-tab ${ui.taskSideTab === 'contract' ? 'is-active' : ''}" data-task-side-tab="contract" type="button">Contract</button>
              <button class="side-tab ${ui.taskSideTab === 'askpm' ? 'is-active' : ''}" data-task-side-tab="askpm" type="button">ask_pm()</button>
            </div>
            <div class="row">
              ${
                ui.taskSideTab === 'diff'
                  ? `<button class="btn ghost" style="height:22px;padding:0 6px;font-size:11px;" data-action="refresh-diff" data-task="${esc(task.id)}" type="button">Refresh</button>`
                  : ''
              }
              <button class="icon-btn" data-action="close-inspector" type="button" title="Close drawer (Esc)">${SVG_CLOSE}</button>
            </div>
          </div>
          <div class="side-body">${sideBodyHtml}</div>
        </aside>
      </div>
    </div>
  `;
}

/* ============================================================================
   PAGE 3: VISUAL DIAGRAMMATIC FACTORY WORKFLOW STUDIO (Zero YAML)
   Drag-and-drop stage nodes, drag-to-connect Bezier & bounded retry-loop edges,
   live Tarjan SCC Static Graph Compiler validation, and right Stage/Edge Inspector.
   ============================================================================ */

let wfAutosaveTimer = null;
let wfSaveInFlight = false;
let wfEditRevision = 0;
let wfSavedRevision = 0;
let wfSaveQueued = false;

window.addEventListener('beforeunload', (e) => {
  if (ui.wfDraft?.dirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function confirmLeaveWorkflowIfDirty() {
  if (ui.page.kind !== 'stage' || !ui.wfDraft?.dirty) return true;
  const saved = await saveWorkflowDraftNow({ silent: true });
  if (saved && !ui.wfDraft?.dirty) return true;
  const errs = getWorkflowValidationErrors(ui.wfDraft.config);
  const reason =
    errs.length > 0
      ? `The workflow has ${errs.length} graph validation issue${errs.length === 1 ? '' : 's'} blocking auto-save:\n${errs.map((e) => `• [${e.code}] ${e.message}`).join('\n')}`
      : 'Your latest workflow changes could not be saved to the daemon.';
  return showConfirmDialog({
    title: 'Discard Unsaved Workflow Changes?',
    message: `${reason}\n\nDiscard these changes and leave Workflow Studio?`,
    confirmLabel: 'Discard & Leave',
    danger: true,
  });
}

function getWorkflowValidationErrors(rawCfg) {
  const errs = [...validateDraftGraph(rawCfg)];
  for (const s of rawCfg.stages || []) {
    if (!s.enabled) continue;
    const loops = Number(s.maxLoops);
    if (!Number.isFinite(loops) || loops < 1 || loops > 5) {
      errs.push({
        code: 'INVALID_MAX_LOOPS',
        message: `Stage "${s.name || s.id}" maxLoops must be between 1 and 5.`,
      });
    }
    const tokens = Number(s.maxTokens);
    if (!Number.isFinite(tokens) || tokens < 1000) {
      errs.push({
        code: 'INVALID_MAX_TOKENS',
        message: `Stage "${s.name || s.id}" token cap must be at least 1000.`,
      });
    }
  }
  return errs;
}

function updateWorkflowValidationUi() {
  if (ui.page.kind !== 'stage' || !ui.wfDraft) return [];
  const cfg = ui.wfDraft.config;
  const validationErrors = getWorkflowValidationErrors(cfg);
  const isValid = validationErrors.length === 0;

  const validityTag = document.getElementById('wf-validity-tag');
  if (validityTag) {
    validityTag.className = `tag ${isValid ? 'ok' : 'err'} font-mono`;
    validityTag.textContent = isValid
      ? '✓ Graph Valid'
      : `${validationErrors.length} Graph Issue${validationErrors.length === 1 ? '' : 's'}`;
  }

  const saveBtn = document.querySelector('[data-wf-action="save-workflow"]');
  if (saveBtn) {
    saveBtn.disabled = !isValid;
  }

  const subTopbar = document.querySelector('.full-page > .sub-topbar');
  let banner = document.querySelector('.wf-validation-banner');
  if (!isValid) {
    const html = validationErrors.map((e) => `<span>[${esc(e.code)}] ${esc(e.message)}</span>`).join('');
    if (!banner && subTopbar) {
      banner = document.createElement('div');
      banner.className = 'wf-validation-banner font-mono';
      subTopbar.insertAdjacentElement('afterend', banner);
    }
    if (banner) banner.innerHTML = html;
    if (ui.wfDraft.dirty) {
      updateWorkflowStatusBadge(`v${ui.wfDraft.versionNum} · blocked (${validationErrors.length} issue${validationErrors.length === 1 ? '' : 's'})`);
    }
  } else {
    if (banner) banner.remove();
    if (ui.wfDraft.dirty && !wfSaveInFlight) {
      updateWorkflowStatusBadge(`v${ui.wfDraft.versionNum} · unsaved`);
    }
  }
  return validationErrors;
}

function sanitizeWorkflowConfigForSave(rawCfg) {
  const cfg = structuredClone(rawCfg);
  cfg.stages = (cfg.stages || []).map((s, i) => ({
    ...s,
    name: String(s.name || '').trim() || s.id,
    order: i,
    maxLoops: Math.min(5, Math.max(1, Math.round(Number(s.maxLoops) || 1))),
    maxTokens: Math.max(1000, Math.round(Number(s.maxTokens) || 24000)),
    maxUsd: Math.max(0.01, Number(s.maxUsd) || 1.0),
    preGateCommands: (s.preGateCommands || [])
      .map((c) => ({ name: String(c.name || '').trim(), command: String(c.command || '').trim() }))
      .filter((c) => c.name && c.command),
    subagents: (s.subagents || []).map((sub, idx) => ({
      ...sub,
      name: String(sub.name || '').trim() || `Specialist #${idx + 1}`,
      instructions: String(sub.instructions || ''),
      model: sub.model ? String(sub.model).trim() || undefined : undefined,
      skillIds: Array.isArray(sub.skillIds) ? sub.skillIds : [],
      mcpConnectorIds: Array.isArray(sub.mcpConnectorIds) ? sub.mcpConnectorIds : [],
    })),
  }));
  return cfg;
}

function updateWorkflowStatusBadge(text) {
  const badge = document.getElementById('wf-version-tag');
  if (badge) badge.textContent = text;
}

async function saveWorkflowDraftNow({ silent = false } = {}) {
  if (wfAutosaveTimer) {
    clearTimeout(wfAutosaveTimer);
    wfAutosaveTimer = null;
  }
  if (!ui.wfDraft) return false;
  if (wfSaveInFlight) {
    wfSaveQueued = true;
    return false;
  }

  const draft = ui.wfDraft;
  const projectId = draft.projectId;
  const revisionAtStart = wfEditRevision;
  const errs = getWorkflowValidationErrors(draft.config);
  if (errs.length > 0) {
    updateWorkflowStatusBadge(`v${draft.versionNum} · blocked (${errs.length} issue${errs.length === 1 ? '' : 's'})`);
    updateWorkflowValidationUi();
    if (!silent) toast(errs.map((e) => `[${e.code}] ${e.message}`).join('; '), 'warn');
    return false;
  }
  const sanitized = sanitizeWorkflowConfigForSave(draft.config);

  wfSaveInFlight = true;
  updateWorkflowStatusBadge(`v${draft.versionNum} · saving…`);
  let succeeded = false;
  try {
    const changeSummary = `Updated visual workflow (${sanitized.stages.length} stages, ${sanitized.edges.length} edges)`;
    const res = await api(`/api/pipeline/${encodeURIComponent(projectId)}`, {
      method: 'PUT',
      body: JSON.stringify({ config: sanitized, changeSummary }),
    });
    if (ui.data?.pipelines) {
      ui.data.pipelines[projectId] = {
        versionNum: res.versionNum,
        canUndo: true,
        changeSummary,
        config: res.config || sanitized,
      };
    }
    wfSavedRevision = revisionAtStart;
    if (ui.wfDraft && ui.wfDraft.projectId === projectId) {
      ui.wfDraft.versionNum = res.versionNum;
      if (revisionAtStart === wfEditRevision) {
        ui.wfDraft.dirty = false;
        updateWorkflowStatusBadge(`v${res.versionNum} · saved`);
      } else {
        ui.wfDraft.dirty = true;
        updateWorkflowStatusBadge(`v${res.versionNum} · unsaved`);
      }
    }
    if (!silent) toast(`Saved workflow v${res.versionNum}`);
    succeeded = true;
    return true;
  } catch (err) {
    updateWorkflowStatusBadge(`v${draft.versionNum} · save failed`);
    toast(`Save failed: ${err.message}`, 'warn');
    return false;
  } finally {
    wfSaveInFlight = false;
    if (wfSaveQueued && ui.wfDraft?.dirty) {
      wfSaveQueued = false;
      void saveWorkflowDraftNow({ silent: true });
    } else if (succeeded && ui.wfDraft?.dirty && wfSavedRevision < wfEditRevision) {
      void saveWorkflowDraftNow({ silent: true });
    }
  }
}

function markWorkflowDirty() {
  if (!ui.wfDraft) return;
  wfEditRevision += 1;
  ui.wfDraft.dirty = true;
  updateWorkflowValidationUi();
  if (wfAutosaveTimer) clearTimeout(wfAutosaveTimer);
  wfAutosaveTimer = setTimeout(() => {
    wfAutosaveTimer = null;
    void saveWorkflowDraftNow({ silent: true });
  }, 700);
}

function ensureWorkflowDraft(projectId, initialStageId) {
  const pipeEntry = ui.data.pipelines[projectId];
  if (!pipeEntry?.config) return null;
  if (!ui.wfDraft || ui.wfDraft.projectId !== projectId || (!ui.wfDraft.dirty && ui.wfDraft.versionNum !== pipeEntry.versionNum)) {
    const cloned = ensureStagePositions(structuredClone(pipeEntry.config));
    ui.wfDraft = {
      projectId,
      versionNum: pipeEntry.versionNum,
      config: cloned,
      dirty: false,
    };
    ui.wfCanvas.selectedStageId =
      initialStageId && cloned.stages.some((s) => s.id === initialStageId)
        ? initialStageId
        : cloned.stages[0]?.id || null;
    ui.wfCanvas.selectedEdgeId = null;
  }
  return ui.wfDraft;
}

function renderWorkflowStudioPage() {
  const projectId = ui.page.projectId || ui.activeProjectId || ui.data.projects[0]?.id;
  const pipeEntry = ui.data.pipelines[projectId];
  const draft = ensureWorkflowDraft(projectId, ui.page.stageId);
  if (!draft || !pipeEntry) {
    return `<div class="full-page"><div class="sub-topbar"><h1>Pipeline not found</h1><button class="btn" data-go-home type="button">${SVG_BACK} Back</button></div></div>`;
  }

  const cfg = draft.config;
  const validationErrors = getWorkflowValidationErrors(cfg);
  const isValid = validationErrors.length === 0;
  const models = ui.data.availableModels || [];
  const projects = ui.data.projects || [];
  const selStage = getSelectedWorkflowStage();
  const selEdge = getSelectedWorkflowEdge();

  let inspectorTitle = 'Workflow Overview';
  let inspectorHtml = '';

  if (selEdge) {
    inspectorTitle = 'Edge Routing';
    const fromName = cfg.stages.find((s) => s.id === selEdge.fromStageId)?.name || selEdge.fromStageId;
    const toName =
      selEdge.toStageId === '__complete__'
        ? 'Shipped / Complete'
        : cfg.stages.find((s) => s.id === selEdge.toStageId)?.name || selEdge.toStageId;
    inspectorHtml = `
      <section class="settings-section">
        <h2>${esc(fromName)} → ${esc(toName)}</h2>
        <div class="flat-table-row">
          <span class="muted">Edge ID</span>
          <span class="font-mono subtle">${esc(selEdge.id)}</span>
        </div>
        <label class="field">
          <span>Routing Condition</span>
          <select id="wf-edge-condition">
            <option value="on_pass" ${selEdge.condition === 'on_pass' ? 'selected' : ''}>on_pass (Forward on success)</option>
            <option value="on_fail_retryable" ${selEdge.condition === 'on_fail_retryable' ? 'selected' : ''}>on_fail_retryable (Bounded retry loop)</option>
            <option value="on_exhausted" ${selEdge.condition === 'on_exhausted' ? 'selected' : ''}>on_exhausted (Escape when maxLoops reached)</option>
            <option value="always" ${selEdge.condition === 'always' ? 'selected' : ''}>always</option>
          </select>
        </label>
        <label class="field">
          <span>Target Node</span>
          <select id="wf-edge-target">
            ${cfg.stages
              .filter((s) => s.id !== selEdge.fromStageId)
              .map((s) => `<option value="${esc(s.id)}" ${selEdge.toStageId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`)
              .join('')}
            <option value="__complete__" ${selEdge.toStageId === '__complete__' ? 'selected' : ''}>Shipped / Complete</option>
            <option value="__escalate__" ${selEdge.toStageId === '__escalate__' ? 'selected' : ''}>Escalate to Human</option>
          </select>
        </label>
        <div style="padding-top:6px;">
          <button class="btn danger" data-wf-action="delete-edge" type="button">Delete Edge</button>
        </div>
      </section>
    `;
  } else if (selStage) {
    inspectorTitle = `Stage: ${selStage.name}`;
    const isEntry = cfg.entryStageId === selStage.id;
    const outEdges = (cfg.edges || []).filter((e) => e.fromStageId === selStage.id);
    inspectorHtml = `
      <section class="settings-section">
        <div class="row-between">
          <h2>Identity &amp; Gate</h2>
          <div class="row">
            <label class="row" style="font-size:11.5px;cursor:pointer;">
              <input type="checkbox" id="wf-stage-enabled" ${selStage.enabled ? 'checked' : ''} />
              <span>Enabled</span>
            </label>
            ${
              !isEntry
                ? `<button class="btn ghost" style="height:22px;font-size:11px;" data-wf-action="set-entry" type="button">Set Entry</button>`
                : '<span class="tag accent">Entry</span>'
            }
          </div>
        </div>
        <div class="row wrap" style="gap:4px;">
          <span class="subtle" style="font-size:11px;margin-right:2px;">Quick setup:</span>
          ${['intake', 'spec', 'build', 'gate', 'review', 'approve']
            .map(
              (tpl) =>
                `<button class="chip-toggle" style="height:21px;font-size:10.5px;padding:0 7px;" data-stage-template="${tpl}" type="button">${esc(STAGE_ONBOARD_TEMPLATES[tpl].name)}</button>`,
            )
            .join('')}
        </div>
        <div class="field-2">
          <label class="field">
            <span>Stage Name</span>
            <input type="text" data-draft-field="name" value="${esc(selStage.name)}" />
          </label>
          <label class="field">
            <span>Stage Kind</span>
            <select data-draft-field="kind">
              <option value="plan" ${selStage.kind === 'plan' ? 'selected' : ''}>plan (read-only)</option>
              <option value="build" ${selStage.kind === 'build' ? 'selected' : ''}>build (code edits)</option>
              <option value="review" ${selStage.kind === 'review' ? 'selected' : ''}>review (pre-gate + audit)</option>
              <option value="deploy" ${selStage.kind === 'deploy' ? 'selected' : ''}>deploy (merge queue)</option>
              <option value="custom" ${selStage.kind === 'custom' ? 'selected' : ''}>custom</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>Exit Gate Policy</span>
          <select data-draft-field="exitGateMode">
            <option value="auto" ${selStage.exitGate?.mode === 'auto' ? 'selected' : ''}>Auto-advance</option>
            <option value="always_human" ${selStage.exitGate?.mode === 'always_human' ? 'selected' : ''}>Require human approval</option>
            <option value="conditional_human" ${selStage.exitGate?.mode === 'conditional_human' ? 'selected' : ''}>Human on medium+ risk</option>
          </select>
        </label>
        <label class="field">
          <span>System Prompt / Stage Instructions</span>
          <textarea rows="3" data-draft-field="instructions">${esc(selStage.instructions || '')}</textarea>
        </label>
      </section>

      <section class="settings-section">
        <h2>CLI Bench &amp; Live Model</h2>
        ${(selStage.agentBench || [])
          .map(
            (entry, idx) => `
          <div class="flat-table-row" style="gap:6px;">
            <div class="row">
              <span class="font-mono subtle">#${idx + 1}</span>
              <strong>${esc(entry.id)}</strong>
              ${idx > 0 ? `<button class="btn ghost" style="height:22px;font-size:11px;" data-bench-up="${idx}" type="button">↑</button>` : ''}
            </div>
            <select data-bench-model="${idx}" style="max-width:210px;">
              ${
                models.length > 0
                  ? models
                      .map(
                        (m) =>
                          `<option value="${esc(m.id)}" ${m.id === entry.model ? 'selected' : ''}>${esc(m.label)}</option>`,
                      )
                      .join('')
                  : `<option value="${esc(entry.model || '')}">${esc(entry.model || 'default')}</option>`
              }
            </select>
          </div>
        `,
          )
          .join('')}
      </section>

      <section class="settings-section">
        <div class="row-between">
          <h2>0-Token Pre-Gate Checks</h2>
          <button class="btn" style="height:24px;font-size:11.5px;" data-action="add-pregate-cmd" type="button">+ Check</button>
        </div>
        ${
          (selStage.preGateCommands || []).length === 0
            ? '<div class="muted" style="font-size:11.5px;">Allowed-paths audit runs automatically; add shell tests/linters here.</div>'
            : (selStage.preGateCommands || [])
                .map(
                  (c, idx) => `
              <div class="row">
                <input type="text" data-cmd-name="${idx}" value="${esc(c.name)}" style="max-width:110px;" placeholder="Name" />
                <input type="text" data-cmd-val="${idx}" class="font-mono" value="${esc(c.command)}" placeholder="node --test" />
                <button class="btn danger" style="padding:0 6px;" data-cmd-remove="${idx}" type="button">×</button>
              </div>
            `,
                )
                .join('')
        }
      </section>

      <section class="settings-section">
        <div class="row-between">
          <h2>Spawnable Sub-Agents (${(selStage.subagents || []).length})</h2>
          <button class="btn" style="height:24px;font-size:11.5px;" data-action="add-subagent" type="button">+ Sub-Agent</button>
        </div>
        ${
          (selStage.subagents || []).length === 0
            ? '<div class="muted" style="font-size:11.5px;">Single-agent stage. Add sub-agents to fan out parallel specialists with their own model, skills, and MCPs.</div>'
            : (selStage.subagents || [])
                .map(
                  (sub, idx) => `
              <div class="flat-table-row" style="flex-direction:column;align-items:stretch;gap:6px;padding:8px 0;">
                <div class="row-between" style="gap:6px;">
                  <div class="row" style="flex:1;min-width:0;">
                    <input type="checkbox" data-sub-toggle="${idx}" ${sub.enabled ? 'checked' : ''} title="Enable sub-agent" />
                    <input type="text" data-sub-name="${idx}" value="${esc(sub.name)}" style="height:24px;font-size:12px;font-weight:600;" placeholder="Sub-agent role name" />
                  </div>
                  <button class="btn danger" style="height:22px;font-size:11px;" data-sub-remove="${idx}" type="button">Remove</button>
                </div>
                <div class="row" style="gap:6px;">
                  <span class="subtle font-mono" style="font-size:10.5px;white-space:nowrap;">Model</span>
                  <select data-sub-model="${idx}" style="height:24px;font-size:11.5px;flex:1;">
                    <option value="">Inherit stage model</option>
                    ${models
                      .map(
                        (m) =>
                          `<option value="${esc(m.id)}" ${m.id === sub.model ? 'selected' : ''}>${esc(m.label)}</option>`,
                      )
                      .join('')}
                  </select>
                </div>
                <input type="text" data-sub-prompt="${idx}" value="${esc(sub.instructions)}" placeholder="Sub-agent system prompt / focus..." />
                <div class="row wrap" style="gap:4px;">
                  ${getSkillCatalog()
                    .filter((sk) => sk.enabled)
                    .map((sk) => {
                      const on = (sub.skillIds || []).includes(sk.id);
                      return `<button class="chip-toggle ${on ? 'is-on' : ''}" style="height:20px;font-size:10.5px;padding:0 6px;" data-sub-skill="${idx}:${esc(sk.id)}" type="button" title="${esc(sk.description || sk.name)}">${esc(sk.id)}</button>`;
                    })
                    .join('')}
                </div>
                <div class="row wrap" style="gap:4px;">
                  ${getMcpCatalog()
                    .filter((m) => m.enabled)
                    .map((m) => {
                      const on = (sub.mcpConnectorIds || []).includes(m.id);
                      return `<button class="chip-toggle ${on ? 'is-on' : ''}" style="height:20px;font-size:10.5px;padding:0 6px;" data-sub-mcp="${idx}:${esc(m.id)}" type="button" title="${esc(m.description || m.name)}">${esc(m.id)}</button>`;
                    })
                    .join('')}
                </div>
              </div>
            `,
                )
                .join('')
        }
      </section>

      <section class="settings-section">
        <div class="row-between">
          <h2>Skills &amp; MCP Connectors</h2>
          <div class="row" style="gap:4px;">
            <button class="btn ghost" style="height:22px;font-size:11px;" data-open-settings-tab="skills" type="button">+ Skills</button>
            <button class="btn ghost" style="height:22px;font-size:11px;" data-open-settings-tab="mcps" type="button">+ MCPs</button>
          </div>
        </div>
        <div class="subtle" style="font-size:10.5px;">Skills attached to this stage</div>
        <div class="row wrap">
          ${getSkillCatalog()
            .filter((sk) => sk.enabled || (selStage.skillIds || []).includes(sk.id))
            .map((sk) => {
              const on = (selStage.skillIds || []).includes(sk.id);
              return `<button class="chip-toggle ${on ? 'is-on' : ''}" data-toggle-skill="${esc(sk.id)}" type="button" title="${esc(sk.description || sk.instructions || sk.name)}">${esc(sk.name)}</button>`;
            })
            .join('')}
        </div>
        <div class="subtle" style="font-size:10.5px;margin-top:4px;">MCP Connectors attached to this stage</div>
        <div class="row wrap">
          ${getMcpCatalog()
            .filter((m) => m.enabled || (selStage.mcpConnectorIds || []).includes(m.id))
            .map((m) => {
              const on = (selStage.mcpConnectorIds || []).includes(m.id);
              return `<button class="chip-toggle ${on ? 'is-on' : ''}" data-toggle-mcp="${esc(m.id)}" type="button" title="${esc(m.description || m.name)}">${esc(m.name)}</button>`;
            })
            .join('')}
        </div>
        <div class="field-2" style="margin-top:6px;">
          <label class="field">
            <span>Max Loops (1–5)</span>
            <input type="number" min="1" max="5" data-draft-field="maxLoops" value="${selStage.maxLoops}" />
          </label>
          <label class="field">
            <span>Token Cap</span>
            <input type="number" min="4000" step="4000" data-draft-field="maxTokens" value="${selStage.maxTokens}" />
          </label>
        </div>
      </section>

      <section class="settings-section">
        <h2>Outgoing Edges (${outEdges.length})</h2>
        ${
          outEdges.length === 0
            ? '<div class="muted" style="font-size:11.5px;">Drag from the green (Pass) or amber (Retry) port on this node to wire an edge.</div>'
            : outEdges
                .map((e) => {
                  const dest =
                    e.toStageId === '__complete__'
                      ? 'Shipped'
                      : e.toStageId === '__escalate__'
                        ? 'Human Escalation'
                        : cfg.stages.find((s) => s.id === e.toStageId)?.name || e.toStageId;
                  return `
                <div class="flat-table-row" style="padding:5px 0;">
                  <span class="font-mono" style="font-size:11px;">${esc(e.condition)} → <strong>${esc(dest)}</strong></span>
                  <button class="btn ghost" style="height:22px;font-size:11px;" data-wf-select-edge="${esc(e.id)}" type="button">Edit</button>
                </div>
              `;
                })
                .join('')
        }
        ${
          cfg.stages.length > 1
            ? `<div style="padding-top:8px;"><button class="btn danger" data-wf-action="delete-stage" type="button">Delete Stage "${esc(selStage.name)}"</button></div>`
            : ''
        }
      </section>
    `;
  } else {
    inspectorHtml = `
      <section class="settings-section">
        <h2>Pipeline Summary</h2>
        <div class="flat-table-row"><span class="muted">Active Snapshot</span><span class="font-mono">v${pipeEntry.versionNum}</span></div>
        <div class="flat-table-row"><span class="muted">Stages</span><span class="font-mono">${cfg.stages.length} (${cfg.stages.filter((s) => s.enabled).length} enabled)</span></div>
        <div class="flat-table-row"><span class="muted">Routing Edges</span><span class="font-mono">${cfg.edges.length}</span></div>
        <div class="flat-table-row"><span class="muted">Graph Compiler</span><span class="tag ${isValid ? 'ok' : 'err'} font-mono">${isValid ? 'valid' : `${validationErrors.length} issues`}</span></div>
        <p class="muted" style="margin:4px 0 0;font-size:12px;">Click any stage node on the canvas to customize its model, CLI bench, prompt, Pre-Gate checks, or parallel reviewers. Drag from a green Pass port or amber Retry port to wire custom routing.</p>
      </section>
    `;
  }

  return `
    <div class="full-page">
      <div class="sub-topbar">
        <div class="row wrap">
          <button class="btn ghost" data-go-home type="button">${SVG_BACK}<span>Board</span></button>
          <span class="sep">/</span>
          <h1>Factory Workflow</h1>
          <select id="wf-project-select" class="composer-select font-mono" title="Select project workflow">
            ${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === projectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
          <span class="tag font-mono" id="wf-version-tag">v${pipeEntry.versionNum}${draft.dirty ? (isValid ? ' · unsaved' : ` · blocked (${validationErrors.length} issue${validationErrors.length === 1 ? '' : 's'})`) : ''}</span>
          <span class="tag ${isValid ? 'ok' : 'err'} font-mono" id="wf-validity-tag">${isValid ? '✓ Graph Valid' : `${validationErrors.length} Graph Issue${validationErrors.length === 1 ? '' : 's'}`}</span>
        </div>

        <div class="row wrap">
          <select id="wf-preset-select" class="composer-select" title="Load pipeline preset">
            <option value="">Presets…</option>
            <option value="zazen_factory">Software Factory (6-Stage)</option>
            <option value="production">Production Team (4-Stage)</option>
            <option value="solo">Solo Fast Track</option>
            <option value="strict">Strict High-Trust</option>
          </select>
          <button class="btn" data-wf-action="add-stage" type="button">+ Add Stage</button>
          ${
            pipeEntry.canUndo
              ? `<button class="btn ghost" data-action="undo-pipeline" data-project="${esc(projectId)}" type="button">Undo</button>`
              : ''
          }
          <button class="btn ghost" data-wf-action="toggle-inspector" type="button">${ui.wfCanvas.inspectorOpen ? 'Hide Inspector' : 'Inspector'}</button>
          <button class="btn primary" data-wf-action="save-workflow" ${isValid ? '' : 'disabled'} type="button">Save Workflow</button>
        </div>
      </div>

      ${
        !isValid
          ? `<div class="wf-validation-banner font-mono">${validationErrors.map((e) => `<span>[${esc(e.code)}] ${esc(e.message)}</span>`).join('')}</div>`
          : ''
      }

      <div class="wf-studio-split">
        ${renderWorkflowCanvasMarkup(cfg, ui.wfCanvas)}

        <aside class="wf-inspector ${ui.wfCanvas.inspectorOpen ? '' : 'is-closed'}" aria-label="Stage & Edge Inspector">
          <div class="wf-inspector-head">
            <strong style="font-size:12px;">${esc(inspectorTitle)}</strong>
            <button class="icon-btn" data-wf-action="toggle-inspector" type="button" title="Close inspector" aria-label="Close inspector">${SVG_CLOSE}</button>
          </div>
          <div class="wf-inspector-body">${inspectorHtml}</div>
        </aside>
      </div>
    </div>
  `;
}

function mountActiveWorkflowCanvas() {
  if (ui.page.kind !== 'stage' || !ui.wfDraft) return;
  const vp = document.getElementById('wf-canvas-viewport');
  if (!vp) return;
  bindWorkflowCanvasInteractions(vp, ui.wfDraft.config, ui.wfCanvas, {
    onSelectStage(stageId) {
      ui.wfCanvas.selectedStageId = stageId;
      ui.wfCanvas.selectedEdgeId = null;
      ui.wfCanvas.inspectorOpen = true;
      render();
    },
    onSelectEdge(edgeId) {
      ui.wfCanvas.selectedEdgeId = edgeId;
      ui.wfCanvas.selectedStageId = null;
      ui.wfCanvas.inspectorOpen = true;
      render();
    },
    onClearSelection() {
      ui.wfCanvas.selectedStageId = null;
      ui.wfCanvas.selectedEdgeId = null;
      render();
    },
    onDirty() {
      markWorkflowDirty();
    },
    onConnectEdge(fromStageId, toStageId, condition) {
      if (!ui.wfDraft) return;
      const cfg = ui.wfDraft.config;
      const dup = cfg.edges.find(
        (e) => e.fromStageId === fromStageId && e.toStageId === toStageId && e.condition === condition,
      );
      if (dup) {
        ui.wfCanvas.selectedEdgeId = dup.id;
        ui.wfCanvas.selectedStageId = null;
        render();
        return;
      }
      const newId = `e-${fromStageId}-${toStageId}-${Date.now().toString(36).slice(-3)}`;
      cfg.edges.push({
        id: newId,
        fromStageId,
        toStageId,
        condition,
        priority: condition === 'on_pass' ? 0 : 1,
      });
      // Auto-add an on_exhausted escape edge when wiring a bounded retry loop so Tarjan SCC validates cleanly
      if (condition === 'on_fail_retryable') {
        const hasEsc = cfg.edges.some((e) => e.fromStageId === fromStageId && e.condition === 'on_exhausted');
        if (!hasEsc) {
          cfg.edges.push({
            id: `e-${fromStageId}-esc-${Date.now().toString(36).slice(-3)}`,
            fromStageId,
            toStageId: '__escalate__',
            condition: 'on_exhausted',
            priority: 2,
          });
        }
      }
      markWorkflowDirty();
      ui.wfCanvas.selectedEdgeId = newId;
      ui.wfCanvas.selectedStageId = null;
      ui.wfCanvas.inspectorOpen = true;
      render();
    },
  });
}

/* ============================================================================
   PAGE 4: DEDICATED GLOBAL SETTINGS PAGE
   ============================================================================ */

function getGithubStatusBadge(gh) {
  if (!gh || !gh.configured) return { tone: '', text: 'Not configured' };
  const mode = String(gh.authMode || '').toLowerCase();
  if (mode.includes('gh')) return { tone: 'ok', text: 'Connected via gh CLI' };
  if (gh.hasToken || mode.includes('env') || mode.includes('token')) return { tone: 'ok', text: 'Connected via env token' };
  return { tone: 'ok', text: `Connected (${gh.authMode})` };
}

function getJiraStatusBadge(jira) {
  if (!jira || !jira.configured) return { tone: '', text: 'Not configured' };
  if (jira.hasToken) return { tone: 'ok', text: 'Connected via env token' };
  return { tone: 'ok', text: 'Connected' };
}

function renderIntegrationsTab() {
  const gh = ui.integrations?.github || {};
  const jira = ui.integrations?.jira || {};
  const ghBadge = getGithubStatusBadge(gh);
  const jiraBadge = getJiraStatusBadge(jira);
  const projects = ui.data?.projects || [];
  const targetProjectId = ui.importTargetProjectId || ui.activeProjectId || projects[0]?.id || '';

  return `
    ${
      ui.integrationsError
        ? `<div class="inline-notice" style="background:var(--err-bg);color:var(--err);"><span>Failed to load integrations: ${esc(ui.integrationsError)}</span><button class="btn" style="height:22px;font-size:11px;" data-action="refresh-integrations" type="button">Retry</button></div>`
        : ''
    }
    <section class="settings-section">
      <div class="row-between">
        <div class="row wrap">
          <h2>GitHub Integration</h2>
          <span class="tag ${ghBadge.tone} font-mono">${esc(ghBadge.text)}</span>
        </div>
        <button class="btn ghost" style="height:24px;" data-action="refresh-integrations" type="button">${ui.integrationsLoading ? 'Refreshing…' : 'Refresh Status'}</button>
      </div>
      <p class="integration-note">Credentials are read only from environment variables (e.g. <code>GITHUB_TOKEN</code>) or an existing <code>gh auth login</code> session. Facto never stores plaintext tokens.</p>
      ${gh.lastError ? `<div class="modal-error font-mono">${esc(gh.lastError)}</div>` : ''}

      <form id="github-integration-form" style="display:flex;flex-direction:column;gap:10px;">
        <div class="field-2">
          <label class="field">
            <span>Default Repository (owner/repo)</span>
            <input type="text" name="defaultRepo" class="font-mono" value="${esc(gh.defaultRepo || '')}" placeholder="octocat/hello-world" />
          </label>
          <label class="field">
            <span>Base Branch</span>
            <input type="text" name="baseBranch" class="font-mono" value="${esc(gh.baseBranch || 'main')}" placeholder="main" />
          </label>
        </div>
        <div class="field-2">
          <label class="field">
            <span>Token Env Var Name</span>
            <input type="text" name="tokenEnvVar" class="font-mono" value="${esc(gh.tokenEnvVar || 'GITHUB_TOKEN')}" placeholder="GITHUB_TOKEN" />
          </label>
          <label class="field" style="justify-content:flex-end;">
            <label class="checkbox-row" style="height:30px;">
              <input type="checkbox" name="autoPushOnMerge" ${gh.autoPushOnMerge ? 'checked' : ''} />
              <span>Auto-push branch on merge</span>
            </label>
          </label>
        </div>
        <div class="row wrap" style="gap:6px;">
          <button class="btn primary" type="submit">Save Config</button>
          <button class="btn" data-action="refresh-github-issues" type="button">${ui.githubIssuesLoading ? 'Loading…' : 'Refresh Issues'}</button>
          <button class="btn" data-action="refresh-github-prs" type="button">${ui.githubPrsLoading ? 'Loading…' : 'List Open PRs'}</button>
          ${
            projects.length > 1
              ? `<select id="integration-target-project" class="composer-select font-mono" style="margin-left:auto;" title="Target project for imported tasks">${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === targetProjectId ? 'selected' : ''}>Import to: ${esc(p.name)}</option>`).join('')}</select>`
              : ''
          }
        </div>
      </form>

      ${ui.githubIssuesError ? `<div class="modal-error font-mono">${esc(ui.githubIssuesError)}</div>` : ''}
      ${
        ui.githubIssues.length > 0
          ? `
        <div>
          <div class="subtle font-mono" style="font-size:11px;margin-bottom:4px;">Open Issues (${ui.githubIssues.length})</div>
          <div class="integration-list">
            ${ui.githubIssues
              .map((iss) => {
                const safeUrl = safeExternalUrl(iss.url);
                return `
                  <div class="integration-item">
                    <div style="flex:1;min-width:220px;">
                      <div class="row wrap" style="gap:5px;">
                        <span class="font-mono subtle">#${esc(iss.number)}</span>
                        <span class="integration-item-title">${esc(iss.title)}</span>
                        ${(iss.labels || []).slice(0, 4).map((l) => `<span class="tag font-mono">${esc(typeof l === 'string' ? l : l.name)}</span>`).join('')}
                        ${safeUrl ? `<a class="integration-link font-mono" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">view ↗</a>` : ''}
                      </div>
                    </div>
                    <button class="btn" data-import-gh-issue="${esc(iss.number)}" data-import-gh-repo="${esc(ui.githubIssuesRepo || gh.defaultRepo || '')}" ${projects.length === 0 ? 'disabled' : ''} type="button">Import as Task</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `
          : ''
      }

      ${ui.githubPrsError ? `<div class="modal-error font-mono">${esc(ui.githubPrsError)}</div>` : ''}
      ${
        ui.githubPrs.length > 0
          ? `
        <div>
          <div class="subtle font-mono" style="font-size:11px;margin-bottom:4px;">Open Pull Requests (${ui.githubPrs.length})</div>
          <div class="integration-list">
            ${ui.githubPrs
              .map((pr) => {
                const safeUrl = safeExternalUrl(pr.url);
                return `
                  <div class="integration-item">
                    <div style="flex:1;min-width:220px;">
                      <div class="row wrap" style="gap:5px;">
                        <span class="font-mono subtle">#${esc(pr.number)}</span>
                        <span class="integration-item-title">${esc(pr.title)}</span>
                        ${pr.isDraft ? '<span class="tag">draft</span>' : '<span class="tag ok">ready</span>'}
                        <span class="tag font-mono">${esc(pr.headRefName)} → ${esc(pr.baseRefName)}</span>
                      </div>
                    </div>
                    ${safeUrl ? `<a class="btn ghost" style="height:24px;font-size:11.5px;" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Open PR ↗</a>` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `
          : ''
      }
    </section>

    <section class="settings-section">
      <div class="row wrap">
        <h2>Jira Integration</h2>
        <span class="tag ${jiraBadge.tone} font-mono">${esc(jiraBadge.text)}</span>
      </div>
      <p class="integration-note">API token is read only from an environment variable (e.g. <code>JIRA_API_TOKEN</code>). Facto never stores plaintext tokens.</p>
      ${jira.lastError ? `<div class="modal-error font-mono">${esc(jira.lastError)}</div>` : ''}

      <form id="jira-integration-form" style="display:flex;flex-direction:column;gap:10px;">
        <div class="field-2">
          <label class="field">
            <span>Jira Base URL</span>
            <input type="url" name="baseUrl" class="font-mono" value="${esc(jira.baseUrl || '')}" placeholder="https://your-org.atlassian.net" />
          </label>
          <label class="field">
            <span>Account Email</span>
            <input type="email" name="email" value="${esc(jira.email || '')}" placeholder="dev@company.com" />
          </label>
        </div>
        <div class="field-2">
          <label class="field">
            <span>Project Key</span>
            <input type="text" name="projectKey" class="font-mono" value="${esc(jira.projectKey || '')}" placeholder="ENG" />
          </label>
          <label class="field">
            <span>Token Env Var Name</span>
            <input type="text" name="tokenEnvVar" class="font-mono" value="${esc(jira.tokenEnvVar || 'JIRA_API_TOKEN')}" placeholder="JIRA_API_TOKEN" />
          </label>
        </div>
        <label class="field">
          <span>Default JQL Query</span>
          <input type="text" name="jql" class="font-mono" value="${esc(jira.jql || '')}" placeholder="project = ENG AND status != Done ORDER BY updated DESC" />
        </label>
        <div class="row wrap" style="gap:6px;">
          <button class="btn primary" type="submit">Save Config</button>
          <button class="btn" data-action="refresh-jira-issues" type="button">${ui.jiraIssuesLoading ? 'Loading…' : 'Refresh Issues'}</button>
        </div>
      </form>

      ${ui.jiraIssuesError ? `<div class="modal-error font-mono">${esc(ui.jiraIssuesError)}</div>` : ''}
      ${
        ui.jiraIssues.length > 0
          ? `
        <div>
          <div class="subtle font-mono" style="font-size:11px;margin-bottom:4px;">Jira Issues (${ui.jiraIssues.length})</div>
          <div class="integration-list">
            ${ui.jiraIssues
              .map((iss) => {
                const safeUrl = safeExternalUrl(iss.url);
                return `
                  <div class="integration-item">
                    <div style="flex:1;min-width:220px;">
                      <div class="row wrap" style="gap:5px;">
                        <span class="tag font-mono">${esc(iss.key)}</span>
                        <span class="integration-item-title">${esc(iss.summary)}</span>
                        ${iss.status ? `<span class="tag">${esc(iss.status)}</span>` : ''}
                        ${iss.priority ? `<span class="tag font-mono">${esc(iss.priority)}</span>` : ''}
                        ${iss.issueType ? `<span class="tag font-mono">${esc(iss.issueType)}</span>` : ''}
                        ${safeUrl ? `<a class="integration-link font-mono" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">view ↗</a>` : ''}
                      </div>
                    </div>
                    <button class="btn" data-import-jira-issue="${esc(iss.key)}" ${projects.length === 0 ? 'disabled' : ''} type="button">Import as Task</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `
          : ''
      }
    </section>
  `;
}

function renderImportIssueModalBody() {
  const bodyEl = document.getElementById('import-issue-body');
  if (!bodyEl) return;
  const projects = ui.data?.projects || [];
  const targetProjectId = ui.importTargetProjectId || ui.activeProjectId || projects[0]?.id || '';
  const gh = ui.integrations?.github || {};
  const jira = ui.integrations?.jira || {};

  const projectPicker =
    projects.length === 0
      ? '<div class="modal-error">Add a local git repository first before importing issues as tasks.</div>'
      : `
        <label class="field">
          <span>Target Repository / Project</span>
          <select id="import-modal-project">
            ${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === targetProjectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </label>
      `;

  let listHtml = '';
  if (ui.importModalTab === 'github') {
    listHtml = `
      <div class="row" style="gap:6px;">
        <input type="text" id="import-gh-repo-input" class="font-mono" value="${esc(ui.githubIssuesRepo || gh.defaultRepo || '')}" placeholder="owner/repo (optional if default set)" />
        <button class="btn" data-action="refresh-github-issues-modal" type="button">${ui.githubIssuesLoading ? 'Loading…' : 'Load'}</button>
      </div>
      ${ui.githubIssuesError ? `<div class="modal-error font-mono">${esc(ui.githubIssuesError)}</div>` : ''}
      ${
        !gh.configured && !ui.githubIssues.length
          ? `<div class="muted" style="font-size:12px;">GitHub is not configured yet. <button class="btn ghost" style="height:22px;padding:0 5px;" data-action="go-integrations-from-modal" type="button">Open Settings → Integrations</button></div>`
          : ''
      }
      <div class="integration-list">
        ${
          ui.githubIssues.length === 0 && !ui.githubIssuesLoading
            ? '<div class="empty-cell" style="padding:12px 0;">No open GitHub issues loaded yet. Click Load to fetch issues.</div>'
            : ui.githubIssues
                .map(
                  (iss) => `
                <div class="integration-item">
                  <div style="flex:1;min-width:200px;">
                    <div class="row wrap" style="gap:5px;">
                      <span class="font-mono subtle">#${esc(iss.number)}</span>
                      <span class="integration-item-title">${esc(iss.title)}</span>
                    </div>
                  </div>
                  <button class="btn primary" data-import-gh-issue="${esc(iss.number)}" data-import-gh-repo="${esc(ui.githubIssuesRepo || gh.defaultRepo || '')}" ${projects.length === 0 ? 'disabled' : ''} type="button">Import</button>
                </div>
              `,
                )
                .join('')
        }
      </div>
    `;
  } else {
    listHtml = `
      <div class="row" style="gap:6px;">
        <input type="text" id="import-jira-jql-input" class="font-mono" value="${esc(jira.jql || '')}" placeholder="JQL query (optional if default set)" />
        <button class="btn" data-action="refresh-jira-issues-modal" type="button">${ui.jiraIssuesLoading ? 'Loading…' : 'Load'}</button>
      </div>
      ${ui.jiraIssuesError ? `<div class="modal-error font-mono">${esc(ui.jiraIssuesError)}</div>` : ''}
      ${
        !jira.configured && !ui.jiraIssues.length
          ? `<div class="muted" style="font-size:12px;">Jira is not configured yet. <button class="btn ghost" style="height:22px;padding:0 5px;" data-action="go-integrations-from-modal" type="button">Open Settings → Integrations</button></div>`
          : ''
      }
      <div class="integration-list">
        ${
          ui.jiraIssues.length === 0 && !ui.jiraIssuesLoading
            ? '<div class="empty-cell" style="padding:12px 0;">No Jira issues loaded yet. Click Load to fetch issues.</div>'
            : ui.jiraIssues
                .map(
                  (iss) => `
                <div class="integration-item">
                  <div style="flex:1;min-width:200px;">
                    <div class="row wrap" style="gap:5px;">
                      <span class="tag font-mono">${esc(iss.key)}</span>
                      <span class="integration-item-title">${esc(iss.summary)}</span>
                      ${iss.status ? `<span class="tag">${esc(iss.status)}</span>` : ''}
                    </div>
                  </div>
                  <button class="btn primary" data-import-jira-issue="${esc(iss.key)}" ${projects.length === 0 ? 'disabled' : ''} type="button">Import</button>
                </div>
              `,
                )
                .join('')
        }
      </div>
    `;
  }

  bodyEl.innerHTML = `
    <div class="import-tabs">
      <button class="chip-toggle ${ui.importModalTab === 'github' ? 'is-on' : ''}" data-import-tab="github" type="button">GitHub Issues</button>
      <button class="chip-toggle ${ui.importModalTab === 'jira' ? 'is-on' : ''}" data-import-tab="jira" type="button">Jira Issues</button>
    </div>
    ${projectPicker}
    ${listHtml}
  `;
}

function openImportIssueModal() {
  ui.importTargetProjectId = ui.activeProjectId || ui.data?.projects?.[0]?.id || null;
  document.getElementById('import-issue-modal')?.classList.remove('hidden');
  renderImportIssueModalBody();
  if (!ui.integrations) {
    void loadIntegrations({ silent: true }).then(() => {
      if (ui.importModalTab === 'github' && ui.integrations?.github?.configured && ui.githubIssues.length === 0) {
        void fetchGithubIssues();
      }
      if (ui.importModalTab === 'jira' && ui.integrations?.jira?.configured && ui.jiraIssues.length === 0) {
        void fetchJiraIssues();
      }
    });
  } else {
    if (ui.importModalTab === 'github' && ui.integrations?.github?.configured && ui.githubIssues.length === 0) {
      void fetchGithubIssues();
    }
    if (ui.importModalTab === 'jira' && ui.integrations?.jira?.configured && ui.jiraIssues.length === 0) {
      void fetchJiraIssues();
    }
  }
}

function openCreatePrModal(taskId) {
  const task = ui.data?.tasks?.find((t) => t.id === taskId);
  if (!task) return;
  const modal = document.getElementById('create-pr-modal');
  if (!modal) return;
  document.getElementById('create-pr-task-id').value = task.id;
  document.getElementById('create-pr-title-input').value = task.title || '';
  document.getElementById('create-pr-base').value = ui.integrations?.github?.baseBranch || 'main';
  document.getElementById('create-pr-body').value = task.goal ? `${task.goal}\n\nCreated from Facto task ${task.id} (${task.worktreeBranch || ''}).` : `Created from Facto task ${task.id}.`;
  document.getElementById('create-pr-draft').checked = false;
  const errEl = document.getElementById('create-pr-error');
  if (errEl) errEl.classList.add('hidden');
  modal.classList.remove('hidden');
  document.getElementById('create-pr-title-input')?.focus();
  if (!ui.integrations) {
    void loadIntegrations({ silent: true }).then(() => {
      const baseEl = document.getElementById('create-pr-base');
      if (baseEl && ui.integrations?.github?.baseBranch && !modal.classList.contains('hidden')) {
        baseEl.value = ui.integrations.github.baseBranch;
      }
    });
  }
}

function formatMemConfidence(val) {
  if (val === null || val === undefined || val === '') return '';
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val);
  const pct = n <= 1 ? Math.round(n * 100) : Math.round(n);
  return `${pct}%`;
}

function formatMemSimilarity(val) {
  if (val === null || val === undefined || val === '') return '';
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val);
  const pct = n <= 1 ? Math.round(n * 100) : Math.round(n);
  return `${pct}% match`;
}

function runMemoryLoopRequest(kind, endpoint, body, { onSuccess, refreshBootstrap = false } = {}) {
  const projectId = ui.activeProjectId;
  if (!projectId || ui.memLoopResult.loading) return;
  ui.memLoopResult = {
    kind,
    data: ui.memLoopResult.kind === kind && ui.memLoopResult.projectId === projectId ? ui.memLoopResult.data : null,
    loading: true,
    projectId,
  };
  render();
  void api(endpoint, {
    method: 'POST',
    body: JSON.stringify({ projectId, ...body }),
  })
    .then(async (res) => {
      ui.memLoopResult = { kind, data: res, loading: false, projectId };
      if (onSuccess) onSuccess(res);
      if (refreshBootstrap) {
        await loadBootstrap();
      } else {
        render();
      }
    })
    .catch((err) => {
      ui.memLoopResult = {
        ...ui.memLoopResult,
        loading: false,
        kind: ui.memLoopResult.data ? ui.memLoopResult.kind : null,
        projectId: ui.memLoopResult.data ? ui.memLoopResult.projectId : null,
      };
      toast(err.message || 'Memory Loop action failed', 'warn');
      render();
    });
}

function renderMemoryLoopResult(activeProjectId) {
  const state = ui.memLoopResult;
  if (!state || !state.kind || state.projectId !== activeProjectId) return '';

  const labelMap = {
    reflect: 'Reflect Tasks',
    meditate: 'Meditate Audit',
    ruminate: 'Ruminate History',
    export: 'Obsidian Vault Export',
  };
  const title = labelMap[state.kind] || 'Result';

  if (state.loading && !state.data) {
    return `
      <div class="mem-loop-result">
        <div class="mem-loop-result-head">
          <div class="row">
            <strong>${esc(title)}</strong>
            <span class="subtle" style="font-size:11.5px;">Running...</span>
          </div>
          <button class="btn ghost" data-action="mem-loop-dismiss" type="button">Dismiss</button>
        </div>
      </div>
    `;
  }

  const data = state.data;
  if (!data) return '';

  let bodyHtml = '';
  let headActionsHtml = '';
  let metaHtml = '';

  if (state.kind === 'reflect') {
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const savedCount = Array.isArray(data.savedCards) ? data.savedCards.length : Number(data.savedCards || 0);
    const scanned = Number(data.tasksScanned || 0);
    metaHtml = `
      <span class="tag font-mono">${scanned} task${scanned === 1 ? '' : 's'} scanned</span>
      <span class="tag font-mono">${candidates.length} candidate${candidates.length === 1 ? '' : 's'}</span>
      ${savedCount > 0 ? `<span class="tag ok font-mono">${savedCount} saved</span>` : ''}
    `;
    if (candidates.length > 0 && savedCount === 0) {
      headActionsHtml = `<button class="btn primary" data-action="mem-reflect-save" type="button" ${state.loading ? 'disabled' : ''}>Save All Lessons</button>`;
    }
    bodyHtml =
      candidates.length === 0
        ? '<div class="muted" style="font-size:12px;">No new durable lessons extracted from scanned tasks.</div>'
        : candidates
            .map((c) => {
              const conf = formatMemConfidence(c.confidence);
              return `
                <div class="flat-table-row">
                  <div style="flex:1;min-width:220px;">
                    <div class="row wrap" style="margin-bottom:4px;">
                      <span class="tag accent">${esc(c.tier || 'architecture')}</span>
                      ${c.sourceRef ? `<span class="tag font-mono">${esc(c.sourceRef)}</span>` : ''}
                      ${conf ? `<span class="tag font-mono">${esc(conf)}</span>` : ''}
                    </div>
                    <div class="mem-loop-text">${esc(c.text)}</div>
                    ${c.reason ? `<div class="subtle mem-loop-sub">${esc(c.reason)}</div>` : ''}
                  </div>
                </div>
              `;
            })
            .join('');
  } else if (state.kind === 'meditate') {
    const duplicates = Array.isArray(data.duplicates) ? data.duplicates : [];
    const contradictions = Array.isArray(data.contradictions) ? data.contradictions : [];
    const stale = Array.isArray(data.stale) ? data.stale : [];
    const skillOverlaps = Array.isArray(data.skillOverlaps) ? data.skillOverlaps : [];
    const totalActive = Number(data.totalActive || 0);
    const prunedCount = Number(data.prunedCount || 0);

    metaHtml = `
      <span class="tag font-mono">${totalActive} active</span>
      <span class="tag font-mono ${duplicates.length > 0 ? 'warn' : ''}">Duplicates ${duplicates.length}</span>
      <span class="tag font-mono ${contradictions.length > 0 ? 'err' : ''}">Contradictions ${contradictions.length}</span>
      <span class="tag font-mono ${stale.length > 0 ? 'warn' : ''}">Stale ${stale.length}</span>
      <span class="tag font-mono ${skillOverlaps.length > 0 ? 'accent' : ''}">Skill Overlaps ${skillOverlaps.length}</span>
      ${prunedCount > 0 ? `<span class="tag ok font-mono">Pruned ${prunedCount}</span>` : ''}
    `;
    if (duplicates.length > 0) {
      headActionsHtml = `<button class="btn danger" data-action="mem-meditate-prune" type="button" ${state.loading ? 'disabled' : ''}>Prune Exact Duplicates</button>`;
    }

    const sections = [];
    if (duplicates.length > 0) {
      sections.push(`
        <div class="mem-loop-group">
          <div class="mem-loop-group-title">Duplicates (${duplicates.length})</div>
          ${duplicates
            .map(
              (d) => `
            <div class="flat-table-row">
              <div style="flex:1;min-width:220px;">
                <div class="row wrap" style="margin-bottom:4px;">
                  ${d.similarity !== undefined ? `<span class="tag warn font-mono">${esc(formatMemSimilarity(d.similarity))}</span>` : ''}
                  <span class="tag ok font-mono">keep ${esc(d.keepId)}</span>
                  <span class="tag err font-mono">drop ${esc(d.duplicateId)}</span>
                </div>
                <div class="mem-loop-text">${esc(d.keepText)}</div>
                ${d.duplicateText ? `<div class="subtle mem-loop-sub">Duplicate: ${esc(d.duplicateText)}</div>` : ''}
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `);
    }
    if (contradictions.length > 0) {
      sections.push(`
        <div class="mem-loop-group">
          <div class="mem-loop-group-title">Contradictions (${contradictions.length})</div>
          ${contradictions
            .map(
              (c) => `
            <div class="flat-table-row">
              <div style="flex:1;min-width:220px;">
                <div class="row wrap" style="margin-bottom:4px;">
                  <span class="tag err font-mono">${esc(c.cardAId)}</span>
                  <span class="subtle" style="font-size:11px;">vs</span>
                  <span class="tag err font-mono">${esc(c.cardBId)}</span>
                  ${
                    Array.isArray(c.sharedTerms) && c.sharedTerms.length > 0
                      ? c.sharedTerms.map((term) => `<span class="tag font-mono">${esc(term)}</span>`).join('')
                      : ''
                  }
                </div>
                ${c.reason ? `<div class="subtle mem-loop-sub" style="margin-bottom:3px;">${esc(c.reason)}</div>` : ''}
                <div class="mem-loop-text">${esc(c.textA)}</div>
                <div class="mem-loop-text subtle" style="margin-top:2px;">${esc(c.textB)}</div>
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `);
    }
    if (stale.length > 0) {
      sections.push(`
        <div class="mem-loop-group">
          <div class="mem-loop-group-title">Stale (${stale.length})</div>
          ${stale
            .map(
              (s) => `
            <div class="flat-table-row">
              <div style="flex:1;min-width:220px;">
                <div class="row wrap" style="margin-bottom:4px;">
                  <span class="tag warn font-mono">${esc(s.id)}</span>
                </div>
                <div class="mem-loop-text">${esc(s.text)}</div>
                ${s.reason ? `<div class="subtle mem-loop-sub">${esc(s.reason)}</div>` : ''}
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `);
    }
    if (skillOverlaps.length > 0) {
      sections.push(`
        <div class="mem-loop-group">
          <div class="mem-loop-group-title">Skill Overlaps (${skillOverlaps.length})</div>
          ${skillOverlaps
            .map(
              (o) => `
            <div class="flat-table-row">
              <div class="row wrap">
                <span class="tag accent font-mono">${esc(o.skillAId)}</span>
                <span class="subtle" style="font-size:11px;">overlaps</span>
                <span class="tag accent font-mono">${esc(o.skillBId)}</span>
                ${o.similarity !== undefined ? `<span class="tag font-mono">${esc(formatMemSimilarity(o.similarity))}</span>` : ''}
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `);
    }

    bodyHtml =
      sections.length === 0
        ? '<div class="muted" style="font-size:12px;">Audit clean — no duplicates, contradictions, stale rules, or skill overlaps found.</div>'
        : sections.join('');
  } else if (state.kind === 'ruminate') {
    const patterns = Array.isArray(data.patterns) ? data.patterns : [];
    const savedCount = Array.isArray(data.savedCards) ? data.savedCards.length : Number(data.savedCards || 0);
    const msgScanned = Number(data.messagesScanned || 0);
    const evScanned = Number(data.eventsScanned || 0);

    metaHtml = `
      <span class="tag font-mono">${msgScanned} msg${msgScanned === 1 ? '' : 's'}</span>
      <span class="tag font-mono">${evScanned} event${evScanned === 1 ? '' : 's'}</span>
      <span class="tag font-mono">${patterns.length} pattern${patterns.length === 1 ? '' : 's'}</span>
      ${savedCount > 0 ? `<span class="tag ok font-mono">${savedCount} saved</span>` : ''}
    `;
    if (patterns.length > 0 && savedCount === 0) {
      headActionsHtml = `<button class="btn primary" data-action="mem-ruminate-save" type="button" ${state.loading ? 'disabled' : ''}>Save Patterns</button>`;
    }
    bodyHtml =
      patterns.length === 0
        ? '<div class="muted" style="font-size:12px;">No repeated correction patterns detected in history.</div>'
        : patterns
            .map((p) => {
              const conf = formatMemConfidence(p.confidence);
              const sources = Array.isArray(p.sampleSources) ? p.sampleSources : [];
              return `
                <div class="flat-table-row">
                  <div style="flex:1;min-width:220px;">
                    <div class="row wrap" style="margin-bottom:4px;">
                      <span class="tag accent">${esc(p.tier || 'taste')}</span>
                      <span class="tag font-mono">${Number(p.count || 0)}x</span>
                      ${conf ? `<span class="tag font-mono">${esc(conf)}</span>` : ''}
                    </div>
                    <div class="mem-loop-text">${esc(p.text)}</div>
                    ${
                      sources.length > 0
                        ? `<div class="subtle mem-loop-sub font-mono">${sources.map((src) => esc(src)).join(' · ')}</div>`
                        : ''
                    }
                  </div>
                </div>
              `;
            })
            .join('');
  } else if (state.kind === 'export') {
    const fileCount = Number(data.fileCount ?? (Array.isArray(data.files) ? data.files.length : 0));
    const indexPath = data.indexPath || (data.outputDir ? `${data.outputDir}/index.md` : '.factory/brain/index.md');
    metaHtml = `<span class="tag ok font-mono">${fileCount} file${fileCount === 1 ? '' : 's'} exported</span>`;
    bodyHtml = `
      <div class="flat-table-row">
        <div style="flex:1;min-width:220px;">
          <div class="mem-loop-text">
            Vault index: <code class="cli-cmd-code">${esc(indexPath)}</code>
          </div>
          ${
            data.outputDir
              ? `<div class="subtle mem-loop-sub font-mono">${esc(data.outputDir)}</div>`
              : ''
          }
        </div>
        <button class="btn" data-copy-text="${esc(indexPath)}" type="button">Copy Path</button>
      </div>
    `;
  }

  return `
    <div class="mem-loop-result">
      <div class="mem-loop-result-head">
        <div class="row wrap">
          <strong>${esc(title)}</strong>
          ${metaHtml}
          ${state.loading ? '<span class="subtle" style="font-size:11.5px;">Updating...</span>' : ''}
        </div>
        <div class="row">
          ${headActionsHtml}
          <button class="btn ghost" data-action="mem-loop-dismiss" type="button">Dismiss</button>
        </div>
      </div>
      <div class="mem-loop-result-body">${bodyHtml}</div>
    </div>
  `;
}

function renderMemoryLoopSection() {
  const activeProjectId = ui.activeProjectId;
  const disabled = !activeProjectId || ui.memLoopResult.loading;
  const disAttr = disabled ? 'disabled' : '';
  return `
    <section class="settings-section">
      <div class="mem-loop-header">
        <h2>Memory Loop &amp; Vault</h2>
        <p class="mem-loop-subtitle">Extract durable lessons, audit duplicates/contradictions, mine repeated corrections, or export a read-only Obsidian vault.</p>
      </div>
      <div class="row wrap mem-loop-actions">
        <button class="btn" data-action="mem-reflect" type="button" ${disAttr}>${SVG_REFLECT}<span>Reflect Tasks</span></button>
        <button class="btn" data-action="mem-meditate" type="button" ${disAttr}>${SVG_MEDITATE}<span>Meditate (Audit)</span></button>
        <button class="btn" data-action="mem-ruminate" type="button" ${disAttr}>${SVG_RUMINATE}<span>Ruminate History</span></button>
        <button class="btn" data-action="mem-export-brain" type="button" ${disAttr}>${SVG_VAULT}<span>Export Obsidian Vault</span></button>
      </div>
      ${!activeProjectId ? '<div class="subtle" style="font-size:11.5px;">Connect a repository to run Memory Loop actions.</div>' : ''}
      ${renderMemoryLoopResult(activeProjectId)}
    </section>
  `;
}

function renderSettingsPage() {
  const clis = ui.data.detectedClis || [];
  const models = ui.data.availableModels || [];
  const projects = ui.data.projects || [];
  const memories = ui.data.memories || [];
  const settings = ui.data.settings || {};

  let contentHtml = '';
  if (ui.settingsTab === 'integrations') {
    contentHtml = renderIntegrationsTab();
  } else if (ui.settingsTab === 'repos') {
    contentHtml = `
      <section class="settings-section">
        <h2>Connected Local Git Repositories</h2>
        ${projects
          .map(
            (p) => `
          <div class="flat-table-row">
            <div>
              <strong>${esc(p.name)}</strong>
              <div class="font-mono subtle" style="font-size:11.5px;">${esc(p.repoPath)}</div>
            </div>
            <div class="row">
              <span class="tag ${p.git?.isGitRepo ? 'ok' : 'err'} font-mono">${p.git?.isGitRepo ? `${esc(p.git.branch)}@${esc(p.git.headSha)}` : 'not a git repo'}</span>
              <span class="tag font-mono">${p.git?.dirtyCount ?? 0} modified</span>
            </div>
          </div>
        `,
          )
          .join('')}
      </section>
      <section class="settings-section">
        <h2>Register Local Git Repository</h2>
        <form id="settings-add-repo-form" class="field-2">
          <label class="field">
            <span>Absolute Repository Path</span>
            <input type="text" name="repoPath" class="font-mono" required placeholder="/home/ubuntu/my-project" />
          </label>
          <label class="field">
            <span>Project Display Name</span>
            <input type="text" name="name" placeholder="Optional display name" />
          </label>
          <div><button class="btn primary" type="submit">Add Repository</button></div>
        </form>
      </section>
    `;
  } else if (ui.settingsTab === 'clis') {
    const cliUsage = ui.data.cliUsage || [];
    const schedules = ui.data.quotaSchedules || [];
    const autoResumeOn = settings.autoResumeOnQuotaRefresh !== false;
    const cooldownMin = Math.max(1, Math.round(Number(settings.defaultQuotaCooldownSec || 900) / 60));

    contentHtml = `
      <section class="settings-section">
        <div class="row-between">
          <h2>Connected CLIs &amp; Live Credit Usage</h2>
          <button class="btn" data-action="refresh-usage" type="button">Refresh Usage</button>
        </div>
        ${cliUsage
          .map((u) => {
            const statusTone =
              !u.found ? '' : u.status === 'exhausted' ? 'err' : u.status === 'low' ? 'warn' : 'ok';
            const statusText = !u.found ? 'not installed' : u.status === 'exhausted' ? 'credits exhausted' : u.status === 'low' ? 'low credits' : 'ready';
            return `
              <div class="usage-cli-block">
                <div class="row-between">
                  <div class="row wrap">
                    <strong>${esc(u.name)}</strong>
                    ${u.version ? `<span class="font-mono subtle" style="font-size:11px;">${esc(u.version)}</span>` : ''}
                    ${u.found ? `<span class="tag font-mono">${esc(u.authMode)}</span>` : ''}
                  </div>
                  <div class="row">
                    ${
                      u.nextResetAt
                        ? `<span class="tag warn font-mono" data-countdown-iso="${esc(u.nextResetAt)}" data-countdown-prefix="Resets in ">Resets in ${formatCountdown(u.nextResetAt)}</span>`
                        : ''
                    }
                    <span class="tag ${statusTone} font-mono">${esc(statusText)}</span>
                  </div>
                </div>

                <div class="subtle" style="font-size:11.5px;">${esc(u.note)}</div>

                ${
                  u.windows && u.windows.length > 0
                    ? u.windows
                        .map((w) => {
                          const fillCls = w.usedPercent >= 99 ? 'is-err' : w.usedPercent >= 80 ? 'is-warn' : '';
                          return `
                            <div class="usage-window-row">
                              <div class="row-between font-mono" style="font-size:11px;">
                                <span>${esc(w.label)}</span>
                                <span>
                                  <strong>${w.remainingPercent}% left</strong>
                                  <span class="subtle">(${w.usedPercent}% used${w.resetsAt ? ` · <span data-countdown-iso="${esc(w.resetsAt)}" data-countdown-prefix="resets in ">resets in ${formatCountdown(w.resetsAt)}</span>` : ''})</span>
                                </span>
                              </div>
                              <div class="usage-meter-track">
                                <div class="usage-meter-fill ${fillCls}" style="width:${Math.min(100, Math.max(0, w.usedPercent))}%;"></div>
                              </div>
                            </div>
                          `;
                        })
                        .join('')
                    : ''
                }

                ${
                  u.found
                    ? `
                      <div class="usage-ledger-strip font-mono">
                        <span>5h: <strong>${formatTokens(u.ledger?.tokens5h)}</strong> tok (${u.ledger?.turns5h || 0} turns)</span>
                        <span>24h: <strong>${formatTokens(u.ledger?.tokens24h)}</strong> tok</span>
                        <span>Total: <strong>${formatTokens(u.ledger?.totalTokens)}</strong> tok</span>
                        <span>KV Cache: <strong>${formatTokens(u.ledger?.totalCacheTokens)}</strong> tok</span>
                        ${u.ledger?.totalUsd ? `<span>$${u.ledger.totalUsd.toFixed(2)}</span>` : ''}
                      </div>
                    `
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </section>

      <section class="settings-section">
        <h2>Auto-Resume After Credit Refresh</h2>
        <div class="flat-table-row">
          <div>
            <strong>Automatically restart paused Factory tasks when credits refresh</strong>
            <div class="subtle" style="font-size:11.5px;">When all CLIs on a stage bench exhaust quota, Facto checkpoints the worktree + HANDOFF.md, persists the reset time in SQLite, and automatically resumes to complete the work after refresh.</div>
          </div>
          <button
            class="chip-toggle ${autoResumeOn ? 'is-on' : ''}"
            data-action="toggle-auto-resume"
            data-next="${autoResumeOn ? '0' : '1'}"
            type="button"
          >${autoResumeOn ? 'Enabled' : 'Disabled'}</button>
        </div>
        <form id="quota-cooldown-form" class="row" style="max-width:420px;">
          <label class="field">
            <span>Fallback cooldown if provider omits reset time (minutes)</span>
            <input type="number" name="cooldownMin" min="1" max="1440" value="${cooldownMin}" />
          </label>
          <button class="btn" style="align-self:flex-end;" type="submit">Save</button>
        </form>

        ${
          schedules.length === 0
            ? '<div class="muted" style="font-size:12px;">No tasks currently waiting on credit refresh.</div>'
            : schedules
                .map(
                  (s) => `
                <div class="flat-table-row">
                  <div>
                    <div class="row">
                      <button class="btn ghost font-mono" style="height:22px;padding:0 5px;" data-open-task="${esc(s.taskId)}" type="button">${esc(s.taskId)}</button>
                      <span class="tag font-mono">${esc(s.cliId)} · ${esc(s.stageId)}</span>
                      <span class="tag ${s.status === 'scheduled' ? 'warn' : s.status === 'resumed' ? 'ok' : ''} font-mono">${esc(s.status)}</span>
                      <span class="font-mono subtle" style="font-size:11px;">ckpt ${esc(s.checkpointCommit.slice(0, 8))}</span>
                    </div>
                    <div class="subtle" style="font-size:11.5px;margin-top:3px;">${esc(s.reason)}</div>
                  </div>
                  <div class="row">
                    ${
                      s.status === 'scheduled'
                        ? `
                          <span class="tag warn font-mono" data-countdown-iso="${esc(s.resumeAt)}" data-countdown-prefix="In ">In ${formatCountdown(s.resumeAt)}</span>
                          <button class="btn primary" data-quota-resume="${esc(s.taskId)}" type="button">Resume Now</button>
                          <button class="btn ghost" data-quota-cancel="${esc(s.taskId)}" type="button">Cancel</button>
                        `
                        : `<span class="font-mono subtle" style="font-size:11px;">${esc((s.updatedAt || '').slice(11, 19))}</span>`
                    }
                  </div>
                </div>
              `,
                )
                .join('')
        }
      </section>

      <section class="settings-section">
        <div class="row-between">
          <h2>Discovered Models (${models.length})</h2>
          <button class="btn" data-action="refresh-models" type="button">Refresh CLIs &amp; Models</button>
        </div>
        <div class="row wrap">
          ${models.map((m) => `<span class="tag font-mono">${esc(m.id)}</span>`).join('') || '<span class="muted">Discovering installed CLI models...</span>'}
        </div>
      </section>
    `;
  } else if (ui.settingsTab === 'memory') {
    contentHtml = `
      <section class="settings-section">
        <h2>Add Memory Rule</h2>
        <form id="add-memory-form" style="display:flex;flex-direction:column;gap:10px;">
          <div class="field-2">
            <label class="field">
              <span>Memory Plane</span>
              <select name="tier">
                <option value="product">Product (PM)</option>
                <option value="taste">User Taste (Global)</option>
                <option value="architecture">Architecture</option>
                <option value="incident">Incident Log</option>
              </select>
            </label>
            <label class="field">
              <span>Project</span>
              <select name="projectId">
                ${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === ui.activeProjectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
              </select>
            </label>
          </div>
          <div class="row">
            <input type="text" name="text" required placeholder="Clear imperative product, taste, or architecture rule..." />
            <button class="btn primary" type="submit">Save Rule</button>
          </div>
        </form>
      </section>
      ${renderMemoryLoopSection()}
      <section class="settings-section">
        <h2>Active Memory Rules (${memories.length})</h2>
        ${
          memories.length === 0
            ? '<div class="muted">No memory rules stored yet. Add product invariants above or steer an agent to learn preferences.</div>'
            : memories
                .map(
                  (m) => `
              <div class="flat-table-row">
                <div style="flex:1;min-width:220px;">
                  <div class="row" style="margin-bottom:4px;">
                    <span class="tag accent">${esc(m.tier)}</span>
                    <span class="tag">${m.projectId ? esc(getProject(m.projectId)?.name || m.projectId) : 'Global'}</span>
                  </div>
                  <div>${esc(m.text)}</div>
                </div>
                <div class="row">
                  <button class="btn" data-pin-mem="${esc(m.id)}" data-pinned="${m.pinned ? '1' : '0'}" type="button">${m.pinned ? 'Pinned' : 'Pin'}</button>
                  <button class="btn danger" data-del-mem="${esc(m.id)}" type="button">Delete</button>
                </div>
              </div>
            `,
                )
                .join('')
        }
      </section>
    `;
  } else if (ui.settingsTab === 'skills') {
    const skills = getSkillCatalog();
    contentHtml = `
      <section class="settings-section">
        <h2>Add Custom Skill</h2>
        <form id="add-skill-form" style="display:flex;flex-direction:column;gap:10px;">
          <div class="field-2">
            <label class="field">
              <span>Skill Name</span>
              <input type="text" name="name" required placeholder="e.g., Strict TypeScript Audit" />
            </label>
            <label class="field">
              <span>Optional File / SKILL.md Path</span>
              <input type="text" name="sourcePath" class="font-mono" placeholder="/path/to/SKILL.md (optional)" />
            </label>
          </div>
          <label class="field">
            <span>Short Description</span>
            <input type="text" name="description" placeholder="What this skill teaches an agent stage or sub-agent..." />
          </label>
          <label class="field">
            <span>Skill Instructions (Injected into Agent Prompt)</span>
            <textarea name="instructions" rows="3" required placeholder="Clear, concrete instructions injected whenever this skill is attached to a workflow stage or sub-agent..."></textarea>
          </label>
          <div class="row-between">
            <input type="text" name="tags" style="max-width:260px;" placeholder="Tags (comma-separated: build, review, ui)" />
            <button class="btn primary" type="submit">Add Skill</button>
          </div>
        </form>
      </section>
      <section class="settings-section">
        <h2>Registered Skills (${skills.length})</h2>
        ${skills
          .map(
            (sk) => `
          <div class="flat-table-row">
            <div style="flex:1;min-width:220px;">
              <div class="row wrap" style="margin-bottom:3px;">
                <strong>${esc(sk.name)}</strong>
                <span class="tag font-mono">${esc(sk.id)}</span>
                ${sk.builtIn ? '<span class="tag">built-in</span>' : '<span class="tag accent">custom</span>'}
                ${(sk.tags || []).map((tg) => `<span class="tag font-mono">${esc(tg)}</span>`).join('')}
              </div>
              <div class="subtle" style="font-size:11.5px;">${esc(sk.description || sk.instructions)}</div>
              ${sk.sourcePath ? `<div class="font-mono subtle" style="font-size:10.5px;margin-top:2px;">${esc(sk.sourcePath)}</div>` : ''}
            </div>
            <div class="row">
              <button class="chip-toggle ${sk.enabled ? 'is-on' : ''}" data-skill-toggle="${esc(sk.id)}" data-enabled="${sk.enabled ? '1' : '0'}" type="button">${sk.enabled ? 'Enabled' : 'Disabled'}</button>
              ${!sk.builtIn ? `<button class="btn danger" data-skill-del="${esc(sk.id)}" type="button">Delete</button>` : ''}
            </div>
          </div>
        `,
          )
          .join('')}
      </section>
    `;
  } else if (ui.settingsTab === 'mcps') {
    const mcps = getMcpCatalog();
    contentHtml = `
      <section class="settings-section">
        <h2>Add MCP Connector</h2>
        <form id="add-mcp-form" style="display:flex;flex-direction:column;gap:10px;">
          <div class="field-2">
            <label class="field">
              <span>Connector Name</span>
              <input type="text" name="name" required placeholder="e.g., Linear MCP or Postgres MCP" />
            </label>
            <label class="field">
              <span>Transport</span>
              <select name="transport">
                <option value="stdio">stdio (local command)</option>
                <option value="http">http (remote MCP URL)</option>
              </select>
            </label>
          </div>
          <div class="field-2">
            <label class="field">
              <span>Command (stdio)</span>
              <input type="text" name="command" class="font-mono" placeholder="npx" />
            </label>
            <label class="field">
              <span>Args (space-separated)</span>
              <input type="text" name="args" class="font-mono" placeholder="-y @modelcontextprotocol/server-github" />
            </label>
          </div>
          <div class="field-2">
            <label class="field">
              <span>Endpoint URL (http)</span>
              <input type="text" name="url" class="font-mono" placeholder="https://mcp.example.com/mcp" />
            </label>
            <label class="field">
              <span>Required Env Var Names</span>
              <input type="text" name="envKeys" class="font-mono" placeholder="LINEAR_API_KEY, GITHUB_TOKEN" />
            </label>
          </div>
          <div class="row">
            <input type="text" name="description" placeholder="Short description of tools provided by this MCP server..." />
            <button class="btn primary" type="submit">Add Connector</button>
          </div>
        </form>
      </section>
      <section class="settings-section">
        <h2>Registered MCP Connectors (${mcps.length})</h2>
        ${mcps
          .map((m) => {
            const target = m.transport === 'http' ? m.url || '' : [m.command, ...(m.args || [])].filter(Boolean).join(' ');
            return `
          <div class="flat-table-row">
            <div style="flex:1;min-width:220px;">
              <div class="row wrap" style="margin-bottom:3px;">
                <strong>${esc(m.name)}</strong>
                <span class="tag font-mono">${esc(m.id)}</span>
                <span class="tag font-mono">${esc(m.transport)}</span>
                ${m.builtIn ? '<span class="tag">built-in</span>' : '<span class="tag accent">custom</span>'}
              </div>
              <div class="subtle" style="font-size:11.5px;">${esc(m.description)}</div>
              ${target ? `<div class="font-mono subtle" style="font-size:10.5px;margin-top:2px;">${esc(target)}</div>` : ''}
            </div>
            <div class="row">
              <button class="chip-toggle ${m.enabled ? 'is-on' : ''}" data-mcp-toggle="${esc(m.id)}" data-enabled="${m.enabled ? '1' : '0'}" type="button">${m.enabled ? 'Enabled' : 'Disabled'}</button>
              ${!m.builtIn ? `<button class="btn danger" data-mcp-del="${esc(m.id)}" type="button">Delete</button>` : ''}
            </div>
          </div>
        `;
          })
          .join('')}
      </section>
    `;
  } else {
    const autoApprove = settings.autoApproveBuildTools !== false;
    contentHtml = `
      <section class="settings-section">
        <h2>Execution Permissions</h2>
        <div class="flat-table-row">
          <div style="flex:1;min-width:240px;">
            <div class="row wrap" style="gap:6px;">
              <strong>Auto-approve build tools (<span class="font-mono">--dangerously-skip-permissions</span>)</strong>
              <span class="tag warn font-mono">Host exec</span>
            </div>
            <div class="subtle" style="font-size:11.5px;margin-top:3px;">When enabled, Build-stage CLI agents execute shell commands and file edits without interactive permission prompts. Disable to require stricter approval handling.</div>
          </div>
          <button
            class="chip-toggle ${autoApprove ? 'is-on' : ''}"
            data-action="toggle-auto-approve"
            data-next="${autoApprove ? '0' : '1'}"
            type="button"
          >${autoApprove ? 'Enabled' : 'Disabled'}</button>
        </div>
      </section>
      <section class="settings-section">
        <h2>Theme</h2>
        <div class="row">
          <button class="chip-toggle ${settings.theme !== 'light' ? 'is-on' : ''}" data-set-theme="dark" type="button">Dark (Default)</button>
          <button class="chip-toggle ${settings.theme === 'light' ? 'is-on' : ''}" data-set-theme="light" type="button">Light</button>
        </div>
      </section>
      <section class="settings-section">
        <h2>Pipeline Presets</h2>
        <div class="row wrap">
          <button class="btn primary" data-apply-preset="zazen_factory" type="button">Software Factory (6-Stage)</button>
          <button class="btn" data-apply-preset="production" type="button">Production Team</button>
          <button class="btn" data-apply-preset="solo" type="button">Solo Fast Track</button>
          <button class="btn" data-apply-preset="strict" type="button">Strict High-Trust</button>
        </div>
      </section>
    `;
  }

  return `
    <div class="full-page">
      <div class="sub-topbar">
        <div class="row">
          <button class="btn ghost" data-go-home type="button">${SVG_BACK}<span>Board</span></button>
          <span class="sep">/</span>
          <h1>Global Settings</h1>
        </div>
        <div class="row" style="gap:10px;">
          <span class="font-mono subtle" style="font-size:11.5px;">Repo Map: ${ui.data.repoMap?.totalFilesIndexed ?? 0} files (~${ui.data.repoMap?.tokenEstimate ?? 0} tok)</span>
          <span class="tag font-mono">${FACTO_VERSION}</span>
        </div>
      </div>
      <div class="settings-split">
        <nav class="settings-nav" aria-label="Global Settings">
          <button class="nav-item ${ui.settingsTab === 'repos' ? 'is-active' : ''}" data-settings-tab="repos" type="button"><span>Repositories</span><span class="font-mono subtle">${projects.length}</span></button>
          <button class="nav-item ${ui.settingsTab === 'clis' ? 'is-active' : ''}" data-settings-tab="clis" type="button"><span>CLIs &amp; Usage</span><span class="font-mono subtle">${models.length}</span></button>
          <button class="nav-item ${ui.settingsTab === 'skills' ? 'is-active' : ''}" data-settings-tab="skills" type="button"><span>Skills</span><span class="font-mono subtle">${getSkillCatalog().length}</span></button>
          <button class="nav-item ${ui.settingsTab === 'mcps' ? 'is-active' : ''}" data-settings-tab="mcps" type="button"><span>MCP Connectors</span><span class="font-mono subtle">${getMcpCatalog().length}</span></button>
          <button class="nav-item ${ui.settingsTab === 'integrations' ? 'is-active' : ''}" data-settings-tab="integrations" type="button"><span>Integrations</span></button>
          <button class="nav-item ${ui.settingsTab === 'memory' ? 'is-active' : ''}" data-settings-tab="memory" type="button"><span>Mega Memory</span><span class="font-mono subtle">${memories.length}</span></button>
          <button class="nav-item ${ui.settingsTab === 'appearance' ? 'is-active' : ''}" data-settings-tab="appearance" type="button"><span>General &amp; Theme</span></button>
          <div class="settings-nav-version font-mono">Facto ${FACTO_VERSION}</div>
        </nav>
        <div class="settings-content">${contentHtml}</div>
      </div>
    </div>
  `;
}

let lastRenderedViewKey = '';

function captureViewSnapshot(root) {
  const viewKey =
    ui.page.kind === 'task'
      ? `task:${ui.page.taskId}`
      : ui.page.kind === 'stage'
        ? `stage:${ui.page.projectId || ui.activeProjectId}`
        : ui.page.kind === 'settings'
          ? `settings:${ui.settingsTab}`
          : `workspace:${ui.activeProjectId || ''}`;

  const sameView = viewKey === lastRenderedViewKey;
  const snap = {
    viewKey,
    sameView,
    focusSelector: null,
    selStart: null,
    selEnd: null,
    scrolls: new Map(),
    drafts: new Map(),
    openDetails: new Set(),
  };

  if (!sameView) return snap;

  // Capture focus + selection
  const active = document.activeElement;
  if (active && root.contains(active)) {
    if (active.id) {
      snap.focusSelector = `#${escapeCssAttr(active.id)}`;
    } else if (active.dataset?.draftField) {
      snap.focusSelector = `[data-draft-field="${escapeCssAttr(active.dataset.draftField)}"]`;
    } else if (active.dataset?.subName !== undefined) {
      snap.focusSelector = `[data-sub-name="${escapeCssAttr(active.dataset.subName)}"]`;
    } else if (active.dataset?.subPrompt !== undefined) {
      snap.focusSelector = `[data-sub-prompt="${escapeCssAttr(active.dataset.subPrompt)}"]`;
    } else if (active.dataset?.cmdName !== undefined) {
      snap.focusSelector = `[data-cmd-name="${escapeCssAttr(active.dataset.cmdName)}"]`;
    } else if (active.dataset?.cmdVal !== undefined) {
      snap.focusSelector = `[data-cmd-val="${escapeCssAttr(active.dataset.cmdVal)}"]`;
    }
    if (snap.focusSelector && typeof active.selectionStart === 'number') {
      snap.selStart = active.selectionStart;
      snap.selEnd = active.selectionEnd;
    }
  }

  // Capture draft values for composers & text inputs
  const draftSelectors = [
    '#pm-chat-input',
    '#pm-project-search',
    '#task-steer-input',
    '#diff-comment-form textarea[name="text"]',
    '#ask-pm-test-form input[name="question"]',
    '#add-repo-form input[name="repoPath"]',
    '#add-repo-form input[name="name"]',
  ];
  for (const sel of draftSelectors) {
    const el = root.querySelector(sel);
    if (el && typeof el.value === 'string' && el.value.length > 0) {
      snap.drafts.set(sel, el.value);
    }
  }

  // Capture scroll positions of key scrollable panes
  const scrollSelectors = [
    '#pm-chat-feed',
    '#session-stream',
    '.side-body',
    '.settings-content',
    '.session-rail-list',
    '.wf-inspector-body',
    '.board-columns',
  ];
  for (const sel of scrollSelectors) {
    const el = root.querySelector(sel);
    if (el) {
      snap.scrolls.set(sel, { top: el.scrollTop, left: el.scrollLeft });
    }
  }
  root.querySelectorAll('.stage-col-list[data-stage-col]').forEach((el) => {
    const key = `.stage-col-list[data-stage-col="${escapeCssAttr(el.dataset.stageCol)}"]`;
    snap.scrolls.set(key, { top: el.scrollTop, left: el.scrollLeft });
  });

  // Capture open <details> keys
  root.querySelectorAll('details[data-details-key]').forEach((el) => {
    if (el.open) snap.openDetails.add(el.dataset.detailsKey);
  });

  return snap;
}

function restoreViewSnapshot(root, snap) {
  if (!snap.sameView) {
    lastRenderedViewKey = snap.viewKey;
    return;
  }

  // Restore open <details>
  if (snap.openDetails.size > 0) {
    root.querySelectorAll('details[data-details-key]').forEach((el) => {
      if (snap.openDetails.has(el.dataset.detailsKey)) {
        el.open = true;
      }
    });
  }

  // Restore drafts
  for (const [sel, val] of snap.drafts.entries()) {
    const el = root.querySelector(sel);
    if (el && !el.disabled && el.value !== val) {
      el.value = val;
    }
  }

  // Restore scroll positions
  for (const [sel, pos] of snap.scrolls.entries()) {
    const el = root.querySelector(sel);
    if (el) {
      el.scrollTop = pos.top;
      el.scrollLeft = pos.left;
    }
  }

  // Restore focus & caret selection
  if (snap.focusSelector) {
    const el = root.querySelector(snap.focusSelector);
    if (el && typeof el.focus === 'function' && !el.disabled) {
      try {
        el.focus({ preventScroll: true });
        if (snap.selStart !== null && typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart);
        }
      } catch {
        // ignore focus restoration failures
      }
    }
  }
}

function render() {
  if (!ui.data) return;
  renderTopbar();
  const root = document.getElementById('root-view');
  if (!root) return;

  const snap = captureViewSnapshot(root);

  if (ui.page.kind === 'task') root.innerHTML = renderTaskSessionPage();
  else if (ui.page.kind === 'stage') {
    root.innerHTML = renderWorkflowStudioPage();
    mountActiveWorkflowCanvas();
  } else if (ui.page.kind === 'settings') root.innerHTML = renderSettingsPage();
  else root.innerHTML = renderWorkspacePage();

  restoreViewSnapshot(root, snap);
}

/* ============================================================================
   EVENT HANDLERS
   ============================================================================ */

document.addEventListener('click', (e) => {
  const t = e.target && typeof e.target.closest === 'function' ? e.target : e.target?.parentElement;
  if (!t) return;

  if (t.closest('#btn-retry-connection') || t.closest('#btn-offline-fallback-retry')) {
    setOfflineBanner(null);
    void loadBootstrap().then(() => {
      connectSse();
    });
    return;
  }

  if (t.closest('#btn-close-confirm') || t.closest('#btn-cancel-confirm') || t.id === 'confirm-modal') {
    closeConfirmDialog(false);
    return;
  }

  if (t.closest('#btn-ok-confirm')) {
    closeConfirmDialog(true);
    return;
  }

  if (t.closest('#btn-close-add-stage') || t.closest('#btn-cancel-add-stage') || t.id === 'add-stage-modal') {
    document.getElementById('add-stage-modal')?.classList.add('hidden');
    return;
  }

  if (t.closest('#btn-close-create-pr') || t.closest('#btn-cancel-create-pr') || t.id === 'create-pr-modal') {
    document.getElementById('create-pr-modal')?.classList.add('hidden');
    return;
  }

  if (t.closest('#btn-close-import-issue') || t.id === 'import-issue-modal') {
    document.getElementById('import-issue-modal')?.classList.add('hidden');
    return;
  }

  if (t.closest('#btn-new-task-import-issue')) {
    document.getElementById('new-task-modal')?.classList.add('hidden');
    openImportIssueModal();
    return;
  }

  if (t.closest('#btn-toggle-pm')) {
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      if (ui.page.kind !== 'workspace') {
        ui.page = { kind: 'workspace' };
        ui.wfDraft = null;
        ui.pmOpen = true;
      } else {
        ui.pmOpen = !ui.pmOpen;
      }
      render();
    });
    return;
  }

  if (t.closest('#btn-home') || t.closest('[data-go-home]')) {
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'workspace' };
      ui.wfDraft = null;
      ui.tasteProposal = null;
      render();
    });
    return;
  }

  if (t.closest('#btn-needs-filter')) {
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'workspace' };
      ui.wfDraft = null;
      ui.onlyNeedsYou = !ui.onlyNeedsYou;
      render();
    });
    return;
  }

  if (t.closest('#btn-open-settings')) {
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'settings' };
      if (ui.settingsTab === 'integrations' && !ui.integrations) {
        void loadIntegrations();
      }
      render();
    });
    return;
  }

  if (t.closest('#btn-usage-status')) {
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'settings' };
      ui.settingsTab = 'clis';
      render();
    });
    return;
  }

  if (t.closest('#btn-open-new-task')) {
    const modal = document.getElementById('new-task-modal');
    const selProj = document.getElementById('new-task-project');
    const selStage = document.getElementById('new-task-stage');
    if (modal && selProj && selStage && ui.data) {
      if ((ui.data.projects || []).length === 0) {
        toast('Add a local git repository first', 'warn');
        ui.showAddRepo = true;
        ui.page = { kind: 'workspace' };
        ui.pmOpen = true;
        render();
        return;
      }
      selProj.innerHTML = ui.data.projects
        .map((p) => `<option value="${esc(p.id)}" ${p.id === ui.activeProjectId ? 'selected' : ''}>${esc(p.name)}</option>`)
        .join('');
      const targetProjId = selProj.value || ui.activeProjectId || ui.data.projects[0]?.id;
      const stages = (ui.data.pipelines[targetProjId]?.config?.stages || []).filter((s) => s.enabled);
      selStage.innerHTML = stages.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
      modal.classList.remove('hidden');
    }
    return;
  }

  if (t.closest('#btn-close-new-task') || t.closest('#btn-cancel-new-task') || t.id === 'new-task-modal') {
    document.getElementById('new-task-modal')?.classList.add('hidden');
    return;
  }

  const selProj = t.closest('[data-select-project]');
  if (selProj) {
    ui.activeProjectId = selProj.dataset.selectProject;
    void loadPmThread(ui.activeProjectId).then(render);
    return;
  }

  const boardProj = t.closest('[data-board-project]');
  if (boardProj) {
    ui.boardProjectFilter = boardProj.dataset.boardProject;
    render();
    return;
  }

  const openTask = t.closest('[data-open-task]');
  if (openTask) {
    const tid = openTask.dataset.openTask;
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'task', taskId: tid };
      ui.tasteProposal = null;
      void loadTaskDetail(tid).then(render);
    });
    return;
  }

  const openStage = t.closest('[data-open-stage]');
  if (openStage) {
    ui.page = {
      kind: 'stage',
      projectId: openStage.dataset.project || ui.activeProjectId,
      stageId: openStage.dataset.openStage,
    };
    ui.wfDraft = null;
    ui.wfCanvas.inspectorOpen = true;
    render();
    return;
  }

  const settingsTab = t.closest('[data-settings-tab]');
  if (settingsTab) {
    ui.settingsTab = settingsTab.dataset.settingsTab;
    if (ui.settingsTab === 'integrations' && !ui.integrations) {
      void loadIntegrations();
    }
    render();
    return;
  }

  const importTabBtn = t.closest('[data-import-tab]');
  if (importTabBtn) {
    ui.importModalTab = importTabBtn.dataset.importTab;
    renderImportIssueModalBody();
    return;
  }

  const importGhBtn = t.closest('[data-import-gh-issue]');
  if (importGhBtn) {
    const issueNumber = Number(importGhBtn.dataset.importGhIssue);
    const repo = importGhBtn.dataset.importGhRepo || ui.githubIssuesRepo || ui.integrations?.github?.defaultRepo || undefined;
    const projectId = ui.importTargetProjectId || ui.activeProjectId || ui.data?.projects?.[0]?.id;
    if (!projectId) {
      toast('Add a local git repository first', 'warn');
      return;
    }
    importGhBtn.disabled = true;
    void api('/api/integrations/github/import', {
      method: 'POST',
      body: JSON.stringify({ projectId, repo, issueNumber }),
    })
      .then((res) => {
        document.getElementById('import-issue-modal')?.classList.add('hidden');
        toast(`Imported GitHub #${issueNumber} as task ${res.task.id}`);
        ui.page = { kind: 'task', taskId: res.task.id };
        return loadBootstrap();
      })
      .catch((err) => {
        importGhBtn.disabled = false;
        toast(`Import failed: ${err.message}`, 'warn');
      });
    return;
  }

  const importJiraBtn = t.closest('[data-import-jira-issue]');
  if (importJiraBtn) {
    const issueKey = importJiraBtn.dataset.importJiraIssue;
    const projectId = ui.importTargetProjectId || ui.activeProjectId || ui.data?.projects?.[0]?.id;
    if (!projectId) {
      toast('Add a local git repository first', 'warn');
      return;
    }
    importJiraBtn.disabled = true;
    void api('/api/integrations/jira/import', {
      method: 'POST',
      body: JSON.stringify({ projectId, issueKey }),
    })
      .then((res) => {
        document.getElementById('import-issue-modal')?.classList.add('hidden');
        toast(`Imported Jira ${issueKey} as task ${res.task.id}`);
        ui.page = { kind: 'task', taskId: res.task.id };
        return loadBootstrap();
      })
      .catch((err) => {
        importJiraBtn.disabled = false;
        toast(`Import failed: ${err.message}`, 'warn');
      });
    return;
  }

  const sideTab = t.closest('[data-task-side-tab]');
  if (sideTab) {
    ui.taskSideTab = sideTab.dataset.taskSideTab;
    render();
    return;
  }

  const launchPm = t.closest('[data-launch-pm]');
  if (launchPm) {
    const msg = ui.pmMessages.find((m) => m.id === launchPm.dataset.launchPm);
    if (msg) {
      void api(`/api/projects/${encodeURIComponent(ui.activeProjectId)}/pm/launch-task`, {
        method: 'POST',
        body: JSON.stringify({
          title: msg.suggestedTitle || 'Scoped Feature',
          goal: msg.content,
          bullets: msg.bullets,
          sourcePmMessageId: msg.id,
        }),
      })
        .then((r) => {
          toast(`Launched real worktree task ${r.task.id}`);
          ui.page = { kind: 'task', taskId: r.task.id };
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    }
    return;
  }

  const resolveEsc = t.closest('[data-resolve-esc]');
  if (resolveEsc) {
    const taskId = resolveEsc.dataset.task;
    void api(`/api/tasks/${encodeURIComponent(taskId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: crypto.randomUUID?.() || String(Date.now()),
        action: 'resolve_escalation',
        escalationId: resolveEsc.dataset.resolveEsc,
        answer: resolveEsc.dataset.answer,
        saveToMemory: true,
      }),
    })
      .then(() => {
        toast('Decision saved to Product Memory & resumed agent');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const taskAction = t.closest('[data-task-action]');
  if (taskAction) {
    const taskId = taskAction.dataset.task;
    const action = taskAction.dataset.taskAction;
    void api(`/api/tasks/${encodeURIComponent(taskId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: crypto.randomUUID?.() || String(Date.now()),
        action,
      }),
    })
      .then((res) => {
        if (action === 'abort') toast(`Stopped live process for ${taskId}`, 'warn');
        else if (action === 'swap_agent') toast(`Checkpointed ${res.checkpointSha?.slice(0, 8)} → switched to ${res.nextAgent}`);
        else if (res.mergeResult) toast(res.mergeResult.status === 'merged' ? `Merged ${taskId} cleanly` : `Merge blocked: ${res.mergeResult.status}`, res.mergeResult.status === 'merged' ? 'ok' : 'warn');
        else toast(`${taskId}: ${action} started`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const wfZoom = t.closest('[data-wf-zoom]');
  if (wfZoom && ui.wfDraft) {
    const delta = Number(wfZoom.dataset.wfZoom || 0);
    ui.wfCanvas.zoom = Math.min(1.5, Math.max(0.5, Number((ui.wfCanvas.zoom + delta).toFixed(2))));
    render();
    return;
  }

  const wfSelEdge = t.closest('[data-wf-select-edge]');
  if (wfSelEdge && ui.wfDraft) {
    ui.wfCanvas.selectedEdgeId = wfSelEdge.dataset.wfSelectEdge;
    ui.wfCanvas.selectedStageId = null;
    ui.wfCanvas.inspectorOpen = true;
    render();
    return;
  }

  const wfActionEl = t.closest('[data-wf-action]');
  if (wfActionEl && ui.wfDraft) {
    const act = wfActionEl.dataset.wfAction;
    const cfg = ui.wfDraft.config;
    if (act === 'toggle-inspector') {
      ui.wfCanvas.inspectorOpen = !ui.wfCanvas.inspectorOpen;
      render();
      return;
    }
    if (act === 'auto-layout') {
      computeAutoLayout(cfg);
      markWorkflowDirty();
      render();
      return;
    }
    if (act === 'fit') {
      fitWorkflowCanvas(document.getElementById('wf-canvas-viewport'), cfg, ui.wfCanvas);
      render();
      return;
    }
    if (act === 'set-entry' && ui.wfCanvas.selectedStageId) {
      cfg.entryStageId = ui.wfCanvas.selectedStageId;
      markWorkflowDirty();
      render();
      return;
    }
    if (act === 'delete-edge' && ui.wfCanvas.selectedEdgeId) {
      const edgeId = ui.wfCanvas.selectedEdgeId;
      void showConfirmDialog({
        title: 'Delete Edge?',
        message: `Remove routing edge "${edgeId}" from the workflow draft?`,
        confirmLabel: 'Delete Edge',
        danger: true,
      }).then((ok) => {
        if (!ok || !ui.wfDraft) return;
        ui.wfDraft.config.edges = ui.wfDraft.config.edges.filter((e) => e.id !== edgeId);
        ui.wfCanvas.selectedEdgeId = null;
        markWorkflowDirty();
        render();
      });
      return;
    }
    if (act === 'delete-stage' && ui.wfCanvas.selectedStageId && cfg.stages.length > 1) {
      const delId = ui.wfCanvas.selectedStageId;
      const delStage = cfg.stages.find((s) => s.id === delId);
      void showConfirmDialog({
        title: `Delete Stage "${delStage?.name || delId}"?`,
        message: 'This will remove the stage and any connected routing edges from the workflow draft.',
        confirmLabel: 'Delete Stage',
        danger: true,
      }).then((ok) => {
        if (!ok || !ui.wfDraft || ui.wfDraft.config.stages.length <= 1) return;
        const c = ui.wfDraft.config;
        c.stages = c.stages.filter((s) => s.id !== delId);
        c.edges = c.edges.filter((e) => e.fromStageId !== delId && e.toStageId !== delId);
        if (c.entryStageId === delId) c.entryStageId = c.stages[0].id;
        ui.wfCanvas.selectedStageId = c.stages[0]?.id || null;
        markWorkflowDirty();
        render();
      });
      return;
    }
    if (act === 'add-stage') {
      const modal = document.getElementById('add-stage-modal');
      const nameInput = document.getElementById('add-stage-name');
      const kindSel = document.getElementById('add-stage-kind');
      if (modal && nameInput) {
        nameInput.value = '';
        if (kindSel) kindSel.value = 'custom';
        modal.classList.remove('hidden');
        nameInput.focus();
      }
      return;
    }
    if (act === 'save-workflow') {
      void saveWorkflowDraftNow({ silent: false });
      return;
    }
  }

  const openSettingsTab = t.closest('[data-open-settings-tab]');
  if (openSettingsTab) {
    const targetTab = openSettingsTab.dataset.openSettingsTab;
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) return;
      ui.page = { kind: 'settings' };
      ui.settingsTab = targetTab;
      if (targetTab === 'integrations' && !ui.integrations) {
        void loadIntegrations();
      }
      render();
    });
    return;
  }

  const stDraft = getSelectedWorkflowStage();
  const stageTplBtn = t.closest('[data-stage-template]');
  if (stageTplBtn && stDraft) {
    const tpl = STAGE_ONBOARD_TEMPLATES[stageTplBtn.dataset.stageTemplate];
    if (tpl) {
      stDraft.name = tpl.name;
      stDraft.kind = tpl.kind;
      stDraft.instructions = tpl.instructions;
      stDraft.skillIds = [...(tpl.skillIds || [])];
      stDraft.mcpConnectorIds = [...(tpl.mcpConnectorIds || [])];
      stDraft.preGateCommands = structuredClone(tpl.preGateCommands || []);
      if (tpl.executionMode) stDraft.executionMode = tpl.executionMode;
      if (tpl.entryGate) stDraft.entryGate = { ...tpl.entryGate };
      if (tpl.exitGate) stDraft.exitGate = { ...tpl.exitGate };
      if (tpl.subagents) stDraft.subagents = structuredClone(tpl.subagents);
      markWorkflowDirty();
      toast(`Applied "${tpl.name}" stage template`);
      render();
    }
    return;
  }

  const subSkillBtn = t.closest('[data-sub-skill]');
  if (subSkillBtn && stDraft) {
    const [idxStr, skId] = subSkillBtn.dataset.subSkill.split(':');
    const sub = stDraft.subagents?.[Number(idxStr)];
    if (sub && skId) {
      const list = sub.skillIds || [];
      sub.skillIds = list.includes(skId) ? list.filter((x) => x !== skId) : [...list, skId];
      markWorkflowDirty();
      render();
    }
    return;
  }

  const subMcpBtn = t.closest('[data-sub-mcp]');
  if (subMcpBtn && stDraft) {
    const [idxStr, mcpId] = subMcpBtn.dataset.subMcp.split(':');
    const sub = stDraft.subagents?.[Number(idxStr)];
    if (sub && mcpId) {
      const list = sub.mcpConnectorIds || [];
      sub.mcpConnectorIds = list.includes(mcpId) ? list.filter((x) => x !== mcpId) : [...list, mcpId];
      markWorkflowDirty();
      render();
    }
    return;
  }

  const toggleSkill = t.closest('[data-toggle-skill]');
  if (toggleSkill && stDraft) {
    const sk = toggleSkill.dataset.toggleSkill;
    const list = stDraft.skillIds || [];
    stDraft.skillIds = list.includes(sk) ? list.filter((x) => x !== sk) : [...list, sk];
    markWorkflowDirty();
    render();
    return;
  }

  const toggleMcp = t.closest('[data-toggle-mcp]');
  if (toggleMcp && stDraft) {
    const m = toggleMcp.dataset.toggleMcp;
    const list = stDraft.mcpConnectorIds || [];
    stDraft.mcpConnectorIds = list.includes(m) ? list.filter((x) => x !== m) : [...list, m];
    markWorkflowDirty();
    render();
    return;
  }

  const benchUp = t.closest('[data-bench-up]');
  if (benchUp && stDraft) {
    const idx = Number(benchUp.dataset.benchUp);
    if (idx > 0) {
      const arr = stDraft.agentBench;
      [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
      markWorkflowDirty();
      render();
    }
    return;
  }

  const subRemove = t.closest('[data-sub-remove]');
  if (subRemove && stDraft) {
    stDraft.subagents.splice(Number(subRemove.dataset.subRemove), 1);
    markWorkflowDirty();
    render();
    return;
  }

  const cmdRemove = t.closest('[data-cmd-remove]');
  if (cmdRemove && stDraft) {
    stDraft.preGateCommands.splice(Number(cmdRemove.dataset.cmdRemove), 1);
    markWorkflowDirty();
    render();
    return;
  }

  const setTheme = t.closest('[data-set-theme]');
  if (setTheme) {
    void api('/api/settings', { method: 'PUT', body: JSON.stringify({ theme: setTheme.dataset.setTheme }) }).then(loadBootstrap);
    return;
  }

  const presetBtn = t.closest('[data-apply-preset]');
  if (presetBtn) {
    const preset = presetBtn.dataset.applyPreset;
    if (!ui.activeProjectId) {
      toast('Add a local git repository first', 'warn');
      return;
    }
    void showConfirmDialog({
      title: 'Apply Pipeline Preset?',
      message: `Replace the active workflow for this repository with the "${preset}" preset? You can undo via snapshot history.`,
      confirmLabel: 'Apply Preset',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      void api(`/api/pipeline/${encodeURIComponent(ui.activeProjectId)}/preset`, {
        method: 'POST',
        body: JSON.stringify({ preset }),
      })
        .then(() => {
          ui.wfDraft = null;
          toast('Applied pipeline preset');
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    });
    return;
  }

  const skillToggle = t.closest('[data-skill-toggle]');
  if (skillToggle) {
    const id = skillToggle.dataset.skillToggle;
    const nextEnabled = skillToggle.dataset.enabled !== '1';
    void api(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: nextEnabled }),
    })
      .then(() => loadBootstrap())
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const skillDel = t.closest('[data-skill-del]');
  if (skillDel) {
    const id = skillDel.dataset.skillDel;
    void showConfirmDialog({
      title: 'Delete Skill?',
      message: `Permanently remove skill "${id}" from Facto?`,
      confirmLabel: 'Delete Skill',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      void api(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' })
        .then(() => {
          toast('Deleted skill');
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    });
    return;
  }

  const mcpToggle = t.closest('[data-mcp-toggle]');
  if (mcpToggle) {
    const id = mcpToggle.dataset.mcpToggle;
    const nextEnabled = mcpToggle.dataset.enabled !== '1';
    void api(`/api/mcp-connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: nextEnabled }),
    })
      .then(() => loadBootstrap())
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const mcpDel = t.closest('[data-mcp-del]');
  if (mcpDel) {
    const id = mcpDel.dataset.mcpDel;
    void showConfirmDialog({
      title: 'Delete MCP Connector?',
      message: `Permanently remove MCP connector "${id}" from Facto?`,
      confirmLabel: 'Delete Connector',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      void api(`/api/mcp-connectors/${encodeURIComponent(id)}`, { method: 'DELETE' })
        .then(() => {
          toast('Deleted MCP connector');
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    });
    return;
  }

  const pinMem = t.closest('[data-pin-mem]');
  if (pinMem) {
    void api(`/api/memory/${encodeURIComponent(pinMem.dataset.pinMem)}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned: pinMem.dataset.pinned !== '1' }),
    }).then(loadBootstrap);
    return;
  }

  const delMem = t.closest('[data-del-mem]');
  if (delMem) {
    const memId = delMem.dataset.delMem;
    void showConfirmDialog({
      title: 'Delete Memory Rule?',
      message: 'Remove this rule from Mega Memory? Agents will no longer receive it.',
      confirmLabel: 'Delete Rule',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      void api(`/api/memory/${encodeURIComponent(memId)}`, { method: 'DELETE' })
        .then(() => {
          toast('Deleted memory rule');
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    });
    return;
  }

  const toggleAcc = t.closest('[data-toggle-stage-acc]');
  if (toggleAcc) {
    const key = toggleAcc.dataset.toggleStageAcc;
    const isOpen = toggleAcc.closest('.stage-section')?.classList.contains('is-open');
    ui.stageAccordions[key] = !isOpen;
    render();
    return;
  }

  const toggleInsp = t.closest('[data-toggle-inspector]');
  if (toggleInsp) {
    const targetTab = toggleInsp.dataset.toggleInspector;
    if (ui.inspectorOpen && ui.taskSideTab === targetTab) {
      ui.inspectorOpen = false;
    } else {
      ui.inspectorOpen = true;
      ui.taskSideTab = targetTab;
    }
    render();
    return;
  }

  const openFileDiff = t.closest('[data-open-file-diff]');
  if (openFileDiff) {
    const targetPath = (openFileDiff.dataset.openFileDiff || '').replace(/\\/g, '/').trim();
    ui.inspectorOpen = true;
    ui.taskSideTab = 'diff';
    render();
    const files = ui.taskLiveDiff?.files || [];
    const match =
      files.find((f) => f.path.replace(/\\/g, '/') === targetPath) ||
      files.find((f) => {
        const normFile = f.path.replace(/\\/g, '/');
        return targetPath.endsWith(`/${normFile}`) || normFile.endsWith(`/${targetPath}`);
      });
    if (match) {
      document.getElementById(diffAnchorId(match.path))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (targetPath) {
      toast(`No diff entry matched ${targetPath}`, 'warn');
    }
    return;
  }

  const copyTextBtn = t.closest('[data-copy-text]');
  if (copyTextBtn) {
    const text = copyTextBtn.dataset.copyText || '';
    navigator.clipboard?.writeText(text).then(
      () => toast('Copied to clipboard'),
      () => toast('Clipboard unavailable', 'warn'),
    );
    return;
  }

  const copyBtn = t.closest('[data-copy-code]');
  if (copyBtn) {
    const code = decodeURIComponent(copyBtn.dataset.copyCode || '');
    navigator.clipboard?.writeText(code).then(
      () => toast('Copied code block'),
      () => toast('Clipboard unavailable', 'warn'),
    );
    return;
  }

  const jumpDiff = t.closest('[data-jump-diff]');
  if (jumpDiff) {
    document.getElementById(jumpDiff.dataset.jumpDiff)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  const openDiffComment = t.closest('[data-open-diff-comment]');
  if (openDiffComment) {
    ui.activeDiffComment = {
      filePath: openDiffComment.dataset.openDiffComment,
      lineNumber: Number(openDiffComment.dataset.diffLine),
    };
    render();
    document.querySelector('#diff-comment-form textarea')?.focus();
    return;
  }

  // Handle quota resume/cancel BEFORE the data-action early return!
  const quotaResume = t.closest('[data-quota-resume]');
  if (quotaResume) {
    const tid = quotaResume.dataset.quotaResume;
    void api(`/api/quota/schedules/${encodeURIComponent(tid)}/resume`, { method: 'POST' })
      .then(() => {
        toast(`Resumed ${tid} immediately`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const quotaCancel = t.closest('[data-quota-cancel]');
  if (quotaCancel) {
    const tid = quotaCancel.dataset.quotaCancel;
    void api(`/api/quota/schedules/${encodeURIComponent(tid)}/cancel`, { method: 'POST' })
      .then(() => {
        toast(`Cancelled auto-resume for ${tid}`, 'warn');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  const actionEl = t.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;

  if (action === 'onboarding-add-repo') {
    ui.pmOpen = true;
    ui.showAddRepo = true;
    render();
    document.querySelector('#add-repo-form input[name="repoPath"]')?.focus();
    return;
  }
  if (action === 'open-import-issue') {
    openImportIssueModal();
    return;
  }
  if (action === 'go-integrations-from-modal') {
    document.getElementById('import-issue-modal')?.classList.add('hidden');
    ui.page = { kind: 'settings' };
    ui.settingsTab = 'integrations';
    if (!ui.integrations) void loadIntegrations();
    render();
    return;
  }
  if (action === 'open-create-pr') {
    openCreatePrModal(actionEl.dataset.task);
    return;
  }
  if (action === 'refresh-integrations') {
    void loadIntegrations();
    return;
  }
  if (action === 'refresh-github-issues') {
    const form = document.getElementById('github-integration-form');
    const repo = form?.querySelector('[name="defaultRepo"]')?.value || '';
    ui.githubIssuesRepo = repo;
    void fetchGithubIssues(repo);
    return;
  }
  if (action === 'refresh-github-issues-modal') {
    const repo = document.getElementById('import-gh-repo-input')?.value || '';
    ui.githubIssuesRepo = repo;
    void fetchGithubIssues(repo);
    return;
  }
  if (action === 'refresh-github-prs') {
    const form = document.getElementById('github-integration-form');
    const repo = form?.querySelector('[name="defaultRepo"]')?.value || '';
    ui.githubIssuesRepo = repo;
    void fetchGithubPrs(repo);
    return;
  }
  if (action === 'refresh-jira-issues') {
    const form = document.getElementById('jira-integration-form');
    const jql = form?.querySelector('[name="jql"]')?.value || '';
    void fetchJiraIssues(jql);
    return;
  }
  if (action === 'refresh-jira-issues-modal') {
    const jql = document.getElementById('import-jira-jql-input')?.value || '';
    void fetchJiraIssues(jql);
    return;
  }
  if (action === 'toggle-auto-approve') {
    const nextVal = actionEl.dataset.next === '1';
    void api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ autoApproveBuildTools: nextVal }),
    })
      .then(() => {
        toast(nextVal ? 'Auto-approve build tools enabled' : 'Auto-approve build tools disabled', nextVal ? 'warn' : 'ok');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (action === 'toggle-session-rail') {
    ui.sessionRailOpen = !ui.sessionRailOpen;
    render();
    return;
  }
  if (action === 'close-inspector') {
    ui.inspectorOpen = false;
    render();
    return;
  }
  if (action === 'cancel-diff-comment') {
    ui.activeDiffComment = null;
    render();
    return;
  }

  if (action === 'toggle-add-repo') {
    ui.showAddRepo = !ui.showAddRepo;
    render();
    return;
  }
  if (action === 'open-settings-memory') {
    ui.page = { kind: 'settings' };
    ui.settingsTab = 'memory';
    render();
    return;
  }
  if (action === 'mem-reflect') {
    runMemoryLoopRequest('reflect', '/api/memory/reflect', { save: false }, {
      onSuccess: (res) => {
        const count = Array.isArray(res.candidates) ? res.candidates.length : 0;
        toast(`Extracted ${count} lesson candidate${count === 1 ? '' : 's'}`);
      },
    });
    return;
  }
  if (action === 'mem-reflect-save') {
    runMemoryLoopRequest('reflect', '/api/memory/reflect', { save: true }, {
      refreshBootstrap: true,
      onSuccess: (res) => {
        const saved = Array.isArray(res.savedCards) ? res.savedCards.length : Number(res.savedCards || 0);
        toast(`Saved ${saved} lesson${saved === 1 ? '' : 's'} to Mega Memory`);
      },
    });
    return;
  }
  if (action === 'mem-meditate') {
    runMemoryLoopRequest('meditate', '/api/memory/meditate', { apply: false }, {
      onSuccess: (res) => {
        const dups = Array.isArray(res.duplicates) ? res.duplicates.length : 0;
        const contras = Array.isArray(res.contradictions) ? res.contradictions.length : 0;
        toast(`Audit complete: ${dups} duplicate${dups === 1 ? '' : 's'}, ${contras} contradiction${contras === 1 ? '' : 's'}`);
      },
    });
    return;
  }
  if (action === 'mem-meditate-prune') {
    const dupCount = Array.isArray(ui.memLoopResult.data?.duplicates) ? ui.memLoopResult.data.duplicates.length : 0;
    if (dupCount === 0 || !ui.activeProjectId) return;
    void showConfirmDialog({
      title: 'Prune Exact Duplicates?',
      message: `Remove ${dupCount} duplicate memory rule${dupCount === 1 ? '' : 's'} and keep the primary rule for each match?`,
      confirmLabel: 'Prune Duplicates',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      runMemoryLoopRequest('meditate', '/api/memory/meditate', { apply: true }, {
        refreshBootstrap: true,
        onSuccess: (res) => {
          const pruned = Number(res.prunedCount || 0);
          toast(`Pruned ${pruned} duplicate memory rule${pruned === 1 ? '' : 's'}`);
        },
      });
    });
    return;
  }
  if (action === 'mem-ruminate') {
    runMemoryLoopRequest('ruminate', '/api/memory/ruminate', { save: false }, {
      onSuccess: (res) => {
        const count = Array.isArray(res.patterns) ? res.patterns.length : 0;
        toast(`Found ${count} repeated correction pattern${count === 1 ? '' : 's'}`);
      },
    });
    return;
  }
  if (action === 'mem-ruminate-save') {
    runMemoryLoopRequest('ruminate', '/api/memory/ruminate', { save: true }, {
      refreshBootstrap: true,
      onSuccess: (res) => {
        const saved = Array.isArray(res.savedCards) ? res.savedCards.length : Number(res.savedCards || 0);
        toast(`Saved ${saved} pattern${saved === 1 ? '' : 's'} to Mega Memory`);
      },
    });
    return;
  }
  if (action === 'mem-export-brain') {
    runMemoryLoopRequest('export', '/api/memory/export-brain', { includePrinciples: true }, {
      onSuccess: (res) => {
        const count = Number(res.fileCount ?? (Array.isArray(res.files) ? res.files.length : 0));
        toast(`Exported ${count} Obsidian vault file${count === 1 ? '' : 's'}`);
      },
    });
    return;
  }
  if (action === 'mem-loop-dismiss') {
    ui.memLoopResult = { kind: null, data: null, loading: false, projectId: null };
    render();
    return;
  }
  if (action === 'refresh-diff') {
    void loadTaskDetail(actionEl.dataset.task).then(render);
    return;
  }

  if (action === 'abort-pm') {
    void api(`/api/projects/${encodeURIComponent(ui.activeProjectId)}/pm/abort`, { method: 'POST' })
      .then(() => {
        ui.pmThinking = false;
        ui.pmLiveBuffer = '';
        ui.pmPhase = '';
        ui.pmStartedAt = null;
        toast('Stopped active PM turn', 'warn');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }
  if (action === 'refresh-usage') {
    toast('Probing live CLI usage & quota windows...');
    void api('/api/usage/refresh', { method: 'POST' })
      .then(() => {
        toast('Updated CLI usage & credits');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }
  if (action === 'toggle-auto-resume') {
    const nextVal = actionEl.dataset.next === '1';
    void api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ autoResumeOnQuotaRefresh: nextVal }),
    })
      .then(() => {
        toast(nextVal ? 'Auto-resume on credit refresh enabled' : 'Auto-resume disabled');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }
  if (action === 'refresh-models') {
    toast('Refreshing live CLI versions and models...');
    void api('/api/models?refresh=1')
      .then((res) => {
        toast(`Discovered ${res.models?.length ?? 0} real models`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }
  if (action === 'delete-task') {
    const taskId = actionEl.dataset.task;
    void showConfirmDialog({
      title: `Delete Task ${taskId}?`,
      message: 'This will permanently delete the task record and prune its isolated git worktree.',
      confirmLabel: 'Delete Task',
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      void api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' })
        .then(() => {
          toast(`Deleted ${taskId} and pruned worktree`);
          ui.page = { kind: 'workspace' };
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    });
    return;
  }
  if (action === 'add-pregate-cmd' && stDraft) {
    stDraft.preGateCommands = [...(stDraft.preGateCommands || []), { name: 'Test Suite', command: 'node --test' }];
    markWorkflowDirty();
    render();
    return;
  }
  if (action === 'add-subagent' && stDraft) {
    const n = (stDraft.subagents?.length || 0) + 1;
    stDraft.subagents.push({
      id: `sub-${Date.now().toString(36).slice(-4)}`,
      name: `Specialist #${n}`,
      enabled: true,
      instructions: 'Inspect diff against contract and quality standards.',
      contextScope: 'diff_and_contract',
      skillIds: ['diff-audit'],
      mcpConnectorIds: ['factory-mcp'],
      blocksMergeOnSeverity: 'high',
    });
    stDraft.executionMode = 'parallel_subagents';
    markWorkflowDirty();
    render();
    return;
  }
  if (action === 'undo-pipeline') {
    void api(`/api/pipeline/${encodeURIComponent(actionEl.dataset.project)}/undo`, { method: 'POST' })
      .then(() => {
        ui.wfDraft = null;
        toast('Reverted pipeline snapshot');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }
  if (action === 'save-taste-proposal' && ui.tasteProposal) {
    const text = ui.tasteProposal;
    ui.tasteProposal = null;
    void api('/api/memory', { method: 'POST', body: JSON.stringify({ tier: 'taste', global: true, text }) }).then(() => {
      toast('Pinned preference to global User Taste');
      return loadBootstrap();
    });
    return;
  }
  if (action === 'dismiss-taste-proposal') {
    ui.tasteProposal = null;
    render();
  }
});

document.addEventListener('submit', (e) => {
  const form = e.target;

  if (form.id === 'pairing-token-form') {
    e.preventDefault();
    const token = document.getElementById('pairing-token-input')?.value.trim() || '';
    if (!token) return;
    setPairingToken(token);
    closePairingTokenModal();
    void loadBootstrap().then(() => {
      if (!ui.authRequired) {
        connectSse();
        toast('Connected to Facto daemon');
      }
    });
    return;
  }

  if (form.id === 'add-stage-form' && ui.wfDraft) {
    e.preventDefault();
    const name = document.getElementById('add-stage-name')?.value.trim() || '';
    const kind = document.getElementById('add-stage-kind')?.value || 'custom';
    if (!name) return;
    const cfg = ui.wfDraft.config;
    const id = `custom_${Date.now().toString(36).slice(-4)}`;
    const anchor = getSelectedWorkflowStage() || cfg.stages[cfg.stages.length - 1];
    const basePos = anchor?.position || { x: 224, y: 128 };
    const newStage = {
      id,
      name,
      kind,
      order: cfg.stages.length,
      enabled: true,
      executionMode: 'single',
      agentBench: structuredClone(cfg.stages[0].agentBench),
      subagents: [],
      instructions: `Execute ${name} clearly and report concrete findings.`,
      skillIds: ['pre-gate'],
      mcpConnectorIds: ['factory-mcp'],
      preGateCommands: [],
      canAskPm: false,
      sandboxTier: 1,
      maxLoops: 2,
      maxTokens: 24000,
      maxUsd: 0.75,
      entryGate: { mode: 'auto' },
      exitGate: { mode: 'always_human' },
      position: { x: basePos.x + 272, y: basePos.y + 80 },
    };
    cfg.stages.push(newStage);
    if (anchor) {
      cfg.edges.push({
        id: `e-${anchor.id}-${id}`,
        fromStageId: anchor.id,
        toStageId: id,
        condition: 'on_pass',
        priority: 1,
      });
    }
    cfg.edges.push({
      id: `e-${id}-complete`,
      fromStageId: id,
      toStageId: '__complete__',
      condition: 'on_pass',
      priority: 0,
    });
    document.getElementById('add-stage-modal')?.classList.add('hidden');
    markWorkflowDirty();
    ui.wfCanvas.selectedStageId = id;
    ui.wfCanvas.selectedEdgeId = null;
    ui.wfCanvas.inspectorOpen = true;
    render();
    return;
  }

  if (form.id === 'create-pr-form') {
    e.preventDefault();
    const taskId = document.getElementById('create-pr-task-id')?.value || '';
    const title = document.getElementById('create-pr-title-input')?.value.trim() || '';
    const baseBranch = document.getElementById('create-pr-base')?.value.trim() || 'main';
    const body = document.getElementById('create-pr-body')?.value || '';
    const draft = Boolean(document.getElementById('create-pr-draft')?.checked);
    const errEl = document.getElementById('create-pr-error');
    const submitBtn = document.getElementById('btn-submit-create-pr');
    if (!taskId || !title) return;
    if (errEl) errEl.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = true;
    void api(`/api/integrations/github/tasks/${encodeURIComponent(taskId)}/pr`, {
      method: 'POST',
      body: JSON.stringify({ title, body, baseBranch, draft }),
    })
      .then((res) => {
        document.getElementById('create-pr-modal')?.classList.add('hidden');
        ui.taskCreatedPrs[taskId] = {
          prUrl: res.prUrl,
          prNumber: res.prNumber,
          branch: res.branch,
        };
        toast(`Created GitHub PR ${res.prNumber ? `#${res.prNumber}` : ''}`, 'ok', {
          href: res.prUrl,
          linkLabel: 'View PR ↗',
          durationMs: 7000,
        });
        render();
      })
      .catch((err) => {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
        toast(`PR creation failed: ${err.message}`, 'warn');
      })
      .finally(() => {
        if (submitBtn) submitBtn.disabled = false;
      });
    return;
  }

  if (form.id === 'github-integration-form') {
    e.preventDefault();
    const fd = new FormData(form);
    const payload = {
      defaultRepo: String(fd.get('defaultRepo') || '').trim(),
      baseBranch: String(fd.get('baseBranch') || 'main').trim() || 'main',
      tokenEnvVar: String(fd.get('tokenEnvVar') || 'GITHUB_TOKEN').trim() || 'GITHUB_TOKEN',
      autoPushOnMerge: Boolean(fd.get('autoPushOnMerge')),
    };
    void api('/api/integrations/github', {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
      .then((updated) => {
        ui.integrations = { ...(ui.integrations || {}), github: updated };
        ui.githubIssuesRepo = updated.defaultRepo || '';
        toast('Saved GitHub integration config');
        render();
      })
      .catch((err) => toast(`GitHub config failed: ${err.message}`, 'warn'));
    return;
  }

  if (form.id === 'jira-integration-form') {
    e.preventDefault();
    const fd = new FormData(form);
    const payload = {
      baseUrl: String(fd.get('baseUrl') || '').trim(),
      email: String(fd.get('email') || '').trim(),
      projectKey: String(fd.get('projectKey') || '').trim(),
      jql: String(fd.get('jql') || '').trim(),
      tokenEnvVar: String(fd.get('tokenEnvVar') || 'JIRA_API_TOKEN').trim() || 'JIRA_API_TOKEN',
    };
    void api('/api/integrations/jira', {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
      .then((updated) => {
        ui.integrations = { ...(ui.integrations || {}), jira: updated };
        toast('Saved Jira integration config');
        render();
      })
      .catch((err) => toast(`Jira config failed: ${err.message}`, 'warn'));
    return;
  }

  if (form.id === 'pm-chat-form') {
    e.preventDefault();
    if (!ui.activeProjectId) {
      toast('Add a local git repository first', 'warn');
      return;
    }
    const input = document.getElementById('pm-chat-input');
    const text = input?.value.trim();
    if (!text) return;
    input.value = '';
    const modelSel = document.getElementById('pm-model-select');
    const modelName = modelSel?.value || ui.data?.settings?.pmModel || 'CLI';
    // Optimistically show user message immediately so UI responds on frame 0
    ui.pmMessages = [
      ...ui.pmMessages,
      { id: `opt-${Date.now()}`, role: 'user', content: text, createdAt: new Date().toISOString() },
    ];
    ui.pmThinking = true;
    ui.pmLiveBuffer = '';
    pmDeltaPendingScroll = true;
    ui.pmPhase = `Starting ${modelName}…`;
    ui.pmStartedAt = new Date().toISOString();
    render();
    const feed0 = document.getElementById('pm-chat-feed');
    if (feed0) feed0.scrollTop = feed0.scrollHeight;
    void api(`/api/projects/${encodeURIComponent(ui.activeProjectId)}/pm/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, model: modelSel?.value || undefined }),
    })
      .then(() => loadBootstrap())
      .then(() => {
        const feed = document.getElementById('pm-chat-feed');
        if (feed) feed.scrollTop = feed.scrollHeight;
      })
      .catch((err) => {
        ui.pmThinking = false;
        ui.pmPhase = '';
        ui.pmStartedAt = null;
        toast(err.message, 'warn');
        render();
      });
    return;
  }

  if (form.id === 'add-repo-form' || form.id === 'settings-add-repo-form') {
    e.preventDefault();
    const fd = new FormData(form);
    void api('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        repoPath: String(fd.get('repoPath') || ''),
        name: String(fd.get('name') || ''),
      }),
    })
      .then((p) => {
        ui.showAddRepo = false;
        ui.activeProjectId = p.id;
        form.reset();
        toast(`Registered real repo "${p.name}" (${p.git?.branch || 'git'})`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'new-task-form') {
    e.preventDefault();
    const fd = new FormData(form);
    void api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        projectId: String(fd.get('projectId') || ui.activeProjectId),
        title: String(fd.get('title') || ''),
        goal: String(fd.get('goal') || ''),
        allowedPaths: String(fd.get('allowedPaths') || '**'),
        stageId: String(fd.get('stageId') || 'plan'),
      }),
    })
      .then((r) => {
        document.getElementById('new-task-modal')?.classList.add('hidden');
        form.reset();
        toast(`Launched ${r.task.id} in isolated git worktree`);
        ui.page = { kind: 'task', taskId: r.task.id };
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'diff-comment-form') {
    e.preventDefault();
    const taskId = form.dataset.task;
    const filePath = form.dataset.file;
    const lineNumber = Number(form.dataset.line) || undefined;
    const textarea = form.querySelector('textarea[name="text"]');
    const text = textarea?.value.trim();
    if (!text) return;
    ui.activeDiffComment = null;
    void api(`/api/tasks/${encodeURIComponent(taskId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: crypto.randomUUID?.() || String(Date.now()),
        action: 'steer',
        text,
        diffComment: { filePath, lineNumber, text },
        model: ui.composerModel || undefined,
      }),
    })
      .then((res) => {
        ui.tasteProposal = res.tasteProposal || text;
        toast(`Sent inline comment on ${filePath}:${lineNumber || 1}`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'task-steer-form') {
    e.preventDefault();
    const taskId = form.dataset.task;
    const input = form.querySelector('[name="text"]');
    const text = input?.value.trim();
    if (!text) return;
    input.value = '';
    const modelSel = document.getElementById('composer-model-select');
    const modeSel = document.getElementById('composer-mode-select');
    void api(`/api/tasks/${encodeURIComponent(taskId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: crypto.randomUUID?.() || String(Date.now()),
        action: 'steer',
        text,
        model: modelSel?.value || undefined,
        mode: modeSel?.value || undefined,
      }),
    })
      .then((res) => {
        ui.tasteProposal = res.tasteProposal || text;
        toast('Sent live turn to task agent');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'ask-pm-test-form') {
    e.preventDefault();
    const taskId = form.dataset.task;
    const input = form.querySelector('input[name="question"]');
    const question = input?.value.trim();
    if (!question) return;
    input.value = '';
    void api(`/api/tasks/${encodeURIComponent(taskId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: crypto.randomUUID?.() || String(Date.now()),
        action: 'ask_pm',
        question,
      }),
    })
      .then((res) => {
        const pmr = res.pmResult;
        if (pmr?.outcome === 'rejected_arch_question') toast('Architecture Firewall rejected technical question', 'warn');
        else if (pmr?.outcome === 'auto_answered' || pmr?.outcome === 'cached_answer') toast(`PM auto-answered: ${pmr.answer.slice(0, 72)}`);
        else toast('PM escalated to human review (agent paused)', 'warn');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'quota-cooldown-form') {
    e.preventDefault();
    const fd = new FormData(form);
    const mins = Math.max(1, Number(fd.get('cooldownMin') || 15));
    void api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ defaultQuotaCooldownSec: mins * 60 }),
    })
      .then(() => {
        toast(`Saved fallback quota cooldown (${mins} min)`);
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'add-skill-form') {
    e.preventDefault();
    const fd = new FormData(form);
    void api('/api/skills', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || ''),
        description: String(fd.get('description') || ''),
        instructions: String(fd.get('instructions') || ''),
        sourcePath: String(fd.get('sourcePath') || ''),
        tags: String(fd.get('tags') || ''),
      }),
    })
      .then(() => {
        form.reset();
        toast('Added skill to Facto');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'add-mcp-form') {
    e.preventDefault();
    const fd = new FormData(form);
    void api('/api/mcp-connectors', {
      method: 'POST',
      body: JSON.stringify({
        name: String(fd.get('name') || ''),
        transport: String(fd.get('transport') || 'stdio'),
        command: String(fd.get('command') || ''),
        args: String(fd.get('args') || ''),
        url: String(fd.get('url') || ''),
        envKeys: String(fd.get('envKeys') || ''),
        description: String(fd.get('description') || ''),
      }),
    })
      .then(() => {
        form.reset();
        toast('Added MCP connector to Facto');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
    return;
  }

  if (form.id === 'add-memory-form') {
    e.preventDefault();
    const fd = new FormData(form);
    const tier = String(fd.get('tier') || 'product');
    void api('/api/memory', {
      method: 'POST',
      body: JSON.stringify({
        tier,
        global: tier === 'taste',
        projectId: String(fd.get('projectId') || ui.activeProjectId),
        text: String(fd.get('text') || ''),
      }),
    })
      .then(() => {
        form.reset();
        toast('Saved rule to Mega Memory');
        return loadBootstrap();
      })
      .catch((err) => toast(err.message, 'warn'));
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'pm-model-select') {
    void api('/api/settings', { method: 'PUT', body: JSON.stringify({ pmModel: el.value }) }).then(() => {
      if (ui.data?.settings) ui.data.settings.pmModel = el.value;
    });
    return;
  }
  if (el.id === 'composer-model-select') {
    ui.composerModel = el.value;
    return;
  }
  if (el.id === 'composer-mode-select') {
    ui.composerMode = el.value;
    return;
  }
  if (el.id === 'new-task-project') {
    const selStage = document.getElementById('new-task-stage');
    if (selStage && ui.data) {
      const stages = (ui.data.pipelines[el.value]?.config?.stages || []).filter((s) => s.enabled);
      selStage.innerHTML = stages.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    }
    return;
  }
  if (el.id === 'integration-target-project' || el.id === 'import-modal-project') {
    ui.importTargetProjectId = el.value;
    return;
  }
  if (el.id === 'wf-project-select') {
    const nextProjectId = el.value;
    const prevProjectId = ui.wfDraft?.projectId || ui.page.projectId;
    void confirmLeaveWorkflowIfDirty().then((ok) => {
      if (!ok) {
        el.value = prevProjectId || '';
        return;
      }
      ui.page = { kind: 'stage', projectId: nextProjectId, stageId: null };
      ui.wfDraft = null;
      render();
    });
    return;
  }
  if (el.id === 'wf-preset-select' && el.value && ui.wfDraft) {
    const preset = el.value;
    el.value = '';
    const applyPresetNow = () => {
      void api(`/api/pipeline/${encodeURIComponent(ui.wfDraft.projectId)}/preset`, {
        method: 'POST',
        body: JSON.stringify({ preset }),
      })
        .then(() => {
          ui.wfDraft = null;
          toast(`Loaded "${preset}" workflow preset`);
          return loadBootstrap();
        })
        .catch((err) => toast(err.message, 'warn'));
    };
    if (ui.wfDraft.dirty) {
      void showConfirmDialog({
        title: 'Overwrite Unsaved Workflow?',
        message: `You have unsaved changes. Replace the current workflow with the "${preset}" preset?`,
        confirmLabel: 'Overwrite with Preset',
        danger: true,
      }).then((ok) => {
        if (ok) applyPresetNow();
      });
    } else {
      applyPresetNow();
    }
    return;
  }
  const selEdge = getSelectedWorkflowEdge();
  if (selEdge) {
    if (el.id === 'wf-edge-condition') {
      selEdge.condition = el.value;
      markWorkflowDirty();
      render();
      return;
    }
    if (el.id === 'wf-edge-target') {
      selEdge.toStageId = el.value;
      markWorkflowDirty();
      render();
      return;
    }
  }
  const st = getSelectedWorkflowStage();
  if (!st) return;
  if (el.id === 'wf-stage-enabled') {
    st.enabled = el.checked;
    markWorkflowDirty();
    render();
  } else if (el.dataset.draftField === 'kind') {
    st.kind = el.value;
    markWorkflowDirty();
    render();
  } else if (el.dataset.draftField === 'exitGateMode') {
    st.exitGate = { mode: el.value };
    markWorkflowDirty();
    render();
  } else if (el.dataset.benchModel !== undefined) {
    const idx = Number(el.dataset.benchModel);
    if (st.agentBench[idx]) {
      st.agentBench[idx].model = el.value;
      markWorkflowDirty();
      render();
    }
  } else if (el.dataset.subToggle !== undefined) {
    const idx = Number(el.dataset.subToggle);
    if (st.subagents[idx]) {
      st.subagents[idx].enabled = el.checked;
      markWorkflowDirty();
      render();
    }
  } else if (el.dataset.subModel !== undefined) {
    const idx = Number(el.dataset.subModel);
    if (st.subagents[idx]) {
      st.subagents[idx].model = el.value || undefined;
      markWorkflowDirty();
      render();
    }
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'pm-project-search') {
    const pos = el.selectionStart;
    ui.projectSearch = el.value;
    render();
    const restored = document.getElementById('pm-project-search');
    if (restored) {
      restored.focus();
      if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
    }
    return;
  }
  const st = getSelectedWorkflowStage();
  if (!st) return;
  if (el.dataset.draftField === 'name' || el.dataset.draftField === 'instructions') {
    st[el.dataset.draftField] = el.value;
    markWorkflowDirty();
    if (el.dataset.draftField === 'name') {
      const nodeTitle = document.querySelector(`[data-wf-node="${escapeCssAttr(st.id)}"] .wf-node-title`);
      if (nodeTitle) nodeTitle.textContent = el.value;
    }
  } else if (el.dataset.draftField === 'maxLoops' || el.dataset.draftField === 'maxTokens') {
    const rawNum = el.value === '' ? NaN : Number(el.value);
    if (el.dataset.draftField === 'maxLoops') {
      st.maxLoops = Number.isFinite(rawNum) ? rawNum : 0;
    } else {
      st.maxTokens = Number.isFinite(rawNum) ? rawNum : 24000;
    }
    markWorkflowDirty();
    updateWorkflowValidationUi();
  } else if (el.dataset.subName !== undefined) {
    const idx = Number(el.dataset.subName);
    if (st.subagents[idx]) {
      st.subagents[idx].name = el.value;
      markWorkflowDirty();
    }
  } else if (el.dataset.subPrompt !== undefined) {
    const idx = Number(el.dataset.subPrompt);
    if (st.subagents[idx]) {
      st.subagents[idx].instructions = el.value;
      markWorkflowDirty();
    }
  } else if (el.dataset.cmdName !== undefined) {
    const idx = Number(el.dataset.cmdName);
    if (st.preGateCommands[idx]) {
      st.preGateCommands[idx].name = el.value;
      markWorkflowDirty();
    }
  } else if (el.dataset.cmdVal !== undefined) {
    const idx = Number(el.dataset.cmdVal);
    if (st.preGateCommands[idx]) {
      st.preGateCommands[idx].command = el.value;
      markWorkflowDirty();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const confirmModal = document.getElementById('confirm-modal');
    if (confirmModal && !confirmModal.classList.contains('hidden')) {
      closeConfirmDialog(false);
      return;
    }
    const addStageModal = document.getElementById('add-stage-modal');
    if (addStageModal && !addStageModal.classList.contains('hidden')) {
      addStageModal.classList.add('hidden');
      return;
    }
    const createPrModal = document.getElementById('create-pr-modal');
    if (createPrModal && !createPrModal.classList.contains('hidden')) {
      createPrModal.classList.add('hidden');
      return;
    }
    const importIssueModal = document.getElementById('import-issue-modal');
    if (importIssueModal && !importIssueModal.classList.contains('hidden')) {
      importIssueModal.classList.add('hidden');
      return;
    }
    const newTaskModal = document.getElementById('new-task-modal');
    if (newTaskModal && !newTaskModal.classList.contains('hidden')) {
      newTaskModal.classList.add('hidden');
      return;
    }
    if (ui.activeDiffComment) {
      ui.activeDiffComment = null;
      render();
      return;
    }
    if (ui.inspectorOpen) {
      ui.inspectorOpen = false;
      render();
      return;
    }
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && ui.page.kind === 'stage' && ui.wfCanvas.selectedEdgeId) {
    const tag = e.target?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      e.preventDefault();
      const edgeId = ui.wfCanvas.selectedEdgeId;
      void showConfirmDialog({
        title: 'Delete Edge?',
        message: `Remove routing edge "${edgeId}" from the workflow draft?`,
        confirmLabel: 'Delete Edge',
        danger: true,
      }).then((ok) => {
        if (!ok || !ui.wfDraft) return;
        ui.wfDraft.config.edges = ui.wfDraft.config.edges.filter((ed) => ed.id !== edgeId);
        ui.wfCanvas.selectedEdgeId = null;
        markWorkflowDirty();
        render();
      });
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && e.target?.id === 'pm-chat-input') {
    e.preventDefault();
    document.getElementById('pm-chat-form')?.requestSubmit();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && e.target?.id === 'task-steer-input') {
    e.preventDefault();
    document.getElementById('task-steer-form')?.requestSubmit();
  }
});

connectSse();
setInterval(tickLiveCountdowns, 1000);
void loadBootstrap();
