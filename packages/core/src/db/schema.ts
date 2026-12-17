import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS projects (
  id                      TEXT PRIMARY KEY,
  name                    TEXT NOT NULL,
  root_path               TEXT NOT NULL UNIQUE,
  is_git_repo             INTEGER NOT NULL DEFAULT 0,
  default_branch          TEXT,
  scope_partition         TEXT NOT NULL DEFAULT 'work',
  default_executor_id     TEXT NOT NULL DEFAULT 'agy-acp',
  default_model           TEXT,
  default_effort          TEXT,
  default_perm_level      TEXT NOT NULL DEFAULT 'worktree_write',
  default_approval_policy TEXT NOT NULL DEFAULT 'on_request',
  auto_route_enabled      INTEGER NOT NULL DEFAULT 1,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title               TEXT NOT NULL,
  goal                TEXT NOT NULL,
  dispatch_context_json TEXT,
  constraints_json    TEXT NOT NULL DEFAULT '[]',
  completed_json      TEXT NOT NULL DEFAULT '[]',
  next_step           TEXT,
  status              TEXT NOT NULL,
  perm_level          TEXT NOT NULL DEFAULT 'worktree_write',
  approval_policy     TEXT NOT NULL DEFAULT 'on_request',
  reasoning_effort    TEXT,
  target_branch       TEXT,
  base_commit         TEXT,
  worktree_branch     TEXT,
  worktree_path       TEXT,
  active_run_id       TEXT,
  lease_version       INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_budget (
 project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 threshold INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cost_notice (
 scope TEXT NOT NULL, threshold INTEGER NOT NULL, PRIMARY KEY(scope,threshold)
);
CREATE TABLE IF NOT EXISTS model_cost (
 id TEXT PRIMARY KEY, request TEXT, task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
 project_id TEXT, run_id TEXT, role TEXT NOT NULL, model TEXT NOT NULL, usage TEXT
);
CREATE INDEX IF NOT EXISTS idx_cost_task ON model_cost(task_id);
CREATE INDEX IF NOT EXISTS idx_cost_request ON model_cost(request);
CREATE TABLE IF NOT EXISTS task_metadata (
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(task_id,name)
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  lease_version       INTEGER NOT NULL,
  executor_id         TEXT NOT NULL,
  model_id            TEXT,
  reasoning_effort    TEXT,
  external_session_id TEXT,
  pid                 INTEGER,
  cwd                 TEXT,
  perm_level          TEXT,
  stop_state          TEXT NOT NULL DEFAULT 'idle',
  stop_evidence_json  TEXT,
  log_file_path       TEXT,
  usage_json          TEXT,
  result_summary      TEXT,
  error_message       TEXT,
  started_at          TEXT NOT NULL,
  ended_at            TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at DESC);

CREATE TABLE IF NOT EXISTS events (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key     TEXT UNIQUE,
  task_id             TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  run_id              TEXT REFERENCES runs(id) ON DELETE SET NULL,
  event_type          TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task_type ON events(task_id,event_type,seq);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

CREATE TABLE IF NOT EXISTS approvals (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  external_request_id TEXT NOT NULL,
  tool_name           TEXT NOT NULL,
  tool_summary        TEXT NOT NULL,
  tool_args_json      TEXT NOT NULL,
  options_json        TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',
  selected_option_id  TEXT,
  reject_reason       TEXT,
  created_at          TEXT NOT NULL,
  resolved_at         TEXT,
  UNIQUE(run_id, external_request_id)
);
CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(status, created_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id              TEXT REFERENCES runs(id) ON DELETE SET NULL,
  artifact_type       TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  file_path           TEXT NOT NULL,
  sha256              TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL,
  status              TEXT NOT NULL DEFAULT 'READY',
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id, artifact_type, version DESC);

CREATE TABLE IF NOT EXISTS review_snapshots (
  id                       TEXT PRIMARY KEY,
  task_id                  TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id                   TEXT REFERENCES runs(id) ON DELETE SET NULL,
  target_branch            TEXT NOT NULL,
  base_commit              TEXT NOT NULL,
  worktree_head            TEXT NOT NULL,
  candidate_tree_hash      TEXT NOT NULL,
  index_tree_hash          TEXT,
  changed_files_json       TEXT NOT NULL,
  diff_artifact_id         TEXT REFERENCES artifacts(id),
  verification_status      TEXT NOT NULL DEFAULT 'unverified',
  verification_evidence    TEXT,
  executor_self_report     TEXT,
  merge_status             TEXT NOT NULL DEFAULT 'pending',
  merged_commit            TEXT,
  created_at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_task ON review_snapshots(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS executor_configs (
  executor_id         TEXT PRIMARY KEY,
  display_name        TEXT NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1,
  max_concurrency     INTEGER NOT NULL DEFAULT 2,
  default_model       TEXT,
  config_json         TEXT NOT NULL DEFAULT '{}',
  capabilities_json   TEXT NOT NULL,
  cooldown_until      TEXT,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT REFERENCES projects(id) ON DELETE CASCADE,
  scope_label         TEXT NOT NULL,
  input_text          TEXT NOT NULL,
  result_json         TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_project ON assistant_messages(project_id, created_at ASC);

CREATE TABLE IF NOT EXISTS task_files (
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 source TEXT NOT NULL,
 digest TEXT NOT NULL,
 filename TEXT NOT NULL,
 mime TEXT NOT NULL,
 data TEXT NOT NULL,
 PRIMARY KEY(task_id,source,digest)
);
CREATE TABLE IF NOT EXISTS queued_supplements (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text                TEXT NOT NULL,
  executor_id         TEXT,
  model_id            TEXT,
  reasoning_effort    TEXT,
  perm_level_override TEXT,
  approval_policy     TEXT,
  status              TEXT NOT NULL DEFAULT 'pending',
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queued_supplements_task ON queued_supplements(task_id, status, created_at ASC);
`;

export class HarnessDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private inTx = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(SCHEMA_DDL);
    this.runIdempotentMigrations();
  }

  /** Safely adds M2 columns to existing pre-M2 SQLite databases without losing data. */
  private runIdempotentMigrations(): void {
    const ensureColumn = (table: string, column: string, definition: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    ensureColumn("review_snapshots", "index_tree_hash", "TEXT");
    ensureColumn("assistant_messages","file_names","TEXT");
    ensureColumn("projects", "default_model", "TEXT");
    ensureColumn("projects", "default_effort", "TEXT");
    ensureColumn("projects", "default_approval_policy", "TEXT NOT NULL DEFAULT 'on_request'");
    ensureColumn("projects", "auto_route_enabled", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("tasks", "approval_policy", "TEXT NOT NULL DEFAULT 'on_request'");
    ensureColumn("tasks", "reasoning_effort", "TEXT");
    ensureColumn("tasks", "dispatch_context_json", "TEXT");
    ensureColumn("runs", "reasoning_effort", "TEXT");
    ensureColumn("runs", "cwd", "TEXT");
    ensureColumn("projects", "direct_authorized", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("projects", "delivery_mode", "TEXT NOT NULL DEFAULT 'isolated'");
    ensureColumn("tasks", "direct_root", "TEXT");
    ensureColumn("runs", "delivery_json", "TEXT");
    ensureColumn("runs", "perm_level", "TEXT");
    ensureColumn("queued_supplements", "reasoning_effort", "TEXT");
    ensureColumn("projects", "post_verify", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("tasks", "verify_pid", "INTEGER");
    ensureColumn("tasks", "control_epoch", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("tasks", "stop_intent", "TEXT");
    ensureColumn("tasks", "state_version", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("tasks", "requirement_version", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("tasks", "kernel", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("queued_supplements", "claimed_run", "TEXT");
    ensureColumn("queued_supplements", "adoption_seq", "INTEGER");
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS task_revision AFTER UPDATE ON tasks
      WHEN NEW.state_version=OLD.state_version BEGIN
        UPDATE tasks SET state_version=OLD.state_version+1 WHERE id=NEW.id;
      END;`);
    ensureColumn("queued_supplements", "approval_policy", "TEXT");
  }

  transaction<T>(fn: () => T): T {
    if (this.inTx) {
      return fn();
    }
    this.inTx = true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  close(): void {
    this.db.close();
  }
}
