# Starter Task 05 — Memory Store v0 & Repo-Map Generator

## Goal
Give every agent a token-lean codebase map and citation-verified, glob-scoped memory from Day 1 instead of blind `grep` exploration or bloated `CLAUDE.md` files.

## Deliverables
- **Memory Store v0:**
  - Storage layout splitting repo-shared rules (`.factory/memory/`) and global user taste (`~/.factory/memory/`).
  - SQLite + FTS5 index storing `MemoryCard` records (`tier`, `trigger_globs`, `citations: [{path, symbol, commit_sha}]`, `confidence`, `pinned`).
  - **JIT Citation Verifier:** before injecting a memory card into a task prompt, checks whether cited files/symbols still exist in the current worktree; flags stale cards instead of injecting outdated truth.
- **Repo-Map v0:**
  - Lightweight file tree + AST/Tree-sitter symbol signature extractor cached by file `mtime`, returning a token-budgeted (e.g., 2k tokens) skeleton of the repo prioritized around the task's `allowed_paths`.

## Out of Scope
- Automated background "Dreaming" PRs, embedding vector search, or graphical Memory Inspector UI.

## Acceptance Criteria
- Given a sample repo and a task touching `src/auth/**`, `MemoryStore.resolveForTask()` injects global pinned Taste + `src/auth/**` rules only, drops a deliberately invalidated citation card, and attaches a compact <2k-token symbol map.
