/**
 * Unified dynamic Context Pack resolver & per-session delivery ledger (§06).
 * Assembles hard rules (never silently truncated), task acceptance criteria,
 * confirmed UI designs + pending annotations, and bounded soft materials
 * (dependencies, library docs, verified code anchors) from `counter.db`,
 * supporting versioned delta delivery and independent evidence tracking.
 * @module @deepseek-ai/dsh-web-app/counter-context-pack
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  estimateContextTokens,
  timelineBlocksToText,
  type CodeAnchorRecord,
  type CounterProjectStore,
  type TimelineAssetNode,
} from '@counter/project'

/** Classification of one item inside a resolved dynamic Context Pack. */
export type ContextPackItemKind =
  | 'hard-constraint'
  | 'acceptance'
  | 'design'
  | 'dependency'
  | 'library'
  | 'anchor'

/** One structured, hash-versioned Context Pack clause or evidence entry. */
export interface ContextPackItem {
  readonly id: string
  readonly kind: ContextPackItemKind
  readonly version: number
  readonly hash: string
  readonly scope: string
  readonly source: string
  readonly title: string
  readonly text: string
  readonly hard: boolean
  readonly tokens: number
}

/** Delivery record for one item previously sent to a session/branch. */
export interface ContextDeliveryEntry {
  readonly version: number
  readonly hash: string
  readonly deliveredAt: number
}

/** Versioned per-session/branch delivery manifest powering delta-only updates. */
export interface ContextDeliveryManifest {
  readonly revision: number
  readonly items: Readonly<Record<string, ContextDeliveryEntry>>
  readonly updatedAt: number
}

/** Independent evidence state separating delivery, rule checks, and user confirmation. */
export interface ContextEvidenceRecord {
  readonly deliveredIds: readonly string[]
  readonly checkedRuleIds: readonly string[]
  readonly userConfirmedIds: readonly string[]
}

/** Diff between the current resolved Context Pack and `previousManifest`. */
export interface ContextPackDelta {
  readonly mode: 'full' | 'delta'
  readonly added: readonly ContextPackItem[]
  readonly updated: readonly ContextPackItem[]
  readonly removedIds: readonly string[]
  readonly unchangedCount: number
}

/** Diagnostic emitted when hard constraints exceed the configured budget (never truncated). */
export interface HardBudgetExceededInfo {
  readonly requiredTokens: number
  readonly budgetTokens: number
  readonly recommendation: string
}

/** Inputs accepted by {@link resolveDynamicContextPack}. */
export interface DynamicContextPackInput {
  readonly projectId: string
  readonly taskId?: string
  readonly phase?: string
  readonly targetDir?: string
  readonly writeScope?: readonly string[]
  readonly previousManifest?: ContextDeliveryManifest
  readonly softBudgetTokens?: number
  readonly hardBudgetTokens?: number
}

/** Resolved dynamic Context Pack returned to Main, subagents, handoffs, and HTTP routes. */
export interface DynamicContextPackResult {
  readonly projectId: string
  readonly taskId?: string
  readonly uiTargetDetected: boolean
  readonly items: readonly ContextPackItem[]
  readonly hardItems: readonly ContextPackItem[]
  readonly softItems: readonly ContextPackItem[]
  readonly delta: ContextPackDelta
  readonly manifest: ContextDeliveryManifest
  readonly conflicts: readonly string[]
  readonly hardTokens: number
  readonly softTokens: number
  readonly softTruncatedCount: number
  readonly hardBudgetExceeded?: HardBudgetExceededInfo
  readonly evidence: ContextEvidenceRecord
}

