/**
 * Full Atlas codebase intelligence (`symbol_find`, `references`, `dependencies`, `git_changes`,
 * `anchor_resolve` + R14 relocation guard), Main-only `project_apply_change` tool (§6.2),
 * and strictly read-only `/api/counter/timeline` HTTP API (R01).
 * @module @deepseek-ai/dsh-web-app/counter-atlas-timeline
 */

import { atlasBatch, atlasLiteralSearch } from './counter-atlas-batch.ts'
import {
  buildWorkspaceCodeIndex,
  extractFileExportAnchors,
  invalidateWorkspaceCodeIndex,
} from './counter-atlas-indexer.ts'
import {
  EMPTY_SESSION_MOUNTS_MANIFEST,
  MOUNT_SENSITIVE_FILE_RE,
  MOUNT_SKIP_DIRS,
  readMountFileRange,
  resolveMountReference,
  type SessionMountRecord,
  type SessionMountsManifest,
} from './counter-session-mounts.ts'
import { recordExplicitFeature } from './counter-feature-indexer.ts'
import type { Delivery } from './counter-delivery.ts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  assertTimelineAssetCategory,
  assertTimelineAssetKind,
  assertTimelineAssetPlacement,
  parseMarkdownBlocks,
  timelineBlocksToText,
  type CodeAnchorRecord,
  type CounterProjectStore,
  type TaskRecord,
  type TimelineSnapshot,
} from '@counter/project'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import {
  runBasicAtlasQuery,
  type AtlasEvidenceItem,
  type BasicAtlasQueryResult,
} from './counter-flow-service.ts'
import type { ActiveDelegationTracker } from './counter-flow-delegation.ts'
import { requireCounterMainCapability, resolveCounterRole } from './counter-role-policy.ts'

/* Generate a stable ID for a new constraint without another model turn. */
export function constraintId(id: string | undefined, summary: string): string {
  return id?.trim() || 'rule-' + createHash('sha256').update(summary.trim()).digest('hex').slice(0, 16)
}

/** Tool name for Main-only project decision/constraint changes & anchor recording (§2.3 / §6.2). */
export const COUNTER_PROJECT_APPLY_CHANGE_TOOL = 'project_apply_change'

/** Tool name for read-only Timeline progressive-disclosure inspection. */
export const COUNTER_TIMELINE_READ_TOOL = 'timeline_read'

/** Supported progressive-disclosure views for `timeline_read`. */
export const TIMELINE_READ_VIEWS = [
  'overview',
  'tasks',
  'assets',
  'library',
  'asset_detail',
  'architecture',
] as const

/** Union of supported `timeline_read` views. */
export type TimelineReadView = (typeof TIMELINE_READ_VIEWS)[number]

const PROJECT_ACTIONS = [
  'export_knowledge', 'restore_knowledge', 'apply_constraint', 'create_task', 'record_event', 'review_task', 'verify_anchors',
  'exclude_task', 'record_anchor', 'record_architecture', 'update_project', 'update_task_plan',
] as const

/** Complete set of P6 Atlas read-only operations (`develop.md` §6.3). */
export const FULL_ATLAS_OPS = [
  'project_map',
  'search',
  'read_range',
  'task_lookup',
  'symbol_find',
  'references',
  'dependencies',
  'git_changes',
  'anchor_resolve',
] as const

/** Union of all P6 Atlas operation names. */
export type FullAtlasOp = (typeof FULL_ATLAS_OPS)[number]

/** Input accepted by {@link runFullAtlasQuery}. */
export interface FullAtlasQueryInput {
  readonly projectId: string
  readonly op: FullAtlasOp
  readonly path?: string
  readonly terms?: readonly string[]
  readonly paths?: readonly string[]
  readonly query?: string
  readonly symbol?: string
  readonly taskId?: string
  readonly anchorId?: string
  readonly baseRef?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly limit?: number
  readonly mount?: string
  readonly attachedMounts?: readonly SessionMountRecord[]
}

/** Output contract returned by {@link runFullAtlasQuery} (§6.3). */
export interface FullAtlasQueryResult {
  readonly ok: true
  readonly projectId: string
  readonly op: FullAtlasOp
  readonly summary: string
  readonly evidence: readonly AtlasEvidenceItem[]
  readonly truncated: boolean
  readonly unknowns: readonly string[]
  readonly anchors?: readonly CodeAnchorRecord[]
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'lib', '.next', '.nuxt', '.turbo', '.cache', 'coverage', '.desktop-build',
])
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials\.yaml|id_rsa|id_ed25519|.*\.pem|.*\.key)$/iu
const CODE_EXT_RE = /\.(?:[cm]?[tj]sx?|py|go|rs|java|kt|swift|rb|php|css|scss|json)$/iu
const MAX_SCAN_FILES = 500
const MAX_FILE_BYTES = 256 * 1024

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function normalizeSnippetForHash(text: string): string {
  return text.split(/\r?\n/u).map(line => line.trim()).join('\n').trim()
}

