/**
 * Zero-LLM deterministic two-level feature implementation indexer for Atlas v2
 * and the Timeline Architecture view (no Mermaid).
 *
 * - L1 Root Index: append-only (`seq ASC`) compact 1-line-per-feature table pinned
 *   ONLY in Atlas's persistent session (never in Main).
 * - L2 Detail Records: full entry points, exported symbols, call chain, test files,
 *   rule references, and latest commit expanded deterministically via SQLite.
 * @module @deepseek-ai/dsh-web-app/counter-feature-indexer
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  CounterProjectStore,
  FeatureEntryPoint,
  FeatureImplementationRecord,
  FeatureIndexEntry,
} from '@counter/project'
import { buildWorkspaceCodeIndex, extractFileExportAnchors } from './counter-atlas-indexer.ts'

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.[^./]+$)/iu
const HTTP_FILE_RE = /(?:^|\/)(?:http|routes?|api|server|controllers?)(?:\/|\.|$)/iu
const STORE_FILE_RE = /(?:^|\/)(?:store|db|database|sqlite|repo|repository|persistence|storage)(?:\/|\.|$)/iu
const UI_FILE_RE = /\.(?:tsx|jsx|css|scss|vue|svelte)$/iu
const ENTRY_FILE_RE = /(?:^|\/)(?:index|main|server|app)\.[cm]?[tj]s$/iu

interface RawFeatureMeta {
  readonly featureId?: unknown
  readonly domain?: unknown
  readonly title?: unknown
  readonly summary?: unknown
  readonly callChain?: unknown
  readonly ruleRefs?: unknown
}

/**
 * Classify a relative workspace file path into its architectural layer for L2 expansion.
 * @param relPath - Workspace-relative slash-normalized path.
 * @returns Layer tag.
 */
function classifyLayer(relPath: string): FeatureEntryPoint['layer'] {
  const normalized = relPath.replaceAll('\\', '/')
  if (TEST_FILE_RE.test(normalized)) return 'test'
  if (UI_FILE_RE.test(normalized)) return 'ui'
  if (HTTP_FILE_RE.test(normalized)) return 'http'
  if (STORE_FILE_RE.test(normalized)) return 'store'
  if (ENTRY_FILE_RE.test(normalized)) return 'entry'
  if (normalized.startsWith('src/') || normalized.startsWith('packages/')) return 'domain'
  return 'other'
}

/**
 * Infer a clean top-level domain bucket from touched files when no `<feature-meta>` is supplied.
 * @param files - Workspace-relative file paths.
 * @returns Domain slug.
 */
function inferDomain(files: readonly string[]): string {
  const nonTests = files.filter(f => !TEST_FILE_RE.test(f))
  const candidates = nonTests.length > 0 ? nonTests : files
  for (const raw of candidates) {
    const clean = raw.replaceAll('\\', '/').replace(/^\.\//u, '')
    const parts = clean.split('/').filter(Boolean)
    if (parts.length >= 3 && (parts[0] === 'src' || parts[0] === 'packages')) return `${parts[0]}/${parts[1] ?? ''}`
    if (parts.length >= 2 && parts[0] !== 'test' && parts[0] !== 'tests') return parts[0] ?? 'core'
    if (parts.length === 1 && !/\.md$/iu.test(clean) && clean !== 'package.json') {
      const stem = clean.replace(/\.[^.]+$/u, '')
      if (stem !== '') return stem
    }
  }
  return 'core'
}

function slugifyFeatureId(raw: string): string {
  const cleaned = raw.trim().toLowerCase()
    .replaceAll(/[\s/\\_]+/gu, '-')
    .replaceAll(/[^a-z0-9\u4e00-\u9fa5.-]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return cleaned.slice(0, 64) || 'feature'
}

function readGitHead(root: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    }).trim()
    return out === '' ? null : out
  } catch {
    return null
  }
}

/**
 * Parse an optional trailing `<feature-meta>{...}</feature-meta>` block emitted by a role worker.
 * @param text - Assistant output text.
 * @returns Parsed metadata or `undefined`.
 */
export function parseFeatureMetaBlock(text: string): RawFeatureMeta | undefined {
  const match = /<feature-meta>\s*(\{[\s\S]*?\})\s*<\/feature-meta>/iu.exec(text)
  if (match?.[1] === undefined) return undefined
  try {
    const parsed = JSON.parse(match[1]) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as RawFeatureMeta
    }
  } catch {
    // Ignore malformed optional metadata; deterministic fallback always succeeds.
  }
  return undefined
}

/**
 * Strip `<feature-meta>...</feature-meta>` from visible summaries shown to Main or users.
 * @param text - Raw worker output.
 * @returns Cleaned display text.
 */
export function stripFeatureMetaBlock(text: string): string {
  return text.replace(/<feature-meta>\s*\{[\s\S]*?\}\s*<\/feature-meta>/giu, '').trim()
}