const DEFAULT_SOFT_BUDGET_TOKENS = 1_500
const MAX_ANCHOR_CHECK_BYTES = 256 * 1024
const UI_FILE_RE = /\.(?:tsx|jsx|css|scss|sass|less|html|vue|svelte)$/iu
const UI_DIR_RE = /(?:^|\/)(?:ui|components|styles|design|theme)\//iu
const RULE_CLAUSE_RE = /^(?:[-*+]|\d+\.)\s+/u
const TABLE_ROW_RE = /^\|.*\|$/u
const NORMATIVE_LINE_RE = /\b(?:MUST|MUST NOT|NEVER|REQUIRED|ALWAYS|SHALL)\b|禁止|必须|不得|严禁/iu
const ASSET_REF_RE = /^asset:([^@]+)@(\d+)$/u
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials\.yaml|id_rsa|id_ed25519|.*\.pem|.*\.key)$/iu

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function anchorFileStillMatches(projectRoot: string, anchor: CodeAnchorRecord): boolean {
  if (anchor.validity === 'pending_relocation') return false
  try {
    if (!existsSync(projectRoot)) return false
    const canonicalRoot = realpathSync(projectRoot)
    const resolved = isAbsolute(anchor.path) ? resolve(anchor.path) : resolve(canonicalRoot, anchor.path)
    const rel = relative(canonicalRoot, resolved)
    if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(resolved)) return false
    const canonicalTarget = realpathSync(resolved)
    const canonicalRel = relative(canonicalRoot, canonicalTarget).replaceAll('\\', '/')
    if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel) || SENSITIVE_PATH_RE.test(canonicalRel)) return false
    const st = statSync(canonicalTarget)
    return st.isFile() && st.size <= MAX_ANCHOR_CHECK_BYTES && sha256Short(readFileSync(canonicalTarget, 'utf8')) === anchor.fileHash
  } catch {
    return false
  }
}

/**
 * Extract explicit rule clauses (bullet lists, normative statements, and Markdown table rows)
 * from an asset body so short summaries never overwrite hard requirements.
 */
export function extractExplicitClauses(bodyText: string, summary: string): string {
  const trimmedBody = bodyText.trim()
  if (trimmedBody === '') return summary.trim()
  const lines = trimmedBody.split(/\r?\n/u)
  const prioritized = lines
    .map(line => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === '') return false
      return RULE_CLAUSE_RE.test(trimmed) || TABLE_ROW_RE.test(trimmed) || NORMATIVE_LINE_RE.test(trimmed)
    })
  if (prioritized.length > 0) return prioritized.join('\n')
  return trimmedBody
}

/** Return true when any path in `writeScope` targets UI code, styles, or design files. */
export function isUiWriteScope(writeScope: readonly string[] | undefined): boolean {
  if (writeScope === undefined || writeScope.length === 0) return false
  return writeScope.some((raw) => {
    const normalized = raw.trim().replaceAll('\\', '/')
    if (normalized === '') return false
    return UI_FILE_RE.test(normalized) || UI_DIR_RE.test(normalized)
  })
}

function makePackItem(input: Omit<ContextPackItem, 'hash' | 'tokens'>): ContextPackItem {
  const hash = sha256Short(`${input.id}@${String(input.version)}\n${input.text}`)
  const tokens = Math.max(1, estimateContextTokens(`${input.title}\n${input.text}`))
  return { ...input, hash, tokens }
}

function tokenizeHints(values: readonly (string | undefined)[]): string[] {
  const tokens = new Set<string>()
  for (const raw of values) {
    if (raw === undefined || raw.trim() === '') continue
    for (const part of raw.toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/u)) {
      if (part.length >= 2) tokens.add(part)
    }
  }
  return [...tokens]
}

function scoreLibraryRelevance(asset: TimelineAssetNode, hints: readonly string[]): number {
  if (hints.length === 0) return 0
  const haystack = `${asset.id} ${asset.title} ${asset.scope} ${asset.summary}`.toLowerCase()
  let score = 0
  for (const hint of hints) {
    if (haystack.includes(hint)) score += 1
  }
  return score
}

/**
 * Resolve one dynamic Context Pack strictly from authoritative `counter.db` state.
 * Hard constraints, acceptance criteria, and matching confirmed UI designs are never silently truncated.
 */