function assertInsideProjectRoot(projectRoot: string, candidatePath: string): { readonly abs: string; readonly rel: string } {
  if (!existsSync(projectRoot)) {
    throw new Error(`Project root does not exist: ${projectRoot}`)
  }
  const canonicalRoot = realpathSync(projectRoot)
  const resolved = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(canonicalRoot, candidatePath)
  const rel = relative(canonicalRoot, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Atlas access denied: path "${candidatePath}" is outside project boundary`)
  }
  if (existsSync(resolved)) {
    const canonicalTarget = realpathSync(resolved)
    const canonicalRel = relative(canonicalRoot, canonicalTarget)
    if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
      throw new Error(`Atlas access denied: symlink "${candidatePath}" escapes project boundary`)
    }
    if (SENSITIVE_FILE_RE.test(canonicalRel.replaceAll('\\', '/'))) {
      throw new Error(`Atlas access denied: sensitive path "${canonicalRel}" is excluded`)
    }
    return { abs: canonicalTarget, rel: canonicalRel.replaceAll('\\', '/') || '.' }
  }
  if (SENSITIVE_FILE_RE.test(rel.replaceAll('\\', '/'))) {
    throw new Error(`Atlas access denied: sensitive path "${rel}" is excluded`)
  }
  return { abs: resolved, rel: rel.replaceAll('\\', '/') || '.' }
}

/**
 * Recheck the file before including a saved anchor in model context without modifying the index.
 * @param root - Current workspace root.
 * @param anchor - Recorded path and content identity.
 * @returns Whether this checkout still holds the recorded file.
 */
export function anchorStillMatches(root: string, anchor: CodeAnchorRecord): boolean {
  if (anchor.validity === 'pending_relocation') return false
  try {
    const { abs } = assertInsideProjectRoot(root, anchor.path)
    const stat = statSync(abs)
    return stat.isFile() && stat.size <= MAX_FILE_BYTES && sha256Short(readFileSync(abs, 'utf8')) === anchor.fileHash
  } catch {
    return false
  }
}

// Only read manifests along registered anchor paths. Never execute project code or read arbitrary config values.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const WORKSPACE_EVIDENCE_TTL_MS = 10_000
const workspaceEvidenceCache = new Map<string, {
  readonly expiresAt: number
  readonly revision: number
  readonly data: Pick<TimelineSnapshot, 'manifests' | 'commits' | 'modules' | 'tasks' | 'codeIndex'>
}>()

async function workspaceEvidence(
  timeline: TimelineSnapshot,
  forceRefresh = false,
): Promise<Pick<TimelineSnapshot, 'manifests' | 'commits' | 'modules' | 'tasks' | 'codeIndex'>> {
  const root = timeline.project.root
  const now = Date.now()
  const cached = workspaceEvidenceCache.get(root)
  if (!forceRefresh && cached !== undefined && cached.expiresAt > now && cached.revision === timeline.project.revision) {
    return cached.data
  }
  const paths = new Set(['package.json'])
  for (const group of timeline.modules) {
    for (const anchor of group.anchors) {
      const parts = anchor.path.replaceAll('\\', '/').split('/').slice(0, -1)
      while (parts.length && paths.size < 128) {
        paths.add(parts.join('/') + '/package.json')
        parts.pop()
      }
    }
  }
  const manifests: NonNullable<TimelineSnapshot['manifests']>[number][] = []
  const keys = (value: unknown): string[] =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
  for (const path of paths) {
    try {
      const { abs, rel } = assertInsideProjectRoot(root, path)
      if (rel !== path || !existsSync(abs)) continue
      const stat = statSync(abs)
      if (!stat.isFile() || stat.size > 512_000) continue
      const pkg = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>
      const entries = [pkg.main, pkg.module, pkg.types].filter((entry): entry is string => typeof entry === 'string')
      manifests.push({
        ...typeof pkg.name === 'string' && pkg.name.trim() !== '' ? { name: pkg.name } : {},
        path, entries, description: typeof pkg.description === 'string' ? pkg.description : '',
        dependencies: keys(pkg.dependencies), interfaces: keys(pkg.exports),
      })
    } catch { /* Missing, external or malformed manifests supply no facts. */ }
  }
  const commits: NonNullable<TimelineSnapshot['commits']>[number][] = []
  try {
    const { stdout: log } = await execFileAsync('git', ['--no-pager', 'log', '-80', '--no-show-signature', '--format=%H%x00%cI%x00%s'], {
      cwd: root, encoding: 'utf8', timeout: 1200, maxBuffer: 256_000,
    })
    for (const line of log.split('\n')) {
      const [hash, at, subject] = line.split('\0')
      if (hash && at && subject && /^[a-f0-9]{40,64}$/u.test(hash) && Number.isFinite(Date.parse(at))) {
        commits.push({ hash, at, subject })
      }
    }
  } catch { /* Offline snapshots and empty repositories have no local log. */ }
  const checked = new Map<string, CodeAnchorRecord>()
  const modules = timeline.modules.map((group) => {
    const anchors = group.anchors.map((anchor) => {
      const current = anchorStillMatches(root, anchor) ? anchor : { ...anchor, validity: 'pending_relocation' as const }
      checked.set(anchor.id, current)
      return current
    })
    const pendingCount = anchors.filter(anchor => anchor.validity === 'pending_relocation').length
    return { ...group, anchors, pendingCount, validCount: anchors.length - pendingCount }
  })
  const tasks = timeline.tasks.map(node => ({ ...node, anchors: node.anchors.map(anchor => checked.get(anchor.id) ?? anchor) }))
  const rawIndex = buildWorkspaceCodeIndex(root, { forceRefresh })
  const codeIndex: NonNullable<TimelineSnapshot['codeIndex']> = {
    indexedAt: rawIndex.indexedAt,
    fileCount: rawIndex.fileCount,
    moduleCount: rawIndex.moduleCount,
    edgeCount: rawIndex.edgeCount,
    modules: rawIndex.modules,
    edges: rawIndex.edges,
  }
  const data = { manifests, commits, modules, tasks, codeIndex }
  workspaceEvidenceCache.set(root, { expiresAt: now + WORKSPACE_EVIDENCE_TTL_MS, revision: timeline.project.revision, data })
  return data
}


function walkCodeFiles(baseAbs: string, baseRel: string, boundaryRoot?: string): Array<{ readonly abs: string; readonly rel: string }> {
  const files: Array<{ readonly abs: string; readonly rel: string }> = []
  const canonicalBoundary = boundaryRoot !== undefined && existsSync(boundaryRoot) ? realpathSync(boundaryRoot) : undefined
  const isInsideBoundary = (entryAbs: string): boolean => {
    if (canonicalBoundary === undefined) return true
    try {
      const target = realpathSync(entryAbs)
      const rel = relative(canonicalBoundary, target)
      return !rel.startsWith('..') && !isAbsolute(rel)
    } catch {
      return false
    }
  }
  const visit = (dirAbs: string, relDir: string): void => {
    if (files.length >= MAX_SCAN_FILES) return
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) return
      if (SKIP_DIRS.has(entry.name) || MOUNT_SKIP_DIRS.has(entry.name)) continue
      const childRel = relDir === '' || relDir === '.' ? entry.name : `${relDir}/${entry.name}`
      if (SENSITIVE_FILE_RE.test(childRel) || MOUNT_SENSITIVE_FILE_RE.test(childRel)) continue
      const childAbs = join(dirAbs, entry.name)
      if (entry.isSymbolicLink()) {
        if (!isInsideBoundary(childAbs)) continue
        try {
          const st = statSync(childAbs)
          if (st.isDirectory()) visit(childAbs, childRel)
          else if (st.isFile() && CODE_EXT_RE.test(entry.name)) files.push({ abs: realpathSync(childAbs), rel: childRel })
        } catch {
          // Ignore broken/unreadable symlink.
        }
        continue
      }
      if (entry.isDirectory()) {
        visit(childAbs, childRel)
      } else if (entry.isFile() && CODE_EXT_RE.test(entry.name)) {
        files.push({ abs: childAbs, rel: childRel })
      }
    }
  }
  if (existsSync(baseAbs)) {
    const st = statSync(baseAbs)
    if (st.isFile()) {
      if (!SENSITIVE_FILE_RE.test(baseRel) && !MOUNT_SENSITIVE_FILE_RE.test(baseRel) && isInsideBoundary(baseAbs)) {
        files.push({ abs: baseAbs, rel: baseRel })
      }
    } else if (st.isDirectory()) {
      visit(baseAbs, baseRel === '.' ? '' : baseRel)
    }
  }
  return files
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function tryReadGitHead(root: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim()
    return out === '' ? null : out
  } catch {
    return null
  }
}

/**
 * Record a non-intrusive private Git ref (`refs/counter/checkpoints/<taskId>`) pointing to `HEAD`
 * so Timeline nodes preserve verifiable code checkpoints without touching user branches (R09).
 * @param workspaceRoot - Project workspace root.
 * @param taskId - Task identifier.
 * @returns Short commit hash when inside a Git repo with commits, otherwise `null`.
 */
export function captureGitCheckpoint(workspaceRoot: string, taskId: string): string | null {
  const shortHead = tryReadGitHead(workspaceRoot)
  if (shortHead === null) return null
  const safeTask = taskId.replace(/[^a-zA-Z0-9._-]/gu, '-')
  try {
    execFileSync('git', ['update-ref', `refs/counter/checkpoints/${safeTask}`, 'HEAD'], {
      cwd: workspaceRoot,
      stdio: 'ignore',
      timeout: 5_000,
    })
  } catch {
    // Non-fatal: still return the verified short HEAD hash.
  }
  return shortHead
}

function unresolvedDependencies(task: TaskRecord, tasks: ReadonlyMap<string, TaskRecord>): string[] {
  return task.dependsOn.filter((id) => {
    const dependency = tasks.get(id)
    return dependency?.status !== 'done'
  })
}

/**
 * Build a compact Project Blueprint Digest from `counter.db` without mutating project state.
 * Summarizes classified global/targeted/library assets, designs, key tasks, anchors, and recent history.
 * Strictly omits `pending_relocation` anchors (R14).
 * @param store - Project SQLite store.
 * @param workspaceRoot - Active workspace directory.
 * @returns Compact prompt block, or empty string when no project or history exists.
 */
export function buildProjectBlueprintDigest(store: CounterProjectStore, workspaceRoot: string): string {
  const project = store.findProjectByRoot(workspaceRoot)
  if (project === undefined) return ''
  const timeline = store.getTimelineSnapshot(project.id)
  if (
    timeline.assets.length === 0
    && timeline.tasks.length === 0
    && timeline.implementationTimeline.length === 0
    && project.description === project.root
  ) {
    return ''
  }

  const codeIndex = buildWorkspaceCodeIndex(project.root)
  const lines: string[] = [
    `Project state (${timeline.currentPhase}, ${String(timeline.stats.doneTasks)}/${String(timeline.stats.totalTasks)} tasks done, `
      + `${String(codeIndex.moduleCount)} modules / ${String(codeIndex.fileCount)} files indexed, `
      + `${String(timeline.stats.validAnchors)} anchors):`,
  ]
  const checkout = store.currentCheckout(project.id)
  if (checkout !== null) lines.push(`Checkout: ${checkout}`)
  if (project.description !== '' && project.description !== project.root) {
    lines.push(`Goal: ${project.description.slice(0, 160)}`)
  }
  const active = (asset: { readonly state: string }): boolean => asset.state === 'confirmed'
  const rules = [...timeline.assetSections.globalConstraints, ...timeline.assetSections.targetedConstraints]
    .filter(active)
    .sort((a, b) => a.id.localeCompare(b.id))
  if (rules.length > 0) {
    lines.push('Active rules: ' + rules.slice(0, 12).map(a => `${a.id}@v${String(a.latestVersion)} (${a.title.slice(0, 40)})`).join('; '))
  }
  const designs = timeline.assetSections.designs.filter(a => active(a) || a.state === 'draft').slice(0, 4)
  if (designs.length > 0) {
    lines.push('Designs: ' + designs.map(d => `${d.id}@v${String(d.latestVersion)} (${d.state})`).join('; '))
  }
  const recheckEvents = store.listChangesSince(project.id, 0).filter(evt => evt.entityType === 'constraint_recheck')
  if (recheckEvents.length > 0) {
    const latestByTask = new Map<string, string>()
    for (const evt of recheckEvents) latestByTask.set(evt.entityId, evt.summary)
    lines.push('Pending recheck after rule upgrade:')
    for (const [, summary] of [...latestByTask.entries()].slice(-6)) {
      lines.push(`- ${summary}`)
    }
  }
  const tasks = new Map(timeline.tasks.map(node => [node.task.id, node.task]))
  const priority = (task: TaskRecord): number => {
    if (task.status === 'cancelled') return 6
    if (task.needsReview) return 0
    if (task.status === 'running') return 1
    if (task.status === 'pending_review') return 2
    if (task.status === 'done') return 5
    if (task.status === 'blocked' || unresolvedDependencies(task, tasks).length > 0) return 4
    return 3
  }
  const focusTasks = timeline.tasks.filter(node => node.task.status !== 'cancelled')
    .sort((a, b) => {
      const diff = priority(a.task) - priority(b.task)
      return diff !== 0 ? diff : b.task.updatedAt.localeCompare(a.task.updatedAt)
    })
    .slice(0, 8)
  if (focusTasks.length > 0) {
    lines.push('Tasks: ' + focusTasks.map((n) => {
      const flags = [n.task.status, n.task.needsReview ? 'NEEDS_REVIEW' : ''].filter(Boolean).join(',')
      return `${n.task.id}(${flags}):${n.task.title.slice(0, 36)}`
    }).join(' | '))
  }
  return lines.join('\n')
}

/**
 * Compute hashes and persist a verified code anchor for a concrete file/line range inside `projectId`.
 * @param store - Counter project SQLite store.
 * @param params - Anchor specification (validated strictly inside project boundary).
 * @returns Persisted verified {@link CodeAnchorRecord}.
 */
export function recordVerifiedCodeAnchor(
  store: CounterProjectStore,
  params: {
    readonly projectId: string
    readonly taskId: string
    readonly path: string
    readonly symbol?: string | null
    readonly startLine: number
    readonly endLine?: number
    readonly actor: string
    readonly sourceRef: string
    readonly requestId?: string
  },
): CodeAnchorRecord {
  const project = store.getProject(params.projectId)
  if (project === undefined) {
    throw new Error(`Atlas access denied: unknown project "${params.projectId}"`)
  }
  const target = assertInsideProjectRoot(project.root, params.path)
  if (!existsSync(target.abs) || !statSync(target.abs).isFile()) {
    throw new Error(`Anchor target file not found: ${target.rel}`)
  }
  const raw = readFileSync(target.abs, 'utf8')
  const lines = raw.split(/\r?\n/u)
  const startLine = Math.max(1, Math.min(lines.length, params.startLine))
  const endLine = Math.max(startLine, Math.min(lines.length, params.endLine ?? Math.min(lines.length, startLine + 10)))
  const snippet = lines.slice(startLine - 1, endLine).join('\n')
  const snippetHash = sha256Short(normalizeSnippetForHash(snippet))
  const fileHash = sha256Short(raw)
  const gitRev = tryReadGitHead(project.root)

  return store.upsertCodeAnchor({
    projectId: project.id,
    taskId: params.taskId,
    path: target.rel,
    symbol: params.symbol ?? null,
    startLine,
    endLine,
    snippetHash,
    fileHash,
    gitRev,
    validity: 'valid',
    candidateNote: null,
    requestId: params.requestId ?? `anchor-record:${randomUUID()}`,
    actor: params.actor,
    sourceRef: params.sourceRef,
  })
}

/**
 * Verify and (where unambiguous evidence exists) relocate persisted code anchors (R14).
 * - If original file & snippet hash match -> remains `valid`.
 * - If moved/shifted and EXACTLY ONE candidate matches by snippet hash or symbol definition -> `relocated`.
 * - If symbol/code was renamed or zero/multiple ambiguous candidates exist -> `pending_relocation`
 *   (strictly excluded from valid Context Pack injection!).
 * @param store - Project SQLite store.
 * @param projectId - Project identifier.
 * @param filter - Optional task or anchor filter.
 * @returns Updated list of inspected anchors.
 */
export function resolveAndVerifyAnchors(
  store: CounterProjectStore,
  projectId: string,
  filter?: { readonly taskId?: string; readonly anchorId?: string },
): CodeAnchorRecord[] {
  const project = store.getProject(projectId)
  if (project === undefined) {
    throw new Error(`Atlas access denied: unknown project "${projectId}"`)
  }
  const anchors = store
    .listCodeAnchors(project.id, filter?.taskId === undefined ? undefined : { taskId: filter.taskId })
    .filter(a => filter?.anchorId === undefined || a.id === filter.anchorId)
  if (anchors.length === 0) return []

  const allFiles = walkCodeFiles(project.root, '.')
  const fileCache = new Map<string, { readonly raw: string; readonly lines: readonly string[]; readonly hash: string }>()
  const loadFile = (rel: string, abs: string) => {
    const cached = fileCache.get(rel)
    if (cached !== undefined) return cached
    try {
      const st = statSync(abs)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined
      const raw = readFileSync(abs, 'utf8')
      const entry = { raw, lines: raw.split(/\r?\n/u), hash: sha256Short(raw) }
      fileCache.set(rel, entry)
      return entry
    } catch {
      return undefined
    }
  }

  const gitRev = tryReadGitHead(project.root)
  const updated: CodeAnchorRecord[] = []

  for (const anchor of anchors) {
    const spanLen = Math.max(1, anchor.endLine - anchor.startLine + 1)
    let targetAbs: string | null = null
    try {
      targetAbs = assertInsideProjectRoot(project.root, anchor.path).abs
    } catch {
      targetAbs = null
    }

    // 1. Check original path + exact line range first.
    if (targetAbs !== null && existsSync(targetAbs)) {
      const file = loadFile(anchor.path, targetAbs)
      if (file !== undefined) {
        const currentSlice = file.lines.slice(anchor.startLine - 1, anchor.endLine).join('\n')
        const currentSnippetHash = sha256Short(normalizeSnippetForHash(currentSlice))
        const symbolStillPresent = anchor.symbol === null
          || new RegExp(`\\b${escapeRegExp(anchor.symbol)}\\b`, 'u').test(currentSlice)
        if (currentSnippetHash === anchor.snippetHash && symbolStillPresent) {
          if (anchor.validity !== 'valid') {
            updated.push(store.updateCodeAnchorValidity({
              projectId: project.id,
              anchorId: anchor.id,
              validity: 'valid',
              fileHash: file.hash,
              gitRev,
              candidateNote: null,
              requestId: `anchor-valid:${anchor.id}:${file.hash}`,
              actor: 'atlas',
              sourceRef: 'atlas:anchor_resolve',
            }))
          } else {
            updated.push(anchor)
          }
          continue
        }
      }
    }

    // 2. Original location changed or moved: search workspace for unambiguous relocation candidate.
    interface RelocationCandidate {
      readonly path: string
      readonly startLine: number
      readonly endLine: number
      readonly snippetHash: string
      readonly fileHash: string
      readonly kind: 'snippet_hash' | 'symbol_def'
    }
    const snippetMatches: RelocationCandidate[] = []
    const symbolMatches: RelocationCandidate[] = []
    const symDefRe = anchor.symbol === null
      ? null
      : new RegExp(
        `(?:export\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|let|var|def|fn|struct|enum)\\s+${escapeRegExp(anchor.symbol)}\\b`,
        'u',
      )

    for (const f of allFiles) {
      const file = loadFile(f.rel, f.abs)
      if (file === undefined) continue

      // Sliding window snippet-hash check for moved blocks or shifted lines.
      if (spanLen <= file.lines.length) {
        for (let i = 0; i <= file.lines.length - spanLen; i += 1) {
          const slice = file.lines.slice(i, i + spanLen).join('\n')
          const hash = sha256Short(normalizeSnippetForHash(slice))
          if (hash === anchor.snippetHash) {
            snippetMatches.push({
              path: f.rel,
              startLine: i + 1,
              endLine: i + spanLen,
              snippetHash: hash,
              fileHash: file.hash,
              kind: 'snippet_hash',
            })
            break
          }
        }
      }

      if (symDefRe !== null) {
        for (let i = 0; i < file.lines.length; i += 1) {
          const line = file.lines[i] ?? ''
          if (symDefRe.test(line)) {
            const end = Math.min(file.lines.length, i + spanLen)
            const slice = file.lines.slice(i, end).join('\n')
            symbolMatches.push({
              path: f.rel,
              startLine: i + 1,
              endLine: end,
              snippetHash: sha256Short(normalizeSnippetForHash(slice)),
              fileHash: file.hash,
              kind: 'symbol_def',
            })
          }
        }
      }
    }

    let uniqueCandidate
    if (snippetMatches.length === 1) {
      uniqueCandidate = snippetMatches[0]
    } else if (snippetMatches.length === 0 && symbolMatches.length === 1) {
      uniqueCandidate = symbolMatches[0]
    }

    if (uniqueCandidate !== undefined) {
      const note = uniqueCandidate.kind === 'snippet_hash'
        ? `Relocated by exact snippet hash from ${anchor.path}:${String(anchor.startLine)} to ${uniqueCandidate.path}:${String(uniqueCandidate.startLine)}.`
        : `Relocated by unique symbol definition "${anchor.symbol ?? ''}" to ${uniqueCandidate.path}:${String(uniqueCandidate.startLine)}.`
      updated.push(store.updateCodeAnchorValidity({
        projectId: project.id,
        anchorId: anchor.id,
        validity: 'relocated',
        path: uniqueCandidate.path,
        startLine: uniqueCandidate.startLine,
        endLine: uniqueCandidate.endLine,
        snippetHash: uniqueCandidate.snippetHash,
        fileHash: uniqueCandidate.fileHash,
        gitRev,
        candidateNote: note,
        requestId: `anchor-reloc:${anchor.id}:${uniqueCandidate.path}:${String(uniqueCandidate.startLine)}:${uniqueCandidate.fileHash}`,
        actor: 'atlas',
        sourceRef: 'atlas:anchor_resolve',
      }))
    } else {
      const reason = snippetMatches.length > 1 || symbolMatches.length > 1
        ? `Ambiguous relocation (${String(snippetMatches.length)} snippet / ${String(symbolMatches.length)} symbol matches); marked pending_relocation (R14).`
        : `Original target ${anchor.path}:${String(anchor.startLine)} changed or symbol "${anchor.symbol ?? ''}" was renamed with no matching candidate; marked pending_relocation (R14).`
      updated.push(store.updateCodeAnchorValidity({
        projectId: project.id,
        anchorId: anchor.id,
        validity: 'pending_relocation',
        gitRev,
        candidateNote: reason,
        requestId: `anchor-pending:${anchor.id}:${sha256Short(reason)}:${gitRev ?? 'nogit'}`,
        actor: 'atlas',
        sourceRef: 'atlas:anchor_resolve',
      }))
    }
  }

  return updated
}

function readTaskContext(store: CounterProjectStore, projectId: string, taskId: string, query?: string): FullAtlasQueryResult {
  if (store.getProject(projectId) === undefined) throw new Error('Atlas access denied: unknown project')
  const task = store.getTask(projectId, taskId)
  if (task === undefined || taskId === '') {
    return {
      ok: true, projectId, op: 'task_lookup', summary: 'Task not found in this project.',
      evidence: [], truncated: false, unknowns: ['Check the task ID against the current project.'],
    }
  }
  const tasks = new Map(store.listTasks(projectId).map(item => [item.id, item]))
  const waiting = unresolvedDependencies(task, tasks)
  const { entries: constraints, conflicts, pinnableRules } = store.getTaskConstraintDetails(projectId, task)
  const review = store.getTaskReview(projectId, taskId)
  const evidence: AtlasEvidenceItem[] = [{
    path: `project:${projectId}/task:${taskId}`,
    snippet: JSON.stringify({
      checkout: store.currentCheckout(projectId), revision: task.revision, phase: task.phase, parentId: task.parentId, status: task.status,
      needsReview: task.needsReview, reviewKey: review?.key, objective: task.goal, acceptance: task.acceptance, writeScope: task.writeScope,
      dependsOn: task.dependsOn, waiting, gitCheckpoint: task.gitCheckpoint, constraints, conflicts, pinnableRules,
      pins: store.listTaskPins(projectId, taskId),
    }),
  }]
  const runs = store.listRuns(projectId, taskId)
  const detail = query?.startsWith('run:')
  const run = detail ? runs.find(item => 'run:' + item.id === query) : runs.at(-1)
  if (run !== undefined) {
    const { delivery, designs } = JSON.parse(run.resultJson ?? '{}') as { delivery?: import('./counter-delivery.ts').Delivery; designs?: unknown }
    const snapshot = store.getContextPack(projectId, run.packId)
    evidence.push({
      path: `run:${run.id}`,
      snippet: JSON.stringify({
        role: run.roleId, attempt: run.attempt, status: run.status, revision: run.taskRevision,
        designs, delivery: detail ? delivery : delivery && { issues: delivery.issues, files: delivery.actualChangedFiles.slice(0, 50) },
        previousCheckout: snapshot?.l1.checkout, packHash: snapshot?.hash,
        packId: run.packId, summary: run.summary, previousReferences: snapshot?.l2Refs ?? [],
        previousTaskConstraints: snapshot?.l1.constraints.slice(snapshot.l1.resolvedConstraintCount ?? 0) ?? [],
      }),
    })
  }
  const events = store.listTaskEvidence(projectId, taskId, 4)
  for (const event of events.slice(0, 3)) {
    evidence.push({ path: `acceptance:${event.id}`, snippet: JSON.stringify({
      title: event.title, summary: event.summary, status: event.status, git: event.gitRev, at: event.occurredAt,
      reviewedRevision: event.review?.revision, reviewedRun: event.review?.runId, assetRefs: event.review?.assetRefs,
    }) })
  }
  const candidates = store.listValidCodeAnchors(projectId, taskId)
  const root = store.getProject(projectId)?.root
  const anchors = candidates.slice(0, 10).filter(anchor => root !== undefined && anchorStillMatches(root, anchor))
  for (const anchor of anchors.slice(0, 10)) {
    evidence.push({
      path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine, contentHash: anchor.snippetHash,
      snippet: `[anchor:${anchor.validity}] ${anchor.symbol ?? taskId}`,
    })
  }
  return {
    ok: true, projectId, op: 'task_lookup', summary: `${task.id} — ${task.title} [${task.status}]`,
    evidence, anchors: anchors.slice(0, 10), truncated: candidates.length > 10 || events.length > 3,
    unknowns: [
      ...conflicts,
      ...anchors.length < Math.min(candidates.length, 10) ? ['Code changed. Run verify_anchors before using previous locations.'] : [],
      ...task.needsReview ? ['Inputs changed. Revalidate before relying on earlier results.'] : [],
      ...waiting.length > 0 ? [`Unresolved dependencies: ${waiting.join(', ')}`] : [],
    ],
  }
}

/**
 * Execute any of the 9 full P6 Atlas read-only operations strictly within the project boundary (R04).
 * @param store - Counter project SQLite store.
 * @param input - Structured Atlas query input.
 * @returns Evidence with paths, line numbers, content hashes, truncation notice, and explicit unknowns.
 */
function runAtlasQueryOnRoot(
  projectId: string,
  primaryRoot: string,
  manifest: SessionMountsManifest,
  input: FullAtlasQueryInput,
  mountMeta?: SessionMountRecord,
): FullAtlasQueryResult {
  const mountTag = mountMeta === undefined
    ? {}
    : { mountId: mountMeta.mountId, mountAlias: mountMeta.alias }
  const formatPath = (rel: string): string => {
    if (mountMeta === undefined) return rel
    return rel === '.' ? `@${mountMeta.alias}` : `@${mountMeta.alias}/${rel}`
  }
  const resolved = resolveMountReference({
    primaryRoot,
    manifest,
    ...input.path === undefined ? {} : { referencePath: input.path },
    ...mountMeta === undefined ? {} : { mount: mountMeta.mountId },
  })
  const rootDir = resolved.rootPath
  const maxHits = Math.min(40, Math.max(1, input.limit ?? 16))

  if (input.op === 'read_range') {
    if (input.path === undefined || input.path.trim() === '') {
      throw new Error('Atlas read_range requires a relative file path')
    }
    const range = readMountFileRange(resolved, {
      ...input.startLine === undefined ? {} : { startLine: input.startLine },
      ...input.endLine === undefined ? {} : { endLine: input.endLine },
    })
    return {
      ok: true,
      projectId,
      op: 'read_range',
      summary: `Read lines ${String(range.startLine)}–${String(range.endLine)} of ${resolved.displayPath} (${String(range.totalLines)} total).`,
      evidence: [{
        path: resolved.displayPath,
        startLine: range.startLine,
        endLine: range.endLine,
        contentHash: range.contentHash,
        snippet: range.snippet,
        ...mountTag,
      }],
      truncated: range.truncated,
      unknowns: [],
    }
  }

  if (input.op === 'project_map') {
    const maxEntries = Math.min(80, Math.max(10, input.limit ?? 40))
    const lines: string[] = []
    let truncated = false
    const walk = (dirAbs: string, prefix: string, depth: number): void => {
      if (depth > 2 || lines.length >= maxEntries) {
        if (lines.length >= maxEntries) truncated = true
        return
      }
      let entries
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true })
          .filter(e => !MOUNT_SKIP_DIRS.has(e.name) && !MOUNT_SENSITIVE_FILE_RE.test(e.name))
          .sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        return
      }
      for (const entry of entries) {
        if (lines.length >= maxEntries) {
          truncated = true
          return
        }
        const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isSymbolicLink()) {
          try {
            const target = realpathSync(join(dirAbs, entry.name))
            const relCheck = relative(rootDir, target)
            if (relCheck.startsWith('..') || isAbsolute(relCheck)) continue
          } catch {
            continue
          }
        }
        lines.push(entry.isDirectory() ? `${relPath}/` : relPath)
        if (entry.isDirectory() && depth < 2) {
          walk(join(dirAbs, entry.name), relPath, depth + 1)
        }
      }
    }
    if (existsSync(resolved.absPath) && statSync(resolved.absPath).isDirectory()) {
      walk(resolved.absPath, resolved.relativePath === '.' ? '' : resolved.relativePath, 0)
    }
    return {
      ok: true,
      projectId,
      op: 'project_map',
      summary: `Mapped ${String(lines.length)} path(s) under ${resolved.displayPath}.`,
      evidence: [{ path: resolved.displayPath, snippet: lines.join('\n'), ...mountTag }],
      truncated,
      unknowns: mountMeta === undefined ? [] : ['Read-only session reference mount; native CLI writes stay restricted to primary root.'],
    }
  }

  if (input.op === 'git_changes') {
    const baseRef = input.baseRef?.trim()
    try {
      const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim()
      if (inside !== 'true') throw new Error('not git')
      const statusOut = execFileSync('git', ['status', '--short'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8_000,
      }).trim()
      const diffArgs = baseRef !== undefined && baseRef !== '' ? ['diff', '--stat', baseRef] : ['diff', '--stat']
      const diffStat = execFileSync('git', diffArgs, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8_000,
      }).trim()
      const headRev = tryReadGitHead(rootDir)
      const evidence: AtlasEvidenceItem[] = []
      if (statusOut !== '') {
        evidence.push({ path: formatPath('git:status'), snippet: statusOut.slice(0, 2000), ...mountTag })
      }
      if (diffStat !== '') {
        evidence.push({ path: formatPath(`git:diff:${baseRef ?? 'working-tree'}`), snippet: diffStat.slice(0, 2000), ...mountTag })
      }
      return {
        ok: true,
        projectId,
        op: 'git_changes',
        summary: `Git changes in ${mountMeta === undefined ? 'primary' : `@${mountMeta.alias}`} at ${headRev ?? 'unborn-HEAD'}: `
          + `${statusOut === '' ? 'working tree clean' : `${String(statusOut.split(/\r?\n/u).length)} changed entry(ies)`}.`,
        evidence,
        truncated: statusOut.length > 2000 || diffStat.length > 2000,
        unknowns: [],
      }
    } catch {
      const files = walkCodeFiles(rootDir, '.', rootDir).slice(0, input.limit ?? 20)
      const evidence: AtlasEvidenceItem[] = files.map((f) => {
        let hash = ''
        try {
          hash = sha256Short(readFileSync(f.abs, 'utf8'))
        } catch {
          hash = 'unreadable'
        }
        return { path: formatPath(f.rel), contentHash: hash, snippet: `${formatPath(f.rel)} [${hash}]`, ...mountTag }
      })
      return {
        ok: true,
        projectId,
        op: 'git_changes',
        summary: `Directory ${mountMeta === undefined ? 'primary' : `@${mountMeta.alias}`} is not a Git repository; hashed ${String(evidence.length)} file(s).`,
        evidence,
        truncated: files.length >= (input.limit ?? 20),
        unknowns: ['Not a Git repository; diff history is unavailable, falling back to file hashes.'],
      }
    }
  }

  const files = walkCodeFiles(resolved.absPath, resolved.relativePath, rootDir)

  if (input.op === 'search') {
    const { needle, matches } = atlasLiteralSearch(input)
    const evidence: AtlasEvidenceItem[] = []
    let truncated = false
    for (const f of files) {
      if (evidence.length >= maxHits) {
        truncated = true
        break
      }
      try {
        const st = statSync(f.abs)
        if (st.size > MAX_FILE_BYTES) continue
        const raw = readFileSync(f.abs, 'utf8')
        if (!matches(raw)) continue
        const hash = sha256Short(raw)
        const lines = raw.split(/\r?\n/u)
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          if (matches(line)) {
            evidence.push({
              path: formatPath(f.rel),
              startLine: i + 1,
              endLine: i + 1,
              contentHash: hash,
              snippet: line.trim().slice(0, 220),
              ...mountTag,
            })
            if (evidence.length >= maxHits) {
              truncated = true
              break
            }
          }
        }
      } catch {
        // Ignore unreadable files.
      }
    }
    return {
      ok: true,
      projectId,
      op: 'search',
      summary: `Found ${String(evidence.length)} match(es) for "${needle}" under ${resolved.displayPath}.`,
      evidence,
      truncated,
      unknowns: [],
    }
  }

  if (input.op === 'symbol_find' || input.op === 'references') {
    const needle = (input.symbol ?? input.query ?? '').trim()
    if (needle === '') throw new Error(`Atlas ${input.op} requires \`symbol\` or \`query\`.`)
    const matcher = input.op === 'symbol_find'
      ? new RegExp(
        '^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?'
        + `(function|class|interface|type|enum|const|let|var|def|fn|struct)\\s+(${escapeRegExp(needle)}[A-Za-z0-9_]*)\\b`,
        'u',
      )
      : new RegExp(`\\b${escapeRegExp(needle)}\\b`, 'u')
    const evidence: AtlasEvidenceItem[] = []
    let truncated = false
    for (const f of files) {
      if (evidence.length >= maxHits) {
        truncated = true
        break
      }
      try {
        const st = statSync(f.abs)
        if (st.size > MAX_FILE_BYTES) continue
        const raw = readFileSync(f.abs, 'utf8')
        if (!raw.includes(needle)) continue
        const hash = sha256Short(raw)
        const lines = raw.split(/\r?\n/u)
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          const trimmed = line.trim()
          if (input.op === 'references' && (trimmed.startsWith('//') || trimmed.startsWith('*'))) continue
          const m = matcher.exec(line)
          if (m !== null) {
            const snippet = input.op === 'symbol_find' && m[1] !== undefined && m[2] !== undefined
              ? `[${m[1]} ${m[2]}] ${trimmed.slice(0, 200)}`
              : trimmed.slice(0, 220)
            evidence.push({
              path: formatPath(f.rel),
              startLine: i + 1,
              endLine: i + 1,
              contentHash: hash,
              snippet,
              ...mountTag,
            })
            if (evidence.length >= maxHits) {
              truncated = true
              break
            }
          }
        }
      } catch {
        // Ignore unreadable files.
      }
    }
    return {
      ok: true,
      projectId,
      op: input.op,
      summary: `Found ${String(evidence.length)} ${input.op === 'symbol_find' ? 'symbol definition(s)' : 'reference(s)'} matching "${needle}" under ${resolved.displayPath}.`,
      evidence,
      truncated,
      unknowns: ['Lexical scan (no live LSP server attached).'],
    }
  }

  // `dependencies` on mount root.
  const importRe = /(?:import\s+(?:type\s+)?[\s\S]*?\s+from\s+|export\s+[\s\S]*?\s+from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/gu
  const pyImportRe = /^(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gmu
  const evidence: AtlasEvidenceItem[] = []
  let truncated = false
  for (const f of files) {
    if (evidence.length >= maxHits) {
      truncated = true
      break
    }
    try {
      const st = statSync(f.abs)
      if (st.size > MAX_FILE_BYTES) continue
      const raw = readFileSync(f.abs, 'utf8')
      const deps = new Set<string>()
      if (f.rel.endsWith('package.json')) {
        try {
          const pkg = JSON.parse(raw) as {
            readonly dependencies?: Record<string, string>
            readonly peerDependencies?: Record<string, string>
          }
          for (const dep of Object.keys(pkg.dependencies ?? {})) deps.add(dep)
          for (const dep of Object.keys(pkg.peerDependencies ?? {})) deps.add(`${dep} (peer)`)
        } catch {
          // Invalid JSON skipped.
        }
      } else if (f.rel.endsWith('.py')) {
        for (const m of raw.matchAll(pyImportRe)) {
          const mod = m[1] ?? m[2]
          if (mod !== undefined) deps.add(mod)
        }
      } else {
        for (const m of raw.matchAll(importRe)) {
          if (m[1] !== undefined) deps.add(m[1])
        }
      }
      if (deps.size > 0) {
        evidence.push({
          path: formatPath(f.rel),
          contentHash: sha256Short(raw),
          snippet: [...deps].slice(0, 24).join(', '),
          ...mountTag,
        })
      }
    } catch {
      // Ignore unreadable files.
    }
  }
  return {
    ok: true,
    projectId,
    op: 'dependencies',
    summary: `Extracted dependency edges for ${String(evidence.length)} file(s) under ${resolved.displayPath}.`,
    evidence,
    truncated,
    unknowns: ['Static import/manifest graph only; dynamic runtime imports are not evaluated.'],
  }
}

/**
 * Execute any of the 9 full P6 Atlas read-only operations strictly within the project boundary (R04).
 * When `mount` or an `@alias/...` path is supplied, searches only authorized read-only session mounts
 * without ever touching secondary project Timelines or re-owning projects.
 * @param store - Counter project SQLite store.
 * @param input - Structured Atlas query input.
 * @returns Evidence with paths, line numbers, content hashes, truncation notice, and explicit unknowns.
 */
export function runFullAtlasQuery(
  store: CounterProjectStore,
  input: FullAtlasQueryInput,
  sessionRoot?: string,
): FullAtlasQueryResult {
  if (input.terms !== undefined && input.op !== 'search') throw new Error('terms requires search')
  if (input.paths !== undefined) {
    if (input.op !== 'read_range' || input.path !== undefined || input.mount?.trim() === '*') {
      throw new Error('Use paths only for read_range without path or wildcard mount')
    }
    const { paths, ...single } = input
    const files = atlasBatch(paths, 10, 'paths')
    const start = Math.max(1, input.startLine ?? 1)
    const endLine = Math.min(input.endLine ?? Infinity, start + Math.floor(200 / files.length) - 1)
    const evidence: AtlasEvidenceItem[] = []
    let truncated = false
    // Resolve every file through the same session root and permission checks as a single read.
    for (const path of files) {
      const result = runFullAtlasQuery(store, { ...single, path, endLine }, sessionRoot)
      truncated ||= result.truncated
      for (const item of result.evidence) {
        const snippet = item.snippet.slice(0, Math.floor(16000 / files.length))
        truncated ||= snippet.length !== item.snippet.length
        evidence.push({ ...item, snippet })
      }
    }
    return {
      ok: true, projectId: input.projectId, op: input.op, evidence, truncated,
      summary: `Read ${String(files.length)} files.`, unknowns: [],
    }
  }
  const requestedMount = input.mount?.trim() ?? ''
  const pathStartsWithMount = input.path?.trim().startsWith('@') === true
  // Existing conversations keep their original cwd after a primary swap. Timeline stays bound to the project.
  if (sessionRoot && input.op !== 'task_lookup' && input.op !== 'anchor_resolve'
    && !pathStartsWithMount && (!requestedMount || requestedMount === 'primary')) {
    const project = store.getProject(input.projectId)
    if (project && project.root !== sessionRoot) {
      return runAtlasQueryOnRoot(project.id, sessionRoot, {
        ...EMPTY_SESSION_MOUNTS_MANIFEST, mounts: input.attachedMounts ?? [],
      }, input)
    }
  }
  if ((requestedMount !== '' && requestedMount !== 'primary') || pathStartsWithMount) {
    const project = store.getProject(input.projectId)
    if (project === undefined) {
      throw new Error(`Atlas access denied: unknown project "${input.projectId}"`)
    }
    if (input.op === 'task_lookup' || input.op === 'anchor_resolve') {
      throw new Error(
        'Atlas access denied: Timeline queries are scoped to the primary project only; secondary mounts never expose or merge Timeline assets.',
      )
    }
    const manifest: SessionMountsManifest = {
      ...EMPTY_SESSION_MOUNTS_MANIFEST,
      mounts: input.attachedMounts ?? [],
    }
    if (requestedMount === '*') {
      const { mount: _ignoredMount, ...primaryInput } = input
      const results: FullAtlasQueryResult[] = [
        runAtlasQueryOnRoot(project.id, sessionRoot ?? project.root, manifest, primaryInput),
      ]
      const unknowns: string[] = [...results[0]?.unknowns ?? []]
      for (const m of manifest.mounts) {
        try {
          const res = runAtlasQueryOnRoot(project.id, sessionRoot ?? project.root, manifest, input, m)
          results.push(res)
          unknowns.push(...res.unknowns)
        } catch (error) {
          unknowns.push(`Mount @${m.alias} skipped: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const evidence = results.flatMap(r => r.evidence)
      const uniqueUnknowns = [...new Set(unknowns)]
      return {
        ok: true,
        projectId: project.id,
        op: input.op,
        summary: `Searched primary and ${String(manifest.mounts.length)} attached mount(s): ${String(evidence.length)} item(s).`,
        evidence,
        truncated: results.some(r => r.truncated),
        unknowns: uniqueUnknowns,
      }
    }
    const resolvedTarget = resolveMountReference({
      primaryRoot: sessionRoot ?? project.root,
      manifest,
      ...input.path === undefined ? {} : { referencePath: input.path },
      ...requestedMount === '' ? {} : { mount: requestedMount },
    })
    const targetMount = manifest.mounts.find(m => m.mountId === resolvedTarget.mountId)
    return runAtlasQueryOnRoot(project.id, sessionRoot ?? project.root, manifest, input, targetMount)
  }

  if (input.op === 'task_lookup' && input.taskId !== undefined) {
    return readTaskContext(store, input.projectId, input.taskId.trim(), input.query)
  }
  if (input.op === 'project_map') {
    const reqPath = input.path?.trim() ?? ''
    if (reqPath === '' || reqPath === '.') {
      const project = store.getProject(input.projectId)
      if (project === undefined) {
        throw new Error(`Atlas access denied: unknown project "${input.projectId}"`)
      }
      const index = buildWorkspaceCodeIndex(project.root)
      if (index.fileCount > 0) {
        const evidence: AtlasEvidenceItem[] = index.modules.slice(0, 30).map((mod) => {
          const deps = mod.dependencies.length > 0 ? ` | deps: ${mod.dependencies.join(', ')}` : ''
          const exps = mod.exports.length > 0 ? ` | exports: ${mod.exports.slice(0, 8).join(', ')}` : ''
          return {
            path: mod.module,
            snippet: `${String(mod.fileCount)} files, ${String(mod.lineCount)} lines${deps}${exps}\n${mod.files.slice(0, 12).join(', ')}`,
          }
        })
        if (index.edges.length > 0) {
          evidence.push({
            path: 'atlas:module-edges',
            snippet: index.edges.map(e => `${e.from} -> ${e.to} (${String(e.count)})`).join('\n'),
          })
        }
        return {
          ok: true,
          projectId: project.id,
          op: 'project_map',
          summary: `L1 Index: ${String(index.moduleCount)} module(s), ${String(index.fileCount)} file(s), ${String(index.edgeCount)} dependency edge(s).`,
          evidence,
          truncated: index.modules.length > 30,
          unknowns: [],
        }
      }
    }
  }
  if (
    input.op === 'project_map'
    || input.op === 'search'
    || input.op === 'read_range'
    || input.op === 'task_lookup'
  ) {
    const basic: BasicAtlasQueryResult = runBasicAtlasQuery(store, {
      projectId: input.projectId,
      op: input.op,
      ...input.path === undefined ? {} : { path: input.path },
      ...input.terms === undefined ? {} : { terms: input.terms },
      ...input.query === undefined ? {} : { query: input.query },
      ...input.startLine === undefined ? {} : { startLine: input.startLine },
      ...input.endLine === undefined ? {} : { endLine: input.endLine },
      ...input.limit === undefined ? {} : { limit: input.limit },
    })
    if (input.op === 'task_lookup') {
      // Enrich task_lookup with confirmed assets and verified code anchors for fresh-session continuity!
      const timeline = store.getTimelineSnapshot(input.projectId)
      const queryLower = input.query?.trim().toLowerCase() ?? ''
      const assetHits: AtlasEvidenceItem[] = timeline.assets
        .filter(asset =>
          queryLower === ''
          || asset.id.toLowerCase().includes(queryLower)
          || asset.title.toLowerCase().includes(queryLower)
          || asset.summary.toLowerCase().includes(queryLower)
          || timelineBlocksToText(asset.body).toLowerCase().includes(queryLower))
        .slice(0, 8)
        .map(asset => ({
          path: `asset:${asset.id}@v${String(asset.latestVersion)}`,
          snippet: `[${asset.type}/${asset.placement} · ${asset.category} · ${asset.state} · scope:${asset.scope}] `
            + `${asset.title}: ${asset.summary} (linked tasks: ${asset.arrowTaskIds.join(', ') || asset.linkedTaskIds.join(', ') || 'none'})`,
        }))
      const root = store.getProject(input.projectId)?.root
      const validAnchors = store.listValidCodeAnchors(input.projectId, input.taskId).slice(0, 10)
        .filter(anchor => root !== undefined && anchorStillMatches(root, anchor))
      const anchorHits: AtlasEvidenceItem[] = validAnchors.slice(0, 10).map(anc => ({
        path: `${anc.path}:${String(anc.startLine)}-${String(anc.endLine)}`,
        startLine: anc.startLine,
        endLine: anc.endLine,
        contentHash: anc.snippetHash,
        snippet: `[anchor:${anc.validity}] task ${anc.taskId}${anc.symbol === null ? '' : ` · symbol ${anc.symbol}`}`,
      }))
      return {
        ...basic,
        summary: `${basic.summary} (${String(assetHits.length)} asset(s), ${String(validAnchors.length)} verified anchor(s)).`,
        evidence: [...basic.evidence, ...assetHits, ...anchorHits],
        anchors: validAnchors,
      }
    }
    return basic
  }

  const project = store.getProject(input.projectId)
  if (project === undefined) {
    throw new Error(`Atlas access denied: unknown project "${input.projectId}"`)
  }

  if (input.op === 'anchor_resolve') {
    const requestedAnchorId = input.anchorId?.trim()
      || (input.taskId === undefined ? input.query?.trim() || undefined : undefined)
    let resolved = resolveAndVerifyAnchors(store, project.id, {
      ...input.taskId === undefined ? {} : { taskId: input.taskId },
      ...requestedAnchorId === undefined ? {} : { anchorId: requestedAnchorId },
    })
    // When callers pass a symbol/path via `query` rather than an exact `anchorId`, fall back to matching anchors.
    if (resolved.length === 0 && input.anchorId === undefined && input.query !== undefined && input.query.trim() !== '') {
      const needle = input.query.trim().toLowerCase()
      const allAnchors = resolveAndVerifyAnchors(store, project.id, {
        ...input.taskId === undefined ? {} : { taskId: input.taskId },
      })
      resolved = allAnchors.filter(anc =>
        (anc.symbol !== null && anc.symbol.toLowerCase().includes(needle))
        || anc.path.toLowerCase().includes(needle),
      )
    }
    const evidence: AtlasEvidenceItem[] = resolved.map(anc => ({
      path: anc.path,
      startLine: anc.startLine,
      endLine: anc.endLine,
      contentHash: anc.snippetHash,
      snippet: `[${anc.validity}] task ${anc.taskId}${anc.symbol === null ? '' : ` (${anc.symbol})`}`
        + (anc.candidateNote === null ? '' : ` — ${anc.candidateNote}`),
    }))
    const pendingCount = resolved.filter(a => a.validity === 'pending_relocation').length
    const unknowns: string[] = []
    if (resolved.length === 0) {
      if (requestedAnchorId !== undefined) {
        unknowns.push(`No code anchor found matching anchorId "${requestedAnchorId}".`)
      } else if (input.taskId !== undefined) {
        unknowns.push(`No code anchors recorded for task "${input.taskId}".`)
      }
    }
    if (pendingCount > 0) {
      unknowns.push('Pending-relocation anchors are excluded from Context Packs until re-verified.')
    }
    return {
      ok: true,
      projectId: project.id,
      op: 'anchor_resolve',
      summary: `Verified ${String(resolved.length)} code anchor(s): `
        + `${String(resolved.length - pendingCount)} valid/relocated, ${String(pendingCount)} pending_relocation.`,
      evidence,
      truncated: false,
      unknowns,
      anchors: resolved,
    }
  }

  if (input.op === 'git_changes') {
    const baseRef = input.baseRef?.trim()
    try {
      const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: project.root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim()
      if (inside !== 'true') throw new Error('not git')
      const statusOut = execFileSync('git', ['status', '--short'], {
        cwd: project.root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8_000,
      }).trim()
      const diffArgs = baseRef !== undefined && baseRef !== '' ? ['diff', '--stat', baseRef] : ['diff', '--stat']
      const diffStat = execFileSync('git', diffArgs, {
        cwd: project.root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8_000,
      }).trim()
      const headRev = tryReadGitHead(project.root)
      const evidence: AtlasEvidenceItem[] = []
      if (statusOut !== '') evidence.push({ path: 'git:status', snippet: statusOut.slice(0, 2000) })
      if (diffStat !== '') evidence.push({ path: `git:diff:${baseRef ?? 'working-tree'}`, snippet: diffStat.slice(0, 2000) })
      return {
        ok: true,
        projectId: project.id,
        op: 'git_changes',
        summary: `Git changes at ${headRev ?? 'unborn-HEAD'}: `
          + `${statusOut === '' ? 'working tree clean' : `${String(statusOut.split(/\r?\n/u).length)} changed entry(ies)`}.`,
        evidence,
        truncated: statusOut.length > 2000 || diffStat.length > 2000,
        unknowns: [],
      }
    } catch {
      // Non-Git fallback (§6.4): list recent workspace files with content hashes.
      const files = walkCodeFiles(project.root, '.').slice(0, input.limit ?? 20)
      const evidence: AtlasEvidenceItem[] = files.map((f) => {
        let hash = ''
        try {
          hash = sha256Short(readFileSync(f.abs, 'utf8'))
        } catch {
          hash = 'unreadable'
        }
        return { path: f.rel, contentHash: hash, snippet: `${f.rel} [${hash}]` }
      })
      return {
        ok: true,
        projectId: project.id,
        op: 'git_changes',
        summary: `Workspace is not a Git repository; hashed ${String(evidence.length)} project file(s).`,
        evidence,
        truncated: files.length >= (input.limit ?? 20),
        unknowns: ['Not a Git repository; diff history is unavailable, falling back to file hashes.'],
      }
    }
  }

  const baseTarget = assertInsideProjectRoot(project.root, input.path ?? '.')
  const files = walkCodeFiles(baseTarget.abs, baseTarget.rel)
  const maxHits = Math.min(40, Math.max(1, input.limit ?? 16))

  if (input.op === 'symbol_find') {
    const needle = (input.symbol ?? input.query ?? '').trim()
    if (needle === '') throw new Error('Atlas symbol_find requires `symbol` or `query`.')
    const defRe = new RegExp(
      '^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?'
      + `(function|class|interface|type|enum|const|let|var|def|fn|struct)\\s+(${escapeRegExp(needle)}[A-Za-z0-9_]*)\\b`,
      'u',
    )
    const evidence: AtlasEvidenceItem[] = []
    let truncated = false
    for (const f of files) {
      if (evidence.length >= maxHits) {
        truncated = true
        break
      }
      try {
        const st = statSync(f.abs)
        if (st.size > MAX_FILE_BYTES) continue
        const raw = readFileSync(f.abs, 'utf8')
        if (!raw.includes(needle)) continue
        const hash = sha256Short(raw)
        const lines = raw.split(/\r?\n/u)
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          const m = defRe.exec(line)
          if (m?.[1] !== undefined && m[2] !== undefined) {
            evidence.push({
              path: f.rel,
              startLine: i + 1,
              endLine: i + 1,
              contentHash: hash,
              snippet: `[${m[1]} ${m[2]}] ${line.trim().slice(0, 200)}`,
            })
            if (evidence.length >= maxHits) {
              truncated = true
              break
            }
          }
        }
      } catch {
        // Ignore unreadable files.
      }
    }
    return {
      ok: true,
      projectId: project.id,
      op: 'symbol_find',
      summary: `Found ${String(evidence.length)} symbol definition(s) matching "${needle}".`,
      evidence,
      truncated,
      unknowns: ['Lexical declaration scan (no live LSP server attached); verify dynamic re-exports if needed.'],
    }
  }

  if (input.op === 'references') {
    const needle = (input.symbol ?? input.query ?? '').trim()
    if (needle === '') throw new Error('Atlas references requires `symbol` or `query`.')
    const wordRe = new RegExp(`\\b${escapeRegExp(needle)}\\b`, 'u')
    const evidence: AtlasEvidenceItem[] = []
    let truncated = false
    for (const f of files) {
      if (evidence.length >= maxHits) {
        truncated = true
        break
      }
      try {
        const st = statSync(f.abs)
        if (st.size > MAX_FILE_BYTES) continue
        const raw = readFileSync(f.abs, 'utf8')
        if (!raw.includes(needle)) continue
        const hash = sha256Short(raw)
        const lines = raw.split(/\r?\n/u)
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          const trimmed = line.trim()
          if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
          if (wordRe.test(line)) {
            evidence.push({
              path: f.rel,
              startLine: i + 1,
              endLine: i + 1,
              contentHash: hash,
              snippet: trimmed.slice(0, 220),
            })
            if (evidence.length >= maxHits) {
              truncated = true
              break
            }
          }
        }
      } catch {
        // Ignore unreadable files.
      }
    }
    return {
      ok: true,
      projectId: project.id,
      op: 'references',
      summary: `Found ${String(evidence.length)} reference(s) to "${needle}".`,
      evidence,
      truncated,
      unknowns: ['Word-boundary lexical references (no live LSP server attached); string literals may appear.'],
    }
  }

  // `dependencies` — extract import/export/require edges and package.json dependencies.
  const importRe = /(?:import\s+(?:type\s+)?[\s\S]*?\s+from\s+|export\s+[\s\S]*?\s+from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/gu
  const pyImportRe = /^(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gmu
  const evidence: AtlasEvidenceItem[] = []
  let truncated = false
  const depReqPath = input.path?.trim() ?? ''
  if (depReqPath === '' || depReqPath === '.') {
    const index = buildWorkspaceCodeIndex(project.root)
    if (index.edges.length > 0) {
      evidence.push({
        path: 'atlas:module-dependencies',
        snippet: index.edges.map(e => `${e.from} -> ${e.to} (${String(e.count)})`).join('\n'),
      })
    }
  }

  for (const f of files) {
    if (evidence.length >= maxHits) {
      truncated = true
      break
    }
    try {
      const st = statSync(f.abs)
      if (st.size > MAX_FILE_BYTES) continue
      const raw = readFileSync(f.abs, 'utf8')
      const deps = new Set<string>()
      if (f.rel.endsWith('package.json')) {
        try {
          const pkg = JSON.parse(raw) as {
            readonly dependencies?: Record<string, string>
            readonly peerDependencies?: Record<string, string>
          }
          for (const dep of Object.keys(pkg.dependencies ?? {})) deps.add(dep)
          for (const dep of Object.keys(pkg.peerDependencies ?? {})) deps.add(`${dep} (peer)`)
        } catch {
          // Invalid JSON skipped.
        }
      } else if (f.rel.endsWith('.py')) {
        for (const m of raw.matchAll(pyImportRe)) {
          const mod = m[1] ?? m[2]
          if (mod !== undefined) deps.add(mod)
        }
      } else {
        for (const m of raw.matchAll(importRe)) {
          if (m[1] !== undefined) deps.add(m[1])
        }
      }
      if (deps.size > 0) {
        evidence.push({
          path: f.rel,
          contentHash: sha256Short(raw),
          snippet: [...deps].slice(0, 24).join(', '),
        })
      }
    } catch {
      // Ignore unreadable files.
    }
  }
  return {
    ok: true,
    projectId: project.id,
    op: 'dependencies',
    summary: `Extracted dependency edges for ${String(evidence.length)} file(s) under ${baseTarget.rel}.`,
    evidence,
    truncated,
    unknowns: ['Static import/manifest graph only; dynamic runtime imports are not evaluated.'],
  }
}

/** Input accepted by {@link queryTimelineView}. */
export interface TimelineReadQueryInput {
  readonly view?: TimelineReadView
  readonly query?: string
  readonly assetId?: string
  readonly taskId?: string
  readonly status?: string
  readonly type?: string
  readonly limit?: number
}

/** Compact progressive-disclosure Timeline read result shared by native and MCP `timeline_read`. */
export interface TimelineReadQueryResult {
  readonly view: TimelineReadView
  readonly summary: string
  readonly text: string
}

function normalizeSearch(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function matchesSearch(query: string, ...fields: Array<string | null | undefined>): boolean {
  if (query === '') return true
  const tokens = query.split(/\s+/u).filter(Boolean)
  const haystack = fields.filter(Boolean).join(' ').toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

/**
 * Progressive-disclosure read query against a project's Timeline SQLite state.
 * Keeps context lean: `overview`, `tasks`, `assets`, `library` (1-line index),
 * `asset_detail` (full Markdown body for one assetId), and `architecture` (L1/L2 features).
 * @param store - Project SQLite store.
 * @param projectId - Target project ID.
 * @param input - View and optional filters.
 * @returns Concise structured text ready for AI consumption.
 */
export function queryTimelineView(
  store: CounterProjectStore,
  projectId: string,
  input: TimelineReadQueryInput = {},
  snapshot = store.getTimelineSnapshot(projectId),
): TimelineReadQueryResult {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 30)))
  const query = normalizeSearch(input.query)
  const requestedAssetId = input.assetId?.trim() || ''
  const requestedTaskId = input.taskId?.trim() || ''
  const view: TimelineReadView = input.view
    ?? (requestedAssetId !== '' ? 'asset_detail' : requestedTaskId !== '' ? 'tasks' : 'overview')

  if (view === 'asset_detail') {
    if (requestedAssetId === '') {
      return {
        view,
        summary: 'asset_detail requires assetId.',
        text: 'Specify `assetId` (from `timeline_read({ view: "library" })` or `timeline_read({ view: "assets" })`) to read its full content.',
      }
    }
    // Prefer literal IDs. Only interpret the displayed @v suffix when no exact ID exists.
    const exact = snapshot.assets.find(a => a.id === requestedAssetId)
    const ref = exact ? null : /^(.*)@v([1-9]\d*)$/u.exec(requestedAssetId)
    const asset = exact ?? (ref ? snapshot.assets.find(a => a.id === ref[1]) : undefined)
    if (asset === undefined) {
      return {
        view,
        summary: `Asset not found: ${requestedAssetId}`,
        text: `No Timeline asset with id "${requestedAssetId}" exists.`,
      }
    }
    if (ref && Number(ref[2]) !== asset.latestVersion) {
      const version = asset.versions.find(v => v.version === Number(ref[2]))
      const current = `${asset.id}@v${String(asset.latestVersion)}`
      if (!version) {
        const message = `Unknown version ${requestedAssetId}. Latest is ${current}.`
        return { view, summary: message, text: message }
      }
      return {
        view,
        summary: `Historical version ${requestedAssetId}. Latest is ${current}.`,
        text: [`# ${version.title} (${requestedAssetId})`, `Historical (${version.state}). Latest is ${current}.`,
          version.summary, timelineBlocksToText(version.body)].join('\n').trim(),
      }
    }
    const bodyText = timelineBlocksToText(asset.body).trim()
    const lines: string[] = [
      `# ${asset.title} (${asset.id}@v${String(asset.latestVersion)})`,
      `Type: ${asset.type} | Category: ${asset.category} | Placement: ${asset.placement} | State: ${asset.state} | Scope: ${asset.scope}`,
      `Summary: ${asset.summary}`,
    ]
    if (asset.placement === 'global') {
      lines.push('Applicability: Global — applies across the entire project.')
    } else if (asset.placement === 'library') {
      lines.push('Applicability: Project reference library (on-demand knowledge, not task-bound).')
    } else if (asset.linkedTaskIds.length > 0) {
      lines.push(`Bound tasks: ${asset.linkedTaskIds.join(', ')}`)
    }
    if (asset.designId !== undefined) {
      const detail = store.getDesignDetail(projectId, asset.designId)
      const activeVer = detail?.versions.find(v => v.version === asset.latestVersion) ?? detail?.versions[0]
      if (detail !== undefined) {
        lines.push(`UI Design: designId=${detail.draft.id}, mode=${detail.draft.mode}, confirmedVersion=${detail.draft.confirmedVersion ?? 'draft'}`)
      }
      if (activeVer !== undefined && activeVer.constraints.length > 0) {
        lines.push('Design constraints / tokens:', ...activeVer.constraints.map(c => `- ${c}`))
      }
    }
    if (bodyText !== '') {
      lines.push('', bodyText)
    }
    if (asset.versions.length > 1) {
      lines.push('', `Versions (${String(asset.versions.length)}): ${asset.versions.slice(0, 5).map(v => `v${String(v.version)}(${v.state})`).join(', ')}`)
    }
    return {
      view,
      summary: `Read ${asset.id}@v${String(asset.latestVersion)} (${asset.placement}/${asset.type}).`,
      text: lines.join('\n'),
    }
  }

  if (view === 'tasks') {
    if (requestedTaskId !== '') {
      const node = snapshot.tasks.find(t => t.task.id === requestedTaskId)
      if (node === undefined) {
        return {
          view,
          summary: `Task not found: ${requestedTaskId}`,
          text: `No Timeline task with id "${requestedTaskId}" exists.`,
        }
      }
      const taskLinks = node.links ?? []
      const specificLinks = taskLinks.filter(l => l.origin !== 'scope')
      const globalCount = taskLinks.filter(l => l.origin === 'scope').length
      const lines: string[] = [
        `# [${node.task.id}] ${node.task.title}`,
        `Status: ${node.task.status} | Phase: ${node.task.phase || 'Core'} | Updated: ${node.task.updatedAt}`,
        `Goal: ${node.task.goal}`,
      ]
      if (node.task.acceptance.length > 0) {
        lines.push('Acceptance:', ...node.task.acceptance.map(a => `- ${a}`))
      }
      if (node.task.dependsOn.length > 0) {
        lines.push(`Depends on: ${node.task.dependsOn.join(', ')}`)
      }
      if (specificLinks.length > 0) {
        lines.push('Task-specific constraints & designs:', ...specificLinks.map(l => `- ${l.assetId}@v${String(l.version)} (${l.origin}${l.conflicts.length > 0 ? `, conflicts: ${l.conflicts.join(',')}` : ''})`))
      }
      if (globalCount > 0) {
        lines.push(`Inherited global constraints: ${String(globalCount)} (already active globally)`)
      }
      if (node.anchors.length > 0) {
        lines.push('Code anchors:', ...node.anchors.slice(0, 12).map(a => `- ${a.path}:${String(a.startLine)}-${String(a.endLine)}${a.symbol ? ` (${a.symbol})` : ''}`))
      }
      return {
        view,
        summary: `Task ${node.task.id} (${node.task.status}).`,
        text: lines.join('\n'),
      }
    }

    const statusFilter = normalizeSearch(input.status)
    const rank = (status: string): number => (
      status === 'running' ? 0
        : status === 'blocked' ? 1
          : status === 'pending_review' ? 2
            : status === 'ready' ? 3
              : status === 'planned' ? 4
                : status === 'done' ? 5
                  : 6
    )
    const filtered = snapshot.tasks
      .filter((node) => {
        if (statusFilter === 'active') {
          if (node.task.status === 'done' || node.task.status === 'cancelled') return false
        } else if (statusFilter !== '' && node.task.status !== statusFilter) {
          return false
        }
        return matchesSearch(query, node.task.id, node.task.title, node.task.goal, node.task.phase)
      })
      .sort((a, b) => rank(a.task.status) - rank(b.task.status) || b.task.updatedAt.localeCompare(a.task.updatedAt))
    const shown = filtered.slice(0, limit)
    const lines = shown.map((node) => {
      const specific = (node.links ?? []).filter(l => l.origin !== 'scope').map(l => l.assetId)
      const specNote = specific.length > 0 ? ` [bound: ${specific.join(', ')}]` : ''
      return `- [${node.task.id}] (${node.task.status} | ${node.task.phase || 'Core'}) ${node.task.title} — ${node.task.goal}${specNote}`
    })
    const header = `Timeline tasks (${String(shown.length)} of ${String(filtered.length)} matching; total ${String(snapshot.tasks.length)}):`
    return {
      view,
      summary: `Listed ${String(shown.length)} of ${String(filtered.length)} Timeline task(s).`,
      text: shown.length === 0 ? `${header}\n(none)` : `${header}\n${lines.join('\n')}`,
    }
  }

  if (view === 'library') {
    const typeFilter = normalizeSearch(input.type)
    const docs = snapshot.assetSections.library.filter((asset) => {
      if (typeFilter !== '' && asset.type !== typeFilter && asset.category !== typeFilter) return false
      const bodyPreview = timelineBlocksToText(asset.body).slice(0, 600)
      return matchesSearch(query, asset.id, asset.title, asset.summary, asset.type, asset.category, bodyPreview)
    })
    const shown = docs.slice(0, limit)
    const lines = shown.map(a => `- [${a.id}] (${a.type}/${a.category}) ${a.title} — ${a.summary}`)
    const footer = shown.length > 0
      ? '\nCall `timeline_read({ view: "asset_detail", assetId: "<id>" })` to read the full document body.'
      : ''
    return {
      view,
      summary: `Found ${String(docs.length)} library document(s).`,
      text: `Project Library (${String(shown.length)} of ${String(docs.length)} matching):\n${shown.length === 0 ? '(none)' : lines.join('\n')}${footer}`,
    }
  }

  if (view === 'assets') {
    const typeFilter = normalizeSearch(input.type)
    const filterAssets = (list: typeof snapshot.assets) => list.filter((asset) => {
      const matchesType = typeFilter === 'constraint' || typeFilter === 'constraints'
        ? asset.placement === 'global' || asset.placement === 'targeted'
        : !typeFilter || asset.type === typeFilter || asset.placement === typeFilter || asset.category === typeFilter
      if (!matchesType) return false
      return matchesSearch(query, asset.id, asset.title, asset.summary, asset.type, asset.category)
    })
    const globalList = filterAssets(snapshot.assetSections.globalConstraints)
    const targetedList = filterAssets(snapshot.assetSections.targetedConstraints)
    const designList = filterAssets(snapshot.assetSections.designs)
    const lines: string[] = []
    if (globalList.length > 0) {
      lines.push(`Global constraints (${String(globalList.length)} — apply globally):`)
      for (const a of globalList.slice(0, limit)) {
        lines.push(`- [${a.id}@v${String(a.latestVersion)}] (${a.type}/${a.state}) ${a.title} — ${a.summary}`)
      }
    }
    if (targetedList.length > 0) {
      lines.push(`Targeted constraints (${String(targetedList.length)}):`)
      for (const a of targetedList.slice(0, limit)) {
        const bound = a.linkedTaskIds.length > 0 ? ` [tasks: ${a.linkedTaskIds.join(', ')}]` : ''
        lines.push(`- [${a.id}@v${String(a.latestVersion)}] (${a.type}/${a.state}) ${a.title} — ${a.summary}${bound}`)
      }
    }
    if (designList.length > 0) {
      lines.push(`UI Designs (${String(designList.length)}):`)
      for (const a of designList.slice(0, limit)) {
        const bound = a.linkedTaskIds.length > 0 ? ` [tasks: ${a.linkedTaskIds.join(', ')}]` : ''
        lines.push(`- [${a.id}@v${String(a.latestVersion)}] (${a.designMode ?? 'design'}/${a.state}) ${a.title} — ${a.summary}${bound}`)
      }
    }
    lines.push(`Reference library: ${String(snapshot.assetSections.library.length)} doc(s) (use view: "library" to search).`)
    return {
      view,
      summary: `${String(globalList.length)} global, ${String(targetedList.length)} targeted, ${String(designList.length)} design(s), ${String(snapshot.assetSections.library.length)} library doc(s).`,
      text: lines.join('\n'),
    }
  }

  if (view === 'architecture') {
    const features = store.listFeatureIndex(projectId)
    const matched = features.filter(f => matchesSearch(query, f.featureId, f.domain, f.title, f.summary))
    const shown = matched.slice(0, limit)
    if (query !== '' && shown.length > 0 && shown.length <= 5) {
      const detailed = store.expandFeatures(projectId, shown.map(f => f.featureId))
      const lines = detailed.map((f) => {
        const eps = f.entryPoints.map(ep => `${ep.file}${ep.symbols.length > 0 ? ` (${ep.symbols.slice(0, 6).join(', ')})` : ''}`).join('; ')
        return [
          `- [${f.featureId}] (${f.domain}) ${f.title} — ${f.summary}`,
          ...f.callChain ? [`  Chain: ${f.callChain}`] : [],
          ...eps ? [`  Files: ${eps}`] : [],
          ...f.testFiles.length > 0 ? [`  Tests: ${f.testFiles.join(', ')}`] : [],
        ].join('\n')
      })
      return {
        view,
        summary: `Expanded ${String(detailed.length)} matching architecture feature(s).`,
        text: `Architecture features (${String(detailed.length)} matched):\n${lines.join('\n')}`,
      }
    }
    const lines = shown.map(f => `- [${f.featureId}] (${f.domain}) ${f.title} — ${f.summary}`)
    return {
      view,
      summary: `Listed ${String(shown.length)} of ${String(matched.length)} architecture feature(s).`,
      text: `Architecture features (${String(shown.length)} of ${String(matched.length)}):\n${shown.length === 0 ? '(none)' : lines.join('\n')}`,
    }
  }

  // Default: concise 'overview'
  const activeTasks = snapshot.tasks
    .filter(n => n.task.status !== 'done' && n.task.status !== 'cancelled')
    .sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt))
  const blockedCount = snapshot.tasks.filter(n => n.task.status === 'blocked' || n.task.needsReview).length
  const doneCount = snapshot.tasks.filter(n => n.task.status === 'done').length
  const globalConfirmed = snapshot.assetSections.globalConstraints.filter(a => a.state === 'confirmed')
  const featureCount = store.listFeatureIndex(projectId).length
  const lines: string[] = [
    `Project: ${snapshot.project.description || snapshot.project.root}`,
    `Tasks: ${String(activeTasks.length)} active (${String(snapshot.stats.runningTasks)} running, ${String(blockedCount)} blocked), ${String(doneCount)} done`,
    `Assets: ${String(globalConfirmed.length)} global constraints, ${String(snapshot.assetSections.targetedConstraints.length)} targeted, ${String(snapshot.assetSections.designs.length)} designs, ${String(snapshot.assetSections.library.length)} library docs | Architecture: ${String(featureCount)} features`,
  ]
  if (activeTasks.length > 0) {
    lines.push('', 'Active tasks (newest first):')
    for (const n of activeTasks.slice(0, 10)) {
      lines.push(`- [${n.task.id}] (${n.task.status} | ${n.task.phase || 'Core'}) ${n.task.title}`)
    }
  }
  if (globalConfirmed.length > 0) {
    const shown = globalConfirmed.slice(0, Math.min(15, limit))
    lines.push('', shown.length === globalConfirmed.length ? 'Global constraints:' : 'Global constraints (partial, see assets):')
    let detailBudget = 1_200
    for (const a of shown) {
      const label = a.summary.startsWith(a.title) ? a.summary : `${a.title}: ${a.summary}`
      const body = a.type === 'rule' && a.body.length ? timelineBlocksToText(a.body).trim() : ''
      const inline = body.length > 0 && body.length <= Math.min(detailBudget, 480)
      const kind = inline || !a.body.length ? 'complete' : 'summary'
      lines.push(`- [${a.id}@v${String(a.latestVersion)}] (${a.type}, ${kind}) ${label}`)
      if (inline && !label.includes(body)) {
        lines.push(body)
        detailBudget -= body.length
      }
    }
  }
  return {
    view: 'overview',
    summary: `${String(activeTasks.length)} active tasks, ${String(doneCount)} done, ${String(globalConfirmed.length)} global constraints, ${String(snapshot.assetSections.library.length)} library docs.`,
    text: lines.join('\n'),
  }
}

