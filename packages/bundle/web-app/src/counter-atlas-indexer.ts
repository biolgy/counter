/**
 * Zero-LLM deterministic L1 codebase indexer for Atlas and the Timeline Architecture view.
 * Discovers real source modules, exported symbols, and intra-workspace dependency edges
 * strictly inside the project root, with bounded scanning and mtime/HEAD-aware caching.
 * @module @deepseek-ai/dsh-web-app/counter-atlas-indexer
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'lib', '.next', '.nuxt', '.turbo', '.cache', 'coverage', '.desktop-build', '.counter',
  '__pycache__', '.venv', 'venv', 'target', 'build', 'out',
])
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials\.yaml|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12)$/iu
const INDEX_EXT_RE = /\.(?:[cm]?[tj]sx?|py|go|rs|java|kt|swift|rb|php|css|scss|html)$/iu
const SOURCE_EXT_RE = /\.(?:[cm]?[tj]sx?|py|go|rs|java|kt|swift|rb|php)$/iu
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.[^./]+$)/iu
const MAX_SCAN_FILES = 600
const MAX_FILE_BYTES = 256 * 1024
const CACHE_TTL_MS = 12_000

/** One discovered exported or top-level symbol inside a source file. */
export interface IndexedSymbol {
  readonly name: string
  readonly kind: 'function' | 'class' | 'const' | 'type' | 'export'
  readonly startLine: number
  readonly endLine: number
}

/** One indexed module aggregating files, lines, key exports, and dependency targets. */
export interface IndexedModule {
  readonly module: string
  readonly fileCount: number
  readonly lineCount: number
  readonly files: readonly string[]
  readonly exports: readonly string[]
  readonly dependencies: readonly string[]
}

/** Directed module-to-module dependency edge derived from static imports/requires. */
export interface IndexedDependencyEdge {
  readonly from: string
  readonly to: string
  readonly count: number
}

/** Complete L1 workspace code index consumed by Atlas AI and Timeline Architecture. */
export interface WorkspaceCodeIndex {
  readonly indexedAt: string
  readonly fileCount: number
  readonly moduleCount: number
  readonly edgeCount: number
  readonly gitHead: string | null
  readonly modules: readonly IndexedModule[]
  readonly edges: readonly IndexedDependencyEdge[]
}

/** Anchor candidate extracted from a source file for automatic post-review anchoring. */
export interface AutoAnchorCandidate {
  readonly path: string
  readonly symbol: string | null
  readonly startLine: number
  readonly endLine: number
}

interface CacheEntry {
  readonly expiresAt: number
  readonly gitHead: string | null
  readonly index: WorkspaceCodeIndex
}

const indexCache = new Map<string, CacheEntry>()

function readGitHeadShort(root: string): string | null {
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

function moduleKeyForPath(relPath: string): string {
  const clean = relPath.replaceAll('\\', '/').replace(/^\.\//u, '')
  const segments = clean.split('/').filter(Boolean)
  if (segments.length <= 1) return '.'
  const first = segments[0] ?? '.'
  if (segments.length >= 3 && (first === 'src' || first === 'packages' || first === 'apps' || first === 'lib' || first === 'internal')) {
    return `${first}/${segments[1] ?? ''}`
  }
  return first
}

function extractSymbolsFromText(relPath: string, text: string): IndexedSymbol[] {
  const ext = extname(relPath).toLowerCase()
  const lines = text.split(/\r?\n/u)
  const symbols: IndexedSymbol[] = []
  const seen = new Set<string>()
  const push = (name: string, kind: IndexedSymbol['kind'], lineIdx: number): void => {
    if (!name || seen.has(name)) return
    seen.add(name)
    const startLine = lineIdx + 1
    const endLine = Math.min(lines.length, startLine + 12)
    symbols.push({ name, kind, startLine, endLine })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (ext === '.py') {
      const cls = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (cls?.[1]) { push(cls[1], 'class', i); continue }
      const fn = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (fn?.[1] && !fn[1].startsWith('_')) { push(fn[1], 'function', i); continue }
      continue
    }
    if (ext === '.go') {
      const fn = /^func\s+(?:\([^)]*\)\s+)?([A-Z][A-Za-z0-9_]*)\b/u.exec(line)
      if (fn?.[1]) { push(fn[1], 'function', i); continue }
      const tp = /^type\s+([A-Z][A-Za-z0-9_]*)\b/u.exec(line)
      if (tp?.[1]) { push(tp[1], 'type', i); continue }
      continue
    }
    if (ext === '.rs') {
      const fn = /^pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (fn?.[1]) { push(fn[1], 'function', i); continue }
      const tp = /^pub(?:\([^)]*\))?\s+(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
      if (tp?.[1]) { push(tp[1], 'type', i); continue }
      continue
    }
    // JS / TS / MJS / CJS
    const fn = /^export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
    if (fn?.[1]) { push(fn[1], 'function', i); continue }
    const cls = /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
    if (cls?.[1]) { push(cls[1], 'class', i); continue }
    const tp = /^export\s+(?:interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
    if (tp?.[1]) { push(tp[1], 'type', i); continue }
    const cnst = /^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
    if (cnst?.[1]) { push(cnst[1], 'const', i); continue }
    const cjs = /^module\.exports\s*=\s*\{\s*([^}]+)\}/u.exec(line)
    if (cjs?.[1]) {
      for (const token of cjs[1].split(',').slice(0, 8)) {
        const name = token.split(':')[0]?.trim() ?? ''
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) push(name, 'export', i)
      }
    }
  }
  return symbols
}