export function resolveDynamicContextPack(
  store: CounterProjectStore,
  input: DynamicContextPackInput,
): DynamicContextPackResult {
  const project = store.getProject(input.projectId)
  if (project === undefined) {
    throw new Error(`Project not found: ${input.projectId}`)
  }

  const taskId = input.taskId?.trim() || undefined
  const task = taskId === undefined ? undefined : store.getTask(input.projectId, taskId)
  const effectiveWriteScope = input.writeScope ?? task?.writeScope ?? []
  const effectivePhase = input.phase ?? task?.phase
  const uiTargetDetected = isUiWriteScope(effectiveWriteScope)

  const hardItems: ContextPackItem[] = []
  const softItems: ContextPackItem[] = []
  const userConfirmedIds = new Set<string>()
  const seenIds = new Set<string>()

  // 1. Hard rules from single-source-of-truth lineage/exclusion/conflict resolver.
  const details = store.getTaskConstraintDetails(input.projectId, {
    writeScope: effectiveWriteScope,
    ...task === undefined ? {} : { id: task.id },
    ...effectivePhase === undefined ? {} : { phase: effectivePhase },
  })
  const allAssets = store.listAssets(input.projectId)
  const assetByVersionKey = new Map(allAssets.map(a => [`${a.id}@${String(a.version)}`, a]))

  for (const entry of details.entries) {
    const match = ASSET_REF_RE.exec(entry)
    if (match === null) continue
    const assetId = match[1]
    const verStr = match[2]
    if (assetId === undefined || verStr === undefined) continue
    const version = Number.parseInt(verStr, 10)
    const id = `asset:${assetId}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const asset = assetByVersionKey.get(`${assetId}@${String(version)}`)
    if (asset === undefined) continue
    const bodyText = timelineBlocksToText(asset.body)
    const text = extractExplicitClauses(bodyText, asset.summary)
    if (asset.state === 'confirmed') userConfirmedIds.add(id)
    hardItems.push(makePackItem({
      id,
      kind: 'hard-constraint',
      version: asset.version,
      scope: asset.scope,
      source: 'timeline:asset',
      title: asset.title,
      text,
      hard: true,
    }))
  }

  // 2. Task acceptance criteria (hard requirement when a taskId is active).
  if (task !== undefined && task.acceptance.length > 0) {
    const accId = `acceptance:${task.id}`
    seenIds.add(accId)
    hardItems.push(makePackItem({
      id: accId,
      kind: 'acceptance',
      version: task.revision,
      scope: task.id,
      source: 'timeline:task',
      title: `Acceptance for ${task.title}`,
      text: task.acceptance.map(line => `- ${line}`).join('\n'),
      hard: true,
    }))
  }

  // 3. Confirmed UI designs + pending annotations auto-bundled when editing UI files.
  if (uiTargetDetected) {
    const drafts = store.listDesignDrafts(input.projectId)
    for (const { draft } of drafts) {
      if (draft.confirmedVersion === null) continue
      const designId = `design:${draft.id}`
      if (seenIds.has(designId)) continue
      seenIds.add(designId)
      const detail = store.getDesignDetail(input.projectId, draft.id, draft.confirmedVersion)
      const ver = store.getDesignVersion(input.projectId, draft.id, draft.confirmedVersion)
      const openAnnotations = detail?.annotations.filter(a => a.status !== 'resolved') ?? []
      const parts: string[] = [
        `Mode: ${draft.mode} · Confirmed v${String(draft.confirmedVersion)}`,
      ]
      if (ver?.summary) parts.push(`Summary: ${ver.summary}`)
      if (ver !== undefined && ver.constraints.length > 0) {
        parts.push('Constraints:', ...ver.constraints.map(c => `- ${c}`))
      }
      if (ver !== undefined && ver.states.length > 0) {
        parts.push(`States: ${ver.states.join(', ')}`)
      }
      if (openAnnotations.length > 0) {
        parts.push(
          'Pending annotations:',
          ...openAnnotations.slice(0, 6).map(a => `- [${a.status}] ${a.comment}`),
        )
      }
      userConfirmedIds.add(designId)
      hardItems.push(makePackItem({
        id: designId,
        kind: 'design',
        version: draft.confirmedVersion,
        scope: 'ui',
        source: 'timeline:design',
        title: draft.title,
        text: parts.join('\n'),
        hard: true,
      }))
    }
  }

  const hardTokens = hardItems.reduce((sum, item) => sum + item.tokens, 0)
  const hardBudgetExceeded: HardBudgetExceededInfo | undefined =
    input.hardBudgetTokens !== undefined && hardTokens > input.hardBudgetTokens
      ? {
        requiredTokens: hardTokens,
        budgetTokens: input.hardBudgetTokens,
        recommendation: 'Split the task scope or switch to a larger context window; hard constraints cannot be silently truncated.',
      }
      : undefined

  // 4. Soft items bounded by `softBudgetTokens` (default 1,500 tokens).
  const softBudget = Math.max(0, input.softBudgetTokens ?? DEFAULT_SOFT_BUDGET_TOKENS)
  const softCandidates: ContextPackItem[] = []

  if (task !== undefined && task.dependsOn.length > 0) {
    for (const depId of task.dependsOn) {
      const dep = store.getTask(input.projectId, depId)
      if (dep === undefined) continue
      softCandidates.push(makePackItem({
        id: `dependency:${dep.id}`,
        kind: 'dependency',
        version: dep.revision,
        scope: task.id,
        source: 'timeline:task',
        title: `Dependency ${dep.id}: ${dep.title}`,
        text: `[${dep.status}] ${dep.goal.slice(0, 240)}`,
        hard: false,
      }))
    }
  }

  const hints = tokenizeHints([effectivePhase, input.targetDir, ...effectiveWriteScope, task?.title])
  const snapshot = store.getTimelineSnapshot(input.projectId)
  const libraryAssets = snapshot.assets
    .filter(a => a.placement === 'library' && a.state === 'confirmed')
    .sort((a, b) => {
      const diff = scoreLibraryRelevance(b, hints) - scoreLibraryRelevance(a, hints)
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })
  for (const lib of libraryAssets) {
    const id = `library:${lib.id}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    userConfirmedIds.add(id)
    const body = timelineBlocksToText(lib.body).trim()
    const summaryText = lib.summary.trim() || body.slice(0, 280)
    softCandidates.push(makePackItem({
      id,
      kind: 'library',
      version: lib.latestVersion,
      scope: lib.scope,
      source: 'timeline:library',
      title: lib.title,
      text: summaryText,
      hard: false,
    }))
  }

  const anchors = store.listValidCodeAnchors(input.projectId, task?.id)
    .filter(anchor => anchorFileStillMatches(project.root, anchor))
    .slice(0, 12)
  for (const anchor of anchors) {
    softCandidates.push(makePackItem({
      id: `anchor:${anchor.id}`,
      kind: 'anchor',
      version: 1,
      scope: anchor.taskId,
      source: 'atlas:anchor',
      title: `${anchor.path}:${String(anchor.startLine)}-${String(anchor.endLine)}`,
      text: `[${anchor.validity}] ${anchor.symbol ?? anchor.taskId} (${anchor.snippetHash})`,
      hard: false,
    }))
  }

  let softTokens = 0
  let softTruncatedCount = 0
  for (const candidate of softCandidates) {
    if (softTokens + candidate.tokens > softBudget) {
      softTruncatedCount += 1
      continue
    }
    softItems.push(candidate)
    softTokens += candidate.tokens
  }

  const items = [...hardItems, ...softItems]
  const now = Date.now()
  const prev = input.previousManifest
  const prevMap = prev !== undefined && prev.revision > 0 ? prev.items : undefined

  const added: ContextPackItem[] = []
  const updated: ContextPackItem[] = []
  let unchangedCount = 0
  const nextMap: Record<string, ContextDeliveryEntry> = {}

  for (const item of items) {
    const oldEntry = prevMap?.[item.id]
    if (oldEntry === undefined) {
      added.push(item)
      nextMap[item.id] = { version: item.version, hash: item.hash, deliveredAt: now }
    } else if (oldEntry.version !== item.version || oldEntry.hash !== item.hash) {
      updated.push(item)
      nextMap[item.id] = { version: item.version, hash: item.hash, deliveredAt: now }
    } else {
      unchangedCount += 1
      nextMap[item.id] = oldEntry
    }
  }

  const removedIds = prevMap === undefined
    ? []
    : Object.keys(prevMap).filter(id => !(id in nextMap))

  const hasChanges = added.length > 0 || updated.length > 0 || removedIds.length > 0
  const delta: ContextPackDelta = prevMap === undefined
    ? { mode: 'full', added: items, updated: [], removedIds: [], unchangedCount: 0 }
    : { mode: 'delta', added, updated, removedIds, unchangedCount }

  const manifest: ContextDeliveryManifest = {
    revision: (prev?.revision ?? 0) + (hasChanges || prev === undefined ? 1 : 0),
    items: nextMap,
    updatedAt: now,
  }

  return {
    projectId: input.projectId,
    ...taskId === undefined ? {} : { taskId },
    uiTargetDetected,
    items,
    hardItems,
    softItems,
    delta,
    manifest,
    conflicts: details.conflicts,
    hardTokens,
    softTokens,
    softTruncatedCount,
    ...hardBudgetExceeded === undefined ? {} : { hardBudgetExceeded },
    evidence: {
      deliveredIds: items.map(item => item.id),
      checkedRuleIds: [],
      userConfirmedIds: [...userConfirmedIds],
    },
  }
}

