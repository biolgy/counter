import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { BUILTIN_MIGRATIONS, migrateDatabaseWithBackup } from '../src/migration.ts'

const dirs: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'counter-migrate-'))
  dirs.push(root)
  return join(root, 'counter.db')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('preserves committed data across migration failure, backup and successful retry', () => {
  const path = fixture()
  const old = BUILTIN_MIGRATIONS.slice(0, -1)
  expect(migrateDatabaseWithBackup(path, old).ok).toBe(true)
  const live = new DatabaseSync(path)
  try {
    live.exec("INSERT INTO projects(id,root,description,created_at,updated_at) VALUES('p','/test','keep','a','b')")
    const failed = migrateDatabaseWithBackup(path, [...old, {
      version: old.length + 1, name: 'fault', up(db) {
        db.exec('DELETE FROM projects')
        throw new Error('interrupted')
      },
    }])
    expect(failed).toMatchObject({ ok: false, rolledBack: true, error: 'interrupted' })
    const backup = new DatabaseSync(failed.backupPath!, { readOnly: true })
    try {
      expect(backup.prepare('SELECT description FROM projects').get()).toEqual({ description: 'keep' })
    } finally { backup.close() }
    expect(migrateDatabaseWithBackup(path).ok).toBe(true)
    expect(live.prepare('SELECT description FROM projects').get()).toEqual({ description: 'keep' })
    expect(live.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
  } finally { live.close() }
})

it('preserves additive v18 data and rejects incompatible future schemas before opening the store', () => {
  const path = fixture()
  expect(migrateDatabaseWithBackup(path).ok).toBe(true)
  const db = new DatabaseSync(path)
  try {
    db.exec(`INSERT INTO schema_meta VALUES(17,'model-usage-daily','a'),(18,'multi-folder-workspaces','b');
      ALTER TABLE projects ADD COLUMN workspace_id TEXT;
      CREATE TABLE model_usage_daily(calls INTEGER);
      INSERT INTO model_usage_daily VALUES(42)`)
    expect(migrateDatabaseWithBackup(path)).toMatchObject({ ok: true, toVersion: 18 })
    db.exec('ALTER TABLE projects RENAME COLUMN root TO legacy_root')
    expect(migrateDatabaseWithBackup(path)).toMatchObject({ ok: false, error: expect.stringContaining('root') })
    expect(db.prepare('SELECT calls FROM model_usage_daily').get()).toEqual({ calls: 42 })
  } finally { db.close() }
})