/**
 * Register the Main-only `project_apply_change` tool and strictly read-only `/api/counter/timeline`
 * HTTP route (R01) onto `ctx`.
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param onFlowChanged - SSE notifier for live client updates.
 * @param tracker - Optional active delegation tracker for child role resolution.
 */
export function registerCounterTimelineAndProjectTools(
  ctx: Context,
  store: CounterProjectStore,
  onFlowChanged: (reason: string) => void,
  tracker?: ActiveDelegationTracker,
): void {
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_TIMELINE_READ_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Read project Timeline state with progressive disclosure (read-only). '
        + 'Views: `overview` (active tasks + global constraints summary), `tasks` (list/filter tasks or inspect one `taskId`), '
        + '`assets` (global/targeted constraints & UI designs), `library` (search reference/spec/architecture docs by 1-line summary), '
        + '`asset_detail` (read the full Markdown body of one `assetId`), `architecture` (feature call chains & entry points).',
      parameters: {
        view: {
          type: 'string',
          enum: [...TIMELINE_READ_VIEWS],
          description: 'overview | tasks | assets | library | asset_detail | architecture.',
        },
        query: {
          type: 'string',
          description: 'Optional keyword search filter across titles, summaries, IDs, or library docs.',
        },
        assetId: {
          type: 'string',
          description: 'Asset ID or id@vN to fetch full Markdown content (used with view: "asset_detail").',
        },
        taskId: {
          type: 'string',
          description: 'Exact task ID to inspect full acceptance criteria, bindings, and anchors (used with view: "tasks").',
        },
        status: {
          type: 'string',
          description: 'Optional task status filter for view: "tasks" (active | planned | ready | running | pending_review | done | blocked | cancelled).',
        },
        type: {
          type: 'string',
          description: 'Optional asset kind, category, or placement filter for views "assets" or "library".',
        },
        limit: {
          type: 'integer',
          description: 'Max items to return (default 30, max 100).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            view: { type: 'string', required: true },
            summary: { type: 'string', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('timeline_read requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        return Promise.resolve(queryTimelineView(store, roleContext.project.id, {
          ...args.view === undefined ? {} : { view: args.view },
          ...args.query === undefined ? {} : { query: args.query },
          ...args.assetId === undefined ? {} : { assetId: args.assetId },
          ...args.taskId === undefined ? {} : { taskId: args.taskId },
          ...args.status === undefined ? {} : { status: args.status },
          ...args.type === undefined ? {} : { type: args.type },
          ...args.limit === undefined ? {} : { limit: args.limit },
        }))
      },
      presentCall: args => ({
        card: 'generic',
        title: `Timeline · ${args.view ?? (args.assetId ? 'asset_detail' : args.taskId ? 'tasks' : 'overview')}`,
        kind: 'read',
        rawInput: args,
      }),
    })), 'counter: register timeline_read tool')

    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_PROJECT_APPLY_CHANGE_TOOL,
      host: 'independent',
      description:
        'Controlled write API for persistent Timeline plans, constraints, library documents, and architecture memory. '
        + 'Core actions: `create_task` (add a multi-step milestone task to a phase), '
        + '`update_task_plan` (update task status/phase/sortOrder or capture a Git checkpoint), '
        + '`apply_constraint` (record/revise a global constraint, task-targeted constraint with `bindTaskIds`, or long-form `library` doc with Markdown `content`), '
        + '`record_architecture` (upsert a semantic feature call-chain & key files into Timeline Architecture / Atlas cache), '
        + '`record_event` (append a milestone history or acceptance event), '
        + '`update_project` (update the concise project positioning summary on Timeline header). '
        + 'Only on explicit user request: `export_knowledge` and `restore_knowledge`.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: [...PROJECT_ACTIONS],
          description: PROJECT_ACTIONS.join(' | '),
        },
        knowledgeHash: {
          type: 'string',
          description: 'Trusted lowercase SHA-256 from export_knowledge, required to restore a local copy.',
        },
        assetId: {
          type: 'string',
          description: 'Omit to create a rule from its summary. Supply the stable asset ID for updates and exclude_task.',
        },
        type: {
          type: 'string',
          description: 'Closed asset type: rule | design-language | architecture | spec | decision | reference. Defaults to "decision".',
        },
        category: {
          type: 'string',
          description: 'Optional closed category (product-rules | architecture | data-model | flow | context-pack | timeline | atlas | ui-design | model-hub | commands | design-system | acceptance | engineering | upstream | general).',
        },
        placement: {
          type: 'string',
          description: 'Omit for project-wide rules. Global means this project only. Use targeted with bindTaskIds, library for docs.',
        },
        title: {
          type: 'string',
          description: 'Human-readable title for apply_constraint, create_task, or record_event.',
        },
        content: {
          type: 'string',
          description: 'Optional Markdown body for apply_constraint; parsed into structured Timeline content blocks.',
        },
        allowVersionPin: {
          type: 'boolean',
          description: 'Only enable if explicitly authorized to pin this rule. False revokes existing pins for this rule.',
        },
        expectedVersion: {
          type: 'integer',
          description: 'Optional optimistic-lock expected latest version for apply_constraint.',
        },
        scope: {
          type: 'string',
          description: 'Scope of the asset (e.g. "project", "module:sidebar", "phase:p6"). Defaults to "project".',
        },
        summary: {
          type: 'string',
          description: 'Concise statement of the asset, exclusion reason, project summary, or event summary.',
        },
        goal: {
          type: 'string',
          description: 'Task objective for create_task.',
        },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional acceptance criteria list for create_task.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional dependency task IDs for create_task.',
        },
        reviewKey: {
          type: 'string',
          description: 'Fresh task_lookup key for review_task. Verify against current requirements before accepting.',
        },
        eventKind: {
          type: 'string',
          enum: ['history', 'acceptance'],
          description: 'Event kind for record_event: history or acceptance.',
        },
        occurredAt: {
          type: 'string',
          description: 'Optional ISO-8601 timestamp for record_event.',
        },
        gitRev: {
          type: 'string',
          description: 'Optional Git commit/tag reference for record_event.',
        },
        conflictsWith: {
          type: 'array',
          items: { type: 'string' },
          description: 'Other confirmed rule IDs incompatible with this rule. Blocks tasks where both apply. Omit to inherit, [] to clear.',
        },
        bindTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional task IDs to bind to this new constraint version.',
        },
        taskId: {
          type: 'string',
          description: 'Target taskId for exclude_task, record_anchor, update_task_plan, create_task (optional explicit id), record_event, or verify_anchors.',
        },
        phase: {
          type: 'string',
          description: 'Optional Timeline phase/milestone title for create_task, record_event, or update_task_plan.',
        },
        sortOrder: {
          type: 'integer',
          description: 'Optional integer ordering index inside the phase for update_task_plan.',
        },
        status: {
          type: 'string',
          enum: ['planned', 'ready', 'running', 'pending_review', 'done', 'blocked', 'cancelled'],
          description: 'Optional updated task status for update_task_plan.',
        },
        captureCheckpoint: {
          type: 'boolean',
          description: 'When true on update_task_plan, records a private Git checkpoint ref for this timeline node.',
        },
        path: {
          type: 'string',
          description: 'Workspace-relative file path for record_anchor.',
        },
        symbol: {
          type: 'string',
          description: 'Optional exported symbol/function/component name for record_anchor.',
        },
        startLine: {
          type: 'integer',
          description: '1-based start line for record_anchor.',
        },
        endLine: {
          type: 'integer',
          description: 'Optional 1-based end line for record_anchor.',
        },
        featureId: {
          type: 'string',
          description: 'Optional stable feature slug (e.g. "auth-oauth-flow") for record_architecture.',
        },
        domain: {
          type: 'string',
          description: 'Optional architectural domain bucket (e.g. "auth", "timeline", "ui-design") for record_architecture.',
        },
        callChain: {
          type: 'string',
          description: 'Concise end-to-end call chain (e.g. "HTTP POST /login -> AuthService.login -> TokenStore.issue") for record_architecture.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative source file paths implementing this feature (exports auto-extracted) for record_architecture.',
        },
        testFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional workspace-relative test file paths verifying this feature for record_architecture.',
        },
        ruleRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional constraint/asset IDs governing this feature for record_architecture.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            summary: { type: 'string', required: true },
            assetId: { type: 'string' },
            version: { type: 'integer' },
            impactedCount: { type: 'integer' },
            impacts: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  taskId: { type: 'string', required: true },
                  taskTitle: { type: 'string', required: true },
                  disposition: { type: 'string', required: true },
                  reason: { type: 'string', required: true },
                },
              },
            },
            anchorId: { type: 'string' },
            taskId: { type: 'string' },
            eventId: { type: 'string' },
            featureId: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: [
            value.summary,
            ...(value.impacts ?? []).map(i => `- [${i.disposition}] ${i.taskTitle} (${i.taskId}): ${i.reason}`),
          ].join('\n'),
        }],
      },
      // oxlint-disable-next-line typescript/require-await -- Tool handlers return rejected promises on validation failures.
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('project_apply_change requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const mainRole = requireCounterMainCapability(
          roleContext,
          'project.applyChange',
          COUNTER_PROJECT_APPLY_CHANGE_TOOL,
        )
        const root = roleContext.projectRoot
        const project = roleContext.project

        try {
          if (!PROJECT_ACTIONS.includes(args.action)) throw new ToolArgsError(['Unknown project_apply_change action'])
          if (args.action === 'export_knowledge' || args.action === 'restore_knowledge') {
            const exporting = args.action === 'export_knowledge'
            const content = exporting ? store.exportKnowledge(project.id) : undefined
            const hash = content === undefined ? args.knowledgeHash : createHash('sha256').update(content).digest('hex')
            if (!hash || !/^[0-9a-f]{64}$/u.test(hash)) throw new ToolArgsError(['Expected a trusted knowledgeHash.'])
            const folder = join(realpathSync(root), '.counter')
            if (exporting && !existsSync(folder)) mkdirSync(folder, { mode: 0o700 })
            if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) {
              throw new ToolArgsError(['Expected a local .counter directory.'])
            }
            const filename = `knowledge-${hash}.json`
            const path = join(folder, filename)
            const limit = 16 * 1024 * 1024
            if (content !== undefined && Buffer.byteLength(content) > limit) throw new ToolArgsError(['Knowledge exceeds 16 MiB.'])
            if (content !== undefined && !existsSync(path)) {
              writeFileSync(path, content, { flag: 'wx', mode: 0o600, flush: true })
            } else {
              const stat = lstatSync(path)
              if (!stat.isFile() || stat.size > limit) throw new ToolArgsError(['Invalid knowledge file.'])
              const bytes = readFileSync(path)
              if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new ToolArgsError(['Knowledge checksum mismatch.'])
              if (!exporting) {
                store.restoreKnowledge(project.id, bytes.toString('utf8'))
                onFlowChanged('timeline_restored')
              }
            }
            return {
              action: args.action, summary: `${exporting ? 'Exported' : 'Restored'} .counter/${filename} (SHA-256 ${hash}).`,
            }
          }
          if (args.action === 'update_project') {
            if (args.summary === undefined || args.summary.trim() === '') {
              throw new ToolArgsError(['update_project requires a non-empty summary.'])
            }
            const updated = store.updateProjectDescription({
              projectId: project.id,
              description: args.summary.trim(),
              requestId: `proj-desc:${randomUUID()}`,
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            onFlowChanged('timeline_project_updated')
            return {
              action: 'update_project',
              summary: `Updated project summary (rev ${String(updated.revision)}): ${updated.description}`,
            }
          }

          if (args.action === 'update_task_plan') {
            if (args.taskId === undefined || args.taskId.trim() === '') {
              throw new ToolArgsError(['update_task_plan requires taskId.'])
            }
            const existingTask = store.getTask(project.id, args.taskId.trim())
            if (existingTask === undefined) {
              throw new ToolArgsError([`Task not found: ${args.taskId}`])
            }
            const cp = args.captureCheckpoint === true ? captureGitCheckpoint(root, existingTask.id) : undefined
            const updated = store.updateTaskStatus({
              projectId: project.id,
              taskId: existingTask.id,
              expectedRevision: existingTask.revision,
              status: args.status ?? existingTask.status,
              ...args.phase === undefined ? {} : { phase: args.phase },
              ...args.sortOrder === undefined ? {} : { sortOrder: args.sortOrder },
              ...cp === undefined ? {} : { gitCheckpoint: cp },
              ...args.summary === undefined ? {} : { summary: args.summary },
              requestId: `task-plan:${randomUUID()}`,
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            onFlowChanged('timeline_task_plan_updated')
            return {
              action: 'update_task_plan',
              summary: `Updated ${updated.id} (${updated.status}`
                + (updated.phase === '' ? '' : `, phase:${updated.phase}`)
                + `${updated.gitCheckpoint === null ? '' : `, git:${updated.gitCheckpoint}`}).`,
            }
          }

          if (args.action === 'record_anchor') {
            if (args.taskId === undefined || args.path === undefined || args.startLine === undefined) {
              throw new ToolArgsError(['record_anchor requires taskId, path, and startLine.'])
            }
            const anchor = recordVerifiedCodeAnchor(store, {
              projectId: project.id,
              taskId: args.taskId.trim(),
              path: args.path.trim(),
              symbol: args.symbol?.trim() || null,
              startLine: args.startLine,
              ...args.endLine === undefined ? {} : { endLine: args.endLine },
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            onFlowChanged('timeline_anchor_recorded')
            return {
              action: 'record_anchor',
              summary: `Recorded verified anchor ${anchor.path}:${String(anchor.startLine)}-${String(anchor.endLine)} for task ${anchor.taskId}.`,
              anchorId: anchor.id,
            }
          }

          if (args.action === 'exclude_task') {
            if (args.taskId === undefined || args.assetId === undefined
              || args.summary === undefined || args.expectedVersion === undefined) {
              throw new ToolArgsError(['exclude_task requires taskId, assetId, expectedVersion and summary (reason).'])
            }
            store.excludeTaskFromConstraint({
              expectedVersion: args.expectedVersion,
              projectId: project.id,
              taskId: args.taskId.trim(),
              assetId: args.assetId.trim(),
              reason: args.summary.trim(),
              requestId: `excl:${randomUUID()}`,
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            onFlowChanged('timeline_constraint_excluded')
            return {
              action: 'exclude_task',
              assetId: args.assetId.trim(),
              summary: `Pinned ${args.assetId.trim()}@${String(args.expectedVersion)} for ${args.taskId.trim()}.`,
            }
          }

          if (args.action === 'create_task') {
            if (args.title === undefined || args.title.trim() === '' || args.goal === undefined || args.goal.trim() === '') {
              throw new ToolArgsError(['create_task requires non-empty title and goal.'])
            }
            const created = store.createTask({
              ...args.taskId === undefined || args.taskId.trim() === '' ? {} : { id: args.taskId.trim() },
              projectId: project.id,
              title: args.title.trim(),
              goal: args.goal.trim(),
              acceptance: (args.acceptance ?? []).map(item => item.trim()).filter(item => item !== ''),
              ...args.dependsOn === undefined ? {} : { dependsOn: args.dependsOn },
              ...args.phase === undefined ? {} : { phase: args.phase.trim() },
              ...args.sortOrder === undefined ? {} : { sortOrder: args.sortOrder },
              requestId: `task-create:${randomUUID()}`,
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            let finalTask = created
            if (args.status !== undefined && args.status !== created.status) {
              finalTask = store.updateTaskStatus({
                projectId: project.id,
                taskId: created.id,
                expectedRevision: created.revision,
                status: args.status,
                requestId: `task-status:${randomUUID()}`,
                actor: mainRole.roleId,
                sourceRef: `session:${exec.agent.session.id}`,
              })
            }
            onFlowChanged('timeline_task_created')
            return {
              action: 'create_task',
              taskId: finalTask.id,
              summary: `Created task ${finalTask.id} (${finalTask.status}`
                + `${finalTask.phase === '' ? '' : `, phase:${finalTask.phase}`}).`,
            }
          }

          if (args.action === 'review_task') {
            const taskId = args.taskId?.trim()
            const reviewKey = args.reviewKey?.trim()
            const summary = args.summary?.trim()
            if (!taskId || !summary) {
              throw new ToolArgsError(['review_task requires taskId and summary.'])
            }
            const task = store.getTask(project.id, taskId)
            if (task === undefined) throw new ToolArgsError([`Task not found: ${taskId}`])
            const latest = store.listRuns(project.id, taskId).at(-1)
            const { delivery } = JSON.parse(latest?.resultJson ?? '{}') as { delivery?: Delivery }
            const sourceRef = 'session:' + exec.agent.session.id
            const effectiveReviewKey = reviewKey || `lightweight-${String(task.revision)}`
            const event = store.recordTimelineEvent({
              projectId: project.id, kind: 'acceptance', taskId, reviewKey: effectiveReviewKey, summary, title: task.title,
              phase: task.phase, status: 'done', roleId: mainRole.roleId,
              ...task.gitCheckpoint === null ? {} : { gitRev: task.gitCheckpoint },
              requestId: `review:${project.id}:${taskId}:${effectiveReviewKey}`, actor: mainRole.roleId, sourceRef,
            })
            // Auto-populate verified code anchors & explicit task_assets bindings so Atlas and
            // future rule-upgrade impact analysis work without requiring manual `record_anchor` calls.
            try {
              invalidateWorkspaceCodeIndex(root)
              const changedFiles = delivery?.actualChangedFiles.length
                ? delivery.actualChangedFiles
                : task.writeScope
              let recordedAnchors = 0
              for (const file of changedFiles) {
                if (recordedAnchors >= 12) break
                const candidates = extractFileExportAnchors(root, file, { limit: 3 })
                for (const candidate of candidates) {
                  if (recordedAnchors >= 12) break
                  recordVerifiedCodeAnchor(store, {
                    projectId: project.id,
                    taskId,
                    path: candidate.path,
                    symbol: candidate.symbol,
                    startLine: candidate.startLine,
                    endLine: candidate.endLine,
                    actor: 'atlas',
                    sourceRef: `auto-anchor:${effectiveReviewKey}`,
                    requestId: `auto-anchor:${taskId}:${candidate.path}:${candidate.symbol ?? 'top'}`,
                  })
                  recordedAnchors += 1
                }
              }
              const confirmedRules = store.listAssets(project.id)
                .filter(a => a.state === 'confirmed' && (a.placement === 'global' || a.placement === 'targeted'))
              const existingBound = new Set(
                store.getTimelineSnapshot(project.id).tasks
                  .find(n => n.task.id === taskId)?.bindings.map(b => b.assetId) ?? [],
              )
              const autoBindings = confirmedRules
                .filter(a => !existingBound.has(a.id))
                .slice(0, 12)
                .map(a => ({ assetId: a.id, version: a.version, relation: 'auto_constraint' }))
              if (autoBindings.length > 0) {
                store.bindTaskAssets({
                  projectId: project.id,
                  taskId,
                  assetBindings: autoBindings,
                  requestId: `auto-bind:${project.id}:${effectiveReviewKey}`,
                  actor: 'atlas',
                  sourceRef: `auto-bind:${effectiveReviewKey}`,
                })
              }
            } catch {
              // Non-fatal: acceptance evidence is already durably recorded.
            }
            workspaceEvidenceCache.delete(root)
            onFlowChanged('timeline_task_reviewed')
            return {
              action: 'review_task', taskId, eventId: event.id,
              summary: `Recorded acceptance evidence for ${task.id} revision ${String(event.review?.revision)}.`,
            }
          }

          if (args.action === 'record_event') {
            if (args.eventKind === undefined || args.title === undefined || args.title.trim() === '') {
              throw new ToolArgsError(['record_event requires eventKind and non-empty title.'])
            }
            if (args.summary === undefined || args.summary.trim() === '') {
              throw new ToolArgsError(['record_event requires non-empty summary.'])
            }
            const event = store.recordTimelineEvent({
              projectId: project.id,
              kind: args.eventKind,
              title: args.title.trim(),
              summary: args.summary.trim(),
              ...args.occurredAt === undefined ? {} : { occurredAt: args.occurredAt },
              ...args.phase === undefined ? {} : { phase: args.phase },
              ...args.taskId === undefined || args.taskId.trim() === '' ? {} : { taskId: args.taskId.trim() },
              ...args.assetId === undefined || args.assetId.trim() === '' ? {} : { assetId: args.assetId.trim() },
              ...args.gitRev === undefined ? {} : { gitRev: args.gitRev },
              ...args.status === undefined ? {} : { status: args.status },
              roleId: mainRole.roleId,
              requestId: `event:${randomUUID()}`,
              actor: mainRole.roleId,
              sourceRef: `session:${exec.agent.session.id}`,
            })
            onFlowChanged('timeline_event_recorded')
            return {
              action: 'record_event',
              eventId: event.id,
              summary: `Recorded ${event.kind} event ${event.id}: ${event.title}.`,
            }
          }

          if (args.action === 'verify_anchors') {
            const anchors = resolveAndVerifyAnchors(
              store,
              project.id,
              args.taskId === undefined || args.taskId.trim() === '' ? undefined : { taskId: args.taskId.trim() },
            )
            const valid = anchors.filter(anchor => anchor.validity === 'valid').length
            const relocated = anchors.filter(anchor => anchor.validity === 'relocated').length
            const pending = anchors.filter(anchor => anchor.validity === 'pending_relocation').length
            onFlowChanged('timeline_anchors_verified')
            return {
              action: 'verify_anchors',
              summary: `Verified ${String(anchors.length)} anchor(s): ${String(valid)} valid, `
                + `${String(relocated)} relocated, ${String(pending)} pending relocation.`,
            }
          }

          if (args.action === 'record_architecture') {
            if (args.title === undefined || args.title.trim() === '' || args.summary === undefined || args.summary.trim() === '') {
              throw new ToolArgsError(['record_architecture requires non-empty title and summary.'])
            }
            const recorded = recordExplicitFeature(store, project.id, root, {
              ...args.featureId === undefined ? {} : { featureId: args.featureId },
              ...args.domain === undefined ? {} : { domain: args.domain },
              title: args.title,
              summary: args.summary,
              ...args.callChain === undefined ? {} : { callChain: args.callChain },
              ...args.files === undefined ? {} : { files: args.files },
              ...args.testFiles === undefined ? {} : { testFiles: args.testFiles },
              ...args.ruleRefs === undefined ? {} : { ruleRefs: args.ruleRefs },
            })
            onFlowChanged('timeline_arch_recorded')
            return {
              action: 'record_architecture',
              featureId: recorded.featureId,
              summary: `Recorded architecture feature [${recorded.featureId}] (${recorded.domain}): ${recorded.title} (${String(recorded.entryPoints.length)} entry point(s)).`,
            }
          }

          if (!args.summary?.trim() || (!args.assetId?.trim() && args.expectedVersion !== undefined)) {
            throw new ToolArgsError(['Provide a summary, and the existing assetId for versioned updates.'])
          }
          const kind = assertTimelineAssetKind(args.type?.trim() || 'decision')
          if (kind === 'design') {
            throw new ToolArgsError(['Design assets are created only through the UI Design confirm flow.'])
          }
          const category = args.category === undefined ? undefined : assertTimelineAssetCategory(args.category.trim())
          const placement = args.placement === undefined ? undefined : assertTimelineAssetPlacement(args.placement.trim())
          const body = args.content === undefined ? undefined : parseMarkdownBlocks(args.content)
          const result = store.applyConstraintChange({
            projectId: project.id,
            assetId: constraintId(args.assetId, args.summary),
            type: kind,
            scope: args.scope?.trim() || 'project',
            summary: args.summary.trim(),
            ...args.title === undefined ? {} : { title: args.title.trim() },
            ...category === undefined ? {} : { category },
            ...placement === undefined ? {} : { placement },
            ...body === undefined ? {} : { body },
            ...args.conflictsWith === undefined ? {} : { conflictsWith: args.conflictsWith },
            ...args.allowVersionPin === undefined ? {} : { allowVersionPin: args.allowVersionPin },
            ...args.expectedVersion === undefined ? {} : { expectedVersion: args.expectedVersion },
            ...args.bindTaskIds === undefined ? {} : { bindTaskIds: args.bindTaskIds },
            requestId: `constraint:${randomUUID()}`,
            actor: mainRole.roleId,
            sourceRef: `session:${exec.agent.session.id}`,
          })
          onFlowChanged('timeline_constraint_changed')
          return {
            action: 'apply_constraint',
            assetId: result.asset.id,
            version: result.asset.version,
            impactedCount: result.impacts.length,
            impacts: result.impacts.map(i => ({
              taskId: i.taskId,
              taskTitle: i.taskTitle,
              disposition: i.disposition,
              reason: i.reason,
            })),
            summary: `Recorded ${result.asset.id}@v${String(result.asset.version)} (${result.asset.scope}): `
              + `${String(result.impacts.length)} task(s) analyzed.`,
          }
        } catch (error: unknown) {
          if (error instanceof ToolArgsError) throw error
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Project · ${args.action}${args.assetId === undefined ? '' : ` · ${args.assetId}`}`,
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: register project_apply_change tool')
  })

  // Strictly read-only Timeline HTTP endpoint (R01: all non-GET mutations rejected with 403).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/timeline',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: false,
          code: 'TIMELINE_READ_ONLY',
          error: 'Timeline is strictly read-only (R01); ask Main in chat to update plans, assets, or constraints.',
        }))
        return
      }
      try {
        const parsedUrl = new URL(request.url ?? '/api/counter/timeline', 'http://localhost')
        const rawRoot = parsedUrl.searchParams.get('root')?.trim()
        const root = rawRoot !== undefined && rawRoot !== '' ? rawRoot : process.cwd()
        const project = store.findProjectByRoot(root, parsedUrl.searchParams.get('sessionId') ?? undefined)
        if (project === undefined) {
          response.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: false,
            code: 'PROJECT_NOT_FOUND',
            error: `No Counter project is registered for workspace ${root}.`,
          }))
          return
        }
        if (parsedUrl.searchParams.get('view') === 'checkout') {
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ root: project.root, checkout: store.currentCheckout(project.id) }))
          return
        }
        const timeline = store.getTimelineSnapshot(project.id)
        const forceRefresh = parsedUrl.searchParams.get('fresh') === '1'
        const activeRuns: NonNullable<TimelineSnapshot['activeRuns']> = (tracker?.list() ?? [])
          .filter(run => run.projectId === project.id && (run.status === 'running' || run.status === 'queued'))
          .map(run => ({
            runId: run.runId,
            taskId: run.taskId,
            roleId: run.roleId,
            roleName: run.roleName,
            title: run.title,
            status: run.status,
            startedAt: run.startedAt,
            ephemeral: store.getTask(project.id, run.taskId)?.ephemeral === true,
          }))
        const base = parsedUrl.searchParams.get('view') === 'workspace'
          ? { ...timeline, recentChanges: [], ...await workspaceEvidence(timeline, forceRefresh) }
          : timeline
        const view = { ...base, activeRuns }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, timeline: view }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: read-only timeline route (R01)')
}
