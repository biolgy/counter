/**
 * Counter relational project store backed by Node 24's built-in `node:sqlite`.
 * Enforces project isolation, `requestId` idempotency, `expectedRevision` optimistic concurrency,
 * acyclic task parent/dependency graphs, and atomic change-log publication.
 * @module @counter/project/store
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { decodeKnowledge, encodeKnowledge } from './knowledge.ts'
import { BUILTIN_MIGRATIONS, migrateDatabaseWithBackup } from './migration.ts'
import { normalizeFlowRoleCapabilities } from './flow-capabilities.ts'
import {
  assertTimelineAssetCategory,
  assertTimelineAssetKind,
  assertTimelineAssetPlacement,
  defaultTimelineAssetCategory,
  normalizeTimelineContentBlocks,
  parseStoredTimelineBody,
  resolveTimelineAssetPlacement,
  timelineArrowTaskIds,
  timelineBlocksToText,
} from './timeline-content.ts'
import {
  CycleDetectedError,
  FlowPolicyViolationError,
  RevisionConflictError,
  type AIBindingRecord,
  type AnchorValidity,
  type ApplyConstraintChangeResult,
  type AssetState,
  type AssetVersionRecord,
  type ChangeRecord,
  type CodeAnchorRecord,
  type ConstraintImpactDisposition,
  type ConstraintImpactItem,
  type ContextPackRecord,
  type ContextWindowSetting,
  type FeatureEntryPoint,
  type FeatureImplementationRecord,
  type FeatureIndexEntry,
  type DesignAnnotationRecord,
  type DesignAnnotationStatus,
  type DesignBuildStatus,
  type DesignConfirmResult,
  type DesignDetailSnapshot,
  type DesignDraftListItem,
  type DesignDraftRecord,
  type DesignMode,
  type DesignVersionRecord,
  type DesignVersionSummary,
  type FlowRoleKind,
  type FlowRoleRecord,
  type FlowStateSnapshot,
  type FlowVersionRecord,
  type ProjectHandoffRecord,
  type RecordRoleHandoffInput,
  type RoleHandoffRecord,
  type RoleSessionRecord,
  type SessionActiveRoleRecord,
  type UpsertFeatureImplementationInput,
  type ProjectRecord,
  type RunAttemptRecord,
  type RunStatus,
  type TaskAssetBinding,
  type TaskRecord,
  type TaskReviewEvidence,
  type TaskStatus,
  type TimelineAssetCategory,
  type TimelineAssetKind,
  type TimelineAssetNode,
  type TimelineAssetPlacement,
  type TimelineContentBlock,
  type TimelineEventRecord,
  type TimelineImplementationEvent,
  type TimelineModuleNode,
  type TimelinePhaseGroup,
  type TimelinePhaseRecord,
  type TimelineSnapshot,
  type TimelineTaskNode,
  TimelineValidationError,
} from './types.ts'

/** Input to record a verified code anchor linking a task to concrete workspace lines/symbol (§6.4). */
export interface UpsertCodeAnchorInput extends CommandMeta {
  readonly id?: string
  readonly projectId: string
  readonly taskId: string
  readonly path: string
  readonly symbol?: string | null
  readonly startLine: number
  readonly endLine: number
  readonly snippetHash: string
  readonly fileHash: string
  readonly gitRev?: string | null
  readonly validity?: AnchorValidity
  readonly candidateNote?: string | null
}

/** Input to update an anchor's relocated target or mark `pending_relocation` (R14). */
export interface UpdateCodeAnchorValidityInput extends CommandMeta {
  readonly projectId: string
  readonly anchorId: string
  readonly validity: AnchorValidity
  readonly path?: string
  readonly symbol?: string | null
  readonly startLine?: number
  readonly endLine?: number
  readonly snippetHash?: string
  readonly fileHash?: string
  readonly gitRev?: string | null
  readonly candidateNote?: string | null
}

/** Input to publish or revise a classified Timeline asset with §6.2 impact propagation. */
export interface ApplyConstraintChangeInput extends CommandMeta {
  /** Permit explicit, reasoned version pins for this rule. Defaults to disabled on creation. */
  readonly allowVersionPin?: boolean
  /** Incompatible rule IDs. Omit to inherit the prior declaration, or pass [] to clear. */
  readonly conflictsWith?: readonly string[]
  /** When true, also evaluate already-done tasks on brand-new v1 rules/decisions. */
  readonly retroactive?: boolean
  readonly projectId: string
  readonly assetId: string
  readonly type: TimelineAssetKind
  readonly scope: string
  readonly summary: string
  readonly title?: string
  readonly category?: TimelineAssetCategory
  readonly placement?: TimelineAssetPlacement
  readonly body?: readonly TimelineContentBlock[]
  readonly contentRef?: string
  readonly contentHash?: string
  readonly bindTaskIds?: readonly string[]
  readonly expectedVersion?: number
}

/** Input to explicitly exclude a task/module from a specific constraint asset (§6.2). */
export interface ExcludeTaskFromConstraintInput extends CommandMeta {
  /** Currently confirmed version authorized for this task. */
  readonly expectedVersion: number
  readonly projectId: string
  readonly taskId: string
  readonly assetId: string
  readonly reason: string
}

/** Input to publish a new UI Design prototype version (creates or iterates a draft). */
export interface PublishDesignVersionInput extends CommandMeta {
  readonly expectedVersion?: number
  readonly projectId: string
  readonly designId?: string
  readonly title: string
  readonly mode: DesignMode
  readonly ownerRoleId: string
  readonly ownerSessionId?: string | null
  readonly summary: string
  readonly code: string
  readonly demoDataJson: string
  readonly states: readonly string[]
  readonly constraints: readonly string[]
  readonly dependencies: readonly string[]
  readonly buildStatus: DesignBuildStatus
  readonly buildError?: string | null
  readonly compiledJs?: string | null
  readonly compiledCss?: string | null
  readonly parentVersion?: number | null
}

/** Input to create a pinned element annotation on a specific design version. */
export interface AddDesignAnnotationInput extends CommandMeta {
  readonly projectId: string
  readonly designId: string
  readonly targetVersion: number
  readonly stableId: string
  readonly elementLabel: string
  readonly domPath: string
  readonly relX: number
  readonly relY: number
  readonly relW: number
  readonly relH: number
  readonly cropDataUrl?: string | null
  readonly comment: string
}

/** Input to submit one or more draft annotations together as a batch revision. */
export interface SubmitDesignAnnotationBatchInput extends CommandMeta {
  readonly projectId: string
  readonly designId: string
  readonly targetVersion: number
  readonly annotationIds?: readonly string[]
  readonly taskId?: string | null
}

/** Input to confirm a UI Design version into an immutable `asset_versions` record. */
export interface ConfirmDesignVersionInput extends CommandMeta {
  readonly projectId: string
  readonly designId: string
  readonly version: number
  readonly summary?: string
  readonly bindTaskIds?: readonly string[]
}

/** Write envelope shared by all state-mutating Counter commands. */
export interface CommandMeta {
  readonly requestId: string
  readonly actor: string
  readonly sourceRef: string
}

/** Input to create a new Counter project. */
export interface CreateProjectInput extends CommandMeta {
  readonly id?: string
  readonly root: string
  readonly description: string
}

/** Input to record a new version of a classified project asset. */
export interface CreateAssetVersionInput extends CommandMeta {
  readonly projectId: string
  readonly assetId: string
  readonly type: TimelineAssetKind
  readonly contentRef: string
  readonly contentHash: string
  readonly scope: string
  readonly state: AssetState
  readonly summary: string
  readonly title?: string
  readonly category?: TimelineAssetCategory
  readonly placement?: TimelineAssetPlacement
  readonly body?: readonly TimelineContentBlock[]
}

/** Input to create or update Timeline phase metadata. */
export interface UpsertTimelinePhaseInput extends CommandMeta {
  readonly projectId: string
  readonly phaseKey: string
  readonly title?: string
  readonly summary?: string
  readonly prerequisite?: string
  readonly exitCriteria?: string
  readonly sortOrder?: number
}

/** Input to append an explicit history or acceptance event to the chronological Timeline. */
export interface RecordTimelineEventInput extends CommandMeta {
  /** Only a fresh task lookup key authorizes acceptance and clearing the review flag. */
  readonly reviewKey?: string
  readonly projectId: string
  readonly id?: string
  readonly kind: 'history' | 'acceptance'
  readonly title: string
  readonly summary: string
  readonly occurredAt?: string
  readonly phase?: string
  readonly taskId?: string
  readonly assetId?: string
  readonly roleId?: string
  readonly gitRev?: string
  readonly status?: string
}

/** Input to clear all Timeline content for one project while preserving Flow, AI bindings, and audit log. */
export interface ClearProjectTimelineDataInput extends CommandMeta {
  readonly projectId: string
  readonly reason: string
}

/** Input to create a task bound to zero or more explicit asset versions. */
export interface CreateTaskInput extends CommandMeta {
  readonly id?: string
  readonly projectId: string
  readonly parentId?: string | null
  readonly dependsOn?: readonly string[]
  readonly title: string
  readonly goal: string
  readonly acceptance: readonly string[]
  readonly writeScope?: readonly string[]
  readonly phase?: string
  readonly sortOrder?: number
  readonly ephemeral?: boolean
  readonly assetBindings?: readonly { readonly assetId: string; readonly version: number; readonly relation: string }[]
}

/** Input to attach additional explicit asset-version bindings to an existing task. */
export interface BindTaskAssetsInput extends CommandMeta {
  readonly projectId: string
  readonly taskId: string
  readonly assetBindings: readonly { readonly assetId: string; readonly version: number; readonly relation: string }[]
}

/** Input for startup reconciliation of executions orphaned by a prior Host process. */
export interface ReconcileInterruptedExecutionsInput {
  readonly actor: string
  readonly sourceRef: string
  readonly requestIdPrefix?: string
}

/** Summary of runs marked interrupted and tasks returned to blocked during startup reconciliation. */
export interface ReconcileInterruptedExecutionsResult {
  readonly interruptedRunIds: readonly string[]
  readonly blockedTaskIds: readonly string[]
}

/** Input to update a task's status, optional phase/order, or Git checkpoint with optimistic revision validation. */
export interface UpdateTaskStatusInput extends CommandMeta {
  readonly projectId: string
  readonly taskId: string
  readonly expectedRevision: number
  readonly status: TaskStatus
  readonly needsReview?: boolean
  readonly phase?: string
  readonly sortOrder?: number
  readonly gitCheckpoint?: string | null
  readonly writeScope?: readonly string[]
  readonly summary?: string
}

/** Input to assemble an immutable Context Pack for an assigned role. */
export interface BuildPackInput extends CommandMeta {
  readonly projectId: string
  readonly taskId: string
  readonly assigneeRoleId: string
  readonly budgetTokens: number
  /** Additional hard constraints supplied by the caller, in prompt order. */
  readonly constraints?: readonly string[]
  readonly l2Refs?: readonly string[]
}

/** Input to create one execution attempt for a task. */
export interface CreateRunInput extends CommandMeta {
  readonly projectId: string
  readonly taskId: string
  readonly roleId: string
  readonly packId: string
}

/** Input to report execution outcome for an attempt. */
export interface ReportRunInput extends CommandMeta {
  readonly projectId: string
  readonly runId: string
  readonly status: RunStatus
  readonly summary: string
  readonly result?: Record<string, unknown>
}

/** Input for user-editable AI configuration (strict whitelist enforced by R02). */
export interface ConfigureAIInput extends CommandMeta {
  readonly projectId: string
  readonly targetId: string
  readonly provider?: string | null
  readonly model?: string | null
  readonly contextWindow?: ContextWindowSetting
  readonly thresholdRatio?: number
  readonly reasoningEffort?: string | null
  readonly expectedRevision?: number
}

/** Role specification accepted by {@link ReviseFlowInput}. */
export interface FlowRoleSpec {
  readonly roleId: string
  readonly kind: FlowRoleKind
  readonly name: string
  readonly responsibility: string
  readonly tools: readonly string[]
}

/** Main-only command to revise Flow role structure or restore a historical version (R03 / R05). */
export interface ReviseFlowInput extends CommandMeta {
  readonly projectId: string
  readonly summary: string
  readonly expectedVersion?: number
  readonly roles?: readonly FlowRoleSpec[]
  readonly restoreVersion?: number
  readonly projectOnly?: boolean
}

/** Default Counter Flow role definitions (v4): task-relay roles with full native capabilities, plus read-only Atlas. */
export const DEFAULT_COUNTER_FLOW_ROLES: readonly FlowRoleSpec[] = [
  {
    roleId: 'main',
    kind: 'main',
    name: 'Main',
    responsibility: 'Default entry for planning, project decisions, stage relays, and parallel fork coordination.',
    tools: ['fs', 'shell', 'git', 'web', 'ui-design', 'project.applyChange', 'flow.revise', 'flow.delegate', 'flow.parallel', 'atlas.query'],
  },
  {
    roleId: 'coder',
    kind: 'specialist',
    name: 'Coder',
    responsibility: 'Best suited for implementation, debugging, testing, refactoring, and Git workflows; keeps full native capabilities.',
    tools: ['fs', 'shell', 'git', 'web', 'ui-design', 'atlas.query', 'flow.delegate', 'flow.parallel'],
  },
  {
    roleId: 'ui-designer',
    kind: 'specialist',
    name: 'UI Designer',
    responsibility: 'Best suited for visual direction, interactive layouts, motion prototypes, and UI refinement; keeps full native capabilities.',
    tools: ['fs', 'shell', 'git', 'web', 'ui-design', 'atlas.query', 'flow.delegate', 'flow.parallel'],
  },
  {
    roleId: 'research',
    kind: 'specialist',
    name: 'Research',
    responsibility: 'Best suited for technical comparison, documentation research, and trade-off analysis; keeps full native capabilities.',
    tools: ['fs', 'shell', 'git', 'web', 'ui-design', 'atlas.query', 'flow.delegate', 'flow.parallel'],
  },
  {
    roleId: 'atlas',
    kind: 'atlas',
    name: 'Atlas',
    responsibility: 'Read-only codebase locator that narrows unfamiliar areas to exact file paths and line ranges.',
    tools: ['project_map', 'symbol_find', 'references', 'dependencies', 'search', 'read_range', 'git_changes', 'task_lookup', 'anchor_resolve'],
  },
]

/** Backward-compatible alias for {@link DEFAULT_COUNTER_FLOW_ROLES}. */
export const DEFAULT_P4A_FLOW_ROLES: readonly FlowRoleSpec[] = DEFAULT_COUNTER_FLOW_ROLES

const CONFIGURE_AI_ALLOWED_KEYS = new Set<string>([
  'projectId',
  'targetId',
  'provider',
  'model',
  'contextWindow',
  'thresholdRatio',
  'reasoningEffort',
  'expectedRevision',
  'requestId',
  'actor',
  'sourceRef',
])

const MAX_RETAINED_FLOW_HISTORY = 5

type RawTaskRow = {
  id: string
  project_id: string
  parent_id: string | null
  depends_on_json: string
  title: string
  goal: string
  acceptance_json: string
  write_scope_json: string
  status: string
  needs_review: number
  phase?: string
  sort_order?: number
  git_checkpoint?: string | null
  ephemeral?: number
  revision: number
  created_at: string
  updated_at: string
}

type RawChangeRow = {
  seq: number
  project_id: string
  request_id: string
  actor: string
  source_ref: string
  entity_id: string
  entity_type: string
  revision: number
  summary: string
  payload_json: string
  created_at: string
}

function mapTaskRow(row: RawTaskRow): TaskRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    title: row.title,
    goal: row.goal,
    acceptance: JSON.parse(row.acceptance_json) as string[],
    writeScope: JSON.parse(row.write_scope_json) as string[],
    status: row.status as TaskStatus,
    needsReview: row.needs_review === 1,
    phase: row.phase ?? '',
    sortOrder: row.sort_order ?? 0,
    gitCheckpoint: row.git_checkpoint ?? null,
    ephemeral: row.ephemeral === 1,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function conflictIds(value: unknown, owner: string): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim() || id.trim() === owner)) {
    throw new TimelineValidationError('Conflicts must name other rules by non-empty ID.')
  }
  return [...new Set(value.map((id: string) => id.trim()))].sort()
}

type RawAssetRow = {
  conflicts_json: string
  allow_version_pin: number
  id: string
  project_id: string
  type: string
  version: number
  content_ref: string
  hash: string
  source: string
  scope: string
  state: string
  summary: string
  title: string
  category: string
  placement: string
  body_json: string
  created_at: string
}

type RawTimelinePhaseRow = {
  project_id: string
  phase_key: string
  title: string
  summary: string
  prerequisite: string
  exit_criteria: string
  sort_order: number
  created_at: string
  updated_at: string
}

type RawTimelineEventRow = {
  review_key: string | null
  reviewed_revision: number | null
  review_run_id: string | null
  review_refs_json: string | null
  id: string
  project_id: string
  kind: string
  title: string
  summary: string
  occurred_at: string
  phase: string
  task_id: string | null
  asset_id: string | null
  role_id: string | null
  git_rev: string | null
  status: string | null
  created_at: string
}

function matchesConstraintScope(
  rule: { placement: string; scope: string },
  task: { readonly phase?: string; readonly writeScope: readonly string[] },
): boolean {
  if (rule.placement === 'global') return true
  if (rule.placement !== 'targeted') return false
  return rule.scope.split(',').some((part) => {
    const scope = part.trim()
    if (scope.startsWith('module:')) {
      const name = scope.slice(7)
      return name !== '' && task.writeScope.some(path => path.replaceAll('\\', '/').split('/').includes(name))
    }
    return task.phase !== undefined && task.phase !== '' && scope === `phase:${task.phase}`
  })
}

function applicableRules<Rule extends Pick<RawAssetRow, 'id' | 'placement' | 'scope' | 'version' | 'state'>>(
  rows: readonly Rule[],
  leaf: Pick<TaskRecord, 'writeScope'> & Partial<Pick<TaskRecord, 'phase'>>,
  bound: ReadonlyMap<string, unknown>,
  exclusions: ReadonlyMap<string, number>,
): Map<string, Rule> {
  const selected = new Map<string, Rule>()
  for (const row of rows) {
    const pinned = exclusions.get(row.id)
    if (pinned !== undefined) {
      if (row.version === pinned && (row.state === 'superseded' || row.state === 'confirmed')) selected.set(row.id, row)
      continue
    }
    if (row.state !== 'confirmed') continue
    if (bound.has(row.id) || matchesConstraintScope(row, leaf)) selected.set(row.id, row)
  }

  for (const [id, version] of exclusions) {
    if (!selected.has(id)) throw new TimelineValidationError(`Missing pinned constraint: ${id}@${String(version)}`)
  }
  return selected
}

function mapAssetRow(row: RawAssetRow): AssetVersionRecord {
  const conflictsWith = conflictIds(JSON.parse(row.conflicts_json), row.id)
  return {
    ...conflictsWith.length > 0 ? { conflictsWith } : {},
    id: row.id,
    projectId: row.project_id,
    type: assertTimelineAssetKind(row.type),
    version: row.version,
    contentRef: row.content_ref,
    hash: row.hash,
    source: row.source,
    scope: row.scope,
    state: row.state as AssetState,
    summary: row.summary,
    title: row.title,
    category: assertTimelineAssetCategory(row.category),
    placement: assertTimelineAssetPlacement(row.placement),
    body: parseStoredTimelineBody(row.body_json),
    createdAt: row.created_at,
  }
}

function mapTimelinePhaseRow(row: RawTimelinePhaseRow): TimelinePhaseRecord {
  return {
    projectId: row.project_id,
    key: row.phase_key,
    title: row.title,
    summary: row.summary,
    prerequisite: row.prerequisite,
    exitCriteria: row.exit_criteria,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapTimelineEventRow(row: RawTimelineEventRow): TimelineEventRecord {
  if (row.kind !== 'history' && row.kind !== 'acceptance') {
    throw new TimelineValidationError(`Unsupported stored Timeline event kind "${row.kind}".`)
  }
  let review: TaskReviewEvidence | undefined
  if (row.review_key !== null) {
    const refs: unknown = JSON.parse(row.review_refs_json ?? 'null')
    if (!Array.isArray(refs) || !refs.every(ref => typeof ref === 'string') || row.reviewed_revision === null) {
      throw new TimelineValidationError('Invalid stored task review.')
    }
    review = { key: row.review_key, revision: row.reviewed_revision, runId: row.review_run_id, assetRefs: refs }
  }
  return {
    ...review === undefined ? {} : { review },
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    occurredAt: row.occurred_at,
    phase: row.phase,
    taskId: row.task_id,
    assetId: row.asset_id,
    roleId: row.role_id,
    gitRev: row.git_rev,
    status: row.status,
    createdAt: row.created_at,
  }
}

function mapChangeRow(row: RawChangeRow): ChangeRecord {
  return {
    seq: row.seq,
    projectId: row.project_id,
    requestId: row.request_id,
    actor: row.actor,
    sourceRef: row.source_ref,
    entityId: row.entity_id,
    entityType: row.entity_type,
    revision: row.revision,
    summary: row.summary,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
  }
}

/**
 * Estimate prompt size using the shared Flow R07 UTF-8 heuristic.
 * @param text - Complete prompt fragment without truncation.
 * @returns Estimated token count.
 */
export function estimateContextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.5)
}

/**
 * Local-first relational store for Counter projects, assets, tasks, Context Packs, runs, and change logs.
 */
export class CounterProjectStore {
  private readonly db: DatabaseSync