/**
 * Render a resolved Context Pack (or delta-only changes on continuing turns) into compact Markdown.
 */
export function formatDynamicContextPackPrompt(
  pack: DynamicContextPackResult,
  options: { readonly deltaOnly?: boolean } = {},
): string {
  const deltaOnly = options.deltaOnly === true && pack.delta.mode === 'delta'
  const lines: string[] = []

  if (pack.hardBudgetExceeded !== undefined) {
    lines.push(
      `> WARNING (hard budget exceeded: ${String(pack.hardBudgetExceeded.requiredTokens)}`
      + ` > ${String(pack.hardBudgetExceeded.budgetTokens)} tokens): ${pack.hardBudgetExceeded.recommendation}`,
    )
  }
  for (const conflict of pack.conflicts) {
    lines.push(`> CONFLICT: ${conflict}`)
  }

  if (deltaOnly) {
    if (
      pack.delta.added.length === 0
      && pack.delta.updated.length === 0
      && pack.delta.removedIds.length === 0
      && lines.length === 0
    ) {
      return ''
    }
    if (pack.delta.added.length > 0 || pack.delta.updated.length > 0 || pack.delta.removedIds.length > 0) {
      lines.push('### Context Pack Delta')
      for (const item of pack.delta.added) {
        lines.push(`- [+ ${item.id}@v${String(item.version)}] (${item.kind}) ${item.title}\n${item.text}`)
      }
      for (const item of pack.delta.updated) {
        lines.push(`- [~ ${item.id}@v${String(item.version)}] (${item.kind}) ${item.title}\n${item.text}`)
      }
      for (const id of pack.delta.removedIds) {
        lines.push(`- [- ${id}] removed from active scope`)
      }
    }
    return lines.join('\n')
  }

  if (pack.items.length === 0 && lines.length === 0) return ''

  if (pack.hardItems.length > 0) {
    lines.push('### Active Hard Constraints & Acceptance')
    for (const item of pack.hardItems) {
      lines.push(`- [${item.id}@v${String(item.version)}] (${item.kind}) ${item.title}\n${item.text}`)
    }
  }
  if (pack.softItems.length > 0) {
    lines.push('### Relevant Context & Verified Anchors')
    for (const item of pack.softItems) {
      lines.push(`- [${item.id}@v${String(item.version)}] (${item.kind}) ${item.title}: ${item.text}`)
    }
  }
  if (pack.softTruncatedCount > 0) {
    lines.push(`_(+${String(pack.softTruncatedCount)} soft reference(s) omitted due to soft budget)_`)
  }
  return lines.join('\n')
}

