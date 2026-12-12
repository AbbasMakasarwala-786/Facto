import fs from 'node:fs';
import path from 'node:path';
import type { FactoryStore } from '../db/store.ts';

const IGNORED_DIRS = new Set([
  '.git',
  '.factory',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
]);

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.go', '.rs']);

export interface RepoMapEntry {
  relPath: string;
  symbols: string[];
  imports: string[];
  score: number;
}

export interface RepoMapResult {
  repoRoot: string;
  totalFilesIndexed: number;
  cacheHits: number;
  tokenEstimate: number;
  entries: RepoMapEntry[];
  rendered: string;
}

function extractSymbolsAndImports(ext: string, content: string): { symbols: string[]; imports: string[] } {
  const symbols: string[] = [];
  const imports: string[] = [];

  if (ext === '.py') {
    for (const m of content.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      if (m[1]) symbols.push(m[1]);
    }
    for (const m of content.matchAll(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) {
      const imp = m[1] || m[2];
      if (imp) imports.push(imp);
    }
  } else if (ext === '.go') {
    for (const m of content.matchAll(/^func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*)|^type\s+([A-Z][A-Za-z0-9_]*)/gm)) {
      const sym = m[1] || m[2];
      if (sym) symbols.push(sym);
    }
  } else if (ext === '.rs') {
    for (const m of content.matchAll(/^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      if (m[1]) symbols.push(m[1]);
    }
  } else {
    // TypeScript / JavaScript exported declarations & imports
    for (const m of content.matchAll(
      /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    )) {
      if (m[1]) symbols.push(m[1]);
    }
    for (const m of content.matchAll(/import\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
      if (m[1]) imports.push(m[1]);
    }
  }

  return {
    symbols: Array.from(new Set(symbols)).slice(0, 12),
    imports: Array.from(new Set(imports)).slice(0, 16),
  };
}

function walkFiles(root: string, relBase = ''): string[] {
  const out: string[] = [];
  const fullDir = relBase ? path.join(root, relBase) : root;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(fullDir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(root, rel));
    } else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name))) {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Generates a compact, deterministic (<2k token) Repo Map cached in SQLite by (rel_path, mtime, size)
 * and ranked by in-degree import centrality (Personalized PageRank approximation).
 */
export function buildRepoMap(
  repoRoot: string,
  store?: FactoryStore,
  opts?: { maxTokens?: number; focusPaths?: string[] },
): RepoMapResult {
  const maxTokens = opts?.maxTokens ?? 1800;
  const maxChars = maxTokens * 4;
  const focusSet = new Set((opts?.focusPaths ?? []).map((p) => p.replace(/^\.\//, '')));

  const files = walkFiles(repoRoot);
  const parsed: Array<{ relPath: string; symbols: string[]; imports: string[] }> = [];
  let cacheHits = 0;

  for (const relPath of files) {
    const abs = path.join(repoRoot, relPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > 256_000) continue; // Skip huge bundled files

    const cached = store?.getRepoMapCacheEntry(relPath);
    if (cached && cached.mtimeMs === Math.floor(stat.mtimeMs) && cached.sizeBytes === stat.size) {
      cacheHits++;
      parsed.push({ relPath, symbols: cached.symbols, imports: cached.imports });
      continue;
    }

    const content = fs.readFileSync(abs, 'utf8');
    const extracted = extractSymbolsAndImports(path.extname(relPath), content);
    store?.saveRepoMapCacheEntry({
      relPath,
      mtimeMs: Math.floor(stat.mtimeMs),
      sizeBytes: stat.size,
      symbols: extracted.symbols,
      imports: extracted.imports,
    });
    parsed.push({ relPath, symbols: extracted.symbols, imports: extracted.imports });
  }

  // Compute in-degree centrality + focus boost
  const inDegree = new Map<string, number>();
  for (const item of parsed) {
    for (const imp of item.imports) {
      const baseName = path.basename(imp).replace(/\.[a-z]+$/, '');
      for (const candidate of parsed) {
        const candBase = path.basename(candidate.relPath).replace(/\.[a-z]+$/, '');
        if (candBase === baseName && candidate.relPath !== item.relPath) {
          inDegree.set(candidate.relPath, (inDegree.get(candidate.relPath) ?? 0) + 1);
        }
      }
    }
  }

  const ranked: RepoMapEntry[] = parsed
    .map((item) => {
      const degree = inDegree.get(item.relPath) ?? 0;
      const focusBoost = [...focusSet].some((f) => item.relPath.startsWith(f.replace(/\*\*.*$/, ''))) ? 10 : 0;
      const symBoost = Math.min(item.symbols.length, 6) * 0.25;
      return {
        ...item,
        score: degree * 2 + focusBoost + symBoost,
      };
    })
    .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  const lines: string[] = ['# Repo Map (Ranked Symbols)'];
  const kept: RepoMapEntry[] = [];
  let chars = lines[0]!.length;

  for (const entry of ranked) {
    const line =
      entry.symbols.length > 0
        ? `- ${entry.relPath}: ${entry.symbols.join(', ')}`
        : `- ${entry.relPath}`;
    if (chars + line.length + 1 > maxChars) break;
    lines.push(line);
    kept.push(entry);
    chars += line.length + 1;
  }

  const rendered = lines.join('\n');
  return {
    repoRoot,
    totalFilesIndexed: parsed.length,
    cacheHits,
    tokenEstimate: Math.ceil(rendered.length / 4),
    entries: kept,
    rendered,
  };
}
