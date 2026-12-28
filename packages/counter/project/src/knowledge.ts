/**
 * Portable Timeline data. The file format has its own version and a fixed column allowlist.
 * @module @counter/project/knowledge
 */

import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { assertTimelineAssetCategory, assertTimelineAssetKind, assertTimelineAssetPlacement, parseStoredTimelineBody } from './timeline-content.ts'
import { TimelineValidationError, type ProjectRecord } from './types.ts'

const columns = {
  timeline_phases: 'phase_key title summary prerequisite exit_criteria sort_order created_at updated_at',
  asset_versions: 'id type version scope state summary title category placement body_json created_at allow_version_pin conflicts_json',
  tasks: 'id parent_id depends_on_json title goal acceptance_json write_scope_json status needs_review revision created_at updated_at '
    + 'phase sort_order git_checkpoint',
  task_assets: 'task_id asset_id asset_version relation',
  task_constraint_exclusions: 'task_id asset_id reason created_at pinned_version',
  timeline_events: 'kind title summary occurred_at phase task_id asset_id role_id git_rev status created_at '
    + 'review_key reviewed_revision review_refs_json',
  code_anchors: 'task_id path symbol start_line end_line snippet_hash file_hash git_rev created_at updated_at',
}
type Table = keyof typeof columns
type Row = Record<string, string | number | null>
const tables = Object.keys(columns) as Table[]
const integers = new Set(['sort_order', 'version', 'asset_version', 'pinned_version', 'revision', 'reviewed_revision',
  'needs_review', 'allow_version_pin', 'start_line', 'end_line'])
const nullable = new Set(['tasks.parent_id', 'tasks.git_checkpoint', 'code_anchors.symbol', 'code_anchors.git_rev',
  ...'task_id asset_id role_id git_rev status review_key reviewed_revision review_refs_json'.split(' ').map(key => 'timeline_events.' + key)])
const format = 'counter-knowledge-v1'