/**
 * In-memory per-session/branch delivery ledger tracking manifests, independent evidence sets,
 * asset invalidations, and visibility resets across compaction/model-switch/fork/restart.
 */
export class SessionContextDeliveryLedger {
  private readonly manifests = new Map<string, ContextDeliveryManifest>()
  private readonly evidenceBySession = new Map<string, {
    readonly deliveredIds: Set<string>
    readonly checkedRuleIds: Set<string>
    readonly userConfirmedIds: Set<string>
  }>()
  readonly invalidatedAssetIds = new Set<string>()

  private key(sessionId: string, branchKey = 'main'): string {
    return `${sessionId}::${branchKey}`
  }

  private ensureEvidence(sessionId: string) {
    let slot = this.evidenceBySession.get(sessionId)
    if (slot === undefined) {
      slot = {
        deliveredIds: new Set(),
        checkedRuleIds: new Set(),
        userConfirmedIds: new Set(),
      }
      this.evidenceBySession.set(sessionId, slot)
    }
    return slot
  }

  getManifest(sessionId: string, branchKey = 'main'): ContextDeliveryManifest | undefined {
    return this.manifests.get(this.key(sessionId, branchKey))
  }

  recordDelivery(sessionId: string, branchKey: string, pack: DynamicContextPackResult): void {
    this.manifests.set(this.key(sessionId, branchKey), pack.manifest)
    const slot = this.ensureEvidence(sessionId)
    for (const id of pack.evidence.deliveredIds) slot.deliveredIds.add(id)
    for (const id of pack.evidence.userConfirmedIds) slot.userConfirmedIds.add(id)
  }