  /**
   * Open and migrate a Counter SQLite database.
   * @param dbPath - Absolute file path to `counter.db` or `:memory:`.
   */
  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const migration = migrateDatabaseWithBackup(dbPath, BUILTIN_MIGRATIONS)
      if (!migration.ok) {
        throw new Error(`Failed to migrate Counter database at ${dbPath}: ${migration.error ?? 'unknown error'}`)
      }
      if (migration.newerSchemaWarning !== undefined) {
        console.warn(`[counter/project] ${migration.newerSchemaWarning}`)
      }
      this.db = new DatabaseSync(dbPath)
      this.db.exec('PRAGMA foreign_keys = ON;')
      this.db.exec('PRAGMA journal_mode = WAL;')
    } else {
      this.db = new DatabaseSync(':memory:')
      this.db.exec('PRAGMA foreign_keys = ON;')
      for (const step of BUILTIN_MIGRATIONS) {
        step.up(this.db)
        this.db.prepare('INSERT INTO schema_meta (version, name, applied_at) VALUES (?, ?, ?)').run(
          step.version,
          step.name,
          new Date().toISOString(),
        )
      }
    }
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }

  private findIdempotentResult(requestId: string, expectedType?: 'pack' | 'run' | 'timeline_event'): unknown {
    const row = this.db
      .prepare('SELECT entity_type, payload_json FROM changes WHERE request_id = ?')
      .get(requestId) as { entity_type: string; payload_json: string } | undefined
    if (row === undefined) return undefined
    if (expectedType !== undefined && row.entity_type !== expectedType) {
      throw new Error('Request ID already used for a different operation')
    }
    return JSON.parse(row.payload_json)
  }

  private runTransaction<T>(fn: () => T): T {
    // Synchronous commands composing a revision share its outer rollback boundary.
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      this.db.exec('COMMIT;')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK;')
      throw error
    }
  }

  private appendChange(params: {
    projectId: string
    requestId: string
    actor: string
    sourceRef: string
    entityId: string
    entityType: string
    revision: number
    summary: string
    payload: unknown
    now: string
  }): void {
    this.db
      .prepare(
        `INSERT INTO changes (project_id, request_id, actor, source_ref, entity_id, entity_type, revision, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.projectId,
        params.requestId,
        params.actor,
        params.sourceRef,
        params.entityId,
        params.entityType,
        params.revision,
        params.summary,
        JSON.stringify(params.payload),
        params.now,
      )
  }

  /**
   * Create a new isolated project (idempotent by `requestId`).
   * @param input - Project metadata and command audit envelope.
   * @returns Created or previously created project record.
   */
  createProject(input: CreateProjectInput): ProjectRecord {
    const existing = this.findIdempotentResult(input.requestId) as ProjectRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      const id = input.id ?? `proj-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()
      this.db
        .prepare('INSERT INTO projects (id, root, description, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run(id, input.root, input.description, now, now)
      const record: ProjectRecord = {
        id,
        root: input.root,
        description: input.description,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      this.appendChange({
        projectId: id,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'project',
        revision: 1,
        summary: `Created project ${id}`,
        payload: record,
        now,
      })
      return record
    })
  }

  private workspaceKey(projectId: string): string | undefined {
    const root = this.workspaceBindings?.().find(b => b.projectId === projectId)?.path
    return root && createHash('sha256').update(root).digest('hex').slice(0, 16)
  }

  private workspaceBindings?: () => readonly { projectId: string; path: string; sessionIds: readonly string[] }[]

  /** Resolve a managed project's current checkout independently of its original storage path. */
  setWorkspaceBindings(resolve: NonNullable<CounterProjectStore['workspaceBindings']>): void {
    this.workspaceBindings = resolve
  }

  /**
   * Read one project by ID.
   * @param projectId - Project identifier.
   * @returns Project record, or `undefined` when absent.
   */
  getProject(projectId: string): ProjectRecord | undefined {
    const row = this.db
      .prepare('SELECT id, root, description, revision, created_at, updated_at FROM projects WHERE id = ?')
      .get(projectId) as
        | { id: string; root: string; description: string; revision: number; created_at: string; updated_at: string }
        | undefined
    if (row === undefined) return undefined
    return {
      id: row.id,
      root: this.workspaceBindings?.().find(binding => binding.projectId === row.id)?.path ?? row.root,
      description: row.description,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /**
   * List registered projects ordered by most recently updated first.
   * @returns All registered project records.
   */
  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare('SELECT id, root, description, revision, created_at, updated_at FROM projects ORDER BY updated_at DESC, created_at ASC')
      .all() as Array<{ id: string; root: string; description: string; revision: number; created_at: string; updated_at: string }>
    return rows.map(row => ({
      id: row.id,
      root: this.workspaceBindings?.().find(binding => binding.projectId === row.id)?.path ?? row.root,
      description: row.description,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  /**
   * Export versioned project knowledge for transfer to another workspace.
   * @param projectId - Current workspace identity.
   * @returns Portable Timeline JSON, gathered atomically without local runtime data.
   */
  exportKnowledge(projectId: string): string {
    return this.runTransaction(() => {
      const project = this.getProject(projectId)
      if (!project) throw new TimelineValidationError('Unknown source project.')
      return encodeKnowledge(this.db, project)
    })
  }

  /**
   * Restore a verified portable Timeline only into a fresh destination.
   * @param projectId - Locally registered destination identity.
   * @param text - Complete knowledge file.
   */
  restoreKnowledge(projectId: string, text: string): void {
    this.runTransaction(() => {
      const project = this.getProject(projectId)
      if (!project) throw new TimelineValidationError('Unknown destination project.')
      decodeKnowledge(this.db, project, text)
      const now = new Date().toISOString()
      this.appendChange({
        projectId, requestId: randomUUID(), actor: 'main', sourceRef: 'knowledge', entityId: projectId,
        entityType: 'project', revision: project.revision + 1, summary: 'Restored project knowledge',
        payload: { sha256: createHash('sha256').update(text).digest('hex') }, now,
      })
    })
  }

  /**
   * Append a new immutable version of a project asset (idempotent by `requestId`).
   * @param input - Asset version fields and command envelope.
   * @returns Persisted asset version record.
   */
  createAssetVersion(input: CreateAssetVersionInput): AssetVersionRecord {
    const existing = this.findIdempotentResult(input.requestId) as AssetVersionRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const summary = input.summary.trim()
      if (summary === '') throw new TimelineValidationError('Asset summary must not be empty.')
      const kind = assertTimelineAssetKind(input.type)
      const category = input.category === undefined
        ? defaultTimelineAssetCategory(kind)
        : assertTimelineAssetCategory(input.category)
      const placement = resolveTimelineAssetPlacement(kind, input.scope, input.placement, false)
      const body = normalizeTimelineContentBlocks(input.body ?? [])
      const title = input.title?.trim() || summary.slice(0, 80) || input.assetId
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM asset_versions WHERE project_id = ? AND id = ?')
        .get(input.projectId, input.assetId) as { max_ver: number }
      const version = maxRow.max_ver + 1
      const now = new Date().toISOString()

      this.db
        .prepare(
          `INSERT INTO asset_versions (
             id, project_id, type, version, content_ref, hash, source, scope, state, summary,
             title, category, placement, body_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.assetId,
          input.projectId,
          input.type,
          version,
          input.contentRef,
          input.contentHash,
          input.sourceRef,
          input.scope,
          input.state,
          input.summary,
          title,
          category,
          placement,
          JSON.stringify(body),
          now,
        )

      const record: AssetVersionRecord = {
        id: input.assetId,
        projectId: input.projectId,
        type: kind,
        version,
        contentRef: input.contentRef,
        hash: input.contentHash,
        source: input.sourceRef,
        scope: input.scope,
        state: input.state,
        summary,
        title,
        category,
        placement,
        body,
        createdAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `${input.assetId}@${String(version)}`,
        entityType: 'asset_version',
        revision: version,
        summary: input.summary,
        payload: record,
        now,
      })

      // P8 §3: When a confirmed constraint upgrades, supersede the prior confirmed version
      // and record durable `constraint_recheck` events for overlapping done/review tasks.
      if (
        version > 1
        && input.state === 'confirmed'
        && (kind === 'rule' || kind === 'architecture' || kind === 'spec' || kind === 'design-language')
      ) {
        this.db
          .prepare(
            `UPDATE asset_versions SET state = 'superseded'
             WHERE project_id = ? AND id = ? AND version < ? AND state = 'confirmed'`,
          )
          .run(input.projectId, input.assetId, version)

        const normalizedScope = input.scope.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
        const affectedRows = this.db
          .prepare(
            `SELECT DISTINCT t.id, t.title, t.status, t.write_scope_json
             FROM tasks t
             LEFT JOIN task_assets ta ON ta.project_id = t.project_id AND ta.task_id = t.id
             WHERE t.project_id = ? AND t.status IN ('done', 'pending_review', 'in_progress')
               AND (ta.asset_id = ? AND ta.asset_version < ?)`,
          )
          .all(input.projectId, input.assetId, version) as Array<{
          id: string
          title: string
          status: string
          write_scope_json: string
        }>
        const affectedIds = new Set(affectedRows.map(r => r.id))
        const candidates = [...affectedRows]
        if (normalizedScope !== '' && normalizedScope !== 'global' && normalizedScope !== '.') {
          const allActive = this.db
            .prepare(
              `SELECT id, title, status, write_scope_json
               FROM tasks WHERE project_id = ? AND status IN ('done', 'pending_review', 'in_progress')`,
            )
            .all(input.projectId) as Array<{ id: string; title: string; status: string; write_scope_json: string }>
          for (const row of allActive) {
            if (affectedIds.has(row.id)) continue
            let scopes: unknown[] = []
            try {
              const parsed: unknown = JSON.parse(row.write_scope_json)
              if (Array.isArray(parsed)) scopes = parsed
            } catch { scopes = [] }
            const overlaps = scopes.some((raw) => {
              const s = String(raw).trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
              if (s === '') return false
              return s === normalizedScope || s.startsWith(`${normalizedScope}/`) || normalizedScope.startsWith(`${s}/`)
            })
            if (overlaps) {
              affectedIds.add(row.id)
              candidates.push(row)
            }
          }
        }
        for (const row of candidates) {
          this.appendChange({
            projectId: input.projectId,
            requestId: `${input.requestId}:recheck:${row.id}`,
            actor: input.actor,
            sourceRef: input.sourceRef,
            entityId: row.id,
            entityType: 'constraint_recheck',
            revision: version,
            summary: `Constraint ${input.assetId}@v${String(version)} updated; recheck task ${row.id} (${row.title}) and its tests.`,
            payload: {
              assetId: input.assetId,
              newVersion: version,
              scope: normalizedScope,
              taskId: row.id,
              taskTitle: row.title,
              taskStatus: row.status,
            },
            now,
          })
        }
      }
      return record
    })
  }

  /** Read just the current, confirmed global rules for a runtime snapshot.
   * Keep unrelated library documents, draft content and old revisions out of the hot path.
   */
  listGlobalConstraints(projectId: string, limit: number): AssetVersionRecord[] {
    const rows = this.db.prepare(
      `SELECT a.* FROM asset_versions a
       JOIN (SELECT id, MAX(version) AS version FROM asset_versions
             WHERE project_id = ? AND state = 'confirmed' GROUP BY id) latest
       ON a.id = latest.id AND a.version = latest.version
       WHERE a.project_id = ? AND a.placement = 'global'
       ORDER BY a.created_at DESC, a.id LIMIT ?`,
    ).all(projectId, projectId, limit) as RawAssetRow[]
    return rows.map(mapAssetRow)
  }

  /**
   * List all asset versions belonging strictly to one project.
   * @param projectId - Project identifier.
   * @returns Ordered asset versions.
   */
  listAssets(projectId: string): AssetVersionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id, type, version, content_ref, hash, source, scope, state, summary,
                title, category, placement, body_json, created_at, allow_version_pin, conflicts_json
         FROM asset_versions WHERE project_id = ? ORDER BY created_at ASC, version ASC`,
      )
      .all(projectId) as RawAssetRow[]
    return rows.map(mapAssetRow)
  }

  private assertAcyclic(projectId: string, newTaskId: string, parentId: string | null, dependsOn: readonly string[]): void {
    const existingTasks = this.listTasks(projectId)
    const byId = new Map(existingTasks.map(task => [task.id, task]))

    if (parentId !== null) {
      let cursor: string | null = parentId
      while (cursor !== null) {
        if (cursor === newTaskId) throw new CycleDetectedError('parent', newTaskId)
        cursor = byId.get(cursor)?.parentId ?? null
      }
    }

    const visited = new Set<string>()
    const stack = [...dependsOn]
    while (stack.length > 0) {
      const dep = stack.pop()
      if (dep === undefined) continue
      if (dep === newTaskId) throw new CycleDetectedError('dependsOn', newTaskId)
      if (visited.has(dep)) continue
      visited.add(dep)
      const target = byId.get(dep)
      if (target !== undefined) {
        for (const nextDep of target.dependsOn) stack.push(nextDep)
      }
    }
  }

  /**
   * Create a project task with cycle checks and optional explicit asset-version bindings.
   * @param input - Task fields and command envelope.
   * @returns Persisted task record.
   */
  createTask(input: CreateTaskInput): TaskRecord {
    const existing = this.findIdempotentResult(input.requestId) as TaskRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const id = input.id ?? `T-${randomUUID().slice(0, 8)}`
      const parentId = input.parentId ?? null
      const dependsOn = input.dependsOn ?? []
      const writeScope = input.writeScope ?? []
      this.assertAcyclic(input.projectId, id, parentId, dependsOn)

      const now = new Date().toISOString()
      const status: TaskStatus = dependsOn.length === 0 ? 'ready' : 'planned'
      const phase = input.phase?.trim() ?? ''
      const sortOrder = input.sortOrder ?? 0
      const ephemeral = input.ephemeral === true

      this.db
        .prepare(
          `INSERT INTO tasks (
             id, project_id, parent_id, depends_on_json, title, goal, acceptance_json, write_scope_json,
             status, needs_review, phase, sort_order, git_checkpoint, ephemeral, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, 1, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          parentId,
          JSON.stringify(dependsOn),
          input.title,
          input.goal,
          JSON.stringify(input.acceptance),
          JSON.stringify(writeScope),
          status,
          phase,
          sortOrder,
          ephemeral ? 1 : 0,
          now,
          now,
        )

      for (const binding of input.assetBindings ?? []) {
        this.db
          .prepare(
            `INSERT INTO task_assets (project_id, task_id, asset_id, asset_version, relation)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(input.projectId, id, binding.assetId, binding.version, binding.relation)
      }

      const record: TaskRecord = {
        id,
        projectId: input.projectId,
        parentId,
        dependsOn,
        title: input.title,
        goal: input.goal,
        acceptance: input.acceptance,
        writeScope,
        status,
        needsReview: false,
        phase,
        sortOrder,
        gitCheckpoint: null,
        ephemeral,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'task',
        revision: 1,
        summary: `Created task ${id}: ${input.title}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Read one task strictly scoped to a project.
   * @param projectId - Project identifier.
   * @param taskId - Task identifier.
   * @returns Task record, or `undefined` when absent.
   */
  getTask(projectId: string, taskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?')
      .get(projectId, taskId) as RawTaskRow | undefined
    return row === undefined ? undefined : mapTaskRow(row)
  }

  /**
   * List all tasks strictly scoped to one project.
   * @param projectId - Project identifier.
   * @returns Ordered task records.
   */
  listTasks(projectId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC')
      .all(projectId) as RawTaskRow[]
    return rows.map(mapTaskRow)
  }

  /**
   * Update the project's human-readable description/positioning shown in the Timeline manifesto header.
   * @param input - Project ID, new description, and command envelope.
   * @returns Updated project record.
   */
  updateProjectDescription(input: CommandMeta & { readonly projectId: string; readonly description: string }): ProjectRecord {
    const replay = this.findIdempotentResult(input.requestId) as ProjectRecord | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      const current = this.getProject(input.projectId)
      if (current === undefined) throw new Error(`Project not found: ${input.projectId}`)
      const now = new Date().toISOString()
      const nextRevision = current.revision + 1
      const description = input.description.trim()
      this.db
        .prepare('UPDATE projects SET description = ?, revision = ?, updated_at = ? WHERE id = ?')
        .run(description, nextRevision, now, input.projectId)
      const updated: ProjectRecord = { ...current, description, revision: nextRevision, updatedAt: now }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.projectId,
        entityType: 'project',
        revision: nextRevision,
        summary: `Updated project summary: ${description.slice(0, 100)}`,
        payload: updated,
        now,
      })
      return updated
    })
  }

  /**
   * Reverse-lookup all tasks bound to a specific asset version.
   * @param projectId - Project identifier.
   * @param assetId - Asset identifier.
   * @param version - Asset version number.
   * @returns Matching bindings.
   */
  listTasksByAsset(projectId: string, assetId: string, version: number): TaskAssetBinding[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, task_id, asset_id, asset_version, relation
         FROM task_assets WHERE project_id = ? AND asset_id = ? AND asset_version = ?`,
      )
      .all(projectId, assetId, version) as Array<{
      project_id: string
      task_id: string
      asset_id: string
      asset_version: number
      relation: string
    }>
    return rows.map(row => ({
      projectId: row.project_id,
      taskId: row.task_id,
      assetId: row.asset_id,
      assetVersion: row.asset_version,
      relation: row.relation,
    }))
  }

  /**
   * Attach missing asset-version bindings to an existing task and bump its revision only when rows were added.
   * @param input - Target task and asset bindings.
   * @returns Updated task record (or unchanged record when every binding already existed).
   */
  bindTaskAssets(input: BindTaskAssetsInput): TaskRecord {
    const existing = this.findIdempotentResult(input.requestId) as TaskRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      const current = this.getTask(input.projectId, input.taskId)
      if (current === undefined) {
        throw /* plain-error: Caller-supplied task lookup failure is reported verbatim. */ new Error(`Task not found: ${input.projectId}/${input.taskId}`)
      }
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO task_assets (project_id, task_id, asset_id, asset_version, relation)
         VALUES (?, ?, ?, ?, ?)`,
      )
      let inserted = 0
      for (const binding of input.assetBindings) {
        const result = insert.run(input.projectId, input.taskId, binding.assetId, binding.version, binding.relation)
        inserted += Number(result.changes)
      }
      if (inserted === 0) return current

      const now = new Date().toISOString()
      const nextRevision = current.revision + 1
      this.db
        .prepare('UPDATE tasks SET revision = ?, updated_at = ? WHERE project_id = ? AND id = ? AND revision = ?')
        .run(nextRevision, now, input.projectId, input.taskId, current.revision)
      const updated: TaskRecord = { ...current, revision: nextRevision, updatedAt: now }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.taskId,
        entityType: 'task',
        revision: nextRevision,
        summary: `Bound ${String(inserted)} asset version(s) to task ${input.taskId}`,
        payload: updated,
        now,
      })
      return updated
    })
  }

  /**
   * Reconcile persisted executions orphaned by a previous Host process: active runs become
   * `interrupted` and `running` tasks become `blocked` with auditable change-log entries.
   * @param input - Audit envelope and optional request-id prefix for deterministic replays.
   * @returns Identifiers of reconciled runs and tasks.
   */
  reconcileInterruptedExecutions(input: ReconcileInterruptedExecutionsInput): ReconcileInterruptedExecutionsResult {
    const prefix = input.requestIdPrefix ?? `reconcile:${randomUUID()}`
    const activeRuns = this.db
      .prepare(
        `SELECT id, project_id, status FROM runs
         WHERE status IN ('queued', 'running', 'waiting_input')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{ readonly id: string; readonly project_id: string; readonly status: string }>
    const interruptedRunIds: string[] = []
    for (const run of activeRuns) {
      this.reportRunResult({
        projectId: run.project_id,
        runId: run.id,
        status: 'interrupted',
        summary: `Interrupted by Host restart (was ${run.status})`,
        result: { interruptedFrom: run.status },
        requestId: `${prefix}:run:${run.id}`,
        actor: input.actor,
        sourceRef: input.sourceRef,
      })
      interruptedRunIds.push(run.id)
    }

    const runningTasks = this.db
      .prepare("SELECT project_id, id FROM tasks WHERE status = 'running' ORDER BY created_at ASC, id ASC")
      .all() as Array<{ readonly project_id: string; readonly id: string }>
    const blockedTaskIds: string[] = []
    for (const row of runningTasks) {
      const current = this.getTask(row.project_id, row.id)
      if (current === undefined || current.status !== 'running') continue
      this.updateTaskStatus({
        projectId: row.project_id,
        taskId: row.id,
        expectedRevision: current.revision,
        status: 'blocked',
        summary: 'Execution interrupted by Host restart',
        requestId: `${prefix}:task:${row.project_id}:${row.id}`,
        actor: input.actor,
        sourceRef: input.sourceRef,
      })
      blockedTaskIds.push(row.id)
    }
    return { interruptedRunIds, blockedTaskIds }
  }

  /**
   * Update a task status with `expectedRevision` optimistic locking and `requestId` idempotency.
   * @param input - Status update command.
   * @returns Updated task record.
   */
  updateTaskStatus(input: UpdateTaskStatusInput): TaskRecord {
    const existing = this.findIdempotentResult(input.requestId) as TaskRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      const current = this.getTask(input.projectId, input.taskId)
      if (current === undefined) {
        throw new Error(`Task not found: ${input.projectId}/${input.taskId}`)
      }
      if (current.revision !== input.expectedRevision) {
        throw new RevisionConflictError(`task:${input.taskId}`, input.expectedRevision, current.revision)
      }
      const nextRevision = current.revision + 1
      const needsReview = input.status === 'done'
        ? (input.needsReview ?? false)
        : (input.needsReview ?? current.needsReview)
      const phase = input.phase !== undefined ? input.phase.trim() : current.phase
      const sortOrder = input.sortOrder ?? current.sortOrder
      const gitCheckpoint = input.gitCheckpoint !== undefined ? input.gitCheckpoint : current.gitCheckpoint
      const writeScope = input.writeScope !== undefined && current.writeScope.length === 0 && input.writeScope.length > 0
        ? [...input.writeScope]
        : current.writeScope
      const now = new Date().toISOString()

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, needs_review = ?, phase = ?, sort_order = ?, git_checkpoint = ?, write_scope_json = ?, revision = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND revision = ?`,
        )
        .run(
          input.status,
          needsReview ? 1 : 0,
          phase,
          sortOrder,
          gitCheckpoint,
          JSON.stringify(writeScope),
          nextRevision,
          now,
          input.projectId,
          input.taskId,
          current.revision,
        )

      if (input.status === 'done' || input.status === 'running') {
        this.resolveTaskConstraints(input.projectId, { ...current, writeScope })
      }
      const updated: TaskRecord = {
        ...current,
        status: input.status,
        needsReview,
        phase,
        sortOrder,
        gitCheckpoint,
        writeScope,
        revision: nextRevision,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.taskId,
        entityType: 'task',
        revision: nextRevision,
        summary: input.summary ?? `Updated task ${input.taskId} to ${input.status}`,
        payload: updated,
        now,
      })
      return updated
    })
  }

  /**
   * Resolve confirmed Timeline rules and bound version references for preflight and fresh packs.
   * @param projectId - Project owning all tasks and assets.
   * @param task - Existing task, or a proposed write scope before task creation.
   * @returns Stable, deduplicated L1 entries, including the full applicable rule text.
   */
  resolveTaskConstraints(projectId: string, task: Pick<TaskRecord, 'writeScope'> & Partial<Pick<TaskRecord, 'id' | 'phase'>>): string[] {
    const { entries, conflicts } = this.getTaskConstraintDetails(projectId, task)
    if (conflicts.length > 0) throw new TimelineValidationError(conflicts.join('; '))
    return entries
  }

  /**
   * Resolve rule text and version pin eligibility from the same task lineage.
   * @param projectId - Owner of the rules and task.
   * @param task - Current task or proposed scope.
   * @returns Resolved entries and the applicable confirmed versions that can still be pinned.
   */
  getTaskConstraintDetails(
    projectId: string,
    task: Pick<TaskRecord, 'writeScope'> & Partial<Pick<TaskRecord, 'id' | 'phase'>>,
  ): { entries: string[]; conflicts: string[]; pinnableRules: Array<{ assetId: string; expectedVersion: number }> } {
    const lineage: TaskRecord[] = []
    const seen = new Set<string>()
    let cursor = task.id
    while (cursor !== undefined) {
      if (seen.has(cursor)) throw new CycleDetectedError('parent', cursor)
      seen.add(cursor)
      const current = this.getTask(projectId, cursor)
      if (current === undefined) throw new Error(`Task not found: ${projectId}/${cursor}`)
      lineage.unshift(current)
      cursor = current.parentId ?? undefined
    }
    const leaf = lineage.at(-1) ?? task
    const exclusions = new Map(this.listTaskPins(projectId, task.id ?? '').map(pin => [pin.assetId, pin.version]))
    const bindings = this.db.prepare(
      `SELECT asset_id, MAX(asset_version) AS version FROM task_assets
       WHERE project_id = ? AND task_id = ? GROUP BY asset_id ORDER BY asset_id`,
    )
    const bound = new Map<string, number>()
    for (const ancestor of lineage) {
      const rows = bindings.all(projectId, ancestor.id) as Array<{ asset_id: string; version: number }>
      for (const row of rows) bound.set(row.asset_id, row.version)
    }

    const rows = this.db.prepare(
      `SELECT * FROM asset_versions WHERE project_id = ? AND placement IN ('global', 'targeted')
       ORDER BY id, version`,
    ).all(projectId) as RawAssetRow[]
    const selected = applicableRules(rows, leaf, bound, exclusions)
    const entries: string[] = []
    const conflicts: string[] = []
    const pinnableRules: Array<{ assetId: string; expectedVersion: number }> = []
    for (const row of selected.values()) {
      if (row.state === 'confirmed' && row.allow_version_pin === 1 && !exclusions.has(row.id)) {
        pinnableRules.push({ assetId: row.id, expectedVersion: row.version })
      }
      const asset = mapAssetRow(row)
      const ref = `asset:${asset.id}@${String(asset.version)}`
      for (const id of asset.conflictsWith ?? []) {
        const other = selected.get(id)
        if (other !== undefined) {
          conflicts.push(`Timeline conflict: ${ref} declares incompatibility with asset:${id}@${String(other.version)}`)
        }
      }
      const text = timelineBlocksToText(asset.body).trim() || asset.summary.trim()
      if (text === '') throw new Error(`Missing required Timeline constraint: ${ref}`)
      entries.push(ref, `[${ref}] ${text}`)
      bound.delete(asset.id)
    }
    for (const [id, version] of bound) entries.push(`asset:${id}@${String(version)}`)
    return { entries, conflicts, pinnableRules }
  }

  /**
   * Read the current branch without changing the index or resolving a remote.
   * @param projectId - Project whose registered workspace owns the checkout.
   * @returns Full branch ref, detached commit ID, or null for a non-Git project.
   */
  currentCheckout(projectId: string): string | null {
    const root = this.getProject(projectId)?.root
    if (!root || !existsSync(root)) return null
    let directory = resolve(root)
    while (!existsSync(join(directory, '.git'))) {
      const parent = dirname(directory)
      if (parent === directory) return null
      directory = parent
    }
    const read = (args: string[]): string => execFileSync('git', args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim()
    try {
      return read(['symbolic-ref', '--quiet', 'HEAD'])
    } catch {
      return read(['rev-parse', '--verify', 'HEAD'])
    }
  }

  /**
   * Assemble and persist an immutable Context Pack (L0 / L1 / L2) for an assigned role.
   * @param input - Pack assembly input.
   * @returns Persisted Context Pack snapshot.
   */
  buildContextPack(input: BuildPackInput): ContextPackRecord {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId, 'pack') as ContextPackRecord | undefined
      if (existing !== undefined) {
        if (existing.projectId !== input.projectId || existing.taskId !== input.taskId
          || existing.assigneeRoleId !== input.assigneeRoleId || existing.budgetTokens !== input.budgetTokens) {
          throw new Error('Request ID already used for a different context or operation')
        }
        return existing
      }

      const task = this.getTask(input.projectId, input.taskId)
      if (task === undefined) {
        throw new Error(`Task not found: ${input.projectId}/${input.taskId}`)
      }
      const resolved = this.resolveTaskConstraints(input.projectId, task)
      const constraints = [...new Set([...resolved, ...input.constraints ?? []])]
      const workspaceKey = this.workspaceKey(input.projectId)
      const l1 = {
        ...workspaceKey ? { workspaceKey } : {},
        taskId: task.id,
        revision: task.revision,
        title: task.title,
        objective: task.goal,
        acceptance: task.acceptance,
        constraints,
        resolvedConstraintCount: resolved.length,
        checkout: this.currentCheckout(input.projectId),
        phase: task.phase,
        writeScope: task.writeScope,
      }
      const required = estimateContextTokens([task.title, task.goal, ...task.acceptance, ...constraints, ...task.writeScope].join('\n'))
      if (!Number.isSafeInteger(input.budgetTokens) || input.budgetTokens < required) {
        throw new Error(`Context Pack exceeds budget: ${String(required)} required, ${String(input.budgetTokens)} available`)
      }
      const l2Refs = [...new Set([...input.l2Refs ?? [], ...resolved.filter(entry => entry.startsWith('asset:'))])]
      const l1Json = JSON.stringify(l1)
      const hash = createHash('sha256').update(l1Json).update(JSON.stringify(l2Refs)).digest('hex')
      const id = `pack-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()

      this.db
        .prepare(
          `INSERT INTO packs (id, project_id, task_id, task_revision, assignee_role_id, l0_title, l1_json, l2_refs_json, budget_tokens, hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          task.id,
          task.revision,
          input.assigneeRoleId,
          task.title,
          l1Json,
          JSON.stringify(l2Refs),
          input.budgetTokens,
          hash,
          now,
        )

      const record: ContextPackRecord = {
        id,
        projectId: input.projectId,
        taskId: task.id,
        taskRevision: task.revision,
        assigneeRoleId: input.assigneeRoleId,
        l0Title: task.title,
        l1,
        l2Refs,
        budgetTokens: input.budgetTokens,
        hash,
        createdAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'pack',
        revision: task.revision,
        summary: `Built Context Pack ${id} for ${task.id}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Read a project-scoped snapshot, verifying its stored L1/L2 digest and task identity.
   * @param projectId - Project identifier.
   * @param packId - Pack identifier.
   * @returns Context Pack record, or `undefined` when absent.
   */
  getContextPack(projectId: string, packId: string): ContextPackRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM packs WHERE project_id = ? AND id = ?')
      .get(projectId, packId) as {
        id: string
        project_id: string
        task_id: string
        task_revision: number
        assignee_role_id: string
        l0_title: string
        l1_json: string
        l2_refs_json: string
        budget_tokens: number
        hash: string
        created_at: string
      } | undefined
    if (row === undefined) return undefined
    const hash = createHash('sha256').update(row.l1_json).update(row.l2_refs_json).digest('hex')
    if (hash !== row.hash) throw new Error('Invalid Context Pack snapshot')
    const l1 = JSON.parse(row.l1_json) as ContextPackRecord['l1']
    if (l1.taskId !== row.task_id || l1.revision !== row.task_revision) throw new Error('Invalid Context Pack task identity')
    return {
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      taskRevision: row.task_revision,
      assigneeRoleId: row.assignee_role_id,
      l0Title: row.l0_title,
      l1,
      l2Refs: JSON.parse(row.l2_refs_json) as string[],
      budgetTokens: row.budget_tokens,
      hash: row.hash,
      createdAt: row.created_at,
    }
  }

  /**
   * Recheck the immutable Timeline prefix against current rules without publishing or changing a task.
   * @param pack - Snapshot used by the current attempt.
   * @returns A blocking diagnostic with affected asset versions, or undefined when still current.
   */
  contextConstraintConflict(pack: ContextPackRecord): string | undefined {
    if (pack.l1.workspaceKey !== this.workspaceKey(pack.projectId)) {
      return 'Workspace primary directory changed. Rebuild the Context Pack.'
    }
    const checkout = this.currentCheckout(pack.projectId)
    if (pack.l1.checkout !== checkout && (checkout !== null || pack.l1.checkout !== undefined)) {
      return `Git checkout changed from ${pack.l1.checkout ?? 'untracked'} to ${checkout ?? 'untracked'}. Rebuild the Context Pack.`
    }
    const { entries: current, conflicts } = this.getTaskConstraintDetails(pack.projectId, {
      id: pack.taskId, writeScope: pack.l1.writeScope,
    })
    if (conflicts.length > 0) return conflicts.join('; ')
    const captured = pack.l1.constraints.slice(0, pack.l1.resolvedConstraintCount ?? 0)
    const before = new Set(captured)
    const after = new Set(current)
    const changed = [...captured.filter(entry => !after.has(entry)), ...current.filter(entry => !before.has(entry))]
    if (changed.length === 0) return undefined
    const refs = changed.filter(entry => entry.startsWith('asset:'))
    const reason = refs.length === 0 ? 'rule text' : refs.join(', ')
    return `Timeline constraints changed for ${pack.taskId} (${reason}). Review edits and rebuild the Context Pack.`
  }

  /**
   * Queue a run only for a matching task revision and assigned role. Replays return the original attempt.
   * @param input - Attempt creation command.
   * @returns Persisted run attempt record.
   */
  createRunAttempt(input: CreateRunInput): RunAttemptRecord {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId, 'run') as RunAttemptRecord | undefined
      if (existing !== undefined) {
        if (existing.projectId !== input.projectId || existing.taskId !== input.taskId
          || existing.roleId !== input.roleId || existing.packId !== input.packId || existing.status !== 'queued') {
          throw new Error('Request ID already used for a different context or operation')
        }
        return existing
      }

      const task = this.getTask(input.projectId, input.taskId)
      if (task === undefined) throw new Error(`Task not found: ${input.projectId}/${input.taskId}`)
      const pack = this.getContextPack(input.projectId, input.packId)
      if (pack === undefined) throw new Error(`Pack not found: ${input.projectId}/${input.packId}`)

      if (pack.taskId !== task.id) throw new Error('Context Pack belongs to a different task')
      if (pack.assigneeRoleId !== input.roleId) throw new Error('Context Pack belongs to a different role')
      if (pack.taskRevision !== task.revision) {
        throw new RevisionConflictError(`task:${task.id}`, pack.taskRevision, task.revision)
      }

      const conflict = this.contextConstraintConflict(pack)
      if (conflict !== undefined) throw new Error(conflict)

      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM runs WHERE project_id = ? AND task_id = ?')
        .get(input.projectId, input.taskId) as { max_attempt: number }
      const attempt = maxRow.max_attempt + 1
      const id = `run-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()

      this.db
        .prepare(
          `INSERT INTO runs (id, project_id, task_id, task_revision, role_id, pack_id, attempt, status, summary, result_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', '', NULL, ?, ?)`,
        )
        .run(id, input.projectId, task.id, task.revision, input.roleId, pack.id, attempt, now, now)

      const record: RunAttemptRecord = {
        id,
        projectId: input.projectId,
        taskId: task.id,
        taskRevision: task.revision,
        roleId: input.roleId,
        packId: pack.id,
        attempt,
        status: 'queued',
        summary: '',
        resultJson: null,
        createdAt: now,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'run',
        revision: attempt,
        summary: `Queued attempt #${String(attempt)} for ${task.id}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Report execution status and deliverables for a run attempt.
   * @param input - Run report command.
   * @returns Updated run attempt record.
   */
  reportRunResult(input: ReportRunInput): RunAttemptRecord {
    const existing = this.findIdempotentResult(input.requestId) as RunAttemptRecord | undefined
    if (existing !== undefined) return existing

    return this.runTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM runs WHERE project_id = ? AND id = ?')
        .get(input.projectId, input.runId) as {
          id: string
          project_id: string
          task_id: string
          task_revision: number
          role_id: string
          pack_id: string
          attempt: number
          status: string
          summary: string
          result_json: string | null
          created_at: string
          updated_at: string
        } | undefined
      if (row === undefined) throw new Error(`Run not found: ${input.projectId}/${input.runId}`)
      const now = new Date().toISOString()
      const resultJson = input.result === undefined ? row.result_json : JSON.stringify(input.result)

      this.db
        .prepare('UPDATE runs SET status = ?, summary = ?, result_json = ?, updated_at = ? WHERE project_id = ? AND id = ?')
        .run(input.status, input.summary, resultJson, now, input.projectId, input.runId)

      const updated: RunAttemptRecord = {
        id: row.id,
        projectId: row.project_id,
        taskId: row.task_id,
        taskRevision: row.task_revision,
        roleId: row.role_id,
        packId: row.pack_id,
        attempt: row.attempt,
        status: input.status,
        summary: input.summary,
        resultJson,
        createdAt: row.created_at,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: row.id,
        entityType: 'run',
        revision: row.attempt,
        summary: input.summary,
        payload: updated,
        now,
      })
      return updated
    })
  }

  /**
   * List all attempts in task order, or the 80 most recently updated project runs.
   * @param projectId - Project identifier.
   * @param taskId - Task identifier.
   * @returns Ordered run attempts.
   */
  listRuns(projectId: string, taskId?: string): RunAttemptRecord[] {
    const rows = (taskId === undefined
      ? this.db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 80').all(projectId)
      : this.db.prepare('SELECT * FROM runs WHERE project_id = ? AND task_id = ? ORDER BY attempt ASC')
        .all(projectId, taskId)) as Array<{
      id: string
      project_id: string
      task_id: string
      task_revision: number
      role_id: string
      pack_id: string
      attempt: number
      status: string
      summary: string
      result_json: string | null
      created_at: string
      updated_at: string
    }>
    return rows.map(row => ({
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      taskRevision: row.task_revision,
      roleId: row.role_id,
      packId: row.pack_id,
      attempt: row.attempt,
      status: row.status as RunStatus,
      summary: row.summary,
      resultJson: row.result_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  /**
   * Read change-log entries after `afterSeq` for client reconnect catch-up.
   * @param projectId - Project identifier.
   * @param afterSeq - Exclusive lower bound sequence number.
   * @returns Ordered change records.
   */
  listChangesSince(projectId: string, afterSeq = 0): ChangeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM changes WHERE project_id = ? AND seq > ? ORDER BY seq ASC')
      .all(projectId, afterSeq) as RawChangeRow[]
    return rows.map(mapChangeRow)
  }

  /**
   * Look up an existing project by workspace root without creating a project or seeding Flow.
   * @param root - Absolute workspace directory path.
   * @returns Existing project record, or `undefined` when absent.
   */
  findProjectByRoot(root: string, sessionId?: string): ProjectRecord | undefined {
    const bindings = this.workspaceBindings?.() ?? []
    const owner = (sessionId ? bindings.find(b => b.sessionIds.includes(sessionId)) : undefined)
      ?? bindings.find(b => b.path === root.trim())
    if (owner) {
      const project = this.getProject(owner.projectId)
      if (!project) throw new Error('Workspace project missing. Restore the matching Counter database.')
      return project
    }
    // A former primary may become an independent workspace. Never borrow another workspace's history.
    const rows = this.db.prepare('SELECT id FROM projects WHERE root = ? ORDER BY created_at ASC').all(root.trim()) as { id: string }[]
    const row = rows.find(candidate => !bindings.some(b => b.projectId === candidate.id))
    return row && this.getProject(row.id)
  }

  /**
   * Find or create a Counter project anchored to a workspace root directory,
   * automatically seeding Flow v1 (`Main`, `Developer`, `UI Designer`, `Plugin`, `Git`, `Research`, `Atlas`) on first open.
   * @param root - Absolute workspace directory path.
   * @param description - Human-readable project description used when creating a new record.
   * @returns Existing or newly created project record.
   */
  ensureProjectByRoot(root: string, description = '', sessionId?: string): ProjectRecord {
    const normalizedRoot = root.trim()
    const existing = this.findProjectByRoot(normalizedRoot, sessionId)

    let project: ProjectRecord
    if (existing !== undefined) {
      project = existing
    } else {
      project = this.createProject({
        root: normalizedRoot,
        description: description.trim() || normalizedRoot,
        requestId: `init-project:${normalizedRoot}:${randomUUID()}`,
        actor: 'host',
        sourceRef: 'workspace:open',
      })
    }

    this.ensureDefaultFlow(project.id)
    return project
  }

  private readGlobalFlowTemplate(): readonly FlowRoleSpec[] | undefined {
    const row = this.db
      .prepare('SELECT roles_json FROM global_flow_template WHERE id = 1')
      .get() as { roles_json: string } | undefined
    if (row === undefined) return undefined
    try {
      const parsed = JSON.parse(row.roles_json) as FlowRoleSpec[]
      if (!Array.isArray(parsed) || parsed.length === 0) return undefined
      const hasMain = parsed.some(r => r.roleId === 'main' && r.kind === 'main')
      const hasAtlas = parsed.some(r => r.roleId === 'atlas' && r.kind === 'atlas')
      return hasMain && hasAtlas ? parsed : undefined
    } catch {
      return undefined
    }
  }

  private seedProjectBindingsFromGlobal(projectId: string, roleIds: ReadonlySet<string>): void {
    const existingCount = (this.db
      .prepare('SELECT COUNT(*) AS cnt FROM ai_bindings WHERE project_id = ?')
      .get(projectId) as { cnt: number }).cnt
    if (existingCount > 0) return

    const globals = this.db
      .prepare('SELECT * FROM global_ai_bindings')
      .all() as Array<{
      target_id: string
      provider: string | null
      model: string | null
      context_window: number | null
      context_window_max: number
      threshold_ratio: number
      reasoning_effort: string | null
      revision: number
      updated_at: string
    }>
    if (globals.length === 0) return

    const insertBinding = this.db.prepare(`
      INSERT OR IGNORE INTO ai_bindings (
        project_id, target_id, provider, model, context_window, context_window_max,
        threshold_ratio, reasoning_effort, revision, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const g of globals) {
      if (!roleIds.has(g.target_id)) continue
      insertBinding.run(
        projectId,
        g.target_id,
        g.provider,
        g.model,
        g.context_window,
        g.context_window_max,
        g.threshold_ratio,
        g.reasoning_effort,
        g.revision,
        g.updated_at,
      )
    }
  }

  private ensureDefaultFlow(projectId: string): void {
    const existing = this.db
      .prepare('SELECT MAX(version) AS max_ver FROM flow_versions WHERE project_id = ?')
      .get(projectId) as { max_ver: number | null } | undefined
    if (existing !== undefined && existing.max_ver !== null) return

    const initialRoles = this.readGlobalFlowTemplate() ?? DEFAULT_COUNTER_FLOW_ROLES
    const now = new Date().toISOString()
    this.runTransaction(() => {
      this.db
        .prepare('INSERT INTO flow_versions (project_id, version, summary, actor, source_ref, created_at) VALUES (?, 1, ?, ?, ?, ?)')
        .run(projectId, 'Initial default Flow (Main, Coder, UI Designer, Research, Atlas)', 'system', 'flow:init', now)

      const insertRole = this.db.prepare(
        'INSERT INTO flow_roles (project_id, flow_version, role_id, kind, name, responsibility, tools_json, sort_order) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
      )
      initialRoles.forEach((role, idx) => {
        insertRole.run(projectId, role.roleId, role.kind, role.name, role.responsibility, JSON.stringify(role.tools), idx)
      })
      this.seedProjectBindingsFromGlobal(projectId, new Set(initialRoles.map(r => r.roleId)))
    })
  }

  /**
   * Read a structural snapshot without touching active roles or AI bindings.
   * @param projectId - Project owning this version.
   * @param currentVersion - Exact historical revision.
   * @returns Roles in their original order, empty for an unknown version.
   */
  flowRolesAt(projectId: string, currentVersion: number): FlowRoleRecord[] {
    const roleRows = this.db
      .prepare('SELECT * FROM flow_roles WHERE project_id = ? AND flow_version = ? ORDER BY sort_order ASC')
      .all(projectId, currentVersion) as Array<{
      project_id: string
      flow_version: number
      role_id: string
      kind: string
      name: string
      responsibility: string
      tools_json: string
      sort_order: number
    }>

    return roleRows.map(row => ({
      projectId: row.project_id,
      flowVersion: row.flow_version,
      roleId: row.role_id,
      kind: row.kind as FlowRoleKind,
      name: row.name,
      responsibility: row.responsibility,
      tools: JSON.parse(row.tools_json) as string[],
      sortOrder: row.sort_order,
    }))
  }

  /**
   * Read the project's current Flow version, latest 5 versions, ordered roles, and AI bindings.
   * @param projectId - Project identifier.
   * @returns Complete Flow state snapshot.
   */
  getFlowState(projectId: string): FlowStateSnapshot {
    const project = this.getProject(projectId)
    if (project === undefined) throw new Error(`Project not found: ${projectId}`)
    this.ensureDefaultFlow(projectId)

    const versionRows = this.db
      .prepare('SELECT * FROM flow_versions WHERE project_id = ? ORDER BY version DESC LIMIT ?')
      .all(projectId, MAX_RETAINED_FLOW_HISTORY) as Array<{
      project_id: string
      version: number
      summary: string
      actor: string
      source_ref: string
      created_at: string
    }>

    const versions: FlowVersionRecord[] = versionRows.map(row => ({
      projectId: row.project_id,
      version: row.version,
      summary: row.summary,
      actor: row.actor,
      sourceRef: row.source_ref,
      createdAt: row.created_at,
    }))
    const currentVersion = versions[0]?.version ?? 1

    const roles = this.flowRolesAt(projectId, currentVersion)

    // Inherit global default AI bindings for workspaces that have never configured any role yet.
    this.seedProjectBindingsFromGlobal(projectId, new Set(roles.map(r => r.roleId)))
    const roleIdSet = new Set(roles.map(r => r.roleId))

    const bindingRows = this.db
      .prepare('SELECT * FROM ai_bindings WHERE project_id = ?')
      .all(projectId) as Array<{
      project_id: string
      target_id: string
      provider: string | null
      model: string | null
      context_window: number | null
      context_window_max: number
      threshold_ratio: number
      reasoning_effort: string | null
      revision: number
      updated_at: string
    }>

    const bindings: Record<string, AIBindingRecord> = {}
    for (const row of bindingRows) {
      bindings[row.target_id] = {
        projectId: row.project_id,
        targetId: row.target_id,
        provider: row.provider,
        model: row.model,
        contextWindow: row.context_window_max === 1 ? 'max' : row.context_window,
        thresholdRatio: row.threshold_ratio,
        reasoningEffort: row.reasoning_effort,
        revision: row.revision,
        updatedAt: row.updated_at,
      }
    }

    // Global AI bindings are the single local source of truth shared across every project.
    const globalRows = this.db
      .prepare('SELECT * FROM global_ai_bindings')
      .all() as Array<{
      target_id: string
      provider: string | null
      model: string | null
      context_window: number | null
      context_window_max: number
      threshold_ratio: number
      reasoning_effort: string | null
      revision: number
      updated_at: string
    }>
    for (const row of globalRows) {
      if (!roleIdSet.has(row.target_id)) continue
      bindings[row.target_id] = {
        projectId,
        targetId: row.target_id,
        provider: row.provider,
        model: row.model,
        contextWindow: row.context_window_max === 1 ? 'max' : row.context_window,
        thresholdRatio: row.threshold_ratio,
        reasoningEffort: row.reasoning_effort,
        revision: row.revision,
        updatedAt: row.updated_at,
      }
    }

    return { project, currentVersion, versions, roles, bindings }
  }

  /**
   * Update a role or Atlas AI model binding with strict field-whitelist enforcement (R02).
   * Rejects any request attempting to smuggle structural fields (`name`, `tools`, `responsibility`, etc.).
   * @param input - Strictly whitelisted AI configuration payload.
   * @returns Persisted AI binding record.
   */
  configureAI(input: ConfigureAIInput): AIBindingRecord {
    for (const key of Object.keys(input)) {
      if (!CONFIGURE_AI_ALLOWED_KEYS.has(key)) {
        throw new FlowPolicyViolationError(
          'FORBIDDEN_FIELD',
          `flow.configureAI rejected forbidden field "${key}"; only AI binding fields may be updated`,
        )
      }
    }

    if (input.contextWindow !== undefined && input.contextWindow !== null && input.contextWindow !== 'max') {
      if (!Number.isInteger(input.contextWindow) || input.contextWindow < 1000) {
        throw new FlowPolicyViolationError('INVALID_VALUE', 'contextWindow must be null, "max", or integer >= 1000')
      }
    }
    if (input.thresholdRatio !== undefined) {
      if (!Number.isFinite(input.thresholdRatio) || input.thresholdRatio <= 0 || input.thresholdRatio >= 1) {
        throw new FlowPolicyViolationError('INVALID_VALUE', 'thresholdRatio must lie in (0, 1)')
      }
    }

    const replay = this.findIdempotentResult(input.requestId) as AIBindingRecord | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      const state = this.getFlowState(input.projectId)
      const roleExists = state.roles.some(r => r.roleId === input.targetId)
      if (!roleExists) {
        throw new FlowPolicyViolationError('INVALID_VALUE', `Unknown Flow targetId: ${input.targetId}`)
      }

      const prev = state.bindings[input.targetId]
      const currentRevision = prev?.revision ?? 0
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        throw new RevisionConflictError(`ai_binding:${input.targetId}`, input.expectedRevision, currentRevision)
      }

      const now = new Date().toISOString()
      const next: AIBindingRecord = {
        projectId: input.projectId,
        targetId: input.targetId,
        provider: input.provider !== undefined ? input.provider : (prev?.provider ?? null),
        model: input.model !== undefined ? input.model : (prev?.model ?? null),
        contextWindow: input.contextWindow !== undefined ? input.contextWindow : (prev?.contextWindow ?? 300_000),
        thresholdRatio: input.thresholdRatio !== undefined ? input.thresholdRatio : (prev?.thresholdRatio ?? 0.9),
        reasoningEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : (prev?.reasoningEffort ?? null),
        revision: currentRevision + 1,
        updatedAt: now,
      }

      this.db.prepare(`
        INSERT INTO ai_bindings (
          project_id, target_id, provider, model, context_window, context_window_max, threshold_ratio, reasoning_effort, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, target_id) DO UPDATE SET
          provider = excluded.provider,
          model = excluded.model,
          context_window = excluded.context_window,
          context_window_max = excluded.context_window_max,
          threshold_ratio = excluded.threshold_ratio,
          reasoning_effort = excluded.reasoning_effort,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(
        next.projectId,
        next.targetId,
        next.provider,
        next.model,
        typeof next.contextWindow === 'number' ? next.contextWindow : null,
        next.contextWindow === 'max' ? 1 : 0,
        next.thresholdRatio,
        next.reasoningEffort,
        next.revision,
        next.updatedAt,
      )

      // Persist as the single global local binding and propagate to every existing project.
      this.db.prepare(`
        INSERT INTO global_ai_bindings (
          target_id, provider, model, context_window, context_window_max, threshold_ratio, reasoning_effort, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_id) DO UPDATE SET
          provider = excluded.provider,
          model = excluded.model,
          context_window = excluded.context_window,
          context_window_max = excluded.context_window_max,
          threshold_ratio = excluded.threshold_ratio,
          reasoning_effort = excluded.reasoning_effort,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(
        next.targetId,
        next.provider,
        next.model,
        typeof next.contextWindow === 'number' ? next.contextWindow : null,
        next.contextWindow === 'max' ? 1 : 0,
        next.thresholdRatio,
        next.reasoningEffort,
        next.revision,
        next.updatedAt,
      )

      const otherProjects = this.db
        .prepare('SELECT id FROM projects WHERE id <> ?')
        .all(input.projectId) as Array<{ id: string }>
      const syncBinding = this.db.prepare(`
        INSERT INTO ai_bindings (
          project_id, target_id, provider, model, context_window, context_window_max, threshold_ratio, reasoning_effort, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, target_id) DO UPDATE SET
          provider = excluded.provider,
          model = excluded.model,
          context_window = excluded.context_window,
          context_window_max = excluded.context_window_max,
          threshold_ratio = excluded.threshold_ratio,
          reasoning_effort = excluded.reasoning_effort,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `)
      for (const other of otherProjects) {
        syncBinding.run(
          other.id,
          next.targetId,
          next.provider,
          next.model,
          typeof next.contextWindow === 'number' ? next.contextWindow : null,
          next.contextWindow === 'max' ? 1 : 0,
          next.thresholdRatio,
          next.reasoningEffort,
          next.revision,
          next.updatedAt,
        )
      }

      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.targetId,
        entityType: 'ai_binding',
        revision: next.revision,
        summary: `Configured AI for ${input.targetId}`,
        payload: next,
        now,
      })

      return next
    })
  }

  /**
   * Create a new immutable Flow structure version (or restore a historical version as a new version).
   * Enforces singleton Main and permanent Atlas invariants (R03) while keeping existing AI bindings intact.
   * @param input - Structural revision or restore request from Main conversation.
   * @returns Updated Flow state snapshot.
   */
  reviseFlow(input: ReviseFlowInput): FlowStateSnapshot {
    const replay = this.findIdempotentResult(input.requestId) as FlowStateSnapshot | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      const current = this.getFlowState(input.projectId)
      if (input.expectedVersion !== undefined && input.expectedVersion !== current.currentVersion) {
        throw new RevisionConflictError(`flow:${input.projectId}`, input.expectedVersion, current.currentVersion)
      }

      let nextRoles: readonly FlowRoleSpec[]
      if (input.restoreVersion !== undefined) {
        const rows = this.db
          .prepare('SELECT * FROM flow_roles WHERE project_id = ? AND flow_version = ? ORDER BY sort_order ASC')
          .all(input.projectId, input.restoreVersion) as Array<{
          role_id: string
          kind: string
          name: string
          responsibility: string
          tools_json: string
        }>
        if (rows.length === 0) {
          throw new FlowPolicyViolationError('INVALID_VALUE', `Flow version v${String(input.restoreVersion)} not found`)
        }
        nextRoles = rows.map(r => ({
          roleId: r.role_id,
          kind: r.kind as FlowRoleKind,
          name: r.name,
          responsibility: r.responsibility,
          tools: JSON.parse(r.tools_json) as string[],
        }))
      } else if (input.roles !== undefined) {
        nextRoles = input.roles
      } else {
        throw new FlowPolicyViolationError('INVALID_VALUE', 'reviseFlow requires either roles or restoreVersion')
      }

      const mains = nextRoles.filter(r => r.kind === 'main' || r.roleId === 'main')
      const mainRole = mains[0]
      if (mains.length !== 1 || mainRole === undefined || mainRole.roleId !== 'main' || mainRole.kind !== 'main') {
        throw new FlowPolicyViolationError('IMMUTABLE_MAIN', 'Flow must keep exactly one fixed Main role (roleId: "main")')
      }

      const atlases = nextRoles.filter(r => r.kind === 'atlas' || r.roleId === 'atlas')
      const atlasRole = atlases[0]
      if (atlases.length !== 1 || atlasRole === undefined || atlasRole.roleId !== 'atlas' || atlasRole.kind !== 'atlas') {
        throw new FlowPolicyViolationError('IMMUTABLE_ATLAS', 'Atlas is a permanent base tool and cannot be removed or duplicated')
      }

      const seenIds = new Set<string>()
      for (const role of nextRoles) {
        if (role.roleId.trim() === '' || seenIds.has(role.roleId)) {
          throw new FlowPolicyViolationError('INVALID_VALUE', `Duplicate or empty roleId: ${role.roleId}`)
        }
        seenIds.add(role.roleId)
      }

      const validatedRoles: readonly FlowRoleSpec[] = nextRoles.map((role) => {
        try {
          return { ...role, tools: normalizeFlowRoleCapabilities(role) }
        } catch (error: unknown) {
          throw new FlowPolicyViolationError('INVALID_VALUE', error instanceof Error ? error.message : String(error))
        }
      })
      const nextVersion = current.currentVersion + 1
      const now = new Date().toISOString()

      this.db
        .prepare('INSERT INTO flow_versions (project_id, version, summary, actor, source_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(input.projectId, nextVersion, input.summary.trim() || `Flow v${String(nextVersion)}`, input.actor, input.sourceRef, now)

      const insertRole = this.db.prepare(
        'INSERT INTO flow_roles (project_id, flow_version, role_id, kind, name, responsibility, tools_json, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      validatedRoles.forEach((role, idx) => {
        insertRole.run(
          input.projectId,
          nextVersion,
          role.roleId,
          role.kind,
          role.name,
          role.responsibility,
          JSON.stringify(role.tools),
          idx,
        )
      })

      // Keep Flow team structure globally unified across every local project unless explicitly scoped.
      if (!input.projectOnly) {
        const serializedRoles = JSON.stringify(validatedRoles)
        this.db.prepare(`
          INSERT INTO global_flow_template (id, roles_json, updated_at)
          VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            roles_json = excluded.roles_json,
            updated_at = excluded.updated_at
        `).run(serializedRoles, now)

        const otherProjects = this.db
          .prepare('SELECT id FROM projects WHERE id <> ?')
          .all(input.projectId) as Array<{ id: string }>
        const insertVersion = this.db.prepare(
          'INSERT INTO flow_versions (project_id, version, summary, actor, source_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        for (const other of otherProjects) {
          const verRow = this.db
            .prepare('SELECT MAX(version) AS max_ver FROM flow_versions WHERE project_id = ?')
            .get(other.id) as { max_ver: number | null } | undefined
          const otherMax = verRow?.max_ver ?? 0
          const otherRoles = otherMax > 0
            ? this.flowRolesAt(other.id, otherMax).map(({ roleId, kind, name, responsibility, tools }) => ({
              roleId, kind, name, responsibility, tools,
            }))
            : []
          if (JSON.stringify(otherRoles) === serializedRoles) continue
          const otherNextVersion = otherMax + 1
          insertVersion.run(
            other.id,
            otherNextVersion,
            input.summary.trim() || `Flow v${String(otherNextVersion)}`,
            input.actor,
            input.sourceRef,
            now,
          )
          validatedRoles.forEach((role, idx) => {
            insertRole.run(
              other.id,
              otherNextVersion,
              role.roleId,
              role.kind,
              role.name,
              role.responsibility,
              JSON.stringify(role.tools),
              idx,
            )
          })
        }
      }

      const snapshot = this.getFlowState(input.projectId)
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `flow:v${String(nextVersion)}`,
        entityType: 'flow_version',
        revision: nextVersion,
        summary: input.summary,
        payload: snapshot,
        now,
      })

      return snapshot
    })
  }

  /**
   * Publish a new UI Design prototype version (creates the draft on first publish or
   * appends the next monotonic version). Failed builds still record diagnostics while
   * preserving the previous ready version for preview fallback (§7.2).
   * @param input - Design metadata, source code, compiled sandbox outputs, and audit metadata.
   * @returns Created version record and updated draft header.
   */
  publishDesignVersion(input: PublishDesignVersionInput): {
    readonly draft: DesignDraftRecord
    readonly version: DesignVersionRecord
  } {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId)
      if (existing !== undefined) {
        return existing as {
          readonly draft: DesignDraftRecord
          readonly version: DesignVersionRecord
        }
      }

      const rawId = input.designId?.trim() ?? ''
      const designId = rawId !== ''
        ? rawId.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48) || `des-${randomUUID().slice(0, 8)}`
        : `des-${randomUUID().slice(0, 8)}`
      const title = input.title.trim() || designId
      const now = new Date().toISOString()

      const existingDraft = this.getDesignDraft(input.projectId, designId)
      if (input.expectedVersion !== undefined && existingDraft?.latestVersion !== input.expectedVersion) {
        throw new RevisionConflictError('design:' + designId, input.expectedVersion, existingDraft?.latestVersion ?? 0)
      }
      const nextVersion = existingDraft === undefined ? 1 : existingDraft.latestVersion + 1

      if (existingDraft === undefined) {
        this.db
          .prepare(
            `INSERT INTO design_drafts
             (project_id, id, title, mode, owner_role_id, owner_session_id, latest_version, confirmed_version, confirmed_asset_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            input.projectId,
            designId,
            title,
            input.mode,
            input.ownerRoleId,
            input.ownerSessionId ?? null,
            nextVersion,
            now,
            now,
          )
      } else {
        this.db
          .prepare(
            `UPDATE design_drafts
             SET title = ?, mode = ?, owner_role_id = ?, owner_session_id = COALESCE(?, owner_session_id),
                 latest_version = ?, updated_at = ?
             WHERE project_id = ? AND id = ?`,
          )
          .run(
            title,
            input.mode,
            input.ownerRoleId,
            input.ownerSessionId ?? null,
            nextVersion,
            now,
            input.projectId,
            designId,
          )
      }

      const statesJson = JSON.stringify(input.states)
      const constraintsJson = JSON.stringify(input.constraints)
      const dependenciesJson = JSON.stringify(input.dependencies)
      const hash = createHash('sha256')
        .update(input.code)
        .update('\0')
        .update(input.demoDataJson)
        .update('\0')
        .update(constraintsJson)
        .digest('hex')
        .slice(0, 24)

      this.db
        .prepare(
          `INSERT INTO design_versions
           (project_id, design_id, version, summary, code, demo_data_json, states_json, constraints_json, dependencies_json,
            build_status, build_error, compiled_js, compiled_css, hash, author_role_id, parent_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.projectId,
          designId,
          nextVersion,
          input.summary.trim() || `Version ${String(nextVersion)}`,
          input.code,
          input.demoDataJson,
          statesJson,
          constraintsJson,
          dependenciesJson,
          input.buildStatus,
          input.buildError ?? null,
          input.compiledJs ?? null,
          input.compiledCss ?? null,
          hash,
          input.ownerRoleId,
          input.parentVersion ?? (existingDraft?.latestVersion ?? null),
          now,
        )

      const draft = this.getDesignDraft(input.projectId, designId)
      const version = this.getDesignVersion(input.projectId, designId, nextVersion)
      if (draft === undefined || version === undefined) {
        throw new Error(`Failed to read back design version ${designId}@${String(nextVersion)}`)
      }

      const result = { draft, version }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `design:${designId}@${String(nextVersion)}`,
        entityType: 'design_version',
        revision: nextVersion,
        summary: `Published ${title} v${String(nextVersion)} (${input.buildStatus})`,
        payload: result,
        now,
      })
      return result
    })
  }

  /**
   * Read one UI Design draft header scoped strictly to a project.
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @returns Draft record or `undefined`.
   */
  getDesignDraft(projectId: string, designId: string): DesignDraftRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM design_drafts WHERE project_id = ? AND id = ?')
      .get(projectId, designId) as {
        project_id: string
        id: string
        title: string
        mode: string
        owner_role_id: string
        owner_session_id: string | null
        latest_version: number
        confirmed_version: number | null
        confirmed_asset_id: string | null
        created_at: string
        updated_at: string
      } | undefined
    if (row === undefined) return undefined
    return {
      projectId: row.project_id,
      id: row.id,
      title: row.title,
      mode: row.mode as DesignMode,
      ownerRoleId: row.owner_role_id,
      ownerSessionId: row.owner_session_id,
      latestVersion: row.latest_version,
      confirmedVersion: row.confirmed_version,
      confirmedAssetId: row.confirmed_asset_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /**
   * List all UI Design drafts for a project with latest ready version and annotation counts.
   * @param projectId - Project identifier.
   * @returns Ordered draft list (most recently updated first).
   */
  listDesignDrafts(projectId: string): readonly DesignDraftListItem[] {
    const rows = this.db
      .prepare('SELECT id FROM design_drafts WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId) as Array<{ id: string }>
    const out: DesignDraftListItem[] = []
    for (const row of rows) {
      const draft = this.getDesignDraft(projectId, row.id)
      if (draft === undefined) continue
      const latest = this.db
        .prepare('SELECT summary, build_status FROM design_versions WHERE project_id = ? AND design_id = ? AND version = ?')
        .get(projectId, draft.id, draft.latestVersion) as { summary: string; build_status: string } | undefined
      const readyRow = this.db
        .prepare("SELECT MAX(version) AS v FROM design_versions WHERE project_id = ? AND design_id = ? AND build_status = 'ready'")
        .get(projectId, draft.id) as { v: number | null } | undefined
      const annCounts = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draft_cnt,
             SUM(CASE WHEN status IN ('draft', 'submitted', 'retarget_needed') THEN 1 ELSE 0 END) AS open_cnt
           FROM design_annotations WHERE project_id = ? AND design_id = ?`,
        )
        .get(projectId, draft.id) as { draft_cnt: number | null; open_cnt: number | null } | undefined
      out.push({
        draft,
        latestReadyVersion: readyRow?.v ?? null,
        latestSummary: latest?.summary ?? '',
        latestBuildStatus: (latest?.build_status as DesignBuildStatus | undefined) ?? null,
        draftAnnotationCount: annCounts?.draft_cnt ?? 0,
        openAnnotationCount: annCounts?.open_cnt ?? 0,
      })
    }
    return out
  }

  /**
   * Read an exact UI Design version snapshot (even if older than the 5-version window,
   * ensuring task-referenced snapshots stay readable per R05).
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @param version - 1-based version number.
   * @returns Version record or `undefined`.
   */
  getDesignVersion(projectId: string, designId: string, version: number): DesignVersionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM design_versions WHERE project_id = ? AND design_id = ? AND version = ?')
      .get(projectId, designId, version) as {
        project_id: string
        design_id: string
        version: number
        summary: string
        code: string
        demo_data_json: string
        states_json: string
        constraints_json: string
        dependencies_json: string
        build_status: string
        build_error: string | null
        compiled_js: string | null
        compiled_css: string | null
        hash: string
        author_role_id: string
        parent_version: number | null
        created_at: string
      } | undefined
    if (row === undefined) return undefined
    return {
      projectId: row.project_id,
      designId: row.design_id,
      version: row.version,
      summary: row.summary,
      code: row.code,
      demoDataJson: row.demo_data_json,
      states: JSON.parse(row.states_json) as string[],
      constraints: JSON.parse(row.constraints_json) as string[],
      dependencies: JSON.parse(row.dependencies_json) as string[],
      buildStatus: row.build_status as DesignBuildStatus,
      buildError: row.build_error,
      compiledJs: row.compiled_js,
      compiledCss: row.compiled_css,
      hash: row.hash,
      authorRoleId: row.author_role_id,
      parentVersion: row.parent_version,
      createdAt: row.created_at,
    }
  }

  /**
   * Read complete detail for one UI Design draft: recent 5 versions plus any confirmed
   * or task-referenced snapshots (R05), along with all element annotations.
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @param requested - Also include this historical version when opened from a durable link.
   * @returns Detail snapshot or `undefined`.
   */
  getDesignDetail(projectId: string, designId: string, requested?: number): DesignDetailSnapshot | undefined {
    const draft = this.getDesignDraft(projectId, designId)
    if (draft === undefined) return undefined

    const assetId = `design:${designId}`
    const taskRefRows = this.db
      .prepare('SELECT DISTINCT asset_version FROM task_assets WHERE project_id = ? AND asset_id = ?')
      .all(projectId, assetId) as Array<{ asset_version: number }>
    const referencedVersions = new Set<number>(taskRefRows.map(r => r.asset_version))
    const annotations = this.listDesignAnnotations(projectId, designId)
    for (const pin of annotations) {
      if (pin.taskId) referencedVersions.add(pin.targetVersion)
    }

    const allRows = this.db
      .prepare(
        `SELECT version, summary, states_json, constraints_json, build_status, build_error, hash, author_role_id, parent_version, created_at
         FROM design_versions
         WHERE project_id = ? AND design_id = ?
         ORDER BY version DESC`,
      )
      .all(projectId, designId) as Array<{
      version: number
      summary: string
      states_json: string
      constraints_json: string
      build_status: string
      build_error: string | null
      hash: string
      author_role_id: string
      parent_version: number | null
      created_at: string
    }>

    const latestReady = allRows.find(r => r.build_status === 'ready')?.version ?? null
    const retained: DesignVersionSummary[] = []
    allRows.forEach((row, index) => {
      const taskReferenced = referencedVersions.has(row.version)
      const confirmed = draft.confirmedVersion === row.version
      if (index < 5 || taskReferenced || confirmed || row.version === requested) {
        retained.push({
          version: row.version,
          summary: row.summary,
          states: JSON.parse(row.states_json) as string[],
          constraints: JSON.parse(row.constraints_json) as string[],
          buildStatus: row.build_status as DesignBuildStatus,
          buildError: row.build_error,
          hash: row.hash,
          authorRoleId: row.author_role_id,
          parentVersion: row.parent_version,
          taskReferenced,
          confirmed,
          createdAt: row.created_at,
        })
      }
    })

    return {
      draft,
      latestReadyVersion: latestReady,
      versions: retained,
      annotations,
    }
  }

  /**
   * List element annotations for a design draft (optionally filtered to one target version).
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @param targetVersion - Optional version filter.
   * @returns Ordered annotations (by version DESC, pinNumber ASC).
   */
  listDesignAnnotations(projectId: string, designId: string, targetVersion?: number): readonly DesignAnnotationRecord[] {
    const rows = (targetVersion === undefined
      ? this.db
        .prepare(
          'SELECT * FROM design_annotations WHERE project_id = ? AND design_id = ? ORDER BY target_version DESC, pin_number ASC',
        )
        .all(projectId, designId)
      : this.db
        .prepare(
          'SELECT * FROM design_annotations WHERE project_id = ? AND design_id = ? AND target_version = ? ORDER BY pin_number ASC',
        )
        .all(projectId, designId, targetVersion)) as Array<{
      id: string
      project_id: string
      design_id: string
      target_version: number
      pin_number: number
      stable_id: string
      element_label: string
      dom_path: string
      rel_x: number
      rel_y: number
      rel_w: number
      rel_h: number
      crop_data_url: string | null
      comment: string
      status: string
      batch_id: string | null
      task_id: string | null
      resolved_in_version: number | null
      created_at: string
      updated_at: string
    }>
    return rows.map(row => ({
      id: row.id,
      projectId: row.project_id,
      designId: row.design_id,
      targetVersion: row.target_version,
      pinNumber: row.pin_number,
      stableId: row.stable_id,
      elementLabel: row.element_label,
      domPath: row.dom_path,
      relX: row.rel_x,
      relY: row.rel_y,
      relW: row.rel_w,
      relH: row.rel_h,
      cropDataUrl: row.crop_data_url,
      comment: row.comment,
      status: row.status as DesignAnnotationStatus,
      batchId: row.batch_id,
      taskId: row.task_id,
      resolvedInVersion: row.resolved_in_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  /**
   * Save a new numbered draft pin annotation on a design version (Figure 1 multi-pin flow).
   * @param input - Anchor coordinates, stable element ID, comment, and audit metadata.
   * @returns Persisted annotation record.
   */
  addDesignAnnotation(input: AddDesignAnnotationInput): DesignAnnotationRecord {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId)
      if (existing !== undefined) {
        return existing as DesignAnnotationRecord
      }

      const ver = this.getDesignVersion(input.projectId, input.designId, input.targetVersion)
      if (ver === undefined) {
        throw new Error(`Design version not found: ${input.designId}@${String(input.targetVersion)}`)
      }
      const comment = input.comment.trim()
      if (comment === '') {
        throw new Error('Annotation comment cannot be empty')
      }

      const maxRow = this.db
        .prepare('SELECT MAX(pin_number) AS max_pin FROM design_annotations WHERE project_id = ? AND design_id = ? AND target_version = ?')
        .get(input.projectId, input.designId, input.targetVersion) as { max_pin: number | null } | undefined
      const pinNumber = (maxRow?.max_pin ?? 0) + 1
      const id = `ann-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()

      this.db
        .prepare(
          `INSERT INTO design_annotations
           (id, project_id, design_id, target_version, pin_number, stable_id, element_label, dom_path,
            rel_x, rel_y, rel_w, rel_h, crop_data_url, comment, status, batch_id, task_id, resolved_in_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.designId,
          input.targetVersion,
          pinNumber,
          input.stableId.trim() || `pin-${String(pinNumber)}`,
          input.elementLabel.trim() || 'Element',
          input.domPath.trim(),
          input.relX,
          input.relY,
          input.relW,
          input.relH,
          input.cropDataUrl ?? null,
          comment,
          now,
          now,
        )

      const record: DesignAnnotationRecord = {
        id,
        projectId: input.projectId,
        designId: input.designId,
        targetVersion: input.targetVersion,
        pinNumber,
        stableId: input.stableId.trim() || `pin-${String(pinNumber)}`,
        elementLabel: input.elementLabel.trim() || 'Element',
        domPath: input.domPath.trim(),
        relX: input.relX,
        relY: input.relY,
        relW: input.relW,
        relH: input.relH,
        cropDataUrl: input.cropDataUrl ?? null,
        comment,
        status: 'draft',
        batchId: null,
        taskId: null,
        resolvedInVersion: null,
        createdAt: now,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'design_annotation',
        revision: pinNumber,
        summary: `Added annotation #${String(pinNumber)} on ${input.designId}@v${String(input.targetVersion)}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Update an existing draft annotation's comment text.
   * @param projectId - Project identifier.
   * @param annotationId - Annotation identifier.
   * @param comment - Updated user comment.
   * @returns Updated record or `undefined` if not found.
   */
  updateDesignAnnotationComment(projectId: string, annotationId: string, comment: string): DesignAnnotationRecord | undefined {
    const trimmed = comment.trim()
    if (trimmed === '') throw new Error('Annotation comment cannot be empty')
    const now = new Date().toISOString()
    const res = this.db
      .prepare('UPDATE design_annotations SET comment = ?, updated_at = ? WHERE project_id = ? AND id = ?')
      .run(trimmed, now, projectId, annotationId)
    if (res.changes === 0) return undefined
    const row = this.db
      .prepare('SELECT design_id, target_version FROM design_annotations WHERE project_id = ? AND id = ?')
      .get(projectId, annotationId) as { design_id: string; target_version: number } | undefined
    if (row === undefined) return undefined
    return this.listDesignAnnotations(projectId, row.design_id, row.target_version).find(a => a.id === annotationId)
  }

  /**
   * Delete one draft annotation pin.
   * @param projectId - Project identifier.
   * @param annotationId - Annotation identifier.
   * @returns Whether a row was removed.
   */
  deleteDesignAnnotation(projectId: string, annotationId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM design_annotations WHERE project_id = ? AND id = ? AND status = 'draft'")
      .run(projectId, annotationId)
    return res.changes > 0
  }

  /**
   * Clear all unsent draft annotations for one design version.
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @param targetVersion - Target design version.
   * @returns Number of draft annotations deleted.
   */
  clearDraftDesignAnnotations(projectId: string, designId: string, targetVersion: number): number {
    const res = this.db
      .prepare("DELETE FROM design_annotations WHERE project_id = ? AND design_id = ? AND target_version = ? AND status = 'draft'")
      .run(projectId, designId, targetVersion)
    return Number(res.changes)
  }

  /**
   * Submit draft pins, their linked task and the immutable revision pack atomically.
   * @param input - Validated revision scope, task brief and role budget.
   * @returns The three linked records, only after all writes succeed.
   */
  createDesignRevision(input: Pick<SubmitDesignAnnotationBatchInput, 'projectId' | 'designId' | 'targetVersion'>
    & Pick<CreateTaskInput, 'title' | 'goal' | 'acceptance'>
    & Pick<BuildPackInput, 'assigneeRoleId' | 'budgetTokens' | 'constraints'>): {
    task: TaskRecord
    pack: ContextPackRecord
    batch: ReturnType<CounterProjectStore['submitDesignAnnotationBatch']>
  } {
    return this.runTransaction(() => {
      const { projectId, designId, targetVersion, title, goal, acceptance, assigneeRoleId, budgetTokens } = input
      const sourceRef = 'design:' + designId + '@v' + String(targetVersion)
      const taskId = 'T-' + randomUUID().slice(0, 8)
      const batch = this.submitDesignAnnotationBatch({
        projectId, designId, targetVersion, taskId, actor: 'user', sourceRef: 'ui:design-panel', requestId: 'ann-submit:' + randomUUID(),
      })
      const task = this.createTask({
        projectId, id: taskId, title, goal, acceptance, actor: 'user', sourceRef, requestId: 'ann-task:' + batch.batchId,
      })
      const pack = this.buildContextPack({
        projectId, taskId, assigneeRoleId, budgetTokens, constraints: input.constraints ?? [],
        l2Refs: ['design:' + designId + '@' + String(targetVersion), 'design-batch:' + designId + ':' + batch.batchId],
        actor: 'user', sourceRef, requestId: 'ann-pack:' + batch.batchId,
      })
      return { task, pack, batch }
    })
  }

  /**
   * Submit a batch of draft annotations together (`发送` in Figure 1 floating dock).
   * @param input - Batch selection and optional linked revision task ID.
   * @returns Assigned batch ID and all submitted annotation records.
   */
  submitDesignAnnotationBatch(input: SubmitDesignAnnotationBatchInput): {
    readonly batchId: string
    readonly annotations: readonly DesignAnnotationRecord[]
  } {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId)
      if (existing !== undefined) {
        return existing as {
          readonly batchId: string
          readonly annotations: readonly DesignAnnotationRecord[]
        }
      }

      const drafts = this.listDesignAnnotations(input.projectId, input.designId, input.targetVersion)
        .filter(a => a.status === 'draft')
      const selected = input.annotationIds !== undefined && input.annotationIds.length > 0
        ? drafts.filter(a => input.annotationIds?.includes(a.id))
        : drafts
      if (selected.length === 0) {
        throw new Error('No draft annotations available to submit')
      }

      const batchId = `batch-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()
      const stmt = this.db.prepare(
        "UPDATE design_annotations SET status = 'submitted', batch_id = ?, task_id = COALESCE(?, task_id), updated_at = ? WHERE project_id = ? AND id = ?",
      )
      for (const item of selected) {
        stmt.run(batchId, input.taskId ?? null, now, input.projectId, item.id)
      }

      const updated = this.listDesignAnnotations(input.projectId, input.designId, input.targetVersion)
        .filter(a => a.batchId === batchId)
      const result = { batchId, annotations: updated }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: batchId,
        entityType: 'design_annotation_batch',
        revision: input.targetVersion,
        summary: `Submitted ${String(updated.length)} annotation(s) on ${input.designId}@v${String(input.targetVersion)}`,
        payload: result,
        now,
      })
      return result
    })
  }

  /**
   * Mark a submitted annotation batch as resolved in a newly published design version.
   * @param projectId - Project identifier.
   * @param designId - Design identifier.
   * @param batchId - Submitted batch identifier.
   * @param resolvedInVersion - New version that addressed the batch.
   * @returns Number of annotations updated.
   */
  resolveDesignAnnotationBatch(projectId: string, designId: string, batchId: string, resolvedInVersion: number): number {
    const now = new Date().toISOString()
    const res = this.db
      .prepare(
        "UPDATE design_annotations SET status = 'resolved', resolved_in_version = ?, updated_at = ? WHERE project_id = ? AND design_id = ? AND batch_id = ?",
      )
      .run(resolvedInVersion, now, projectId, designId, batchId)
    return Number(res.changes)
  }

  /**
   * Freeze a ready UI Design version as an immutable confirmed `asset_versions` record
   * (`design:<designId>` @ version) and flag any tasks still bound to older versions for review (R10).
   * @param input - Design identifier, version to confirm, and audit metadata.
   * @returns Updated draft, created asset version, and impacted task IDs.
   */
  confirmDesignVersion(input: ConfirmDesignVersionInput): DesignConfirmResult {
    return this.runTransaction(() => {
      const existing = this.findIdempotentResult(input.requestId)
      if (existing !== undefined) {
        return existing as DesignConfirmResult
      }

      const draft = this.getDesignDraft(input.projectId, input.designId)
      if (draft === undefined) {
        throw new Error(`Design draft not found: ${input.designId}`)
      }
      const ver = this.getDesignVersion(input.projectId, input.designId, input.version)
      if (ver === undefined) {
        throw new Error(`Design version not found: ${input.designId}@v${String(input.version)}`)
      }
      if (ver.buildStatus !== 'ready') {
        throw new Error(`Cannot confirm design ${input.designId}@v${String(input.version)}: build status is "${ver.buildStatus}"`)
      }

      const assetId = `design:${input.designId}`
      const now = new Date().toISOString()

      // Supersede any previously confirmed asset version for this design.
      this.db
        .prepare("UPDATE asset_versions SET state = 'superseded' WHERE project_id = ? AND id = ? AND state = 'confirmed'")
        .run(input.projectId, assetId)

      const existingAsset = this.db
        .prepare('SELECT version FROM asset_versions WHERE project_id = ? AND id = ? AND version = ?')
        .get(input.projectId, assetId, input.version) as { version: number } | undefined

      const assetSummary = input.summary?.trim() || `${draft.title} v${String(input.version)} (${draft.mode}): ${ver.summary}`
      const contentRef = `design://${input.designId}/v${String(input.version)}`
      const isStyle = draft.mode === 'style'
      const assetType: TimelineAssetKind = isStyle ? 'design-language' : 'design'
      const assetCategory: TimelineAssetCategory = isStyle ? 'design-system' : 'ui-design'
      const assetPlacement: TimelineAssetPlacement = isStyle ? 'global' : 'design'
      const assetBody: TimelineContentBlock[] = isStyle && ver.constraints.length > 0
        ? [{ kind: 'list', ordered: false, items: [...ver.constraints] }]
        : []
      const bodyJson = JSON.stringify(assetBody)

      if (existingAsset === undefined) {
        this.db
          .prepare(
            `INSERT INTO asset_versions
             (id, project_id, type, version, content_ref, hash, source, scope, state, summary,
              title, category, placement, body_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'project', 'confirmed', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            assetId, input.projectId, assetType, input.version, contentRef, ver.hash,
            input.sourceRef, assetSummary, draft.title, assetCategory, assetPlacement, bodyJson, now,
          )
      } else {
        this.db
          .prepare(
            `UPDATE asset_versions
             SET state = 'confirmed', type = ?, summary = ?, hash = ?, title = ?, category = ?, placement = ?, body_json = ?
             WHERE project_id = ? AND id = ? AND version = ?`,
          )
          .run(
            assetType, assetSummary, ver.hash, draft.title, assetCategory,
            assetPlacement, bodyJson, input.projectId, assetId, input.version,
          )
      }

      this.db
        .prepare('UPDATE design_drafts SET confirmed_version = ?, confirmed_asset_id = ?, updated_at = ? WHERE project_id = ? AND id = ?')
        .run(input.version, assetId, now, input.projectId, input.designId)

      const requestedTaskIds = [...new Set((input.bindTaskIds ?? []).map(id => id.trim()).filter(Boolean))]
      if (requestedTaskIds.length > 0) {
        const insertBinding = this.db.prepare(
          `INSERT OR IGNORE INTO task_assets (project_id, task_id, asset_id, asset_version, relation)
           VALUES (?, ?, ?, ?, 'design')`,
        )
        for (const taskId of requestedTaskIds) {
          if (this.getTask(input.projectId, taskId) === undefined) {
            throw new TimelineValidationError(`Unknown task: ${taskId}`)
          }
          insertBinding.run(input.projectId, taskId, assetId, input.version)
        }
      }

      // Report any tasks referencing an older version of this design asset as informational impacts
      // without forcing redundant `needs_review` flags onto active/completed tasks.
      const staleTaskRows = this.db
        .prepare(
          `SELECT DISTINCT ta.task_id
           FROM task_assets ta
           JOIN tasks t ON t.project_id = ta.project_id AND t.id = ta.task_id
           WHERE ta.project_id = ? AND ta.asset_id = ? AND ta.asset_version <> ?
             AND t.status IN ('running', 'pending_review', 'done')`,
        )
        .all(input.projectId, assetId, input.version) as Array<{ task_id: string }>
      const impactedTaskIds = staleTaskRows.map(r => r.task_id)

      const updatedDraft = this.getDesignDraft(input.projectId, input.designId)
      if (updatedDraft === undefined) {
        throw new Error(`Failed to read back confirmed design draft: ${input.designId}`)
      }
      const asset: AssetVersionRecord = {
        id: assetId,
        projectId: input.projectId,
        type: assetType,
        version: input.version,
        contentRef,
        hash: ver.hash,
        source: input.sourceRef,
        scope: 'project',
        state: 'confirmed',
        summary: assetSummary,
        title: draft.title,
        category: assetCategory,
        placement: assetPlacement,
        body: assetBody,
        createdAt: now,
      }
      const result: DesignConfirmResult = {
        draft: updatedDraft,
        asset,
        impactedTaskIds,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `${assetId}@${String(input.version)}`,
        entityType: 'design_confirm',
        revision: input.version,
        summary: `Confirmed ${draft.title} v${String(input.version)} (${String(impactedTaskIds.length)} impacted task(s))`,
        payload: result,
        now,
      })
      return result
    })
  }

  /**
   * Record or replace a verified code anchor attached to a Counter task (§6.4).
   * @param input - Anchor location, snippet/file hashes, optional symbol & Git revision.
   * @returns Persisted code anchor record.
   */
  upsertCodeAnchor(input: UpsertCodeAnchorInput): CodeAnchorRecord {
    const replay = this.findIdempotentResult(input.requestId) as CodeAnchorRecord | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      const task = this.getTask(input.projectId, input.taskId)
      if (task === undefined) {
        throw new Error(`Task not found in project ${input.projectId}: ${input.taskId}`)
      }
      const id = input.id?.trim() || `anc-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()
      const validity: AnchorValidity = input.validity ?? 'valid'
      const symbol = input.symbol ?? null
      const gitRev = input.gitRev ?? null
      const candidateNote = input.candidateNote ?? null

      this.db.prepare(
        `INSERT INTO code_anchors (
           id, project_id, task_id, path, symbol, start_line, end_line,
           snippet_hash, file_hash, git_rev, validity, candidate_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           path = excluded.path,
           symbol = excluded.symbol,
           start_line = excluded.start_line,
           end_line = excluded.end_line,
           snippet_hash = excluded.snippet_hash,
           file_hash = excluded.file_hash,
           git_rev = excluded.git_rev,
           validity = excluded.validity,
           candidate_note = excluded.candidate_note,
           updated_at = excluded.updated_at`,
      ).run(
        id,
        input.projectId,
        input.taskId,
        input.path,
        symbol,
        input.startLine,
        input.endLine,
        input.snippetHash,
        input.fileHash,
        gitRev,
        validity,
        candidateNote,
        now,
        now,
      )

      const record: CodeAnchorRecord = {
        id,
        projectId: input.projectId,
        taskId: input.taskId,
        path: input.path,
        symbol,
        startLine: input.startLine,
        endLine: input.endLine,
        snippetHash: input.snippetHash,
        fileHash: input.fileHash,
        gitRev,
        validity,
        candidateNote,
        createdAt: now,
        updatedAt: now,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'code_anchor',
        revision: 1,
        summary: `Anchored ${input.taskId} -> ${input.path}:${String(input.startLine)}-${String(input.endLine)}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Update a code anchor after R14 verification or relocation (or mark `pending_relocation`).
   * @param input - Anchor ID, new validity, and optional relocated coordinates/hashes.
   * @returns Updated code anchor record.
   */
  updateCodeAnchorValidity(input: UpdateCodeAnchorValidityInput): CodeAnchorRecord {
    const replay = this.findIdempotentResult(input.requestId) as CodeAnchorRecord | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      const existing = this.listCodeAnchors(input.projectId).find(a => a.id === input.anchorId)
      if (existing === undefined) {
        throw new Error(`Code anchor not found: ${input.anchorId}`)
      }
      const now = new Date().toISOString()
      const next: CodeAnchorRecord = {
        ...existing,
        path: input.path ?? existing.path,
        symbol: input.symbol !== undefined ? input.symbol : existing.symbol,
        startLine: input.startLine ?? existing.startLine,
        endLine: input.endLine ?? existing.endLine,
        snippetHash: input.snippetHash ?? existing.snippetHash,
        fileHash: input.fileHash ?? existing.fileHash,
        gitRev: input.gitRev !== undefined ? input.gitRev : existing.gitRev,
        validity: input.validity,
        candidateNote: input.candidateNote !== undefined ? input.candidateNote : existing.candidateNote,
        updatedAt: now,
      }
      this.db.prepare(
        `UPDATE code_anchors
         SET path = ?, symbol = ?, start_line = ?, end_line = ?,
             snippet_hash = ?, file_hash = ?, git_rev = ?, validity = ?, candidate_note = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`,
      ).run(
        next.path,
        next.symbol,
        next.startLine,
        next.endLine,
        next.snippetHash,
        next.fileHash,
        next.gitRev,
        next.validity,
        next.candidateNote,
        now,
        input.projectId,
        input.anchorId,
      )
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.anchorId,
        entityType: 'code_anchor',
        revision: 1,
        summary: `Anchor ${input.anchorId} -> ${next.validity} (${next.path}:${String(next.startLine)})`,
        payload: next,
        now,
      })
      return next
    })
  }

  /**
   * List code anchors within a single project, optionally filtered by task or validity.
   * @param projectId - Project identifier.
   * @param filter - Optional taskId and/or validity filter.
   * @returns Matching code anchor records.
   */
  listCodeAnchors(
    projectId: string,
    filter?: { readonly taskId?: string; readonly validity?: AnchorValidity },
  ): CodeAnchorRecord[] {
    const clauses = ['project_id = ?']
    const args: Array<string> = [projectId]
    if (filter?.taskId !== undefined) {
      clauses.push('task_id = ?')
      args.push(filter.taskId)
    }
    if (filter?.validity !== undefined) {
      clauses.push('validity = ?')
      args.push(filter.validity)
    }
    const rows = this.db
      .prepare(`SELECT * FROM code_anchors WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...args) as Array<{
      id: string
      project_id: string
      task_id: string
      path: string
      symbol: string | null
      start_line: number
      end_line: number
      snippet_hash: string
      file_hash: string
      git_rev: string | null
      validity: string
      candidate_note: string | null
      created_at: string
      updated_at: string
    }>
    return rows.map(row => ({
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      path: row.path,
      symbol: row.symbol,
      startLine: row.start_line,
      endLine: row.end_line,
      snippetHash: row.snippet_hash,
      fileHash: row.file_hash,
      gitRev: row.git_rev,
      validity: row.validity as AnchorValidity,
      candidateNote: row.candidate_note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  /**
   * List ONLY verified/relocated code anchors safe to inject into Context Packs (R14).
   * Anchors marked `pending_relocation` are strictly excluded.
   * @param projectId - Project identifier.
   * @param taskId - Optional task filter.
   * @returns Verified anchors only.
   */
  listValidCodeAnchors(projectId: string, taskId?: string): CodeAnchorRecord[] {
    return this.listCodeAnchors(projectId, taskId === undefined ? undefined : { taskId })
      .filter(a => a.validity === 'valid' || a.validity === 'relocated')
  }

  /**
   * Read explicit version pins without inheriting them from a parent task.
   * @param projectId - Owning project.
   * @param taskId - Exact task receiving the pin.
   * @returns Frozen asset identities and their documented reasons.
   */
  listTaskPins(projectId: string, taskId: string): Array<{ assetId: string; version: number; reason: string }> {
    return this.db.prepare(
      `SELECT asset_id AS assetId, pinned_version AS version, reason FROM task_constraint_exclusions
       WHERE project_id = ? AND task_id = ? AND pinned_version IS NOT NULL ORDER BY asset_id`,
    ).all(projectId, taskId) as Array<{ assetId: string; version: number; reason: string }>
  }

  /**
   * Explicitly exclude a task/module from future automatic impact updates of `assetId` (§6.2).
   * @param input - Project, task, asset ID, and documented exclusion reason.
   */
  excludeTaskFromConstraint(input: ExcludeTaskFromConstraintInput): void {
    this.runTransaction(() => {
      const reason = input.reason.trim()
      if (!reason) throw new TimelineValidationError('A version pin requires an explicit reason.')
      const replay = this.findIdempotentResult(input.requestId) as Partial<ExcludeTaskFromConstraintInput> | undefined
      if (replay !== undefined) {
        if (replay.projectId !== input.projectId || replay.taskId !== input.taskId || replay.assetId !== input.assetId
          || replay.expectedVersion !== input.expectedVersion || replay.reason !== reason) {
          throw new TimelineValidationError('Request ID already used for a different version pin.')
        }
        return
      }
      const task = this.getTask(input.projectId, input.taskId)
      if (task === undefined) throw new TimelineValidationError('Unknown task for version pin.')
      const asset = this.db.prepare(
        `SELECT version, allow_version_pin FROM asset_versions WHERE project_id = ? AND id = ?
         AND placement IN ('global', 'targeted') AND state = 'confirmed' ORDER BY version DESC LIMIT 1`,
      ).get(input.projectId, input.assetId) as { version: number; allow_version_pin: number } | undefined
      if (asset?.allow_version_pin !== 1) throw new TimelineValidationError('This rule does not permit version pins.')
      if (asset.version !== input.expectedVersion) {
        throw new RevisionConflictError(`asset:${input.assetId}`, input.expectedVersion, asset.version)
      }
      const ref = `asset:${input.assetId}@${String(asset.version)}`
      if (!this.resolveTaskConstraints(input.projectId, task).includes(ref)) {
        throw new TimelineValidationError('Only the currently applicable version can be pinned.')
      }
      const now = new Date().toISOString()
      this.db.prepare(
        `INSERT INTO task_constraint_exclusions (project_id, task_id, asset_id, reason, created_at, pinned_version)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, task_id, asset_id) DO UPDATE SET reason = excluded.reason,
           created_at = excluded.created_at, pinned_version = excluded.pinned_version`,
      ).run(input.projectId, input.taskId, input.assetId, reason, now, asset.version)
      this.appendChange({
        projectId: input.projectId, requestId: input.requestId, actor: input.actor, sourceRef: input.sourceRef,
        entityId: `${input.taskId}:${input.assetId}`, entityType: 'constraint_exclusion', revision: asset.version,
        summary: `Pinned ${ref} for ${input.taskId}: ${reason}`, payload: { ...input, reason }, now,
      })
    })
  }

  /**
   * Publish or update a confirmed project decision/constraint asset and propagate impacts across
   * directly bound, inherited and scope-matched tasks according to the `develop.md` §6.2 matrix:
   * - `planned`/`ready`: update active binding to the new version
   * - `running`: mark `needs_review = 1` (`input_stale`)
   * - `pending_review`: mark `needs_review = 1` (`review_invalidated`)
   * - `done`: preserve completed record and mark `needs_review = 1` (`marked_needs_review`)
   * - explicitly excluded modules: retain old binding with recorded exclusion reason.
   * @param input - Constraint change specification and command envelope.
   * @returns Created asset version, superseded version, per-task impacts, and active scope peers.
   */
  applyConstraintChange(input: ApplyConstraintChangeInput): ApplyConstraintChangeResult {
    const replay = this.findIdempotentResult(input.requestId) as ApplyConstraintChangeResult | undefined
    if (replay !== undefined) return replay

    return this.runTransaction(() => {
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const summary = input.summary.trim()
      if (summary === '') throw new TimelineValidationError('Asset summary must not be empty.')
      const kind = assertTimelineAssetKind(input.type)
      if (kind === 'design') {
        throw new TimelineValidationError('Design assets are created only through the UI Design confirm flow.')
      }
      const bindTaskIds = input.bindTaskIds ?? []
      const category = input.category === undefined
        ? defaultTimelineAssetCategory(kind)
        : assertTimelineAssetCategory(input.category)
      const placement = resolveTimelineAssetPlacement(kind, input.scope, input.placement, bindTaskIds.length > 0)
      const body = normalizeTimelineContentBlocks(input.body ?? [])
      const title = input.title?.trim() || summary.slice(0, 80) || input.assetId
      const now = new Date().toISOString()
      const prevRow = this.db
        .prepare(
          `SELECT version, placement, scope, allow_version_pin, conflicts_json FROM asset_versions
           WHERE project_id = ? AND id = ? AND state = 'confirmed'
           ORDER BY version DESC LIMIT 1`,
        )
        .get(input.projectId, input.assetId) as Pick<
          RawAssetRow, 'version' | 'placement' | 'scope' | 'allow_version_pin' | 'conflicts_json'
        > | undefined
      const supersededVersion = prevRow?.version ?? null
      const conflictsWith = conflictIds(input.conflictsWith === undefined
        ? JSON.parse(prevRow?.conflicts_json ?? '[]') : input.conflictsWith, input.assetId)
      if (conflictsWith.length > 0) {
        if (placement === 'library') throw new TimelineValidationError('Library assets cannot declare conflicts.')
        const findRule = this.db.prepare(
          "SELECT 1 FROM asset_versions WHERE project_id = ? AND id = ? AND state = 'confirmed' AND placement IN ('global', 'targeted')",
        )
        for (const id of conflictsWith) {
          if (!findRule.get(input.projectId, id)) throw new TimelineValidationError(`Unknown confirmed rule: ${id}`)
        }
      }
      const allowPin = input.allowVersionPin ?? (prevRow?.allow_version_pin === 1)
      if (allowPin && placement === 'library') throw new TimelineValidationError('Library assets cannot grant rule exceptions.')
      const revoked = new Map<string, number>()
      if (input.allowVersionPin === false || placement === 'library') {
        const pins = this.db.prepare(
          `SELECT task_id, pinned_version FROM task_constraint_exclusions
           WHERE project_id = ? AND asset_id = ? AND pinned_version IS NOT NULL`,
        ).all(input.projectId, input.assetId) as Array<{ task_id: string; pinned_version: number }>
        for (const pin of pins) revoked.set(pin.task_id, pin.pinned_version)
        this.db.prepare('DELETE FROM task_constraint_exclusions WHERE project_id = ? AND asset_id = ?')
          .run(input.projectId, input.assetId)
      }

      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM asset_versions WHERE project_id = ? AND id = ?')
        .get(input.projectId, input.assetId) as { max_ver: number }
      if (input.expectedVersion !== undefined && maxRow.max_ver !== input.expectedVersion) {
        throw new RevisionConflictError(`asset:${input.assetId}`, input.expectedVersion, maxRow.max_ver)
      }
      const newVersion = maxRow.max_ver + 1

      if (supersededVersion !== null) {
        this.db.prepare(
          `UPDATE asset_versions SET state = 'superseded'
           WHERE project_id = ? AND id = ? AND state = 'confirmed'`,
        ).run(input.projectId, input.assetId)
      }

      const contentRef = input.contentRef?.trim() || `asset://${input.assetId}@${String(newVersion)}`
      const contentHash = input.contentHash?.trim()
        || createHash('sha256')
          .update(`${input.assetId}:${input.scope}:${summary}:${JSON.stringify(body)}`)
          .digest('hex')
          .slice(0, 16)

      this.db.prepare(
        `INSERT INTO asset_versions
           (id, project_id, type, version, content_ref, hash, source, scope, state, summary,
            title, category, placement, body_json, created_at, allow_version_pin, conflicts_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.assetId,
        input.projectId,
        kind,
        newVersion,
        contentRef,
        contentHash,
        input.sourceRef,
        input.scope,
        summary,
        title,
        category,
        placement,
        JSON.stringify(body),
        now,
        allowPin ? 1 : 0,
        JSON.stringify(conflictsWith),
      )

      const asset: AssetVersionRecord = {
        ...conflictsWith.length > 0 ? { conflictsWith } : {},
        id: input.assetId,
        projectId: input.projectId,
        type: kind,
        version: newVersion,
        contentRef,
        hash: contentHash,
        source: input.sourceRef,
        scope: input.scope,
        state: 'confirmed',
        summary,
        title,
        category,
        placement,
        body,
        createdAt: now,
      }

      const tasks = this.listTasks(input.projectId)
      const byId = new Map(tasks.map(task => [task.id, task]))
      const bindings = this.db.prepare(
        `SELECT task_id, MAX(asset_version) AS version FROM task_assets
         WHERE project_id = ? AND asset_id = ? GROUP BY task_id`,
      ).all(input.projectId, input.assetId) as Array<{ task_id: string; version: number }>
      const existing = new Map(bindings.map(row => [row.task_id, row.version]))
      const requested = new Set(bindTaskIds)
      const exclusions = new Map<string, string>()
      const exclRows = this.db
        .prepare('SELECT task_id, reason FROM task_constraint_exclusions WHERE project_id = ? AND asset_id = ? AND pinned_version IS NOT NULL')
        .all(input.projectId, input.assetId) as Array<{ task_id: string; reason: string }>
      for (const row of exclRows) exclusions.set(row.task_id, row.reason)

      const insertBinding = this.db.prepare(
        `INSERT INTO task_assets (project_id, task_id, asset_id, asset_version, relation)
         VALUES (?, ?, ?, ?, 'constraint')`,
      )
      for (const id of requested) {
        if (!byId.has(id)) throw new TimelineValidationError(`Unknown task: ${id}`)
        if (!existing.has(id) && !exclusions.has(id)) insertBinding.run(input.projectId, id, input.assetId, newVersion)
      }

      const impacts: ConstraintImpactItem[] = []
      const isNewAsset = supersededVersion === null
      const canTaintDoneByScope = input.retroactive === true
        || (!isNewAsset && (kind === 'rule' || kind === 'spec' || kind === 'architecture'))
      for (const task of tasks) {
        if (task.ephemeral) continue
        const taskStatus = task.status
        const direct = existing.get(task.id)
        const excludedReason = exclusions.get(task.id)
        let previousVersion: number | null = direct ?? null
        if (direct === undefined) {
          // Brand-new v1 rules/decisions never retroactively taint already-accepted `done` tasks
          // unless explicitly bound via `bindTaskIds` or marked `retroactive: true`.
          if (taskStatus === 'done' && !requested.has(task.id) && !canTaintDoneByScope) continue
          // Implicit scope never creates a permanent task binding. Re-evaluate both sides of a scope change.
          if (taskStatus !== 'running' && taskStatus !== 'pending_review' && taskStatus !== 'done') continue
          let applied = revoked.has(task.id) || (prevRow !== undefined && matchesConstraintScope(prevRow, task))
          let applies = matchesConstraintScope(asset, task) || requested.has(task.id)
          const seen = new Set<string>()
          let parent = task.parentId
          while (parent !== null) {
            if (seen.has(parent)) throw new CycleDetectedError('parent', parent)
            seen.add(parent)
            if (existing.has(parent)) applied = true
            if (existing.has(parent) || (requested.has(parent) && !exclusions.has(parent))) applies = true
            parent = byId.get(parent)?.parentId ?? null
          }
          if (!applied && !applies) continue
          previousVersion = revoked.get(task.id) ?? (applied ? supersededVersion : null)
        }
        if (excludedReason !== undefined) {
          impacts.push({
            taskId: task.id,
            taskTitle: task.title,
            taskStatus,
            previousVersion,
            newVersion,
            disposition: 'excluded',
            reason: excludedReason,
          })
          continue
        }

        let disposition: ConstraintImpactDisposition
        let reason: string
        if (taskStatus === 'planned' || taskStatus === 'ready') {
          this.db.prepare(
            `UPDATE task_assets SET asset_version = ?
             WHERE project_id = ? AND task_id = ? AND asset_id = ? AND asset_version = ?`,
          ).run(newVersion, input.projectId, task.id, input.assetId, previousVersion)
          disposition = 'updated_binding'
          reason = 'Not started yet; updated active constraint binding to the new version.'
        } else if (input.retroactive === true) {
          this.db.prepare(
            'UPDATE tasks SET needs_review = 1, updated_at = ? WHERE project_id = ? AND id = ?',
          ).run(now, input.projectId, task.id)
          if (taskStatus === 'running') {
            disposition = 'input_stale'
            reason = 'Retroactive constraint update flagged in-flight task for review.'
          } else if (taskStatus === 'pending_review') {
            disposition = 'review_invalidated'
            reason = 'Retroactive constraint update invalidated prior review.'
          } else {
            disposition = 'marked_needs_review'
            reason = 'Retroactive constraint update flagged completed task for follow-up.'
          }
        } else {
          // Lightweight Timeline lifecycle: do not taint active or completed tasks unless
          // `retroactive: true` is explicitly requested; update the binding reference cleanly.
          if (previousVersion !== null) {
            this.db.prepare(
              `UPDATE task_assets SET asset_version = ?
               WHERE project_id = ? AND task_id = ? AND asset_id = ? AND asset_version = ?`,
            ).run(newVersion, input.projectId, task.id, input.assetId, previousVersion)
          }
          disposition = 'updated_binding'
          reason = 'Recorded constraint update without forcing redundant task re-review.'
        }

        impacts.push({
          taskId: task.id,
          taskTitle: task.title,
          taskStatus,
          previousVersion,
          newVersion,
          disposition,
          reason,
        })
      }

      const activeScopeAssets = this.listAssets(input.projectId).filter(
        a => a.state === 'confirmed' && a.scope === input.scope && a.id !== input.assetId,
      )

      const result: ApplyConstraintChangeResult = {
        asset,
        supersededVersion,
        impacts,
        activeScopeAssets,
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `${input.assetId}@${String(newVersion)}`,
        entityType: 'constraint_change',
        revision: newVersion,
        summary: `Applied ${input.assetId}@v${String(newVersion)} (${String(impacts.length)} task impact(s))`,
        payload: result,
        now,
      })
      return result
    })
  }

  /**
   * List persisted Timeline phase metadata for a project in display order.
   * @param projectId - Project identifier.
   * @returns Ordered phase records.
   */
  getTimelinePhases(projectId: string): TimelinePhaseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, phase_key, title, summary, prerequisite, exit_criteria, sort_order, created_at, updated_at
         FROM timeline_phases WHERE project_id = ? ORDER BY sort_order ASC, phase_key ASC`,
      )
      .all(projectId) as RawTimelinePhaseRow[]
    return rows.map(mapTimelinePhaseRow)
  }

  /**
   * Create or update Timeline phase metadata with idempotency and audit logging.
   * @param input - Phase key, descriptive fields, order, and command envelope.
   * @returns Persisted phase record.
   */
  upsertTimelinePhase(input: UpsertTimelinePhaseInput): TimelinePhaseRecord {
    const replay = this.findIdempotentResult(input.requestId) as TimelinePhaseRecord | undefined
    if (replay !== undefined) return replay
    const phaseKey = input.phaseKey.trim()
    if (phaseKey === '') throw new TimelineValidationError('Timeline phase key must not be empty.')
    return this.runTransaction(() => {
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const existing = this.getTimelinePhases(input.projectId).find(item => item.key === phaseKey)
      const now = new Date().toISOString()
      const record: TimelinePhaseRecord = {
        projectId: input.projectId,
        key: phaseKey,
        title: input.title?.trim() || existing?.title || phaseKey,
        summary: input.summary ?? existing?.summary ?? '',
        prerequisite: input.prerequisite ?? existing?.prerequisite ?? '',
        exitCriteria: input.exitCriteria ?? existing?.exitCriteria ?? '',
        sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      this.db.prepare(
        `INSERT INTO timeline_phases
           (project_id, phase_key, title, summary, prerequisite, exit_criteria, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, phase_key) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           prerequisite = excluded.prerequisite,
           exit_criteria = excluded.exit_criteria,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
      ).run(
        record.projectId,
        record.key,
        record.title,
        record.summary,
        record.prerequisite,
        record.exitCriteria,
        record.sortOrder,
        record.createdAt,
        record.updatedAt,
      )
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: `phase:${phaseKey}`,
        entityType: 'timeline_phase',
        revision: 1,
        summary: `Saved Timeline phase ${phaseKey}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Bind a verification decision to the current revision, requirements, dependencies and execution.
   * @param projectId - Project owning the task.
   * @param taskId - Task to verify.
   * @returns Review challenge for a completed or pending-review task, or undefined when not eligible.
   */
  getTaskReview(projectId: string, taskId: string): TaskReviewEvidence | undefined {
    const task = this.getTask(projectId, taskId)
    if (task === undefined || !(task.status === 'pending_review' || (task.status === 'done' && task.needsReview))) return undefined
    const dependencies = task.dependsOn.map(id => this.getTask(projectId, id))
    if (dependencies.some(item => item?.status !== 'done' || item.needsReview)) return undefined
    const runs = this.listRuns(projectId, taskId)
    if (runs.some(run => ['queued', 'running', 'waiting_input'].includes(run.status))) return undefined
    const run = runs.at(-1)
    if (run && run.status !== 'succeeded') return undefined
    if (run?.resultJson) {
      const result = JSON.parse(run.resultJson) as { delivery?: { issues?: unknown }; integrationPending?: boolean; integrated?: boolean }
      if (result.integrated === false || result.integrationPending
        || (result.delivery && (!Array.isArray(result.delivery.issues) || result.delivery.issues.length))) return undefined
    }
    const { entries: constraints, conflicts } = this.getTaskConstraintDetails(projectId, task)
    if (conflicts.length > 0) return undefined
    const key = createHash('sha256').update(JSON.stringify({
      task, workspaceKey: this.workspaceKey(projectId), checkout: this.currentCheckout(projectId),
      constraints, pins: this.listTaskPins(projectId, taskId),
      dependencies: dependencies.map(item => item?.revision), run,
    })).digest('hex')
    return { key, revision: task.revision, runId: run?.id ?? null, assetRefs: constraints.filter(item => item.startsWith('asset:')) }
  }

  private acceptReview(input: RecordTimelineEventInput, taskId: string, now: string): TaskReviewEvidence {
    const task = this.getTask(input.projectId, taskId)
    if (task === undefined) {
      throw new TimelineValidationError(`Task not found: ${taskId}`)
    }
    const existingReview = this.getTaskReview(input.projectId, taskId)
    const runs = this.listRuns(input.projectId, taskId)
    const latestRun = runs.at(-1)
    const { entries: constraints } = this.getTaskConstraintDetails(input.projectId, task)
    const row = this.db.prepare(
      `UPDATE tasks SET needs_review = 0, status = 'done', revision = revision + 1, updated_at = ?
       WHERE project_id = ? AND id = ? RETURNING *`,
    ).get(now, input.projectId, taskId) as RawTaskRow | undefined
    if (row === undefined) throw new TimelineValidationError('Review could not update the task.')
    this.appendChange({
      projectId: input.projectId, requestId: `review-task:${input.requestId}`, actor: input.actor, sourceRef: input.sourceRef,
      entityId: taskId, entityType: 'task', revision: row.revision, summary: input.summary.trim(), payload: mapTaskRow(row), now,
    })
    return existingReview ?? {
      key: input.reviewKey?.trim() || `accepted-${String(row.revision)}`,
      revision: row.revision,
      runId: latestRun?.id ?? null,
      assetRefs: constraints.filter(item => item.startsWith('asset:')),
    }
  }

  /**
   * Append an explicit history or acceptance event to the chronological Timeline.
   * @param input - Event fields, optional timestamp/task/asset references, and command envelope.
   * @returns Persisted event record.
   */
  recordTimelineEvent(input: RecordTimelineEventInput): TimelineEventRecord {
    return this.runTransaction(() => {
      const replay = this.findIdempotentResult(input.requestId, 'timeline_event') as TimelineEventRecord | undefined
      if (replay !== undefined) {
        if (replay.projectId !== input.projectId || replay.taskId !== (input.taskId?.trim() || null)
          || replay.kind !== input.kind || replay.review?.key !== input.reviewKey || replay.summary !== input.summary.trim()) {
          throw new TimelineValidationError('Request ID already used for different Timeline evidence.')
        }
        return replay
      }
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const title = input.title.trim()
      const summary = input.summary.trim()
      if (title === '') throw new TimelineValidationError('Timeline event title must not be empty.')
      if (summary === '') throw new TimelineValidationError('Timeline event summary must not be empty.')
      const occurredAt = this.parseTimelineOccurredAt(input.occurredAt)
      const taskId = input.taskId?.trim() || null
      if (taskId !== null && this.getTask(input.projectId, taskId) === undefined) {
        throw new TimelineValidationError(`Timeline event task not found: ${taskId}`)
      }
      const assetId = input.assetId?.trim() || null
      if (assetId !== null) {
        const assetRow = this.db
          .prepare('SELECT 1 AS present FROM asset_versions WHERE project_id = ? AND id = ? LIMIT 1')
          .get(input.projectId, assetId)
        const designId = assetId.startsWith('design:') ? assetId.slice('design:'.length) : null
        const designPresent = designId === null ? undefined : this.getDesignDraft(input.projectId, designId)
        if (assetRow === undefined && designPresent === undefined) {
          throw new TimelineValidationError(`Timeline event asset not found: ${assetId}`)
        }
      }
      const id = input.id?.trim() || `evt-${randomUUID().slice(0, 8)}`
      const duplicate = this.db
        .prepare('SELECT 1 AS present FROM timeline_events WHERE id = ? LIMIT 1')
        .get(id)
      if (duplicate !== undefined) {
        throw new TimelineValidationError(`Timeline event id already exists: ${id}`)
      }
      const now = new Date().toISOString()
      let review: TaskReviewEvidence | undefined
      if (input.reviewKey !== undefined) {
        if (input.kind !== 'acceptance' || taskId === null || input.occurredAt !== undefined || input.status !== 'done') {
          throw new TimelineValidationError('Task review requires a current acceptance event.')
        }
        review = this.acceptReview(input, taskId, now)
      }
      const record: TimelineEventRecord = {
        ...review === undefined ? {} : { review },
        id,
        projectId: input.projectId,
        kind: input.kind,
        title,
        summary,
        occurredAt,
        phase: input.phase?.trim() ?? '',
        taskId,
        assetId,
        roleId: input.roleId?.trim() || null,
        gitRev: input.gitRev?.trim() || null,
        status: input.status?.trim() || null,
        createdAt: now,
      }
      this.db.prepare(
        `INSERT INTO timeline_events
           (id, project_id, kind, title, summary, occurred_at, phase, task_id, asset_id, role_id, git_rev, status, created_at,
            review_key, reviewed_revision, review_run_id, review_refs_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.projectId,
        record.kind,
        record.title,
        record.summary,
        record.occurredAt,
        record.phase,
        record.taskId,
        record.assetId,
        record.roleId,
        record.gitRev,
        record.status,
        record.createdAt,
        review?.key ?? null,
        review?.revision ?? null,
        review?.runId ?? null,
        review === undefined ? null : JSON.stringify(review.assetRefs),
      )
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: id,
        entityType: 'timeline_event',
        revision: 1,
        summary: `Recorded ${input.kind} event: ${title}`,
        payload: record,
        now,
      })
      return record
    })
  }

  /**
   * Load the latest acceptance records using the project/task index.
   * @param projectId - Project owning the task.
   * @param taskId - Exact task ID.
   * @param limit - Maximum number of events, newest first.
   * @returns Acceptance evidence for this task only.
   */
  listTaskEvidence(projectId: string, taskId: string, limit: number): TimelineEventRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TimelineValidationError('Invalid evidence limit.')
    const rows = this.db.prepare(
      `SELECT * FROM timeline_events WHERE project_id = ? AND task_id = ? AND kind = 'acceptance'
       ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT ?`,
    ).all(projectId, taskId, limit) as RawTimelineEventRow[]
    return rows.map(mapTimelineEventRow)
  }

  /**
   * List persisted Timeline events for a project ordered oldest first.
   * @param projectId - Project identifier.
   * @param kind - Optional filter for history or acceptance events.
   * @returns Ordered event records.
   */
  listTimelineEvents(projectId: string, kind?: 'history' | 'acceptance'): TimelineEventRecord[] {
    const rows = kind === undefined
      ? this.db
        .prepare(
          `SELECT * FROM timeline_events WHERE project_id = ?
           ORDER BY occurred_at ASC, created_at ASC, id ASC`,
        )
        .all(projectId) as RawTimelineEventRow[]
      : this.db
        .prepare(
          `SELECT * FROM timeline_events WHERE project_id = ? AND kind = ?
           ORDER BY occurred_at ASC, created_at ASC, id ASC`,
        )
        .all(projectId, kind) as RawTimelineEventRow[]
    return rows.map(mapTimelineEventRow)
  }

  private parseTimelineOccurredAt(value: string | undefined): string {
    if (value === undefined) return new Date().toISOString()
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) {
      throw new TimelineValidationError(`Timeline event occurredAt is not a valid date: ${value}`)
    }
    return parsed.toISOString()
  }

  /**
   * Clear all Timeline content for one project while preserving Flow versions, AI bindings, and audit history.
   * @param input - Project identifier, reason, and command envelope.
   */
  clearProjectTimelineData(input: ClearProjectTimelineDataInput): void {
    const replay = this.findIdempotentResult(input.requestId)
    if (replay !== undefined) return
    const reason = input.reason.trim()
    if (reason === '') throw new TimelineValidationError('Timeline reset reason must not be empty.')
    this.runTransaction(() => {
      if (this.getProject(input.projectId) === undefined) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const now = new Date().toISOString()
      const tables = [
        'runs',
        'packs',
        'design_annotations',
        'design_versions',
        'design_drafts',
        'code_anchors',
        'task_constraint_exclusions',
        'task_assets',
        'tasks',
        'timeline_events',
        'timeline_phases',
        'asset_versions',
      ]
      for (const table of tables) {
        this.db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(input.projectId)
      }
      this.appendChange({
        projectId: input.projectId,
        requestId: input.requestId,
        actor: input.actor,
        sourceRef: input.sourceRef,
        entityId: input.projectId,
        entityType: 'timeline_reset',
        revision: 1,
        summary: `Cleared project Timeline content: ${reason}`,
        payload: { projectId: input.projectId, reason },
        now,
      })
    })
  }

  /**
   * Build the complete read-only Timeline 4.0 projection for a project (R01).
   * Joins classified asset versions, explicit bindings, phase metadata, code anchors,
   * execution runs, and chronological history/acceptance events.
   * @param projectId - Project identifier.
   * @returns Immutable {@link TimelineSnapshot}.
   */
  getTimelineSnapshot(projectId: string): TimelineSnapshot {
    const project = this.getProject(projectId)
    if (project === undefined) {
      throw new Error(`Project not found: ${projectId}`)
    }
    const allAssets = this.listAssets(projectId)
    const allStoredTasks = this.listTasks(projectId)
    const allTasks = allStoredTasks.filter(task => !task.ephemeral)
    const allAnchors = this.listCodeAnchors(projectId)
    const phaseRecords = this.getTimelinePhases(projectId)
    const planSummary = phaseRecords.find(item => item.key === '__plan__')?.summary ?? ''
    const visiblePhaseRecords = phaseRecords.filter(item => item.key !== '__plan__')
    const allBindings = this.db
      .prepare('SELECT project_id, task_id, asset_id, asset_version, relation FROM task_assets WHERE project_id = ?')
      .all(projectId) as Array<{
      project_id: string
      task_id: string
      asset_id: string
      asset_version: number
      relation: string
    }>

    const bindingsByTask = new Map<string, TaskAssetBinding[]>()
    const taskIdsByAsset = new Map<string, Set<string>>()
    const linkCausal = (taskId: string, assetId: string, assetVersion: number, relation: string): void => {
      const existing = bindingsByTask.get(taskId) ?? []
      if (existing.some(binding => binding.assetId === assetId)) return
      existing.push({ projectId, taskId, assetId, assetVersion, relation })
      bindingsByTask.set(taskId, existing)
      const set = taskIdsByAsset.get(assetId) ?? new Set<string>()
      set.add(taskId)
      taskIdsByAsset.set(assetId, set)
    }
    for (const row of allBindings) {
      linkCausal(row.task_id, row.asset_id, row.asset_version, row.relation)
    }

    for (const item of this.listDesignDrafts(projectId)) {
      const { draft } = item
      if (draft.latestVersion <= 0) continue
      const assetId = `design:${draft.id}`
      for (const annotation of this.listDesignAnnotations(projectId, draft.id)) {
        if (annotation.taskId !== null && annotation.taskId !== '') {
          linkCausal(annotation.taskId, assetId, annotation.targetVersion, 'design_annotation')
        }
      }
    }

    const anchorsByTask = new Map<string, CodeAnchorRecord[]>()
    for (const anchor of allAnchors) {
      const list = anchorsByTask.get(anchor.taskId) ?? []
      list.push(anchor)
      anchorsByTask.set(anchor.taskId, list)
    }

    const groupedAssets = new Map<string, AssetVersionRecord[]>()
    for (const version of allAssets) {
      const list = groupedAssets.get(version.id) ?? []
      list.push(version)
      groupedAssets.set(version.id, list)
    }

    const assets: TimelineAssetNode[] = []
    const addStoredAsset = (assetId: string, versions: AssetVersionRecord[]): void => {
      const sorted = [...versions].sort((a, b) => b.version - a.version)
      const latest = assetId.startsWith('design:') ? sorted.find(item => item.state === 'confirmed') ?? sorted[0] : sorted[0]
      if (latest === undefined) return
      const previous = sorted.find(item => item !== latest)
      const designId = assetId.startsWith('design:') ? assetId.slice('design:'.length) : undefined
      const draft = designId === undefined ? undefined : this.getDesignDraft(projectId, designId)
      const annotationCount = designId === undefined
        ? undefined
        : this.listDesignAnnotations(projectId, designId).length
      const linkedTaskIds = [...(taskIdsByAsset.get(assetId) ?? [])]
      assets.push({
        id: assetId,
        title: latest.title,
        type: latest.type,
        category: latest.category,
        placement: latest.placement,
        latestVersion: latest.version,
        state: latest.state,
        scope: latest.scope,
        summary: latest.summary,
        body: latest.body,
        previousSummary: previous?.summary ?? null,
        source: latest.source,
        contentRef: latest.contentRef,
        createdAt: latest.createdAt,
        versions: sorted,
        linkedTaskIds,
        arrowTaskIds: timelineArrowTaskIds(latest.placement, linkedTaskIds),
        ...designId === undefined ? {} : { designId },
        ...draft === undefined ? {} : { designMode: draft.mode },
        ...annotationCount === undefined ? {} : { annotationCount },
      })
    }
    // Include recent drafts and linked versions even when the project already has a confirmed asset.
    for (const { draft } of this.listDesignDrafts(projectId)) {
      if (draft.latestVersion <= 0) continue
      const assetId = 'design:' + draft.id
      const stored = groupedAssets.get(assetId) ?? []
      const detail = this.getDesignDetail(projectId, draft.id)
      const mappedVersions: AssetVersionRecord[] = (detail?.versions ?? []).map(version => ({
        id: assetId,
        projectId,
        type: 'design',
        version: version.version,
        contentRef: `design://${draft.id}@${String(version.version)}`,
        hash: version.hash,
        source: `role:${version.authorRoleId}`,
        scope: 'project',
        state: version.confirmed ? 'confirmed' : 'draft',
        summary: version.summary || draft.title,
        title: draft.title,
        category: 'ui-design',
        placement: 'design',
        body: [],
        createdAt: version.createdAt,
      }))
      groupedAssets.set(assetId, [...stored, ...mappedVersions.filter(item => !stored.some(row => row.version === item.version))])
    }
    for (const [assetId, versions] of groupedAssets.entries()) addStoredAsset(assetId, versions)

    assets.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const assetSections: TimelineSnapshot['assetSections'] = {
      globalConstraints: assets.filter(asset => asset.placement === 'global'),
      targetedConstraints: assets.filter(asset => asset.placement === 'targeted'),
      library: assets.filter(asset => asset.placement === 'library'),
      designs: assets.filter(asset => asset.placement === 'design'),
    }

    const rules = allAssets.filter(row => row.placement === 'global' || row.placement === 'targeted')
      .sort((a, b) => a.version - b.version)
    const taskIndex = new Map(allTasks.map(task => [task.id, task]))
    const linksFor = (task: TaskRecord): NonNullable<TimelineTaskNode['links']> => {
      const pins = new Map(this.listTaskPins(projectId, task.id).map(pin => [pin.assetId, pin]))
      const bound = new Map<string, TaskAssetBinding>()
      const seen = new Set<string>()
      let cursor: TaskRecord | undefined = task
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id)
        for (const binding of bindingsByTask.get(cursor.id) ?? []) {
          if (!bound.has(binding.assetId)) bound.set(binding.assetId, binding)
        }
        cursor = cursor.parentId === null ? undefined : taskIndex.get(cursor.parentId)
      }
      const selected = applicableRules(rules, task, bound, new Map([...pins].map(([id, pin]) => [id, pin.version])))
      const conflicts = new Map<string, Set<string>>()
      for (const rule of selected.values()) {
        for (const other of rule.conflictsWith ?? []) {
          if (!selected.has(other)) continue
          for (const [id, peer] of [[rule.id, other], [other, rule.id]] as const) {
            const peers = conflicts.get(id) ?? new Set<string>()
            peers.add(peer)
            conflicts.set(id, peers)
          }
        }
      }
      return [...new Set([...bound.keys(), ...selected.keys()])].map((assetId) => {
        const pin = pins.get(assetId)
        const binding = bound.get(assetId)
        const rule = selected.get(assetId)
        const version = rule?.version ?? binding?.assetVersion
        if (version === undefined) throw new TimelineValidationError('Missing linked asset version')
        return {
          assetId, version,
          origin: pin ? 'pinned' : !binding ? 'scope' : binding.taskId === task.id ? 'direct' : 'inherited',
          source: pin?.reason ?? binding?.taskId ?? rule?.scope ?? '',
          conflicts: [...(conflicts.get(assetId) ?? [])],
        }
      })
    }
    const tasks: TimelineTaskNode[] = allTasks.map((task) => {
      const runs = this.listRuns(projectId, task.id)
      const latestRun = runs.at(-1)
      return {
        task,
        links: linksFor(task),
        bindings: bindingsByTask.get(task.id) ?? [],
        anchors: anchorsByTask.get(task.id) ?? [],
        ...latestRun === undefined ? {} : { latestRun },
        runCount: runs.length,
      }
    })

    const inferPhaseKey = (node: TimelineTaskNode): string => {
      if (node.task.phase !== '') return node.task.phase
      const isDesign = node.latestRun?.roleId === 'ui-designer'
        || node.bindings.some(binding => binding.assetId.startsWith('design:'))
        || /设计|样板|布局|视觉|批注|圆角|ui|design/iu.test(node.task.title)
      if (isDesign) return '__design__'
      return '__core__'
    }
    const tasksByPhase = new Map<string, TimelineTaskNode[]>()
    for (const node of tasks) {
      const key = inferPhaseKey(node)
      const list = tasksByPhase.get(key) ?? []
      list.push(node)
      tasksByPhase.set(key, list)
    }
    const phaseOrder: string[] = []
    for (const record of visiblePhaseRecords) {
      if (!phaseOrder.includes(record.key)) phaseOrder.push(record.key)
    }
    for (const key of tasksByPhase.keys()) {
      if (!phaseOrder.includes(key)) phaseOrder.push(key)
    }
    if (phaseOrder.length === 0 && assets.length > 0) {
      phaseOrder.push('__design__')
      tasksByPhase.set('__design__', [])
    }
    const phaseRecordByKey = new Map(visiblePhaseRecords.map(record => [record.key, record]))

    const phases: TimelinePhaseGroup[] = phaseOrder.map((key, index) => {
      const phaseTasks = tasksByPhase.get(key) ?? []
      const phaseTaskIdSet = new Set(phaseTasks.map(node => node.task.id))
      const phaseAssets = assets.filter(asset =>
        asset.arrowTaskIds.some(taskId => phaseTaskIdSet.has(taskId)))
      const doneCount = phaseTasks.filter(node => node.task.status === 'done').length
      const activeTotalCount = phaseTasks.filter(node => node.task.status !== 'cancelled').length
      const runningCount = phaseTasks.filter(node => node.task.status === 'running').length
      const reviewCount = phaseTasks.filter(node =>
        node.task.needsReview || node.task.status === 'pending_review').length
      let status: TimelinePhaseGroup['status']
      if (runningCount > 0) status = 'active'
      else if (reviewCount > 0) status = 'needs_review'
      else if (activeTotalCount > 0 && doneCount === activeTotalCount) status = 'completed'
      else if (doneCount > 0) status = 'active'
      else status = 'planned'
      const record = phaseRecordByKey.get(key)
      let fallbackLabel = key
      if (key === '__design__') fallbackLabel = '视觉方向与原型'
      else if (key === '__core__') fallbackLabel = '核心实现与演进'
      return {
        key,
        index: index + 1,
        label: record?.title ?? fallbackLabel,
        summary: record?.summary ?? '',
        prerequisite: record?.prerequisite ?? '',
        exitCriteria: record?.exitCriteria ?? '',
        status,
        doneCount,
        totalCount: activeTotalCount,
        assets: phaseAssets,
        tasks: phaseTasks,
      }
    })

    const eventRecords = this.listTimelineEvents(projectId)
    const implementationTimeline: TimelineImplementationEvent[] = []
    for (const event of eventRecords) {
      implementationTimeline.push({
        ...event.review === undefined ? {} : { review: event.review },
        id: event.id,
        kind: event.kind,
        title: event.title,
        summary: event.summary,
        occurredAt: event.occurredAt,
        phase: event.phase,
        taskId: event.taskId,
        assetId: event.assetId,
        roleId: event.roleId,
        gitRev: event.gitRev,
        status: event.status,
      })
    }
    const explicitAcceptanceTaskIds = new Set(
      eventRecords
        .filter(event => event.kind === 'acceptance' && event.taskId !== null)
        .map(event => event.taskId ?? ''),
    )
    for (const task of allTasks) {
      for (const run of this.listRuns(projectId, task.id)) {
        implementationTimeline.push({
          id: `execution:${run.id}`,
          kind: 'execution',
          title: `${task.id} · ${run.roleId} · ${run.status}`,
          summary: run.summary.trim() !== '' ? run.summary : `Attempt ${String(run.attempt)} ${run.status}`,
          occurredAt: run.updatedAt,
          phase: task.phase,
          taskId: task.id,
          assetId: null,
          roleId: run.roleId,
          gitRev: task.gitCheckpoint,
          status: run.status,
        })
      }
      if (task.status === 'done' && !explicitAcceptanceTaskIds.has(task.id)) {
        implementationTimeline.push({
          id: `completion:${task.id}`,
          kind: 'history',
          title: `Completed ${task.id}: ${task.title}`,
          summary: `Task ${task.id} completed.`,
          occurredAt: task.updatedAt,
          phase: task.phase,
          taskId: task.id,
          assetId: null,
          roleId: null,
          gitRev: task.gitCheckpoint,
          status: 'done',
        })
      }
    }
    implementationTimeline.sort((a, b) =>
      a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id))

    const anchorsByModule = new Map<string, CodeAnchorRecord[]>()
    for (const anchor of allAnchors) {
      const segments = anchor.path.replaceAll('\\', '/').split('/').filter(Boolean)
      const moduleKey = segments.length >= 2
        ? `${segments[0] ?? ''}/${segments[1] ?? ''}`
        : (segments[0] ?? '.')
      const list = anchorsByModule.get(moduleKey) ?? []
      list.push(anchor)
      anchorsByModule.set(moduleKey, list)
    }
    const modules: TimelineModuleNode[] = [...anchorsByModule.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([module, moduleAnchors]) => ({
        module,
        anchorCount: moduleAnchors.length,
        validCount: moduleAnchors.filter(anchor =>
          anchor.validity === 'valid' || anchor.validity === 'relocated').length,
        pendingCount: moduleAnchors.filter(anchor => anchor.validity === 'pending_relocation').length,
        anchors: moduleAnchors,
      }))

    const changes = this.listChangesSince(projectId, 0)
    const recentChanges = changes.slice(-20).reverse()
    const revisions = changes.map(({ seq, actor, entityId, entityType, revision, summary, createdAt }) =>
      ({ seq, actor, entityId, entityType, revision, summary, createdAt }))
    const nonCancelledTasks = allTasks.filter(task => task.status !== 'cancelled')
    const runningTasks = nonCancelledTasks.filter(task => task.status === 'running').length
    const doneTasks = nonCancelledTasks.filter(task => task.status === 'done').length
    const needsReviewTasks = nonCancelledTasks.filter(task => task.needsReview).length
    const validAnchors = allAnchors.filter(anchor =>
      anchor.validity === 'valid' || anchor.validity === 'relocated').length
    const pendingAnchors = allAnchors.filter(anchor => anchor.validity === 'pending_relocation').length
    const confirmedAssets = assets.filter(asset => asset.state === 'confirmed').length

    let currentPhase = 'discovery'
    if (runningTasks > 0) currentPhase = 'executing'
    else if (needsReviewTasks > 0) currentPhase = 'needs_review'
    else if (nonCancelledTasks.length > 0 && doneTasks === nonCancelledTasks.length) currentPhase = 'completed'
    else if (assets.length > 0) currentPhase = 'design_and_plan'

    return {
      project,
      currentPhase,
      planSummary,
      stats: {
        totalAssets: assets.length,
        confirmedAssets,
        totalTasks: nonCancelledTasks.length,
        doneTasks,
        runningTasks,
        needsReviewTasks,
        validAnchors,
        pendingAnchors,
        globalConstraintCount: assetSections.globalConstraints.length,
        targetedConstraintCount: assetSections.targetedConstraints.length,
        libraryAssetCount: assetSections.library.length,
        designAssetCount: assetSections.designs.length,
      },
      assets,
      assetSections,
      tasks,
      phases,
      implementationTimeline,
      modules,
      revisions,
      recentChanges,
      features: this.listFeatureImplementations(projectId),
      roleSessions: this.listRoleSessions(projectId),
    }
  }

  // ---- Role Sessions (Flow v2 persistent non-destroyed role memory) ----

  /** Get the persistent session mapping for one `(projectId, roleId)`. */
  getRoleSession(projectId: string, roleId: string): RoleSessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM role_sessions WHERE project_id = ? AND role_id = ?')
      .get(projectId, roleId) as {
        project_id: string
        role_id: string
        session_id: string
        last_rule_seq: number
        last_feature_seq: number
        compaction_count: number
        updated_at: string
      } | undefined
    if (row === undefined) return undefined
    return {
      projectId: row.project_id,
      roleId: row.role_id,
      sessionId: row.session_id,
      lastRuleSeq: row.last_rule_seq,
      lastFeatureSeq: row.last_feature_seq,
      compactionCount: row.compaction_count,
      updatedAt: row.updated_at,
    }
  }

  /** List all persistent role sessions belonging to a project. */
  listRoleSessions(projectId: string): RoleSessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM role_sessions WHERE project_id = ? ORDER BY role_id ASC')
      .all(projectId) as Array<{
      project_id: string
      role_id: string
      session_id: string
      last_rule_seq: number
      last_feature_seq: number
      compaction_count: number
      updated_at: string
    }>
    return rows.map(row => ({
      projectId: row.project_id,
      roleId: row.role_id,
      sessionId: row.session_id,
      lastRuleSeq: row.last_rule_seq,
      lastFeatureSeq: row.last_feature_seq,
      compactionCount: row.compaction_count,
      updatedAt: row.updated_at,
    }))
  }

  /** Create or update the persistent session mapping for one `(projectId, roleId)`. */
  upsertRoleSession(input: {
    readonly projectId: string
    readonly roleId: string
    readonly sessionId: string
    readonly lastRuleSeq?: number
    readonly lastFeatureSeq?: number
    readonly compactionCount?: number
  }): RoleSessionRecord {
    const existing = this.getRoleSession(input.projectId, input.roleId)
    const now = new Date().toISOString()
    const record: RoleSessionRecord = {
      projectId: input.projectId,
      roleId: input.roleId,
      sessionId: input.sessionId,
      lastRuleSeq: input.lastRuleSeq ?? existing?.lastRuleSeq ?? 0,
      lastFeatureSeq: input.lastFeatureSeq ?? existing?.lastFeatureSeq ?? 0,
      compactionCount: input.compactionCount ?? existing?.compactionCount ?? 0,
      updatedAt: now,
    }
    this.db.prepare(`
      INSERT INTO role_sessions (
        project_id, role_id, session_id, last_rule_seq, last_feature_seq, compaction_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, role_id) DO UPDATE SET
        session_id = excluded.session_id,
        last_rule_seq = excluded.last_rule_seq,
        last_feature_seq = excluded.last_feature_seq,
        compaction_count = excluded.compaction_count,
        updated_at = excluded.updated_at
    `).run(
      record.projectId,
      record.roleId,
      record.sessionId,
      record.lastRuleSeq,
      record.lastFeatureSeq,
      record.compactionCount,
      record.updatedAt,
    )
    return record
  }

  /** Delete a persistent role session mapping (e.g. reset role memory). */
  deleteRoleSession(projectId: string, roleId: string): void {
    this.db.prepare('DELETE FROM role_sessions WHERE project_id = ? AND role_id = ?').run(projectId, roleId)
  }

  /** Increment compaction count for a persistent role session. */
  incrementRoleCompaction(projectId: string, roleId: string): void {
    this.db.prepare(
      'UPDATE role_sessions SET compaction_count = compaction_count + 1, updated_at = ? WHERE project_id = ? AND role_id = ?',
    ).run(new Date().toISOString(), projectId, roleId)
  }

  // ---- Two-Level Feature Implementation Index (Atlas v2 L1 -> L2) ----

  /**
   * Upsert a feature implementation record. Updates preserve the original `seq` so
   * Atlas's append-only L1 root index keeps KV-cache prefix stability across turns.
   */
  upsertFeatureImplementation(projectId: string, input: UpsertFeatureImplementationInput): FeatureImplementationRecord {
    const featureId = input.featureId.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'feature'
    const now = new Date().toISOString()
    const existing = this.db
      .prepare('SELECT seq, created_at FROM feature_implementations WHERE project_id = ? AND feature_id = ?')
      .get(projectId, featureId) as { seq: number; created_at: string } | undefined
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM feature_implementations WHERE project_id = ?')
      .get(projectId) as { max_seq: number } | undefined
    const seq = existing?.seq ?? (maxRow?.max_seq ?? 0) + 1
    const createdAt = existing?.created_at ?? now
    const entryPoints = [...input.entryPoints]
    const callChain = (input.callChain ?? '').trim()
    const ruleRefs = [...new Set((input.ruleRefs ?? []).map(r => r.trim()).filter(Boolean))]
    const testFiles = [...new Set((input.testFiles ?? []).map(f => f.trim()).filter(Boolean))]
    const lastCommit = input.lastCommit ?? null
    const domain = input.domain.trim() || 'core'
    const title = input.title.trim() || featureId
    const summary = input.summary.trim() || title

    this.db.prepare(`
      INSERT INTO feature_implementations (
        project_id, feature_id, domain, title, summary, entry_points_json, call_chain,
        rule_refs_json, test_files_json, last_commit, seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, feature_id) DO UPDATE SET
        domain = excluded.domain,
        title = excluded.title,
        summary = excluded.summary,
        entry_points_json = excluded.entry_points_json,
        call_chain = excluded.call_chain,
        rule_refs_json = excluded.rule_refs_json,
        test_files_json = excluded.test_files_json,
        last_commit = excluded.last_commit,
        updated_at = excluded.updated_at
    `).run(
      projectId,
      featureId,
      domain,
      title,
      summary,
      JSON.stringify(entryPoints),
      callChain,
      JSON.stringify(ruleRefs),
      JSON.stringify(testFiles),
      lastCommit,
      seq,
      createdAt,
      now,
    )
    return {
      projectId,
      featureId,
      domain,
      title,
      summary,
      entryPoints,
      callChain,
      ruleRefs,
      testFiles,
      lastCommit,
      seq,
      createdAt,
      updatedAt: now,
    }
  }

  /** Return compact L1 root index entries ordered stably by `seq ASC` for Atlas KV-cache stability. */
  listFeatureIndex(projectId: string): FeatureIndexEntry[] {
    const rows = this.db
      .prepare('SELECT feature_id, domain, title, summary, seq FROM feature_implementations WHERE project_id = ? ORDER BY seq ASC')
      .all(projectId) as Array<{ feature_id: string; domain: string; title: string; summary: string; seq: number }>
    return rows.map(r => ({
      featureId: r.feature_id,
      domain: r.domain,
      title: r.title,
      summary: r.summary,
      seq: r.seq,
    }))
  }

  /** Return distinct top-level domain names (for Main's ultra-light project header; zero code details). */
  listFeatureDomains(projectId: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT domain FROM feature_implementations WHERE project_id = ? ORDER BY domain ASC')
      .all(projectId) as Array<{ domain: string }>
    return rows.map(r => r.domain)
  }

  /** Return full L2 feature records for a list of feature IDs (deterministic SQLite lookup). */
  expandFeatures(projectId: string, featureIds: readonly string[]): FeatureImplementationRecord[] {
    const cleaned = [...new Set(featureIds.map(id => id.trim()).filter(Boolean))]
    if (cleaned.length === 0) return []
    const placeholders = cleaned.map(() => '?').join(',')
    const rows = this.db
      .prepare(`SELECT * FROM feature_implementations WHERE project_id = ? AND feature_id IN (${placeholders}) ORDER BY seq ASC`)
      .all(projectId, ...cleaned) as Array<{
      project_id: string
      feature_id: string
      domain: string
      title: string
      summary: string
      entry_points_json: string
      call_chain: string
      rule_refs_json: string
      test_files_json: string
      last_commit: string | null
      seq: number
      created_at: string
      updated_at: string
    }>
    return rows.map(r => ({
      projectId: r.project_id,
      featureId: r.feature_id,
      domain: r.domain,
      title: r.title,
      summary: r.summary,
      entryPoints: JSON.parse(r.entry_points_json) as FeatureEntryPoint[],
      callChain: r.call_chain,
      ruleRefs: JSON.parse(r.rule_refs_json) as string[],
      testFiles: JSON.parse(r.test_files_json) as string[],
      lastCommit: r.last_commit,
      seq: r.seq,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  /** Return full L2 feature records matching a domain name (case-insensitive) ordered by `seq ASC`. */
  expandFeaturesByDomain(projectId: string, domain: string): FeatureImplementationRecord[] {
    const cleaned = domain.trim()
    if (cleaned === '') return []
    const rows = this.db
      .prepare('SELECT * FROM feature_implementations WHERE project_id = ? AND LOWER(domain) = LOWER(?) ORDER BY seq ASC')
      .all(projectId, cleaned) as Array<{
      project_id: string
      feature_id: string
      domain: string
      title: string
      summary: string
      entry_points_json: string
      call_chain: string
      rule_refs_json: string
      test_files_json: string
      last_commit: string | null
      seq: number
      created_at: string
      updated_at: string
    }>
    return rows.map(r => ({
      projectId: r.project_id,
      featureId: r.feature_id,
      domain: r.domain,
      title: r.title,
      summary: r.summary,
      entryPoints: JSON.parse(r.entry_points_json) as FeatureEntryPoint[],
      callChain: r.call_chain,
      ruleRefs: JSON.parse(r.rule_refs_json) as string[],
      testFiles: JSON.parse(r.test_files_json) as string[],
      lastCommit: r.last_commit,
      seq: r.seq,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  /** Return all full L2 feature implementation records ordered by `seq ASC`. */
  listFeatureImplementations(projectId: string): FeatureImplementationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM feature_implementations WHERE project_id = ? ORDER BY seq ASC')
      .all(projectId) as Array<{
      project_id: string
      feature_id: string
      domain: string
      title: string
      summary: string
      entry_points_json: string
      call_chain: string
      rule_refs_json: string
      test_files_json: string
      last_commit: string | null
      seq: number
      created_at: string
      updated_at: string
    }>
    return rows.map(r => ({
      projectId: r.project_id,
      featureId: r.feature_id,
      domain: r.domain,
      title: r.title,
      summary: r.summary,
      entryPoints: JSON.parse(r.entry_points_json) as FeatureEntryPoint[],
      callChain: r.call_chain,
      ruleRefs: JSON.parse(r.rule_refs_json) as string[],
      testFiles: JSON.parse(r.test_files_json) as string[],
      lastCommit: r.last_commit,
      seq: r.seq,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  /** Return highest `seq` currently assigned in `feature_implementations` (0 when empty). */
  latestFeatureSeq(projectId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM feature_implementations WHERE project_id = ?')
      .get(projectId) as { max_seq: number } | undefined
    return row?.max_seq ?? 0
  }

  /**
   * Read the durable active Flow role for a main conversation session (defaults to `undefined`).
   * @param sessionId - Main session identifier.
   * @returns Stored active role record or `undefined`.
   */
  getSessionActiveRole(sessionId: string): SessionActiveRoleRecord | undefined {
    const row = this.db
      .prepare('SELECT session_id, project_id, role_id, updated_at FROM session_active_roles WHERE session_id = ?')
      .get(sessionId) as { session_id: string; project_id: string; role_id: string; updated_at: string } | undefined
    if (row === undefined) return undefined
    return {
      sessionId: row.session_id,
      projectId: row.project_id,
      roleId: row.role_id,
      updatedAt: row.updated_at,
    }
  }

  /**
   * Persist the active Flow role bound to a main conversation session.
   * @param sessionId - Main session identifier.
   * @param projectId - Project owning the role.
   * @param roleId - Active role id (e.g. `main`, `coder`, `ui-designer`, `research`).
   * @returns Saved active role record.
   */
  setSessionActiveRole(sessionId: string, projectId: string, roleId: string): SessionActiveRoleRecord {
    const updatedAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO session_active_roles (session_id, project_id, role_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        project_id = excluded.project_id,
        role_id = excluded.role_id,
        updated_at = excluded.updated_at
    `).run(sessionId, projectId, roleId, updatedAt)
    return { sessionId, projectId, roleId, updatedAt }
  }

  /**
   * Persist one stage-handoff record rendered as a Counter handoff card in the chat stream.
   * @param input - Handoff metadata and optional compaction stats.
   * @returns Saved handoff record.
   */
  recordRoleHandoff(input: RecordRoleHandoffInput): RoleHandoffRecord {
    const id = input.id?.trim() || `hf-${randomUUID().slice(0, 12)}`
    const createdAt = new Date().toISOString()
    const summaryPreview = (input.summaryPreview ?? '').slice(0, 4000)
    const fromModel = input.fromModel ?? null
    const toModel = input.toModel ?? null
    const fromEffort = input.fromEffort ?? null
    const toEffort = input.toEffort ?? null
    const summarySeq = input.summarySeq ?? null
    const beforeTokens = input.beforeTokens ?? null
    const afterTokens = input.afterTokens ?? null
    this.db.prepare(`
      INSERT INTO role_handoffs (
        id, project_id, session_id, from_role_id, to_role_id, from_role_name, to_role_name,
        from_model, to_model, from_effort, to_effort, compacted, summary_seq,
        before_tokens, after_tokens, summary_preview, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.projectId,
      input.sessionId,
      input.fromRoleId,
      input.toRoleId,
      input.fromRoleName,
      input.toRoleName,
      fromModel,
      toModel,
      fromEffort,
      toEffort,
      input.compacted ? 1 : 0,
      summarySeq,
      beforeTokens,
      afterTokens,
      summaryPreview,
      createdAt,
    )
    return {
      id,
      projectId: input.projectId,
      sessionId: input.sessionId,
      fromRoleId: input.fromRoleId,
      toRoleId: input.toRoleId,
      fromRoleName: input.fromRoleName,
      toRoleName: input.toRoleName,
      fromModel,
      toModel,
      fromEffort,
      toEffort,
      compacted: input.compacted,
      summarySeq,
      beforeTokens,
      afterTokens,
      summaryPreview,
      createdAt,
    }
  }

  /**
   * List durable stage-handoff cards for one conversation session in chronological order.
   * @param sessionId - Target session id.
   * @returns Ordered handoff records.
   */
  listSessionRoleHandoffs(sessionId: string): RoleHandoffRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM role_handoffs
      WHERE session_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(sessionId) as Array<{
      id: string
      project_id: string
      session_id: string
      from_role_id: string
      to_role_id: string
      from_role_name: string
      to_role_name: string
      from_model: string | null
      to_model: string | null
      from_effort: string | null
      to_effort: string | null
      compacted: number
      summary_seq: number | null
      before_tokens: number | null
      after_tokens: number | null
      summary_preview: string
      created_at: string
    }>
    return rows.map(row => ({
      id: row.id,
      projectId: row.project_id,
      sessionId: row.session_id,
      fromRoleId: row.from_role_id,
      toRoleId: row.to_role_id,
      fromRoleName: row.from_role_name,
      toRoleName: row.to_role_name,
      fromModel: row.from_model,
      toModel: row.to_model,
      fromEffort: row.from_effort,
      toEffort: row.to_effort,
      compacted: row.compacted === 1,
      summarySeq: row.summary_seq,
      beforeTokens: row.before_tokens,
      afterTokens: row.after_tokens,
      summaryPreview: row.summary_preview,
      createdAt: row.created_at,
    }))
  }

  /**
   * Store or replace the project's zero-LLM deterministic handoff digest (`<= 1,500 tokens`).
   * @param projectId - Project id.
   * @param digestMarkdown - Deterministic markdown handoff digest.
   * @param tokenEstimate - Conservative estimated token count.
   * @returns Saved project handoff record.
   */
  upsertProjectHandoff(projectId: string, digestMarkdown: string, tokenEstimate: number): ProjectHandoffRecord {
    const updatedAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO project_handoffs (project_id, digest_markdown, token_estimate, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        digest_markdown = excluded.digest_markdown,
        token_estimate = excluded.token_estimate,
        updated_at = excluded.updated_at
    `).run(projectId, digestMarkdown, Math.max(0, Math.round(tokenEstimate)), updatedAt)
    return { projectId, digestMarkdown, tokenEstimate: Math.max(0, Math.round(tokenEstimate)), updatedAt }
  }

  /**
   * Read the project's latest deterministic handoff digest.
   * @param projectId - Project id.
   * @returns Stored project handoff or `undefined`.
   */
  getProjectHandoff(projectId: string): ProjectHandoffRecord | undefined {
    const row = this.db
      .prepare('SELECT project_id, digest_markdown, token_estimate, updated_at FROM project_handoffs WHERE project_id = ?')
      .get(projectId) as { project_id: string; digest_markdown: string; token_estimate: number; updated_at: string } | undefined
    if (row === undefined) return undefined
    return {
      projectId: row.project_id,
      digestMarkdown: row.digest_markdown,
      tokenEstimate: row.token_estimate,
      updatedAt: row.updated_at,
    }
  }
}
