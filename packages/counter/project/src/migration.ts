/**
 * Schema migrations, backup/rollback recovery, and legacy directory inspection
 * for Counter's `node:sqlite` database (develop.md Section 3.4 & P2.6).
 * @module @counter/project/migration
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Current Counter relational database schema version. */
export const CURRENT_SCHEMA_VERSION = 16

/** One monotonic SQLite schema migration step. */
export interface SchemaMigration {
  readonly version: number
  readonly name: string
  readonly up: (db: DatabaseSync) => void
}

/** Built-in monotonic migrations for `counter.db`. */
export const BUILTIN_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    name: 'initial-counter-schema',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_meta (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          description TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS asset_versions (
          id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          type TEXT NOT NULL,
          version INTEGER NOT NULL,
          content_ref TEXT NOT NULL,
          hash TEXT NOT NULL,
          source TEXT NOT NULL,
          scope TEXT NOT NULL,
          state TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, id, version),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          parent_id TEXT,
          depends_on_json TEXT NOT NULL,
          title TEXT NOT NULL,
          goal TEXT NOT NULL,
          acceptance_json TEXT NOT NULL,
          write_scope_json TEXT NOT NULL,
          status TEXT NOT NULL,
          needs_review INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS task_assets (
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          asset_version INTEGER NOT NULL,
          relation TEXT NOT NULL,
          PRIMARY KEY (project_id, task_id, asset_id, asset_version),
          FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
          FOREIGN KEY (project_id, asset_id, asset_version) REFERENCES asset_versions(project_id, id, version) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS packs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          task_revision INTEGER NOT NULL,
          assignee_role_id TEXT NOT NULL,
          l0_title TEXT NOT NULL,
          l1_json TEXT NOT NULL,
          l2_refs_json TEXT NOT NULL,
          budget_tokens INTEGER NOT NULL,
          hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          task_revision INTEGER NOT NULL,
          role_id TEXT NOT NULL,
          pack_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          result_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
          FOREIGN KEY (pack_id) REFERENCES packs(id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS changes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          request_id TEXT NOT NULL UNIQUE,
          actor TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          revision INTEGER NOT NULL,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
        CREATE INDEX IF NOT EXISTS idx_task_assets_reverse ON task_assets(project_id, asset_id, asset_version);
        CREATE INDEX IF NOT EXISTS idx_runs_project_task ON runs(project_id, task_id, attempt);
        CREATE INDEX IF NOT EXISTS idx_changes_project_seq ON changes(project_id, seq);
      `)
    },
  },
  {
    version: 2,
    name: 'flow-versions-roles-and-ai-bindings',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS flow_versions (
          project_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          summary TEXT NOT NULL,
          actor TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, version),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS flow_roles (
          project_id TEXT NOT NULL,
          flow_version INTEGER NOT NULL,
          role_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          responsibility TEXT NOT NULL,
          tools_json TEXT NOT NULL,
          sort_order INTEGER NOT NULL,
          PRIMARY KEY (project_id, flow_version, role_id),
          FOREIGN KEY (project_id, flow_version) REFERENCES flow_versions(project_id, version) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ai_bindings (
          project_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          context_window INTEGER,
          threshold_ratio REAL NOT NULL DEFAULT 0.8,
          reasoning_effort TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, target_id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_flow_roles_project_ver ON flow_roles(project_id, flow_version, sort_order);
        CREATE INDEX IF NOT EXISTS idx_ai_bindings_project ON ai_bindings(project_id, target_id);
      `)
    },
  },
  {
    version: 3,
    name: 'ai-binding-context-window-max-flag',
    up(db) {
      db.exec('ALTER TABLE ai_bindings ADD COLUMN context_window_max INTEGER NOT NULL DEFAULT 0;')
    },
  },
  {
    version: 4,
    name: 'scale-legacy-small-context-window-presets',
    up(db) {
      db.exec(`
        UPDATE ai_bindings
        SET context_window = context_window * 10
        WHERE context_window IN (20000, 30000, 40000, 50000);
      `)
    },
  },
  {
    version: 5,
    name: 'ui-design-drafts-versions-annotations',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS design_drafts (
          project_id TEXT NOT NULL,
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          mode TEXT NOT NULL,
          owner_role_id TEXT NOT NULL,
          owner_session_id TEXT,
          latest_version INTEGER NOT NULL DEFAULT 0,
          confirmed_version INTEGER,
          confirmed_asset_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS design_versions (
          project_id TEXT NOT NULL,
          design_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          summary TEXT NOT NULL,
          code TEXT NOT NULL,
          demo_data_json TEXT NOT NULL,
          states_json TEXT NOT NULL,
          constraints_json TEXT NOT NULL,
          dependencies_json TEXT NOT NULL,
          build_status TEXT NOT NULL,
          build_error TEXT,
          compiled_js TEXT,
          compiled_css TEXT,
          hash TEXT NOT NULL,
          author_role_id TEXT NOT NULL,
          parent_version INTEGER,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, design_id, version),
          FOREIGN KEY (project_id, design_id) REFERENCES design_drafts(project_id, id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS design_annotations (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          design_id TEXT NOT NULL,
          target_version INTEGER NOT NULL,
          pin_number INTEGER NOT NULL,
          stable_id TEXT NOT NULL,
          element_label TEXT NOT NULL,
          dom_path TEXT NOT NULL,
          rel_x REAL NOT NULL,
          rel_y REAL NOT NULL,
          rel_w REAL NOT NULL,
          rel_h REAL NOT NULL,
          crop_data_url TEXT,
          comment TEXT NOT NULL,
          status TEXT NOT NULL,
          batch_id TEXT,
          task_id TEXT,
          resolved_in_version INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id, design_id) REFERENCES design_drafts(project_id, id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_design_versions_lookup ON design_versions(project_id, design_id, version DESC);
        CREATE INDEX IF NOT EXISTS idx_design_annotations_lookup ON design_annotations(project_id, design_id, target_version, pin_number);
      `)
    },
  },
  {
    version: 6,
    name: 'code-anchors-and-constraint-exclusions',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS code_anchors (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          path TEXT NOT NULL,
          symbol TEXT,
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL,
          snippet_hash TEXT NOT NULL,
          file_hash TEXT NOT NULL,
          git_rev TEXT,
          validity TEXT NOT NULL,
          candidate_note TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS task_constraint_exclusions (
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, task_id, asset_id),
          FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_code_anchors_task ON code_anchors(project_id, task_id, validity);
        CREATE INDEX IF NOT EXISTS idx_code_anchors_path ON code_anchors(project_id, path);
      `)
    },
  },
  {
    version: 7,
    name: 'timeline-phases-order-and-checkpoints',
    up(db) {
      db.exec(`
        ALTER TABLE tasks ADD COLUMN phase TEXT NOT NULL DEFAULT '';
        ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN git_checkpoint TEXT;
      `)
    },
  },
  {
    version: 8,
    name: 'global-flow-defaults',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS global_ai_bindings (
          target_id TEXT PRIMARY KEY,
          provider TEXT,
          model TEXT,
          context_window INTEGER,
          context_window_max INTEGER NOT NULL DEFAULT 0,
          threshold_ratio REAL NOT NULL DEFAULT 0.8,
          reasoning_effort TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS global_flow_template (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          roles_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        INSERT OR IGNORE INTO global_ai_bindings (
          target_id, provider, model, context_window, context_window_max, threshold_ratio, reasoning_effort, updated_at
        )
        SELECT
          b.target_id, b.provider, b.model, b.context_window, b.context_window_max,
          b.threshold_ratio, b.reasoning_effort, b.updated_at
        FROM ai_bindings b
        WHERE b.provider IS NOT NULL OR b.model IS NOT NULL
        ORDER BY b.updated_at DESC;
      `)
    },
  },
  {
    version: 9,
    name: 'timeline-classified-assets-phases-and-events',
    up(db) {
      db.exec(`
        ALTER TABLE asset_versions ADD COLUMN title TEXT NOT NULL DEFAULT '';
        ALTER TABLE asset_versions ADD COLUMN category TEXT NOT NULL DEFAULT 'general';
        ALTER TABLE asset_versions ADD COLUMN placement TEXT NOT NULL DEFAULT 'targeted';
        ALTER TABLE asset_versions ADD COLUMN body_json TEXT NOT NULL DEFAULT '[]';

        UPDATE asset_versions
        SET type = CASE
          WHEN type IN ('rule', 'design-language', 'architecture', 'spec', 'decision', 'reference', 'design') THEN type
          WHEN type LIKE 'design%' THEN 'design'
          ELSE 'reference'
        END;

        UPDATE asset_versions
        SET placement = CASE
          WHEN type = 'design' THEN 'design'
          WHEN type IN ('architecture', 'spec', 'reference') THEN 'library'
          WHEN type IN ('rule', 'design-language', 'decision') THEN CASE WHEN scope = 'project' THEN 'global' ELSE 'targeted' END
          ELSE 'library'
        END;

        UPDATE asset_versions
        SET category = CASE WHEN type = 'design' THEN 'ui-design' ELSE 'general' END;

        UPDATE asset_versions
        SET title = CASE WHEN title = '' THEN substr(summary, 1, 80) ELSE title END;

        CREATE TABLE IF NOT EXISTS timeline_phases (
          project_id TEXT NOT NULL,
          phase_key TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          prerequisite TEXT NOT NULL DEFAULT '',
          exit_criteria TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, phase_key),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS timeline_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          phase TEXT NOT NULL DEFAULT '',
          task_id TEXT,
          asset_id TEXT,
          role_id TEXT,
          git_rev TEXT,
          status TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_timeline_phases_project_order ON timeline_phases(project_id, sort_order, phase_key);
        CREATE INDEX IF NOT EXISTS idx_timeline_events_project_time ON timeline_events(project_id, occurred_at, created_at, id);
      `)
    },
  },
  {
    version: 10,
    name: 'timeline-task-review-evidence',
    up(db) {
      db.exec(`
        ALTER TABLE timeline_events ADD COLUMN review_key TEXT;
        ALTER TABLE timeline_events ADD COLUMN reviewed_revision INTEGER;
        ALTER TABLE timeline_events ADD COLUMN review_run_id TEXT;
        ALTER TABLE timeline_events ADD COLUMN review_refs_json TEXT;
        CREATE INDEX idx_timeline_task_evidence ON timeline_events(project_id, task_id, kind, occurred_at, created_at, id);
      `)
    },
  },
  {
    version: 11,
    name: 'timeline-explicit-constraint-version-pins',
    up(db) {
      db.exec(`
        ALTER TABLE asset_versions ADD COLUMN allow_version_pin INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE task_constraint_exclusions ADD COLUMN pinned_version INTEGER;
        UPDATE task_constraint_exclusions AS e
        SET pinned_version = (
          SELECT MAX(b.asset_version) FROM task_assets b
          JOIN asset_versions a ON a.project_id = b.project_id AND a.id = b.asset_id AND a.version = b.asset_version
          WHERE b.project_id = e.project_id AND b.task_id = e.task_id AND b.asset_id = e.asset_id
            AND a.placement IN ('global', 'targeted') AND a.state IN ('confirmed', 'superseded')
        ) WHERE trim(reason) <> '';
      `)
    },
  },
  {
    version: 12,
    name: 'timeline-rule-conflicts',
    up(db) {
      db.exec("ALTER TABLE asset_versions ADD COLUMN conflicts_json TEXT NOT NULL DEFAULT '[]'")
    },
  },
  {
    version: 13,
    name: 'global-unified-flow-bindings',
    up(db) {
      db.exec(`
        ALTER TABLE global_ai_bindings ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

        INSERT OR IGNORE INTO global_ai_bindings (
          target_id, provider, model, context_window, context_window_max,
          threshold_ratio, reasoning_effort, revision, updated_at
        )
        SELECT
          b.target_id, b.provider, b.model, b.context_window, b.context_window_max,
          b.threshold_ratio, b.reasoning_effort,
          CASE WHEN b.revision > 0 THEN b.revision ELSE 1 END,
          b.updated_at
        FROM ai_bindings b
        WHERE b.provider IS NOT NULL OR b.model IS NOT NULL
        ORDER BY b.updated_at DESC, b.revision DESC;

        UPDATE global_ai_bindings
        SET revision = MAX(revision, COALESCE((
          SELECT MAX(b.revision) FROM ai_bindings b WHERE b.target_id = global_ai_bindings.target_id
        ), 1));
      `)
    },
  },
  {
    version: 14,
    name: 'task-ephemeral-flag',
    up(db) {
      db.exec('ALTER TABLE tasks ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0;')
    },
  },
  {
    version: 15,
    name: 'role-sessions-and-feature-index',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS role_sessions (
          project_id TEXT NOT NULL,
          role_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          last_rule_seq INTEGER NOT NULL DEFAULT 0,
          last_feature_seq INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, role_id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS feature_implementations (
          project_id TEXT NOT NULL,
          feature_id TEXT NOT NULL,
          domain TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          entry_points_json TEXT NOT NULL,
          call_chain TEXT NOT NULL,
          rule_refs_json TEXT NOT NULL,
          test_files_json TEXT NOT NULL,
          last_commit TEXT,
          seq INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, feature_id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_feature_impl_order
          ON feature_implementations(project_id, seq ASC);
      `)
    },
  },
  {
    version: 16,
    name: 'session-roles-handoffs-and-project-handoffs',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_active_roles (
          session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          role_id TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_session_active_roles_project
          ON session_active_roles(project_id);

        CREATE TABLE IF NOT EXISTS role_handoffs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          from_role_id TEXT NOT NULL,
          to_role_id TEXT NOT NULL,
          from_role_name TEXT NOT NULL,
          to_role_name TEXT NOT NULL,
          from_model TEXT,
          to_model TEXT,
          from_effort TEXT,
          to_effort TEXT,
          compacted INTEGER NOT NULL DEFAULT 0,
          summary_seq INTEGER,
          before_tokens INTEGER,
          after_tokens INTEGER,
          summary_preview TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_role_handoffs_session
          ON role_handoffs(session_id, created_at ASC);

        CREATE TABLE IF NOT EXISTS project_handoffs (
          project_id TEXT PRIMARY KEY,
          digest_markdown TEXT NOT NULL,
          token_estimate INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );
      `)
      // Smoothly carry forward legacy `developer` AI bindings to `coder` without overwriting existing `coder` rows.
      const hasAiBindings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_bindings'").get()
      if (hasAiBindings !== undefined) {
        db.exec(`
          INSERT OR IGNORE INTO ai_bindings (
            project_id, target_id, provider, model, context_window, context_window_max,
            threshold_ratio, reasoning_effort, revision, updated_at
          )
          SELECT
            project_id, 'coder', provider, model, context_window, context_window_max,
            threshold_ratio, reasoning_effort, revision, updated_at
          FROM ai_bindings
          WHERE target_id = 'developer';
        `)
      }
      const hasGlobalBindings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'global_ai_bindings'").get()
      if (hasGlobalBindings !== undefined) {
        db.exec(`
          INSERT OR IGNORE INTO global_ai_bindings (
            target_id, provider, model, context_window, context_window_max,
            threshold_ratio, reasoning_effort, revision, updated_at
          )
          SELECT
            'coder', provider, model, context_window, context_window_max,
            threshold_ratio, reasoning_effort, revision, updated_at
          FROM global_ai_bindings
          WHERE target_id = 'developer';
        `)
      }
    },
  },
]

/** Result of inspecting a candidate historical directory before migration. */
export interface LegacyDirectoryInspection {
  readonly path: string
  readonly ownership: 'counter' | 'unknown'
  readonly compatible: boolean
  readonly entryCount: number
  readonly sizeBytes: number
  readonly reason: string
}

/**
 * Inspect a historical directory and classify whether it explicitly belongs to Counter.
 * Unknown directories are never modified or migrated (develop.md Section 3.4).
 * @param dirPath - Candidate directory path.
 * @returns Read-only inspection summary.
 */
export function inspectLegacyDirectory(dirPath: string): LegacyDirectoryInspection {
  if (!existsSync(dirPath)) {
    return { path: dirPath, ownership: 'unknown', compatible: false, entryCount: 0, sizeBytes: 0, reason: 'Directory does not exist' }
  }
  const entries = readdirSync(dirPath)
  let sizeBytes = 0
  for (const name of entries) {
    try {
      sizeBytes += statSync(join(dirPath, name)).size
    } catch {
      // Unreadable entry is ignored in read-only size estimation.
    }
  }
  const hasCounterDb = existsSync(join(dirPath, 'counter.db'))
  const hasCounterMarker = existsSync(join(dirPath, '.counter-app'))
  if (!hasCounterDb && !hasCounterMarker) {
    return {
      path: dirPath,
      ownership: 'unknown',
      compatible: false,
      entryCount: entries.length,
      sizeBytes,
      reason: 'No explicit Counter marker (.counter-app or counter.db); skipped without modification',
    }
  }
  return {
    path: dirPath,
    ownership: 'counter',
    compatible: true,
    entryCount: entries.length,
    sizeBytes,
    reason: hasCounterDb ? 'Contains counter.db' : 'Contains .counter-app ownership marker',
  }
}

/** Outcome of running backup-protected schema migrations. */
export interface MigrationRunResult {
  readonly ok: boolean
  readonly fromVersion: number
  readonly toVersion: number
  readonly backupPath: string | null
  readonly rolledBack: boolean
  readonly newerSchemaWarning?: string
  readonly error?: string
}

/** Ensure migration registry versions are unique and strictly increasing. */
export function validateMigrationSequence(migrations: readonly SchemaMigration[]): void {
  const seen = new Map<number, string>()
  let prev = 0
  for (const step of migrations) {
    if (!Number.isInteger(step.version) || step.version <= 0) {
      throw new Error(`Invalid migration version ${String(step.version)} for "${step.name}"`)
    }
    const existing = seen.get(step.version)
    if (existing !== undefined) {
      throw new Error(`Duplicate migration version v${String(step.version)}: "${existing}" collides with "${step.name}"`)
    }
    if (step.version <= prev) {
      throw new Error(`Migrations must be strictly increasing; v${String(step.version)} ("${step.name}") follows v${String(prev)}`)
    }
    seen.set(step.version, step.name)
    prev = step.version
  }
}

/** Compare against a fresh schema so future additions cannot silently bypass the compatibility check. */
function validateForwardSchema(db: DatabaseSync): void {
  const reference = new DatabaseSync(':memory:')
  try {
    for (const step of BUILTIN_MIGRATIONS) step.up(reference)
    const columns = (database: DatabaseSync, table: string) =>
      database.prepare('SELECT name, "notnull" AS required, dflt_value FROM pragma_table_info(?)').all(table)
    for (const row of reference.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const table = String(row['name'])
      const expected = new Set(columns(reference, table).map(c => c['name']))
      const actual = columns(db, table)
      if (!actual.length) throw new Error('Database is missing required tables: ' + table)
      for (const column of actual) {
        if (!expected.delete(column['name']) && column['required'] && column['dflt_value'] === null) {
          throw new Error('Database requires an unsupported column: ' + table + '.' + String(column['name']))
        }
      }
      if (expected.size) throw new Error('Database is missing required columns in ' + table + ': ' + [...expected].join(', '))
    }
  } finally {
    reference.close()
  }
}

/**
 * Read current schema version from an open SQLite database.
 * @param db - Open `DatabaseSync` instance.
 * @returns Current numeric schema version (0 for a fresh database).
 */
export function getSchemaVersion(db: DatabaseSync): number {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get()
  if (table === undefined) return 0
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_meta').get() as { version: number } | undefined
  return row?.version ?? 0
}

/**
 * Apply pending migrations with automatic pre-migration backup and rollback on failure.
 * @param dbPath - Path to `counter.db` (or `:memory:` for in-memory tests).
 * @param migrations - Ordered monotonic migration list.
 * @returns Structured migration result including backup/rollback diagnostics.
 */
export function migrateDatabaseWithBackup(
  dbPath: string,
  migrations: readonly SchemaMigration[] = BUILTIN_MIGRATIONS,
): MigrationRunResult {
  const isFile = dbPath !== ':memory:'
  let backupPath: string | null = null
  const existed = isFile && existsSync(dbPath)
  let rolledBack = false
  let fromVersion = 0
  let currentVersion = 0
  let db: DatabaseSync | undefined
  try {
    validateMigrationSequence(migrations)
    if (isFile) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys = ON;')
    if (isFile) db.exec('PRAGMA journal_mode = WAL;')
    fromVersion = getSchemaVersion(db)
    currentVersion = fromVersion

    // Detect migration name collisions against already-applied versions (e.g. two branches both picking v17).
    if (fromVersion > 0) {
      const applied = db.prepare('SELECT version, name FROM schema_meta').all() as { version: number; name: string }[]
      const appliedByVersion = new Map(applied.map(row => [row.version, row.name]))
      for (const step of migrations) {
        const recordedName = appliedByVersion.get(step.version)
        if (recordedName !== undefined && recordedName !== step.name) {
          throw new Error(
            `Migration version collision at v${String(step.version)}: DB recorded "${recordedName}", code expects "${step.name}". Bump the new migration version instead of reusing v${String(step.version)}.`,
          )
        }
      }
    }

    const maxDeclaredVersion = migrations.reduce((max, step) => Math.max(max, step.version), 0)
    if (fromVersion > maxDeclaredVersion) {
      validateForwardSchema(db)
      db.close()
      return {
        ok: true,
        fromVersion,
        toVersion: fromVersion,
        backupPath: null,
        rolledBack: false,
        newerSchemaWarning: `counter.db is at newer schema v${String(fromVersion)} (code expects v${String(maxDeclaredVersion)}); core tables are compatible, continuing without modifying schema_meta.`,
      }
    }

    const pending = migrations
      .filter(step => step.version > fromVersion)
      .sort((a, b) => a.version - b.version)

    if (pending.length > 0) {
      if (existed) {
        // VACUUM INTO includes committed WAL pages and leaves live readers untouched.
        const path = `${dbPath}.bak-${String(Date.now())}-${randomUUID()}`
        db.prepare('VACUUM INTO ?').run(path)
        backupPath = path
      }
      db.exec('BEGIN IMMEDIATE;')
      try {
        if (getSchemaVersion(db) !== fromVersion) throw new Error('Schema changed during migration. Reopen the project.')
        for (const step of pending) {
          if (step.version <= currentVersion) throw new Error('Migration versions must increase')
          step.up(db)
          db.prepare('INSERT INTO schema_meta (version, name, applied_at) VALUES (?, ?, ?)').run(
            step.version,
            step.name,
            new Date().toISOString(),
          )
          if (db.prepare('PRAGMA foreign_key_check;').get() !== undefined) {
            throw new Error(`Foreign key validation failed after migration v${String(step.version)}`)
          }
          currentVersion = step.version
        }
        db.exec('COMMIT;')
      } catch (stepError) {
        db.exec('ROLLBACK;')
        rolledBack = true
        throw stepError
      }
    }
    db.close()
    return { ok: true, fromVersion, toVersion: currentVersion, backupPath, rolledBack: false }
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Close errors during rollback are secondary to the migration failure.
    }
    return {
      ok: false,
      fromVersion,
      toVersion: fromVersion,
      backupPath,
      rolledBack,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