  markRuleChecked(sessionId: string, ruleId: string): void {
    this.ensureEvidence(sessionId).checkedRuleIds.add(ruleId)
  }

  markUserConfirmed(sessionId: string, id: string): void {
    this.ensureEvidence(sessionId).userConfirmedIds.add(id)
  }

  getEvidence(sessionId: string): ContextEvidenceRecord {
    const slot = this.evidenceBySession.get(sessionId)
    if (slot === undefined) {
      return { deliveredIds: [], checkedRuleIds: [], userConfirmedIds: [] }
    }
    return {
      deliveredIds: [...slot.deliveredIds],
      checkedRuleIds: [...slot.checkedRuleIds],
      userConfirmedIds: [...slot.userConfirmedIds],
    }
  }

  invalidateAsset(assetId: string): void {
    const clean = assetId.trim()
    if (clean === '') return
    this.invalidatedAssetIds.add(clean)
    const targetIds = new Set([`asset:${clean}`, `design:${clean}`, `library:${clean}`, clean])
    for (const [k, manifest] of this.manifests) {
      let changed = false
      const nextItems: Record<string, ContextDeliveryEntry> = {}
      for (const [itemId, entry] of Object.entries(manifest.items)) {
        if (targetIds.has(itemId)) {
          changed = true
          continue
        }
        nextItems[itemId] = entry
      }
      if (changed) {
        this.manifests.set(k, {
          revision: manifest.revision,
          items: nextItems,
          updatedAt: Date.now(),
        })
      }
    }
  }

  resetVisibility(sessionId: string, _reason: 'compaction' | 'model-switch' | 'fork' | 'restart'): void {
    const prefix = `${sessionId}::`
    for (const key of this.manifests.keys()) {
      if (key.startsWith(prefix)) this.manifests.delete(key)
    }
  }
}