/**
 * Deterministically record or update a feature implementation entry after a task finishes.
 * Zero LLM calls: derives symbols from local files via `extractFileExportAnchors`.
 * @param store - Counter project SQLite store.
 * @param projectId - Project ID.
 * @param workspaceRoot - Absolute workspace root path.
 * @param params - Task metadata, touched files, and optional worker output text.
 * @returns Saved L2 feature implementation record, or `undefined` when no code files were touched.
 */
export function recordFeatureFromTaskRun(
  store: CounterProjectStore,
  projectId: string,
  workspaceRoot: string,
  params: {
    readonly taskId: string
    readonly taskTitle: string
    readonly taskGoal: string
    readonly changedFiles: readonly string[]
    readonly outputText?: string
    readonly ruleRefs?: readonly string[]
  },
): FeatureImplementationRecord | undefined {
  const meta = params.outputText !== undefined ? parseFeatureMetaBlock(params.outputText) : undefined
  const files = [...new Set(params.changedFiles.map(f => f.replaceAll('\\', '/').replace(/^\.\//u, '')).filter(Boolean))]
  const testFiles = files.filter(f => TEST_FILE_RE.test(f))
  const codeFiles = files.filter(f => !TEST_FILE_RE.test(f) && !/\.md$/iu.test(f))
  if (codeFiles.length === 0 && meta === undefined) return undefined

  const entryPoints: FeatureEntryPoint[] = []
  for (const relPath of codeFiles.slice(0, 16)) {
    const absPath = join(workspaceRoot, relPath)
    if (!existsSync(absPath)) continue
    const anchors = extractFileExportAnchors(workspaceRoot, relPath)
    const symbols = [...new Set(anchors.map(a => a.symbol).filter((s): s is string => s !== null && s !== ''))].slice(0, 12)
    entryPoints.push({
      file: relPath,
      symbols,
      layer: classifyLayer(relPath),
    })
  }

  const featureId = typeof meta?.featureId === 'string' && meta.featureId.trim() !== ''
    ? slugifyFeatureId(meta.featureId)
    : slugifyFeatureId(params.taskId.toLowerCase())
  const domain = typeof meta?.domain === 'string' && meta.domain.trim() !== ''
    ? meta.domain.trim()
    : inferDomain(codeFiles.length > 0 ? codeFiles : files)
  const title = typeof meta?.title === 'string' && meta.title.trim() !== ''
    ? meta.title.trim().slice(0, 120)
    : params.taskTitle.trim().slice(0, 120)
  const rawSummary = typeof meta?.summary === 'string' && meta.summary.trim() !== ''
    ? meta.summary.trim()
    : params.taskGoal.trim()
  const summary = rawSummary.replaceAll(/\s+/gu, ' ').slice(0, 180)
  const callChain = typeof meta?.callChain === 'string' && meta.callChain.trim() !== ''
    ? meta.callChain.trim().slice(0, 260)
    : entryPoints.map(ep => ep.file).slice(0, 6).join(' -> ')
  const metaRules = Array.isArray(meta?.ruleRefs)
    ? meta.ruleRefs.filter((r): r is string => typeof r === 'string' && r.trim() !== '')
    : []
  const ruleRefs = [...new Set([...(params.ruleRefs ?? []), ...metaRules])]
  const lastCommit = readGitHead(workspaceRoot)

  return store.upsertFeatureImplementation(projectId, {
    featureId,
    domain,
    title,
    summary,
    entryPoints,
    callChain,
    ruleRefs,
    testFiles,
    lastCommit,
  })
}

/**
 * Record or update an explicit semantic architecture feature entry (from `record_architecture`)
 * with deterministic local export extraction for referenced files.
 * @param store - Counter project SQLite store.
 * @param projectId - Project ID.
 * @param workspaceRoot - Absolute workspace root path.
 * @param params - Semantic architecture feature metadata and key files.
 * @returns Saved L2 feature implementation record.
 */
export function recordExplicitFeature(
  store: CounterProjectStore,
  projectId: string,
  workspaceRoot: string,
  params: {
    readonly featureId?: string
    readonly domain?: string
    readonly title: string
    readonly summary: string
    readonly callChain?: string
    readonly files?: readonly string[]
    readonly testFiles?: readonly string[]
    readonly ruleRefs?: readonly string[]
  },
): FeatureImplementationRecord {
  const normFiles = [...new Set((params.files ?? []).map(f => f.replaceAll('\\', '/').replace(/^\.\//u, '').trim()).filter(Boolean))]
  const explicitTests = [...new Set((params.testFiles ?? []).map(f => f.replaceAll('\\', '/').replace(/^\.\//u, '').trim()).filter(Boolean))]
  const inferredTests = normFiles.filter(f => TEST_FILE_RE.test(f))
  const testFiles = [...new Set([...explicitTests, ...inferredTests])]
  const codeFiles = normFiles.filter(f => !TEST_FILE_RE.test(f))

  const entryPoints: FeatureEntryPoint[] = []
  for (const relPath of codeFiles.slice(0, 20)) {
    const absPath = join(workspaceRoot, relPath)
    const symbols = existsSync(absPath)
      ? [...new Set(extractFileExportAnchors(workspaceRoot, relPath).map(a => a.symbol).filter((s): s is string => s !== null && s !== ''))].slice(0, 12)
      : []
    entryPoints.push({
      file: relPath,
      symbols,
      layer: classifyLayer(relPath),
    })
  }

  const title = params.title.trim().slice(0, 120)
  const featureId = params.featureId !== undefined && params.featureId.trim() !== ''
    ? slugifyFeatureId(params.featureId)
    : slugifyFeatureId(title)
  const domain = params.domain !== undefined && params.domain.trim() !== ''
    ? params.domain.trim().slice(0, 64)
    : inferDomain(codeFiles.length > 0 ? codeFiles : normFiles)
  const summary = params.summary.trim().replaceAll(/\s+/gu, ' ').slice(0, 200)
  const callChain = params.callChain !== undefined && params.callChain.trim() !== ''
    ? params.callChain.trim().slice(0, 300)
    : entryPoints.map(ep => ep.file).slice(0, 6).join(' -> ')
  const ruleRefs = [...new Set((params.ruleRefs ?? []).map(r => r.trim()).filter(Boolean))]
  const lastCommit = readGitHead(workspaceRoot)

  return store.upsertFeatureImplementation(projectId, {
    featureId,
    domain,
    title,
    summary,
    entryPoints,
    callChain,
    ruleRefs,
    testFiles,
    lastCommit,
  })
}

/**
 * Seed initial L1 skeleton entries from the deterministic workspace code index when an
 * imported legacy repository has zero recorded features yet.
 * @param store - Counter project SQLite store.
 * @param projectId - Project ID.
 * @param workspaceRoot - Absolute workspace root path.
 * @returns Number of seeded module-level skeleton features.
 */
export function seedInitialFeatureIndexIfEmpty(
  store: CounterProjectStore,
  projectId: string,
  workspaceRoot: string,
): number {
  if (store.listFeatureIndex(projectId).length > 0) return 0
  const codeIndex = buildWorkspaceCodeIndex(workspaceRoot)
  if (codeIndex.modules.length === 0) return 0
  let count = 0
  for (const mod of codeIndex.modules.slice(0, 40)) {
    const codeFiles = mod.files.filter(f => !TEST_FILE_RE.test(f))
    const testFiles = mod.files.filter(f => TEST_FILE_RE.test(f))
    if (codeFiles.length === 0) continue
    const entryPoints: FeatureEntryPoint[] = codeFiles.slice(0, 12).map(file => ({
      file,
      symbols: [],
      layer: classifyLayer(file),
    }))
    store.upsertFeatureImplementation(projectId, {
      featureId: slugifyFeatureId(`mod-${mod.module}`),
      domain: mod.module,
      title: `Module ${mod.module}`,
      summary: `${String(mod.fileCount)} files, exports: ${mod.exports.slice(0, 6).join(', ') || 'internal'}`,
      entryPoints,
      callChain: mod.dependencies.length > 0 ? `${mod.module} -> ${mod.dependencies.slice(0, 5).join(', ')}` : mod.module,
      ruleRefs: [],
      testFiles: testFiles.slice(0, 12),
      lastCommit: codeIndex.gitHead,
    })
    count++
  }
  return count
}

/**
 * Format the compact append-only L1 Root Feature Index pinned ONLY inside Atlas's
 * persistent session (~15–20 tokens per feature; 1,000 features ≈ 15K tokens).
 * @param entries - Feature index entries ordered by `seq ASC`.
 * @returns Compact multi-line index text.
 */
export function formatAtlasL1Index(entries: readonly FeatureIndexEntry[]): string {
  if (entries.length === 0) return '(empty — no features indexed yet)'
  return entries
    .map(e => `[${e.featureId}] ${e.domain} | ${e.title} — ${e.summary}`)
    .join('\n')
}

/**
 * Format a compact `[Index Delta]` notice for features created/updated after `sinceSeq`.
 * @param store - Project store.
 * @param projectId - Project ID.
 * @param sinceSeq - Atlas's last observed `seq`.
 * @returns Delta text (empty string if unchanged) plus latest `seq`.
 */
export function formatAtlasIndexDelta(
  store: CounterProjectStore,
  projectId: string,
  sinceSeq: number,
): { readonly text: string; readonly latestSeq: number } {
  const all = store.listFeatureIndex(projectId)
  const latestSeq = all.reduce((max, row) => Math.max(max, row.seq), 0)
  const added = all.filter(row => row.seq > sinceSeq)
  if (added.length === 0) return { text: '', latestSeq }
  const lines = added.slice(0, 20).map(e => `+[${e.featureId}] ${e.domain} | ${e.title} — ${e.summary}`)
  return {
    text: `[Index Delta]\n${lines.join('\n')}${added.length > 20 ? `\n(+${String(added.length - 20)} more)` : ''}`,
    latestSeq,
  }
}