function check(condition: unknown, message = 'Invalid Counter knowledge file.'): asserts condition {
  if (!condition) throw new TimelineValidationError(message)
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(typeof value === 'object' && value !== null && !Array.isArray(value))
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function checkText(value: string, root: string): void {
  const unsafe = /(?:file:\/\/|(?:^|[\s"'=(])(?:[a-z]:[\\/]|~\/|\/(?:Users|home|private|tmp|var|Volumes|opt|root|mnt)\/)|session:)/iu
  const key = /(?:-----BEGIN [\w ]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|\bbearer\s+\S+)/iu
  const assignment = /(?:password|passwd|authorization|api[_-]?key|access[_-]?token|secret|token)["']?\s*[:=]\s*\S|:\/\/[^/\s]+@/iu
  check(!value.includes('\0') && !value.includes(root) && !unsafe.test(value) && !key.test(value) && !assignment.test(value),
    'Knowledge contains a possible credential, session reference or local path. Review the Timeline before transfer.')
}

function strings(value: unknown): string[] {
  check(typeof value === 'string')
  const parsed: unknown = JSON.parse(value)
  check(Array.isArray(parsed) && parsed.every(item => typeof item === 'string'))
  return parsed
}

function checkPath(path: string): void {
  check(!/^(?:[\\/]|[a-z]:|~)/iu.test(path) && !path.split(/[\\/]/u).includes('..'), 'Expected a workspace-relative path.')
}

function validateRow(table: Table, value: unknown, root: string): asserts value is Row {
  object(value)
  const fields = columns[table].split(' ')
  check(Object.keys(value).length === fields.length)
  for (const field of fields) {
    const item = value[field]
    if (item === null && nullable.has(table + '.' + field)) continue
    if (integers.has(field)) {
      check(typeof item === 'number' && Number.isSafeInteger(item))
      if (field === 'needs_review' || field === 'allow_version_pin') check(item === 0 || item === 1)
      else if (field !== 'sort_order') check(item > 0)
      continue
    }
    check(typeof item === 'string')
    checkText(item, root)
    if (field.endsWith('_json')) {
      JSON.parse(item, (_key: string, entry: unknown) => {
        if (typeof entry === 'string') checkText(entry, root)
        return entry
      })
      if (field !== 'body_json') strings(item)
    }
    if (field === 'id' || field === 'phase_key') check(item.trim())
  }
  if (table === 'asset_versions') {
    assertTimelineAssetKind(String(value.type))
    assertTimelineAssetCategory(String(value.category))
    assertTimelineAssetPlacement(String(value.placement))
    parseStoredTimelineBody(String(value.body_json))
    check(['confirmed', 'superseded', 'draft', 'archived'].includes(String(value.state)))
    check(strings(value.conflicts_json).every(id => id.trim() && id !== value.id))
  } else if (table === 'tasks') {
    check(['planned', 'ready', 'running', 'pending_review', 'done', 'blocked', 'cancelled'].includes(String(value.status)))
    strings(value.write_scope_json).forEach(checkPath)
  } else if (table === 'timeline_events') {
    check(value.kind === 'history' || value.kind === 'acceptance')
    if (value.review_key !== null) check(value.kind === 'acceptance' && value.reviewed_revision && value.review_refs_json)
  } else if (table === 'code_anchors') {
    checkPath(String(value.path))
    check(Number(value.start_line) <= Number(value.end_line))
  }
}

function validateGraph(data: Record<Table, Row[]>): void {
  const tasks = new Map(data.tasks.map(row => [row.id, row]))
  const visited = new Set<Row>()
  const visiting = new Set<Row>()
  function visit(row: Row | undefined): void {
    check(row, 'Unknown task reference.')
    if (visited.has(row)) return
    check(!visiting.has(row), 'Cyclic task references.')
    visiting.add(row)
    if (row.parent_id !== null) visit(tasks.get(row.parent_id))
    for (const id of strings(row.depends_on_json)) visit(tasks.get(id))
    visiting.delete(row)
    visited.add(row)
  }
  for (const row of data.tasks) visit(row)
  for (const pin of data.task_constraint_exclusions) {
    check(tasks.has(pin.task_id) && String(pin.reason).trim())
    check(data.asset_versions.some(row => row.id === pin.asset_id && row.version === pin.pinned_version
      && row.placement !== 'library' && (row.state === 'confirmed' || row.state === 'superseded')), 'Invalid pinned rule.')
  }
  for (const event of data.timeline_events) {
    check(event.task_id === null || tasks.has(event.task_id))
    check(event.asset_id === null || data.asset_versions.some(row => row.id === event.asset_id))
  }
}

/**
 * Serialize only portable project fields and checksums from one consistent database snapshot.
 * @param db - Project connection inside a transaction.
 * @param project - Source project.
 * @returns UTF-8 JSON text without local runtime tables.
 */
export function encodeKnowledge(db: DatabaseSync, project: ProjectRecord): string {
  const description = project.description === project.root ? '' : project.description
  checkText(description, project.root)
  const data = {} as Record<Table, Row[]>
  for (const table of tables) {
    const fields = columns[table].split(' ').join(', ')
    const filter = table === 'task_constraint_exclusions' ? ' AND pinned_version IS NOT NULL' : ''
    const rows = db.prepare(`SELECT ${fields} FROM ${table} WHERE project_id = ?${filter} ORDER BY rowid`).all(project.id)
    data[table] = rows.map((row) => {
      validateRow(table, row, project.root)
      return row
    })
  }
  validateGraph(data)
  const payload = { description, data }
  return JSON.stringify({ format, sha256: sha(JSON.stringify(payload)), payload }, null, 2) + '\n'
}

/**
 * Restore into a fresh project, keeping local identity, Flow bindings and credentials separate.
 * @param db - Project connection inside the caller's rollback boundary.
 * @param project - Empty destination.
 * @param text - Knowledge file contents.
 */
export function decodeKnowledge(db: DatabaseSync, project: ProjectRecord, text: string): void {
  const file: unknown = JSON.parse(text)
  object(file)
  check(file.format === format && file.sha256 === sha(JSON.stringify(file.payload)), 'Unsupported or damaged knowledge file.')
  object(file.payload)
  const { description, data } = file.payload
  check(typeof description === 'string')
  checkText(description, project.root)
  object(data)
  check(Object.keys(data).length === tables.length)
  check(project.revision === 1 && (project.description === project.root || !project.description), 'Restore requires a new project.')
  const validated = {} as Record<Table, Row[]>
  for (const table of tables) {
    check(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id = ? LIMIT 1`).get(project.id), 'Restore requires an empty Timeline.')
    const rows = data[table]
    check(Array.isArray(rows))
    validated[table] = rows.map((row: unknown) => {
      validateRow(table, row, project.root)
      return row
    })
  }
  validateGraph(validated)
  for (const table of tables) {
    const fields = columns[table].split(' ')
    const extra = table === 'asset_versions' ? ['content_ref', 'hash', 'source']
      : table === 'code_anchors' ? ['id', 'validity'] : table === 'timeline_events' ? ['id'] : []
    const names = ['project_id', ...fields, ...extra]
    const insert = db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    for (const row of validated[table]) {
      if (table === 'tasks' && row.status === 'running') {
        row.status = 'pending_review'
        row.needs_review = 1
      }
      const values: SQLInputValue[] = [project.id, ...fields.map(field => row[field] ?? null)]
      if (table === 'asset_versions') values.push(`asset://${String(row.id)}@${String(row.version)}`, sha(JSON.stringify(row)), 'knowledge')
      if (table === 'code_anchors') values.push(randomUUID(), 'pending_relocation')
      if (table === 'timeline_events') values.push(randomUUID())
      insert.run(...values)
    }
  }
  db.prepare('UPDATE projects SET description = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
    .run(description || project.root, new Date().toISOString(), project.id)
}