function extractRelativeSpecifiers(text: string, ext: string): string[] {
  const specs: string[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined): void => {
    const trimmed = raw?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    specs.push(trimmed)
  }
  if (ext === '.py') {
    for (const match of text.matchAll(/^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\s+import\b/gmu)) {
      add(match[1])
    }
    return specs
  }
  for (const match of text.matchAll(/(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/gmu)) {
    add(match[1])
  }
  for (const match of text.matchAll(/\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu)) {
    add(match[1])
  }
  for (const match of text.matchAll(/\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu)) {
    add(match[1])
  }
  return specs
}

function resolveImportToFile(
  canonicalRoot: string,
  fromRel: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (specifier.startsWith('.')) {
    const base = resolve(canonicalRoot, dirname(fromRel), specifier)
    const relBase = relative(canonicalRoot, base).replaceAll('\\', '/')
    if (relBase.startsWith('..') || isAbsolute(relBase)) return undefined
    const candidates = [
      relBase,
      `${relBase}.js`, `${relBase}.mjs`, `${relBase}.cjs`, `${relBase}.ts`, `${relBase}.tsx`, `${relBase}.mts`, `${relBase}.py`,
      `${relBase}/index.js`, `${relBase}/index.mjs`, `${relBase}/index.ts`, `${relBase}/index.tsx`, `${relBase}/__init__.py`,
    ]
    for (const candidate of candidates) {
      if (knownFiles.has(candidate)) return candidate
    }
    return undefined
  }
  // Python dotted intra-workspace module path (e.g. `from src.budgets import ...`)
  const dotted = specifier.replaceAll('.', '/')
  for (const candidate of [`${dotted}.py`, `${dotted}/__init__.py`]) {
    if (knownFiles.has(candidate)) return candidate
  }
  return undefined
}

function walkIndexFiles(canonicalRoot: string): string[] {
  const results: string[] = []
  const visit = (dirAbs: string, relDir: string): void => {
    if (results.length >= MAX_SCAN_FILES) return
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) return
      if (SKIP_DIRS.has(entry.name)) continue
      const childRel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (SENSITIVE_FILE_RE.test(childRel)) continue
      const childAbs = join(dirAbs, entry.name)
      if (entry.isDirectory()) {
        visit(childAbs, childRel)
      } else if (entry.isFile() && INDEX_EXT_RE.test(entry.name)) {
        results.push(childRel)
      }
    }
  }
  visit(canonicalRoot, '')
  return results
}

/**
 * Scan and index a workspace into deterministic modules, exported symbols, and dependency edges.
 * Never executes project code and skips sensitive files / build directories.
 * @param root - Workspace root path.
 * @param options - Optional cache bypass.
 * @returns Structured L1 {@link WorkspaceCodeIndex}.
 */
