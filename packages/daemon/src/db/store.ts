import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CanonicalEventEnvelope,
  HandoffPacket,
  McpConnectorSpec,
  MemoryCard,
  SkillSpec,
  TaskSpec,
  TaskStatus,
} from '../../../schemas/src/index.ts';

export interface ActiveProcessRecord {
  pid: number;
  pgid: number;
  taskId: string;
  attemptId: string;
  driver: string;
  worktreePath: string;
  startedAt: string;
  status: 'running' | 'exited' | 'reaped';
}

export interface WorktreeLeaseRecord {
  slotId: number;
  taskId: string;
  worktreePath: string;
  branch: string;
  ports: Record<string, number>;
  leasedAt: string;
}

export interface CliQuotaWindowRecord {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowMins?: number;
  resetsAt?: string | null;
}

export interface CliQuotaSnapshotRecord {
  cliId: string;
  authMode: 'subscription' | 'api_key' | 'unknown';
  status: 'ready' | 'low' | 'exhausted' | 'unavailable';
  windows: CliQuotaWindowRecord[];
  note: string;
  lastError: string | null;
  updatedAt: string;
}

export interface QuotaResumeScheduleRecord {
  taskId: string;
  projectId: string;
  stageId: string;
  cliId: string;
  handoffId: string;
  handoffPath: string;
  checkpointCommit: string;
  reason: string;
  resumeAt: string;
  status: 'scheduled' | 'verifying' | 'resumed' | 'cancelled' | 'failed';
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface CliUsageRollupRecord {
  cliId: string;
  turns5h: number;
  tokens5h: number;
  cache5h: number;
  usd5h: number;
  turns24h: number;
  tokens24h: number;
  usd24h: number;
  totalTurns: number;
  totalTokens: number;
  totalCacheTokens: number;
  totalUsd: number;
  lastUsedAt: string | null;
}

export interface PendingApprovalRecord {
  approvalId: string;
  taskId: string;
  vendorRequestId: string;
  toolName: string;
  summary: string;
  input: Record<string, unknown>;
  status: 'pending' | 'resolved';
  decision: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/**
 * Local-first SQLite WAL state store using Node 24's built-in `node:sqlite`.
 * Single source of truth for tasks, monotonic event streams, process registry,
 * worktree port leases, handoffs, approvals, and project-scoped memory + FTS5.
 */
export class FactoryStore {
  public readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);

    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = Number(row?.user_version ?? 0);

    // Ensure v1 base schema exists (safe/idempotent for existing v0 DBs like factory.db)
    if (currentVersion < 1) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        spec_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        status TEXT NOT NULL,
        current_stage_id TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        spent_tokens INTEGER NOT NULL DEFAULT 0,
        spent_usd REAL NOT NULL DEFAULT 0.0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        lane_id TEXT NOT NULL DEFAULT 'main',
        actor_json TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_task_seq ON task_events(task_id, seq);

      CREATE TABLE IF NOT EXISTS active_processes (
        pid INTEGER PRIMARY KEY,
        pgid INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        driver TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        started_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running'
      );

