import fs from 'node:fs';
import path from 'node:path';
import type { PermissionDecision, PermissionRequestContext } from './types.ts';

/**
 * Protected control-file globs that coding agents MUST NEVER mutate silently
 * (mitigates trust-handoff RCE CVEs via .git/hooks, .mcp.json, CI workflows, etc.).
 * Case-insensitive to protect macOS APFS case-insensitive filesystems (.GIT/HOOKS).
 */
export const PROTECTED_CONTROL_PATTERNS: RegExp[] = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.mcp\.json$/i,
  /(^|\/)\.claude\/settings(\.[^/]+)?\.json$/i,
  /(^|\/)\.vscode\/tasks\.json$/i,
  /(^|\/)\.github\/workflows(\/|$)/i,
  /(^|\/)\.factory\/workflows(\/|$)/i,
];

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'read_file',
  'list_dir',
  'grep_search',
  'repo_map',
]);

const WRITE_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'write_file',
  'edit_file',
  'fileChange',
  'fs/write_text_file',
]);

export function globToRegex(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${pattern}$`);
}

function resolveWithNearestRealParent(absPath: string): string {
  const trailing: string[] = [];
  let cur = path.resolve(absPath);
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(absPath);
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function normalizeWorktreeRelPath(worktreeRoot: string, rawPath: string): {
  relPath: string;
  escapesWorktree: boolean;
} {
  const resolvedRoot = resolveWithNearestRealParent(path.resolve(worktreeRoot));
  const candidateTarget = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(resolvedRoot, rawPath);
  const resolvedTarget = resolveWithNearestRealParent(candidateTarget);
  const rel = path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/');
  const escapesWorktree = rel === '..' || rel.startsWith('../') || path.isAbsolute(rel);
  return { relPath: rel, escapesWorktree };
}

export function isProtectedControlPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return PROTECTED_CONTROL_PATTERNS.some((rx) => rx.test(clean));
}

export function matchesAnyGlob(relPath: string, globs: string[]): boolean {
  if (globs.length === 0) return false;
  const clean = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return globs.some((g) => globToRegex(g).test(clean));
}

export interface PolicyEvaluationInput {
  worktreeRoot: string;
  allowedPaths: string[];
  forbiddenPaths?: string[];
  request: PermissionRequestContext;
}

export type PolicyResult =
  | { action: 'resolve'; decision: PermissionDecision }
  | { action: 'escalate'; riskLevel: 'low' | 'medium' | 'high'; reason: string };

/**
 * Deterministic Permission Policy Evaluator:
 * 1. Hard-denies worktree escape (../) & protected control files (.git/hooks, .mcp.json, workflows)
 * 2. Hard-denies explicitly forbidden paths
 * 3. Auto-allows read-only tools inside worktree
 * 4. Auto-allows scoped file edits strictly inside allowedPaths
 * 5. Escalates shell/bash commands & out-of-scope writes to the human handler (with SLA timeout)
 */
export function evaluatePermissionPolicy(input: PolicyEvaluationInput): PolicyResult {
  const { worktreeRoot, allowedPaths, forbiddenPaths = [], request } = input;
  const tool = request.toolName;

  for (const rawPath of request.paths) {
    const { relPath, escapesWorktree } = normalizeWorktreeRelPath(worktreeRoot, rawPath);
    if (escapesWorktree) {
      return {
        action: 'resolve',
        decision: {
          decision: 'deny',
          resolvedBy: 'policy',
          feedback: `Blocked path traversal outside task worktree: "${rawPath}"`,
        },
      };
    }
    if (isProtectedControlPath(relPath)) {
      return {
        action: 'resolve',
        decision: {
          decision: 'deny',
          resolvedBy: 'policy',
          feedback: `Blocked modification of protected control file: "${relPath}"`,
        },
      };
    }
    if (forbiddenPaths.length > 0 && matchesAnyGlob(relPath, forbiddenPaths)) {
      return {
        action: 'resolve',
        decision: {
          decision: 'deny',
          resolvedBy: 'policy',
          feedback: `Blocked path matching forbiddenPaths: "${relPath}"`,
        },
      };
    }
  }

  // Detect shell command attempting to touch protected paths or host root (case-insensitive for macOS APFS)
  const cmdStr =
    typeof request.input.command === 'string'
      ? request.input.command
      : typeof request.input.cmd === 'string'
        ? request.input.cmd
        : '';
  const dangerousShellRx =
    /\.git\/hooks|\.git\/config|\.mcp\.json|\.claude\/settings|\.vscode\/tasks\.json|\.github\/workflows|\.factory\/workflows|\bgit\s+config\b[^;\n]*\bcore\.hookspath\b|\bcd\s+['"]?(?:\.\/)?\.git(?:\/|['"\s;]|$)|\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r)\s+(?:~|\$\{?HOME\}?|\/\*|\/(?:\s|$))/i;
  if (cmdStr && dangerousShellRx.test(cmdStr)) {
    return {
      action: 'resolve',
      decision: {
        decision: 'deny',
        resolvedBy: 'policy',
        feedback: `Blocked dangerous shell command targeting protected path or host root.`,
      },
    };
  }

  if (READ_ONLY_TOOLS.has(tool)) {
    return {
      action: 'resolve',
      decision: { decision: 'allow_once', resolvedBy: 'policy' },
    };
  }

  if (WRITE_TOOLS.has(tool) && request.paths.length > 0) {
    const allAllowed = request.paths.every((raw) => {
      const { relPath } = normalizeWorktreeRelPath(worktreeRoot, raw);
      return matchesAnyGlob(relPath, allowedPaths);
    });
    if (allAllowed) {
      return {
        action: 'resolve',
        decision: { decision: 'allow_once', resolvedBy: 'policy' },
      };
    }
    return {
      action: 'escalate',
      riskLevel: 'high',
      reason: `Write outside allowed_paths (${allowedPaths.join(', ')})`,
    };
  }

  return {
    action: 'escalate',
    riskLevel: tool.toLowerCase().includes('bash') || tool.toLowerCase().includes('command') ? 'high' : 'medium',
    reason: `Tool "${tool}" requires explicit approval`,
  };
}

/**
 * Runs policy evaluation + optional interactive handler with a strict SLA timeout so
 * no permission handshake can ever deadlock an agent process.
 */
export async function resolvePermissionWithTimeout(
  input: PolicyEvaluationInput,
  timeoutMs: number,
  onPermissionRequest?: (req: PermissionRequestContext) => Promise<PermissionDecision>,
): Promise<PermissionDecision> {
  const evalResult = evaluatePermissionPolicy(input);
  if (evalResult.action === 'resolve') {
    return evalResult.decision;
  }

  if (!onPermissionRequest) {
    return {
      decision: 'deny',
      resolvedBy: 'policy',
      feedback: `${evalResult.reason} (no interactive approver attached)`,
    };
  }

  const enriched: PermissionRequestContext = {
    ...input.request,
    riskLevel: evalResult.riskLevel,
  };

  return await new Promise<PermissionDecision>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        decision: 'deny',
        resolvedBy: 'timeout',
        feedback: `Permission request timed out after ${timeoutMs}ms — auto-denied to prevent deadlock.`,
      });
    }, timeoutMs);

    onPermissionRequest(enriched)
      .then((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          decision: 'deny',
          resolvedBy: 'policy',
          feedback: `Permission handler error: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
  });
}