export function buildWorkspaceCodeIndex(
  root: string,
  options?: { readonly forceRefresh?: boolean },
): WorkspaceCodeIndex {
  const empty: WorkspaceCodeIndex = {
    indexedAt: new Date().toISOString(),
    fileCount: 0,
    moduleCount: 0,
    edgeCount: 0,
    gitHead: null,
    modules: [],
    edges: [],
  }
  if (!existsSync(root)) return empty
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync(root)
  } catch {
    return empty
  }
  const gitHead = readGitHeadShort(canonicalRoot)
  const now = Date.now()
  const cached = indexCache.get(canonicalRoot)
  if (!options?.forceRefresh && cached !== undefined && cached.expiresAt > now && cached.gitHead === gitHead) {
    return cached.index
  }

  const relFiles = walkIndexFiles(canonicalRoot)
  const knownFiles = new Set(relFiles)
  const moduleFiles = new Map<string, {
    files: string[]
    lineCount: number
    exports: string[]
    exportSeen: Set<string>
    deps: Set<string>
  }>()
  const edgeCounts = new Map<string, number>()

  const getBucket = (mod: string) => {
    let bucket = moduleFiles.get(mod)
    if (bucket === undefined) {
      bucket = { files: [], lineCount: 0, exports: [], exportSeen: new Set(), deps: new Set() }
      moduleFiles.set(mod, bucket)
    }
    return bucket
  }

  for (const relPath of relFiles) {
    const absPath = join(canonicalRoot, relPath)
    let text: string
    try {
      const stat = statSync(absPath)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue
      text = readFileSync(absPath, 'utf8')
    } catch {
      continue
    }
    const mod = moduleKeyForPath(relPath)
    const bucket = getBucket(mod)
    bucket.files.push(relPath)
    bucket.lineCount += text.split(/\r?\n/u).length

    const ext = extname(relPath).toLowerCase()
    if (SOURCE_EXT_RE.test(relPath)) {
      for (const sym of extractSymbolsFromText(relPath, text)) {
        if (!bucket.exportSeen.has(sym.name) && bucket.exports.length < 24) {
          bucket.exportSeen.add(sym.name)
          bucket.exports.push(sym.name)
        }
      }
      for (const spec of extractRelativeSpecifiers(text, ext)) {
        const targetFile = resolveImportToFile(canonicalRoot, relPath, spec, knownFiles)
        if (targetFile === undefined) continue
        const targetMod = moduleKeyForPath(targetFile)
        if (targetMod === mod) continue
        bucket.deps.add(targetMod)
        const edgeKey = `${mod}::${targetMod}`
        edgeCounts.set(edgeKey, (edgeCounts.get(edgeKey) ?? 0) + 1)
      }
    }
  }

  const modules: IndexedModule[] = [...moduleFiles.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mod, bucket]) => ({
      module: mod,
      fileCount: bucket.files.length,
      lineCount: bucket.lineCount,
      files: [...bucket.files].sort((a, b) => a.localeCompare(b)),
      exports: bucket.exports,
      dependencies: [...bucket.deps].sort((a, b) => a.localeCompare(b)),
    }))

  const edges: IndexedDependencyEdge[] = [...edgeCounts.entries()]
    .map(([key, count]) => {
      const [from = '', to = ''] = key.split('::')
      return { from, to, count }
    })
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))

  const index: WorkspaceCodeIndex = {
    indexedAt: new Date().toISOString(),
    fileCount: relFiles.length,
    moduleCount: modules.length,
    edgeCount: edges.length,
    gitHead,
    modules,
    edges,
  }
  indexCache.set(canonicalRoot, { expiresAt: now + CACHE_TTL_MS, gitHead, index })
  return index
}

/**
 * Format a compact single-block summary of the L1 code index suitable for Atlas AI prompts.
 * @param root - Workspace root path.
 * @returns Compact multi-line summary (empty string when no files exist).
 */
export function formatCodeIndexSummary(root: string): string {
  const index = buildWorkspaceCodeIndex(root)
  if (index.modules.length === 0) return ''
  const lines = [
    `Atlas L1 Code Index (${String(index.moduleCount)} modules, ${String(index.fileCount)} files, ${String(index.edgeCount)} dependency edges):`,
  ]
  for (const mod of index.modules.slice(0, 20)) {
    const exp = mod.exports.length > 0 ? ` exports: ${mod.exports.slice(0, 6).join(', ')}` : ''
    const deps = mod.dependencies.length > 0 ? ` -> ${mod.dependencies.join(', ')}` : ''
    lines.push(`- ${mod.module} (${String(mod.fileCount)} files, ${String(mod.lineCount)} lines)${deps}${exp}`)
  }
  if (index.modules.length > 20) {
    lines.push(`- ... +${String(index.modules.length - 20)} more modules`)
  }
  return lines.join('\n')
}

/**
 * Extract up to `limit` deterministic code-anchor candidates from a changed source file.
 * Skips sensitive files and test files unless `includeTests` is explicitly set.
 * @param root - Workspace root path.
 * @param relPath - Workspace-relative file path.
 * @param options - Optional limit and test inclusion toggle.
 * @returns Anchor candidates with 1-based line ranges.
 */
export function extractFileExportAnchors(
  root: string,
  relPath: string,
  options?: { readonly limit?: number; readonly includeTests?: boolean },
): AutoAnchorCandidate[] {
  const clean = relPath.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (clean === '' || clean.startsWith('..') || SENSITIVE_FILE_RE.test(clean)) return []
  if (!options?.includeTests && TEST_FILE_RE.test(clean)) return []
  if (!INDEX_EXT_RE.test(clean)) return []
  const limit = options?.limit ?? 3
  try {
    const canonicalRoot = realpathSync(root)
    const abs = resolve(canonicalRoot, clean)
    const rel = relative(canonicalRoot, abs)
    if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(abs)) return []
    const stat = statSync(abs)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return []
    const text = readFileSync(abs, 'utf8')
    const lines = text.split(/\r?\n/u)
    if (lines.length === 0) return []
    const symbols = SOURCE_EXT_RE.test(clean) ? extractSymbolsFromText(clean, text) : []
    if (symbols.length > 0) {
      return symbols.slice(0, limit).map(sym => ({
        path: rel.replaceAll('\\', '/'),
        symbol: sym.name,
        startLine: sym.startLine,
        endLine: sym.endLine,
      }))
    }
    return [{
      path: rel.replaceAll('\\', '/'),
      symbol: null,
      startLine: 1,
      endLine: Math.min(lines.length, 20),
    }]
  } catch {
    return []
  }
}

/**
 * Invalidate the cached L1 code index for a workspace root after accepted changes.
 * @param root - Workspace root path.
 */
export function invalidateWorkspaceCodeIndex(root: string): void {
  try {
    indexCache.delete(realpathSync(root))
  } catch {
    indexCache.delete(root)
  }
}