      CREATE TABLE IF NOT EXISTS worktree_leases (
        slot_id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        ports_json TEXT NOT NULL,
        leased_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        handoff_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        from_attempt_id TEXT NOT NULL,
        checkpoint_commit TEXT NOT NULL,
        handoff_path TEXT NOT NULL,
        packet_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_approvals (
        approval_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        vendor_request_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        input_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS memory_cards (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        tier TEXT NOT NULL,
        text TEXT NOT NULL,
        scope_globs_json TEXT NOT NULL,
        citations_json TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.9,
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        source_trust TEXT NOT NULL DEFAULT 'human_feedback',
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        superseded_by_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_active ON memory_cards(project_id, tier, status, valid_to);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        text,
        scope_globs,
        card_id UNINDEXED,
        project_id UNINDEXED,
        tier UNINDEXED,
        tokenize = 'porter unicode61'
      );

      -- Phase 2: Product Studio PM chat, zero-YAML immutable pipeline versions,
      -- escalations, ask_pm dedup cache, idempotent mutations, repo-map cache & settings
      CREATE TABLE IF NOT EXISTS pm_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        bullets_json TEXT NOT NULL DEFAULT '[]',
        suggested_title TEXT,
        launched_task_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pm_messages_proj ON pm_messages(project_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS pipeline_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version_num INTEGER NOT NULL,
        parent_version_id TEXT,
        change_summary TEXT NOT NULL,
        config_json TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pipeline_proj ON pipeline_versions(project_id, version_num DESC);

      CREATE TABLE IF NOT EXISTS escalations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        glow_kind TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt_md TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open',
        resolution_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_escalations_task ON escalations(task_id, status);

      CREATE TABLE IF NOT EXISTS ask_pm_log (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        question_norm TEXT NOT NULL,
        question TEXT NOT NULL,
        outcome TEXT NOT NULL,
        answer TEXT,
        citations_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ask_pm_task ON ask_pm_log(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS repo_map_cache (
        project_id TEXT NOT NULL DEFAULT '',
        rel_path TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        symbols_json TEXT NOT NULL,
        imports_json TEXT NOT NULL,
        PRIMARY KEY (project_id, rel_path)
      );

      CREATE TABLE IF NOT EXISTS global_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cli_usage_ledger (
        id TEXT PRIMARY KEY,
        cli_id TEXT NOT NULL,
        model TEXT,
        task_id TEXT,
        stage_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0,
        ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cli_usage_cli_ts ON cli_usage_ledger(cli_id, ts DESC);

      CREATE TABLE IF NOT EXISTS cli_quota_snapshots (
        cli_id TEXT PRIMARY KEY,
        auth_mode TEXT NOT NULL DEFAULT 'unknown',
        status TEXT NOT NULL DEFAULT 'ready',
        windows_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quota_resume_schedules (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        cli_id TEXT NOT NULL,
        handoff_id TEXT NOT NULL,
        handoff_path TEXT NOT NULL,
        checkpoint_commit TEXT NOT NULL,
        reason TEXT NOT NULL,
        resume_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quota_resume_status ON quota_resume_schedules(status, resume_at ASC);

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        source_path TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        built_in INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_connectors (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        env_keys_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        built_in INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
        `);

        // Additive safe column migrations for pre-existing v0 databases
        const ensureCol = (table: string, col: string, ddl: string) => {
          const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
          if (!cols.some((c) => c.name === col)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
          }
        };
        ensureCol('projects', 'pm_conversation_id', 'pm_conversation_id TEXT');
        ensureCol('tasks', 'base_commit', 'base_commit TEXT');
        ensureCol('tasks', 'vendor_conversation_id', 'vendor_conversation_id TEXT');

        this.db.exec('PRAGMA user_version = 1');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // v2: Ensure repo_map_cache is scoped by project_id (rebuild safely if upgrading legacy table)
    const verAfterV1 = Number(
      (this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0,
    );
    if (verAfterV1 < 2) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const cols = this.db.prepare('PRAGMA table_info(repo_map_cache)').all() as Array<{ name: string }>;
        if (cols.length > 0 && !cols.some((c) => c.name === 'project_id')) {
          this.db.exec(`
            CREATE TABLE repo_map_cache_v2 (
              project_id TEXT NOT NULL DEFAULT '',
              rel_path TEXT NOT NULL,
              mtime_ms INTEGER NOT NULL,
              size_bytes INTEGER NOT NULL,
              symbols_json TEXT NOT NULL,
              imports_json TEXT NOT NULL,
              PRIMARY KEY (project_id, rel_path)
            );
            INSERT OR REPLACE INTO repo_map_cache_v2 (project_id, rel_path, mtime_ms, size_bytes, symbols_json, imports_json)
            SELECT '', rel_path, mtime_ms, size_bytes, symbols_json, imports_json FROM repo_map_cache;
            DROP TABLE repo_map_cache;
            ALTER TABLE repo_map_cache_v2 RENAME TO repo_map_cache;
          `);
        }
        this.db.exec('PRAGMA user_version = 2');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ---- Tasks ----

  public upsertTask(task: TaskSpec, worktree?: { path: string; branch: string }): void {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        id, project_id, title, spec_json, status, current_stage_id,
        worktree_path, worktree_branch, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        spec_json = excluded.spec_json,
        status = excluded.status,
        current_stage_id = excluded.current_stage_id,
        worktree_path = COALESCE(excluded.worktree_path, tasks.worktree_path),
        worktree_branch = COALESCE(excluded.worktree_branch, tasks.worktree_branch),
        updated_at = excluded.updated_at
    `);
    stmt.run(
      task.id,
      task.projectId,
      task.title,
      JSON.stringify(task),
      task.status,
      task.currentStageId,
      worktree?.path ?? null,
      worktree?.branch ?? null,
      task.createdAt,
      task.updatedAt,
    );
  }

  public updateTaskStatus(taskId: string, status: TaskStatus, stageId?: string): void {
    const now = new Date().toISOString();
    if (stageId) {
      this.db
        .prepare('UPDATE tasks SET status = ?, current_stage_id = ?, updated_at = ? WHERE id = ?')
        .run(status, stageId, now, taskId);
    } else {
      this.db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, now, taskId);
    }
  }

  public addTaskUsage(taskId: string, tokensDelta: number, usdDelta = 0): void {
    if (this.closed || (!tokensDelta && !usdDelta)) return;
    this.db
      .prepare(
        'UPDATE tasks SET spent_tokens = spent_tokens + ?, spent_usd = spent_usd + ?, updated_at = ? WHERE id = ?',
      )
      .run(Math.max(0, Math.round(tokensDelta)), Math.max(0, usdDelta), new Date().toISOString(), taskId);
  }

  public getTask(taskId: string): (TaskSpec & {
    worktreePath: string | null;
    worktreeBranch: string | null;
    baseCommit: string | null;
    vendorConversationId: string | null;
    spentTokens: number;
    spentUsd: number;
  }) | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const spec = JSON.parse(String(row.spec_json)) as TaskSpec;
    return {
      ...spec,
      status: String(row.status) as TaskStatus,
      currentStageId: String(row.current_stage_id),
      worktreePath: row.worktree_path ? String(row.worktree_path) : null,
      worktreeBranch: row.worktree_branch ? String(row.worktree_branch) : null,
      baseCommit: row.base_commit ? String(row.base_commit) : null,
      vendorConversationId: row.vendor_conversation_id ? String(row.vendor_conversation_id) : null,
      spentTokens: Number(row.spent_tokens ?? 0),
      spentUsd: Number(row.spent_usd ?? 0),
    };
  }

  public updateTaskRuntimeMeta(
    taskId: string,
    meta: { worktreePath?: string; worktreeBranch?: string; baseCommit?: string; vendorConversationId?: string },
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string> = [new Date().toISOString()];
    if (meta.worktreePath !== undefined) {
      sets.push('worktree_path = ?');
      params.push(meta.worktreePath);
    }
    if (meta.worktreeBranch !== undefined) {
      sets.push('worktree_branch = ?');
      params.push(meta.worktreeBranch);
    }
    if (meta.baseCommit !== undefined) {
      sets.push('base_commit = ?');
      params.push(meta.baseCommit);
    }
    if (meta.vendorConversationId !== undefined) {
      sets.push('vendor_conversation_id = ?');
      params.push(meta.vendorConversationId);
    }
    params.push(taskId);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  public deleteTask(taskId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM active_processes WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM handoffs WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM pending_approvals WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM ask_pm_log WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM cli_usage_ledger WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM quota_resume_schedules WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM escalations WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM task_events WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM worktree_leases WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public listTasks(): Array<{
    id: string;
    projectId: string;
    title: string;
    status: TaskStatus;
    currentStageId: string;
    worktreePath: string | null;
    spentTokens: number;
    spentUsd: number;
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      title: String(r.title),
      status: String(r.status) as TaskStatus,
      currentStageId: String(r.current_stage_id),
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      spentTokens: Number(r.spent_tokens ?? 0),
      spentUsd: Number(r.spent_usd ?? 0),
      updatedAt: String(r.updated_at),
    }));
  }

  // ---- Monotonic Task Events ----

  private capPayload(payload: CanonicalEventEnvelope['payload']): CanonicalEventEnvelope['payload'] {
    if (payload.type !== 'diff.updated') return payload;
    const MAX_DIFF_BYTES = 64 * 1024;
    const raw = JSON.stringify(payload);
    if (Buffer.byteLength(raw, 'utf8') <= MAX_DIFF_BYTES) return payload;

    const files = Array.isArray(payload.files) ? payload.files : [];
    const kept: typeof files = [];
    let usedBytes = 256; // reserve room for envelope metadata + truncated flag
    let truncated = false;

    for (const file of files) {
      const fJson = JSON.stringify(file);
      const fBytes = Buffer.byteLength(fJson, 'utf8');
      if (usedBytes + fBytes <= MAX_DIFF_BYTES) {
        kept.push(file);
        usedBytes += fBytes + 1;
        continue;
      }
      const remaining = MAX_DIFF_BYTES - usedBytes - 180;
      if (remaining > 200) {
        const sliced = (file.unifiedDiff ?? '').slice(0, remaining);
        const partial = {
          ...file,
          unifiedDiff: `${sliced}\n... [truncated to stay within 64 KB event limit]`,
        };
        if (usedBytes + Buffer.byteLength(JSON.stringify(partial), 'utf8') <= MAX_DIFF_BYTES) {
          kept.push(partial);
        }
      }
      truncated = true;
      break;
    }

    if (kept.length < files.length) truncated = true;
    return {
      ...payload,
      files: kept,
      truncated,
    } as CanonicalEventEnvelope['payload'];
  }

  public appendEvent(event: CanonicalEventEnvelope): CanonicalEventEnvelope {
    const safePayload = this.capPayload(event.payload);
    const stmt = this.db.prepare(`
      INSERT INTO task_events (
        event_id, task_id, stage_id, attempt_id, lane_id, actor_json, event_type, payload_json, ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      event.eventId,
      event.taskId,
      event.stageId,
      event.attemptId,
      event.laneId,
      JSON.stringify(event.actor),
      safePayload.type,
      JSON.stringify(safePayload),
      event.ts,
    );
    const seq = Number(info.lastInsertRowid);
    if (safePayload.type === 'telemetry.usage') {
      const tokens = (safePayload.inputTokens ?? 0) + (safePayload.outputTokens ?? 0);
      this.addTaskUsage(event.taskId, tokens, safePayload.costUsd ?? 0);
    }
    return { ...event, payload: safePayload, seq };
  }

  public listEvents(taskId: string, afterSeq = 0): CanonicalEventEnvelope[] {
    const rows = this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC')
      .all(taskId, afterSeq) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      seq: Number(r.seq),
      eventId: String(r.event_id),
      ts: String(r.ts),
      taskId: String(r.task_id),
      stageId: String(r.stage_id),
      attemptId: String(r.attempt_id),
      laneId: String(r.lane_id),
      actor: JSON.parse(String(r.actor_json)),
      payload: JSON.parse(String(r.payload_json)),
    }));
  }

  // ---- Write-Ahead Process Registry ----

  public registerProcess(rec: Omit<ActiveProcessRecord, 'status'>): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO active_processes (
          pid, pgid, task_id, attempt_id, driver, worktree_path, started_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running')
      `)
      .run(
        rec.pid,
        rec.pgid,
        rec.taskId,
        rec.attemptId,
        rec.driver,
        rec.worktreePath,
        rec.startedAt,
      );
  }

  public markProcessStatus(pid: number, status: 'exited' | 'reaped'): void {
    if (this.closed) return;
    this.db.prepare('UPDATE active_processes SET status = ? WHERE pid = ?').run(status, pid);
  }

  public listRunningProcesses(): ActiveProcessRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM active_processes WHERE status = 'running'")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      pid: Number(r.pid),
      pgid: Number(r.pgid),
      taskId: String(r.task_id),
      attemptId: String(r.attempt_id),
      driver: String(r.driver),
      worktreePath: String(r.worktree_path),
      startedAt: String(r.started_at),
      status: String(r.status) as ActiveProcessRecord['status'],
    }));
  }

  // ---- Worktree & Port Leases ----

  public saveWorktreeLease(lease: WorktreeLeaseRecord): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO worktree_leases (
          slot_id, task_id, worktree_path, branch, ports_json, leased_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        lease.slotId,
        lease.taskId,
        lease.worktreePath,
        lease.branch,
        JSON.stringify(lease.ports),
        lease.leasedAt,
      );
  }

  public getWorktreeLease(taskId: string): WorktreeLeaseRecord | null {
    const r = this.db
      .prepare('SELECT * FROM worktree_leases WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      slotId: Number(r.slot_id),
      taskId: String(r.task_id),
      worktreePath: String(r.worktree_path),
      branch: String(r.branch),
      ports: JSON.parse(String(r.ports_json)),
      leasedAt: String(r.leased_at),
    };
  }

  public listWorktreeLeases(): WorktreeLeaseRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM worktree_leases ORDER BY slot_id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      slotId: Number(r.slot_id),
      taskId: String(r.task_id),
      worktreePath: String(r.worktree_path),
      branch: String(r.branch),
      ports: JSON.parse(String(r.ports_json)),
      leasedAt: String(r.leased_at),
    }));
  }

  public releaseWorktreeLease(taskId: string): void {
    this.db.prepare('DELETE FROM worktree_leases WHERE task_id = ?').run(taskId);
  }

  // ---- Handoffs ----

  public saveHandoff(packet: HandoffPacket, handoffPath: string): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO handoffs (
          handoff_id, task_id, stage_id, from_attempt_id, checkpoint_commit, handoff_path, packet_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        packet.handoffId,
        packet.taskId,
        packet.stageId,
        packet.fromAttemptId,
        packet.checkpointCommit,
        handoffPath,
        JSON.stringify(packet),
        packet.createdAt,
      );
  }

  public listHandoffs(taskId: string): HandoffPacket[] {
    const rows = this.db
      .prepare('SELECT packet_json FROM handoffs WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => JSON.parse(String(r.packet_json)) as HandoffPacket);
  }

  // ---- Pending Approvals ----

  public recordPendingApproval(rec: Omit<PendingApprovalRecord, 'status' | 'decision' | 'resolvedAt'>): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO pending_approvals (
          approval_id, task_id, vendor_request_id, tool_name, summary, input_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `)
      .run(
        rec.approvalId,
        rec.taskId,
        rec.vendorRequestId,
        rec.toolName,
        rec.summary,
        JSON.stringify(rec.input),
        rec.createdAt,
      );
  }

  public resolvePendingApproval(approvalId: string, decision: string): void {
    this.db
      .prepare("UPDATE pending_approvals SET status = 'resolved', decision = ?, resolved_at = ? WHERE approval_id = ?")
      .run(decision, new Date().toISOString(), approvalId);
  }

  // ---- Bi-Temporal Project-Isolated Memory + FTS5 ----

  public upsertMemoryCard(card: MemoryCard): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO memory_cards (
          id, project_id, tier, text, scope_globs_json, citations_json, confidence,
          pinned, status, source_trust, valid_from, valid_to, superseded_by_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        card.id,
        card.projectId,
        card.tier,
        card.text,
        JSON.stringify(card.scopeGlobs),
        JSON.stringify(card.citations),
        card.confidence,
        card.pinned ? 1 : 0,
        card.status,
        card.sourceTrust,
        card.validFrom,
        card.validTo,
        card.supersededById,
        card.createdAt,
        card.updatedAt,
      );

    this.db.prepare('DELETE FROM memory_fts WHERE card_id = ?').run(card.id);
    if (card.status === 'active' && card.validTo === null) {
      this.db
        .prepare('INSERT INTO memory_fts (text, scope_globs, card_id, project_id, tier) VALUES (?, ?, ?, ?, ?)')
        .run(card.text, card.scopeGlobs.join(' '), card.id, card.projectId ?? '__global__', card.tier);
    }
  }

  public searchActiveMemories(query: string, projectId: string, limit = 10): MemoryCard[] {
    const safeQuery = query
      .replace(/[^\p{L}\p{N}\s/-]/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => `"${term.replace(/"/g, '')}"`)
      .join(' OR ');

    if (!safeQuery) return [];

    const rows = this.db
      .prepare(`
        SELECT m.*
        FROM memory_fts f
        JOIN memory_cards m ON m.id = f.card_id
        WHERE memory_fts MATCH ?
          AND (m.project_id = ? OR m.project_id IS NULL)
          AND m.status = 'active'
          AND m.valid_to IS NULL
        ORDER BY bm25(memory_fts)
        LIMIT ?
      `)
      .all(safeQuery, projectId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      tier: String(r.tier) as MemoryCard['tier'],
      text: String(r.text),
      scopeGlobs: JSON.parse(String(r.scope_globs_json)),
      citations: JSON.parse(String(r.citations_json)),
      confidence: Number(r.confidence),
      pinned: Boolean(r.pinned),
      status: String(r.status) as MemoryCard['status'],
      sourceTrust: String(r.source_trust) as MemoryCard['sourceTrust'],
      validFrom: String(r.valid_from),
      validTo: r.valid_to ? String(r.valid_to) : null,
      supersededById: r.superseded_by_id ? String(r.superseded_by_id) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public listMemoryCards(projectId?: string, includeInactive = false): MemoryCard[] {
    let sql = 'SELECT * FROM memory_cards WHERE 1=1';
    const params: Array<string | number> = [];
    if (projectId) {
      sql += ' AND (project_id = ? OR project_id IS NULL)';
      params.push(projectId);
    }
    if (!includeInactive) {
      sql += " AND status = 'active' AND valid_to IS NULL";
    }
    sql += ' ORDER BY pinned DESC, updated_at DESC';
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      tier: String(r.tier) as MemoryCard['tier'],
      text: String(r.text),
      scopeGlobs: JSON.parse(String(r.scope_globs_json)),
      citations: JSON.parse(String(r.citations_json)),
      confidence: Number(r.confidence),
      pinned: Boolean(r.pinned),
      status: String(r.status) as MemoryCard['status'],
      sourceTrust: String(r.source_trust) as MemoryCard['sourceTrust'],
      validFrom: String(r.valid_from),
      validTo: r.valid_to ? String(r.valid_to) : null,
      supersededById: r.superseded_by_id ? String(r.superseded_by_id) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public deleteMemoryCard(id: string): void {
    this.db.prepare('DELETE FROM memory_fts WHERE card_id = ?').run(id);
    this.db.prepare('DELETE FROM memory_cards WHERE id = ?').run(id);
  }

  // ---- Projects ----

  public upsertProject(proj: { id: string; slug: string; name: string; repoPath: string }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO projects (id, slug, name, repo_path, spec_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo_path = excluded.repo_path,
          updated_at = excluded.updated_at
      `)
      .run(proj.id, proj.slug, proj.name, proj.repoPath, now, now);
  }

  public listProjects(): Array<{
    id: string;
    slug: string;
    name: string;
    repoPath: string;
    specVersion: number;
    pmConversationId: string | null;
  }> {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      repoPath: String(r.repo_path),
      specVersion: Number(r.spec_version ?? 1),
      pmConversationId: r.pm_conversation_id ? String(r.pm_conversation_id) : null,
    }));
  }

  public setProjectPmConversationId(projectId: string, conversationId: string): void {
    this.db
      .prepare('UPDATE projects SET pm_conversation_id = ?, updated_at = ? WHERE id = ?')
      .run(conversationId, new Date().toISOString(), projectId);
  }

  // ---- PM Chat Messages ----

  public appendPmMessage(msg: {
    id: string;
    projectId: string;
    role: 'user' | 'pm';
    content: string;
    bullets?: string[];
    suggestedTitle?: string | null;
    launchedTaskId?: string | null;
    createdAt?: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO pm_messages (id, project_id, role, content, bullets_json, suggested_title, launched_task_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.projectId,
        msg.role,
        msg.content,
        JSON.stringify(msg.bullets ?? []),
        msg.suggestedTitle ?? null,
        msg.launchedTaskId ?? null,
        msg.createdAt ?? new Date().toISOString(),
      );
  }

  public markPmMessageLaunched(msgId: string, taskId: string): void {
    this.db.prepare('UPDATE pm_messages SET launched_task_id = ? WHERE id = ?').run(taskId, msgId);
  }

  public listPmMessages(projectId: string): Array<{
    id: string;
    projectId: string;
    role: 'user' | 'pm';
    content: string;
    bullets: string[];
    suggestedTitle: string | null;
    launchedTaskId: string | null;
    createdAt: string;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM pm_messages WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      role: String(r.role) as 'user' | 'pm',
      content: String(r.content),
      bullets: JSON.parse(String(r.bullets_json || '[]')),
      suggestedTitle: r.suggested_title ? String(r.suggested_title) : null,
      launchedTaskId: r.launched_task_id ? String(r.launched_task_id) : null,
      createdAt: String(r.created_at),
    }));
  }

  // ---- Immutable Pipeline Versions (Zero-YAML Visual Config + O(1) Undo) ----

  public savePipelineVersion(input: {
    id: string;
    projectId: string;
    changeSummary: string;
    config: unknown;
    parentVersionId?: string | null;
  }): { id: string; versionNum: number; parentVersionId: string | null; changeSummary: string; createdAt: string } {
    const latest = this.db
      .prepare('SELECT id, version_num FROM pipeline_versions WHERE project_id = ? ORDER BY version_num DESC LIMIT 1')
      .get(input.projectId) as Record<string, unknown> | undefined;
    const versionNum = latest ? Number(latest.version_num) + 1 : 1;
    const parentId = input.parentVersionId !== undefined ? input.parentVersionId : latest ? String(latest.id) : null;
    const now = new Date().toISOString();

    this.db.prepare('UPDATE pipeline_versions SET is_active = 0 WHERE project_id = ?').run(input.projectId);
    this.db
      .prepare(`
        INSERT INTO pipeline_versions (id, project_id, version_num, parent_version_id, change_summary, config_json, is_active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      `)
      .run(input.id, input.projectId, versionNum, parentId, input.changeSummary, JSON.stringify(input.config), now);

    return { id: input.id, versionNum, parentVersionId: parentId, changeSummary: input.changeSummary, createdAt: now };
  }

  public getActivePipelineVersion<T = unknown>(projectId: string): {
    id: string;
    projectId: string;
    versionNum: number;
    parentVersionId: string | null;
    changeSummary: string;
    config: T;
    createdAt: string;
  } | null {
    const r = this.db
      .prepare('SELECT * FROM pipeline_versions WHERE project_id = ? AND is_active = 1 ORDER BY version_num DESC LIMIT 1')
      .get(projectId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      versionNum: Number(r.version_num),
      parentVersionId: r.parent_version_id ? String(r.parent_version_id) : null,
      changeSummary: String(r.change_summary),
      config: JSON.parse(String(r.config_json)) as T,
      createdAt: String(r.created_at),
    };
  }

  public undoPipelineVersion(projectId: string): boolean {
    const active = this.getActivePipelineVersion(projectId);
    if (!active || !active.parentVersionId) return false;
    this.db.prepare('UPDATE pipeline_versions SET is_active = 0 WHERE project_id = ?').run(projectId);
    this.db
      .prepare('UPDATE pipeline_versions SET is_active = 1 WHERE id = ? AND project_id = ?')
      .run(active.parentVersionId, projectId);
    return true;
  }

  // ---- Escalations (Glowing Human Decisions) ----

  public openEscalation(esc: {
    id: string;
    taskId: string;
    stageId: string;
    kind: string;
    glowKind: 'amber_decision' | 'indigo_gate' | 'rose_alert';
    title: string;
    promptMd: string;
    options?: Array<{ id: string; label: string; description?: string; recommended?: boolean }>;
  }): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO escalations (id, task_id, stage_id, kind, glow_kind, title, prompt_md, options_json, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
      `)
      .run(
        esc.id,
        esc.taskId,
        esc.stageId,
        esc.kind,
        esc.glowKind,
        esc.title,
        esc.promptMd,
        JSON.stringify(esc.options ?? []),
        new Date().toISOString(),
      );
  }

  public getEscalation(id: string): {
    id: string;
    taskId: string;
    stageId: string;
    kind: string;
    glowKind: 'amber_decision' | 'indigo_gate' | 'rose_alert';
    title: string;
    promptMd: string;
    status: string;
    createdAt: string;
    resolvedAt: string | null;
  } | null {
    const r = this.db.prepare('SELECT * FROM escalations WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      stageId: String(r.stage_id),
      kind: String(r.kind),
      glowKind: String(r.glow_kind) as 'amber_decision' | 'indigo_gate' | 'rose_alert',
      title: String(r.title),
      promptMd: String(r.prompt_md),
      status: String(r.status),
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    };
  }

  public resolveEscalation(id: string, resolution: Record<string, unknown>): void {
    this.db
      .prepare("UPDATE escalations SET status = 'resolved', resolution_json = ?, resolved_at = ? WHERE id = ?")
      .run(JSON.stringify(resolution), new Date().toISOString(), id);
  }

  public listOpenEscalations(taskId?: string): Array<{
    id: string;
    taskId: string;
    stageId: string;
    kind: string;
    glowKind: 'amber_decision' | 'indigo_gate' | 'rose_alert';
    title: string;
    promptMd: string;
    options: Array<{ id: string; label: string; description?: string; recommended?: boolean }>;
    createdAt: string;
  }> {
    const rows = taskId
      ? (this.db
          .prepare("SELECT * FROM escalations WHERE task_id = ? AND status = 'open' ORDER BY created_at DESC")
          .all(taskId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM escalations WHERE status = 'open' ORDER BY created_at DESC")
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      stageId: String(r.stage_id),
      kind: String(r.kind),
      glowKind: String(r.glow_kind) as 'amber_decision' | 'indigo_gate' | 'rose_alert',
      title: String(r.title),
      promptMd: String(r.prompt_md),
      options: JSON.parse(String(r.options_json || '[]')),
      createdAt: String(r.created_at),
    }));
  }

  // ---- ask_pm Log & Dedup Cache ----

  public recordAskPm(entry: {
    id: string;
    taskId: string;
    projectId: string;
    questionNorm: string;
    question: string;
    outcome: string;
    answer?: string;
    citations?: string[];
  }): void {
    this.db
      .prepare(`
        INSERT INTO ask_pm_log (id, task_id, project_id, question_norm, question, outcome, answer, citations_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.taskId,
        entry.projectId,
        entry.questionNorm,
        entry.question,
        entry.outcome,
        entry.answer ?? null,
        JSON.stringify(entry.citations ?? []),
        new Date().toISOString(),
      );
  }

  public listAskPmForTask(taskId: string): Array<{
    id: string;
    questionNorm: string;
    question: string;
    outcome: string;
    answer: string | null;
    citations: string[];
  }> {
    const rows = this.db
      .prepare('SELECT * FROM ask_pm_log WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      questionNorm: String(r.question_norm),
      question: String(r.question),
      outcome: String(r.outcome),
      answer: r.answer ? String(r.answer) : null,
      citations: JSON.parse(String(r.citations_json || '[]')),
    }));
  }

  // ---- Idempotency Keys (Mobile Double-Tap Safe Mutations) ----

  public getIdempotentResponse<T = unknown>(key: string): T | null {
    const r = this.db
      .prepare('SELECT response_json FROM idempotency_keys WHERE key = ?')
      .get(key) as Record<string, unknown> | undefined;
    return r ? (JSON.parse(String(r.response_json)) as T) : null;
  }

  public saveIdempotentResponse(key: string, response: unknown): void {
    this.db
      .prepare('INSERT OR IGNORE INTO idempotency_keys (key, response_json, created_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(response), new Date().toISOString());
  }

  // ---- Repo Map Cache ----

  public getRepoMapCacheEntry(
    relPath: string,
    projectId = '',
  ): {
    mtimeMs: number;
    sizeBytes: number;
    symbols: string[];
    imports: string[];
  } | null {
    const r = this.db
      .prepare('SELECT * FROM repo_map_cache WHERE project_id = ? AND rel_path = ?')
      .get(projectId, relPath) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      mtimeMs: Number(r.mtime_ms),
      sizeBytes: Number(r.size_bytes),
      symbols: JSON.parse(String(r.symbols_json)),
      imports: JSON.parse(String(r.imports_json)),
    };
  }

  public saveRepoMapCacheEntry(entry: {
    projectId?: string;
    relPath: string;
    mtimeMs: number;
    sizeBytes: number;
    symbols: string[];
    imports: string[];
  }): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO repo_map_cache (project_id, rel_path, mtime_ms, size_bytes, symbols_json, imports_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.projectId ?? '',
        entry.relPath,
        entry.mtimeMs,
        entry.sizeBytes,
        JSON.stringify(entry.symbols),
        JSON.stringify(entry.imports),
      );
  }

  // ---- Global Settings ----

  public getGlobalSettings<T = Record<string, unknown>>(): T | null {
    const r = this.db
      .prepare('SELECT settings_json FROM global_settings WHERE id = 1')
      .get() as Record<string, unknown> | undefined;
    return r ? (JSON.parse(String(r.settings_json)) as T) : null;
  }

  public saveGlobalSettings(settings: Record<string, unknown>): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO global_settings (id, settings_json, updated_at)
        VALUES (1, ?, ?)
      `)
      .run(JSON.stringify(settings), new Date().toISOString());
  }

  // ---- CLI Usage Ledger & Quota Snapshots ----

  public recordCliUsage(entry: {
    id: string;
    cliId: string;
    model?: string | null;
    taskId?: string | null;
    stageId?: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    costUsd?: number;
    ts?: string;
  }): void {
    if (this.closed) return;
    this.db
      .prepare(`
        INSERT OR IGNORE INTO cli_usage_ledger
          (id, cli_id, model, task_id, stage_id, input_tokens, output_tokens, cache_read_tokens, cost_usd, ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.cliId,
        entry.model ?? null,
        entry.taskId ?? null,
        entry.stageId ?? null,
        Math.max(0, Math.round(entry.inputTokens)),
        Math.max(0, Math.round(entry.outputTokens)),
        Math.max(0, Math.round(entry.cacheReadTokens ?? 0)),
        Math.max(0, entry.costUsd ?? 0),
        entry.ts ?? new Date().toISOString(),
      );
  }

  public backfillCliUsageFromTaskEvents(): number {
    if (this.closed) return 0;
    const existing = this.db.prepare('SELECT COUNT(*) AS cnt FROM cli_usage_ledger').get() as Record<string, unknown>;
    if (Number(existing?.cnt ?? 0) > 0) return 0;

    const rows = this.db
      .prepare(`SELECT event_id, task_id, stage_id, actor_json, payload_json, ts FROM task_events WHERE event_type = 'telemetry.usage'`)
      .all() as Array<Record<string, unknown>>;

    let inserted = 0;
    for (const r of rows) {
      try {
        const actor = JSON.parse(String(r.actor_json)) as Record<string, unknown>;
        const payload = JSON.parse(String(r.payload_json)) as Record<string, unknown>;
        const driver = String(actor.driver ?? '');
        const cliId =
          driver === 'agy-native'
            ? 'agy'
            : driver === 'claude-native'
              ? 'claude'
              : driver === 'codex-native'
                ? 'codex'
                : String(actor.agentName ?? 'agy').toLowerCase();
        this.recordCliUsage({
          id: `bf-${String(r.event_id)}`,
          cliId,
          model: actor.model ? String(actor.model) : null,
          taskId: String(r.task_id),
          stageId: String(r.stage_id),
          inputTokens: Number(payload.inputTokens ?? 0),
          outputTokens: Number(payload.outputTokens ?? 0),
          cacheReadTokens: Number(payload.cacheReadTokens ?? 0),
          costUsd: Number(payload.costUsd ?? 0),
          ts: String(r.ts),
        });
        inserted++;
      } catch {
        // skip malformed row
      }
    }
    return inserted;
  }

  public getCliUsageRollup(cliId: string): CliUsageRollupRecord {
    const now = Date.now();
    const cutoff5h = new Date(now - 5 * 3600_000).toISOString();
    const cutoff24h = new Date(now - 24 * 3600_000).toISOString();

    const q = (since?: string) => {
      const sql = since
        ? `SELECT COUNT(*) AS turns, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_tok, COALESCE(SUM(cost_usd), 0) AS usd,
                  MAX(ts) AS last_ts
           FROM cli_usage_ledger WHERE cli_id = ? AND ts >= ?`
        : `SELECT COUNT(*) AS turns, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_tok, COALESCE(SUM(cost_usd), 0) AS usd,
                  MAX(ts) AS last_ts
           FROM cli_usage_ledger WHERE cli_id = ?`;
      return (since ? this.db.prepare(sql).get(cliId, since) : this.db.prepare(sql).get(cliId)) as Record<string, unknown>;
    };

    const r5 = q(cutoff5h);
    const r24 = q(cutoff24h);
    const rAll = q();
    return {
      cliId,
      turns5h: Number(r5?.turns ?? 0),
      tokens5h: Number(r5?.tokens ?? 0),
      cache5h: Number(r5?.cache_tok ?? 0),
      usd5h: Number(r5?.usd ?? 0),
      turns24h: Number(r24?.turns ?? 0),
      tokens24h: Number(r24?.tokens ?? 0),
      usd24h: Number(r24?.usd ?? 0),
      totalTurns: Number(rAll?.turns ?? 0),
      totalTokens: Number(rAll?.tokens ?? 0),
      totalCacheTokens: Number(rAll?.cache_tok ?? 0),
      totalUsd: Number(rAll?.usd ?? 0),
      lastUsedAt: rAll?.last_ts ? String(rAll.last_ts) : null,
    };
  }

  public upsertCliQuotaSnapshot(snap: CliQuotaSnapshotRecord): void {
    if (this.closed) return;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO cli_quota_snapshots
          (cli_id, auth_mode, status, windows_json, note, last_error, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        snap.cliId,
        snap.authMode,
        snap.status,
        JSON.stringify(snap.windows ?? []),
        snap.note ?? '',
        snap.lastError ?? null,
        snap.updatedAt || new Date().toISOString(),
      );
  }

  public getCliQuotaSnapshot(cliId: string): CliQuotaSnapshotRecord | null {
    const r = this.db
      .prepare('SELECT * FROM cli_quota_snapshots WHERE cli_id = ?')
      .get(cliId) as Record<string, unknown> | undefined;
    return r ? this.mapQuotaSnapshot(r) : null;
  }

  public listCliQuotaSnapshots(): CliQuotaSnapshotRecord[] {
    const rows = this.db.prepare('SELECT * FROM cli_quota_snapshots ORDER BY cli_id ASC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapQuotaSnapshot(r));
  }

  private mapQuotaSnapshot(r: Record<string, unknown>): CliQuotaSnapshotRecord {
    return {
      cliId: String(r.cli_id),
      authMode: String(r.auth_mode) as CliQuotaSnapshotRecord['authMode'],
      status: String(r.status) as CliQuotaSnapshotRecord['status'],
      windows: JSON.parse(String(r.windows_json || '[]')) as CliQuotaWindowRecord[],
      note: String(r.note ?? ''),
      lastError: r.last_error ? String(r.last_error) : null,
      updatedAt: String(r.updated_at),
    };
  }

  // ---- Auto-Resume After Quota Refresh Schedules ----

  public upsertQuotaResumeSchedule(sched: QuotaResumeScheduleRecord): void {
    if (this.closed) return;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO quota_resume_schedules
          (task_id, project_id, stage_id, cli_id, handoff_id, handoff_path, checkpoint_commit,
           reason, resume_at, status, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sched.taskId,
        sched.projectId,
        sched.stageId,
        sched.cliId,
        sched.handoffId,
        sched.handoffPath,
        sched.checkpointCommit,
        sched.reason,
        sched.resumeAt,
        sched.status,
        sched.attempts,
        sched.createdAt,
        sched.updatedAt,
      );
  }

  public getQuotaResumeSchedule(taskId: string): QuotaResumeScheduleRecord | null {
    const r = this.db
      .prepare('SELECT * FROM quota_resume_schedules WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return r ? this.mapQuotaResumeSchedule(r) : null;
  }

  public listQuotaResumeSchedules(status?: QuotaResumeScheduleRecord['status']): QuotaResumeScheduleRecord[] {
    const rows = (
      status
        ? this.db
            .prepare('SELECT * FROM quota_resume_schedules WHERE status = ? ORDER BY resume_at ASC')
            .all(status)
        : this.db.prepare('SELECT * FROM quota_resume_schedules ORDER BY updated_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQuotaResumeSchedule(r));
  }

  public updateQuotaResumeScheduleStatus(
    taskId: string,
    status: QuotaResumeScheduleRecord['status'],
    extra?: { resumeAt?: string; incrementAttempts?: boolean; reason?: string },
  ): void {
    if (this.closed) return;
    const cur = this.getQuotaResumeSchedule(taskId);
    if (!cur) return;
    this.upsertQuotaResumeSchedule({
      ...cur,
      status,
      resumeAt: extra?.resumeAt ?? cur.resumeAt,
      reason: extra?.reason ?? cur.reason,
      attempts: cur.attempts + (extra?.incrementAttempts ? 1 : 0),
      updatedAt: new Date().toISOString(),
    });
  }

  private mapQuotaResumeSchedule(r: Record<string, unknown>): QuotaResumeScheduleRecord {
    return {
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      stageId: String(r.stage_id),
      cliId: String(r.cli_id),
      handoffId: String(r.handoff_id),
      handoffPath: String(r.handoff_path),
      checkpointCommit: String(r.checkpoint_commit),
      reason: String(r.reason),
      resumeAt: String(r.resume_at),
      status: String(r.status) as QuotaResumeScheduleRecord['status'],
      attempts: Number(r.attempts ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ---- Skills & MCP Connectors Registry ----

  public ensureBuiltinCatalogs(): void {
    const now = new Date().toISOString();
    const skillCount = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM skills').get() as { c: number } | undefined)?.c ?? 0,
    );
    if (skillCount === 0) {
      const builtinSkills: Array<Omit<SkillSpec, 'createdAt' | 'updatedAt'>> = [
        {
          id: 'repo-map',
          name: 'Repo Map',
          description: 'Read symbol-indexed repository map before exploring files.',
          instructions: 'Inspect the provided Repo Map first to locate exact files and symbols before editing.',
          tags: ['context', 'planning'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'memory-lookup',
          name: 'Memory Lookup',
          description: 'Honor verified Product, Taste, and Architecture memory rules.',
          instructions: 'Check and follow all verified Product Memory and User Taste rules before proposing changes.',
          tags: ['memory', 'pm'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'code-edit',
          name: 'Surgical Code Edit',
          description: 'Make minimal, scoped changes strictly inside allowed_paths.',
          instructions: 'Keep edits minimal, clean, and strictly scoped inside allowed_paths with zero unrelated refactors.',
          tags: ['build'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'unit-test',
          name: 'Unit Test Authoring',
          description: 'Write and run focused automated tests covering edge cases.',
          instructions: 'Add or update focused automated tests for every behavior change and verify all tests pass.',
          tags: ['build', 'testing'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'pre-gate',
          name: '0-Token Pre-Gate',
          description: 'Run deterministic lint, typecheck, and tests before AI review.',
          instructions: 'Ensure all deterministic lint, typecheck, and test checks pass cleanly before requesting review.',
          tags: ['gate', 'testing'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'diff-audit',
          name: 'Diff Quality Audit',
          description: 'Review git diff for correctness, readability, and regressions.',
          instructions: 'Audit the git diff line-by-line for bugs, clarity, edge-case handling, and contract adherence.',
          tags: ['review'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'security-audit',
          name: 'Security Audit',
          description: 'Check auth, secret hygiene, injection vectors, and input validation.',
          instructions: 'Inspect diff for auth bypasses, secret leaks, command/SQL injection, and unsafe input handling.',
          tags: ['review', 'security'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'playwright-uat',
          name: 'UI / Browser UAT',
          description: 'Verify visual layout, accessibility, and interactive flows.',
          instructions: 'Verify UI hierarchy, responsive behavior, and interactive states without console errors.',
          tags: ['review', 'ui'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'merge-queue',
          name: 'Serialized Merge Queue',
          description: 'Rebase onto main, re-verify checks, and land cleanly.',
          instructions: 'Rebase onto the latest base branch, re-run verification checks, and merge cleanly without conflicts.',
          tags: ['deploy'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'post-deploy-watch',
          name: 'Post-Deploy Watch',
          description: 'Verify health checks and error telemetry after landing.',
          instructions: 'Confirm service health endpoints and error telemetry stay clean after merge/deploy.',
          tags: ['deploy'],
          enabled: true,
          builtIn: true,
        },
      ];
      for (const sk of builtinSkills) {
        this.upsertSkill({ ...sk, createdAt: now, updatedAt: now });
      }
    }

    // Idempotently seed brainmaxxing-inspired Memory Loop & Principles skills even on existing DBs
    const memoryLoopSkills: Array<Omit<SkillSpec, 'createdAt' | 'updatedAt'>> = [
      {
        id: 'reflect',
        name: 'Reflect',
        description: 'Extract durable lessons from task outcomes, failed gates, and human corrections into SQLite Memory (inspired by MIT-licensed poteto/brainmaxxing).',
        instructions: [
          'After tasks complete or hit gate failures, run reflect to distill concrete, durable, imperative lessons into SQLite Memory.',
          'Capture root causes from failed pre-gates, human steer instructions, escalation resolutions, and denied permissions.',
          'Deduplicate strictly against existing active memory cards and keep every lesson concise (<= 240 chars).',
        ].join('\n'),
        tags: ['memory', 'brainmaxxing', 'reflect'],
        enabled: true,
        builtIn: true,
      },
      {
        id: 'meditate',
        name: 'Meditate',
        description: 'Audit active Memory cards and Skills for duplicates, contradictions, and stale entries (inspired by MIT-licensed poteto/brainmaxxing).',
        instructions: [
          'Regularly audit active SQLite Memory cards and enabled Skills for near-duplicates, opposing directives, stale citations, and expired validity windows.',
          'When applying cleanup, mark duplicate losers as superseded with supersededById pointing to the higher-signal winner — never hard-delete.',
          'Surface contradictions for human review instead of silently picking a side.',
        ].join('\n'),
        tags: ['memory', 'brainmaxxing', 'meditate'],
        enabled: true,
        builtIn: true,
      },
      {
        id: 'ruminate',
        name: 'Ruminate',
        description: 'Mine historical PM messages and task transcripts for repeated corrections not yet captured as rules (inspired by MIT-licensed poteto/brainmaxxing).',
        instructions: [
          'Scan past PM chat messages, steering events, escalations, and gate failures to spot recurring directives appearing two or more times.',
          'Cluster similar corrections, exclude anything already covered by active Memory cards, and rank candidates by frequency.',
          'Promote high-frequency patterns into SQLite Memory so future agents stop repeating the same mistakes.',
        ].join('\n'),
        tags: ['memory', 'brainmaxxing', 'ruminate'],
        enabled: true,
        builtIn: true,
      },
      {
        id: 'engineering-principles',
        name: 'Engineering Principles',
        description: 'Compact starter pack of 8 core engineering principles (inspired by MIT-licensed poteto/brainmaxxing).',
        instructions: [
          '1. Boundary discipline: Validate and normalize untrusted inputs once at system edges; keep internal contracts strict and clean.',
          '2. Fix root causes: Diagnose why a bug or gate failure occurs and fix the underlying invariant rather than patching symptoms.',
          '3. Prove it works: Verify behavior changes with deterministic tests, checks, or direct evidence before claiming completion.',
          '4. Serialize shared-state mutations: Guard concurrent writes to databases, branches, or shared files behind explicit serialization.',
          '5. Make operations idempotent: Design retries, seeds, and migrations so re-running them converges safely without duplicating state.',
          '6. Subtract before adding: Remove dead code, redundant abstractions, and speculative flags before introducing new complexity.',
          '7. Guard the context window: Pass focused, relevant context and concise summaries instead of dumping raw logs or unrelated files.',
          '8. Outcome-oriented execution: Anchor every plan, edit, and review to the requested user outcome and measurable acceptance criteria.',
        ].join('\n'),
        tags: ['principles', 'brainmaxxing', 'engineering'],
        enabled: true,
        builtIn: true,
      },
    ];
    for (const sk of memoryLoopSkills) {
      if (!this.getSkill(sk.id)) {
        this.upsertSkill({ ...sk, createdAt: now, updatedAt: now });
      }
    }

    const mcpCount = Number(
      (this.db.prepare('SELECT COUNT(*) AS c FROM mcp_connectors').get() as { c: number } | undefined)?.c ?? 0,
    );
    if (mcpCount === 0) {
      const builtinMcps: Array<Omit<McpConnectorSpec, 'createdAt' | 'updatedAt'>> = [
        {
          id: 'factory-mcp',
          name: 'Facto PM & Memory MCP',
          description: 'Built-in read-only ask_pm() and Product Memory lookup server.',
          transport: 'stdio',
          command: 'node',
          args: ['packages/daemon/src/pm/mcp-server.ts'],
          envKeys: [],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'github-mcp',
          name: 'GitHub MCP',
          description: 'Issues, PRs, reviews, and repository metadata via GitHub API.',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          envKeys: ['GITHUB_TOKEN'],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'playwright-mcp',
          name: 'Playwright MCP',
          description: 'Headless browser automation and DOM/visual inspection.',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest'],
          envKeys: [],
          enabled: true,
          builtIn: true,
        },
        {
          id: 'sentry-mcp',
          name: 'Sentry MCP',
          description: 'Inspect production exceptions and stack traces.',
          transport: 'http',
          url: 'https://mcp.sentry.dev/mcp',
          args: [],
          envKeys: ['SENTRY_AUTH_TOKEN'],
          enabled: false,
          builtIn: true,
        },
        {
          id: 'grafana-mcp',
          name: 'Grafana MCP',
          description: 'Query metrics, alerts, and post-deploy dashboards.',
          transport: 'http',
          url: 'http://127.0.0.1:8000/mcp',
          args: [],
          envKeys: ['GRAFANA_API_KEY'],
          enabled: false,
          builtIn: true,
        },
      ];
      for (const m of builtinMcps) {
        this.upsertMcpConnector({ ...m, createdAt: now, updatedAt: now });
      }
    }
  }

  public listSkills(onlyEnabled = false): SkillSpec[] {
    const rows = (
      onlyEnabled
        ? this.db.prepare('SELECT * FROM skills WHERE enabled = 1 ORDER BY built_in DESC, name ASC').all()
        : this.db.prepare('SELECT * FROM skills ORDER BY built_in DESC, name ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      instructions: String(r.instructions ?? ''),
      sourcePath: r.source_path ? String(r.source_path) : undefined,
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      enabled: Number(r.enabled) === 1,
      builtIn: Number(r.built_in) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public getSkill(id: string): SkillSpec | null {
    const r = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      instructions: String(r.instructions ?? ''),
      sourcePath: r.source_path ? String(r.source_path) : undefined,
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      enabled: Number(r.enabled) === 1,
      builtIn: Number(r.built_in) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  public upsertSkill(skill: SkillSpec): SkillSpec {
    const now = new Date().toISOString();
    const createdAt = skill.createdAt ?? now;
    const updatedAt = skill.updatedAt ?? now;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO skills
          (id, name, description, instructions, source_path, tags_json, enabled, built_in, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        skill.id,
        skill.name,
        skill.description ?? '',
        skill.instructions ?? '',
        skill.sourcePath ?? null,
        JSON.stringify(skill.tags ?? []),
        skill.enabled ? 1 : 0,
        skill.builtIn ? 1 : 0,
        createdAt,
        updatedAt,
      );
    return { ...skill, createdAt, updatedAt };
  }

  public deleteSkill(id: string): void {
    this.db.prepare('DELETE FROM skills WHERE id = ?').run(id);
  }

  public listMcpConnectors(onlyEnabled = false): McpConnectorSpec[] {
    const rows = (
      onlyEnabled
        ? this.db.prepare('SELECT * FROM mcp_connectors WHERE enabled = 1 ORDER BY built_in DESC, name ASC').all()
        : this.db.prepare('SELECT * FROM mcp_connectors ORDER BY built_in DESC, name ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      transport: (String(r.transport) === 'http' ? 'http' : 'stdio') as 'stdio' | 'http',
      command: r.command ? String(r.command) : undefined,
      args: JSON.parse(String(r.args_json ?? '[]')) as string[],
      url: r.url ? String(r.url) : undefined,
      envKeys: JSON.parse(String(r.env_keys_json ?? '[]')) as string[],
      enabled: Number(r.enabled) === 1,
      builtIn: Number(r.built_in) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public getMcpConnector(id: string): McpConnectorSpec | null {
    const r = this.db.prepare('SELECT * FROM mcp_connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      transport: (String(r.transport) === 'http' ? 'http' : 'stdio') as 'stdio' | 'http',
      command: r.command ? String(r.command) : undefined,
      args: JSON.parse(String(r.args_json ?? '[]')) as string[],
      url: r.url ? String(r.url) : undefined,
      envKeys: JSON.parse(String(r.env_keys_json ?? '[]')) as string[],
      enabled: Number(r.enabled) === 1,
      builtIn: Number(r.built_in) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  public upsertMcpConnector(mcp: McpConnectorSpec): McpConnectorSpec {
    const now = new Date().toISOString();
    const createdAt = mcp.createdAt ?? now;
    const updatedAt = mcp.updatedAt ?? now;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO mcp_connectors
          (id, name, description, transport, command, args_json, url, env_keys_json, enabled, built_in, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        mcp.id,
        mcp.name,
        mcp.description ?? '',
        mcp.transport ?? 'stdio',
        mcp.command ?? null,
        JSON.stringify(mcp.args ?? []),
        mcp.url ?? null,
        JSON.stringify(mcp.envKeys ?? []),
        mcp.enabled ? 1 : 0,
        mcp.builtIn ? 1 : 0,
        createdAt,
        updatedAt,
      );
    return { ...mcp, createdAt, updatedAt };
  }

  public deleteMcpConnector(id: string): void {
    this.db.prepare('DELETE FROM mcp_connectors WHERE id = ?').run(id);
  }
}
