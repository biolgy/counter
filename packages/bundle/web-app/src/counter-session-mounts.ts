/**
 * Session-scoped read-only reference directory mounts (§04 M0/M1).
 * Persists versioned mount manifests inside the session event log (`counter/session-mounts`)
 * with zero SQLite schema migrations, zero project re-ownership, and strict symlink/sensitive-file
 * containment guards. Never grants native CLI write permissions to attached directories.
 * @module @deepseek-ai/dsh-web-app/counter-session-mounts
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Access tier permitted for session-attached reference/directed-write directories (§04 M1/M2). */
export type SessionMountAccess = 'read-only' | 'read-write'

/** Single directed write root resolved for one execution or subagent branch (§04 M2). */
export interface DirectedWriteTarget {
  readonly kind: 'primary' | 'mount'
  readonly mountId: string
  readonly alias: string
  readonly executionRoot: string
  readonly repoId?: string
  readonly checkoutId?: string
}

/** One read-only reference directory attached to a single Counter session. */
export interface SessionMountRecord {
  readonly mountId: string
  readonly alias: string
  readonly rootPath: string
  readonly access: SessionMountAccess
  readonly environmentId: string
  readonly repoId?: string
  readonly checkoutId?: string
  readonly attachedAt: number
}

/** Versioned manifest stored in `counter/session-mounts` session events. */
export interface SessionMountsManifest {
  readonly revision: number
  readonly mounts: readonly SessionMountRecord[]
  readonly updatedAt: number
}

/** Canonical path resolution result shared by Atlas, file listing, and range reads. */
export interface ResolvedMountPath {
  readonly environmentId: string
  readonly mountId: string
  readonly alias: string
  readonly access: 'primary' | SessionMountAccess
  readonly rootPath: string
  readonly absPath: string
  readonly relativePath: string
  readonly displayPath: string
  readonly repoId?: string
  readonly checkoutId?: string
  readonly revision: number
}

/** One entry returned by controlled read-only mount file listing. */
export interface MountFileListItem {
  readonly path: string
  readonly relativePath: string
  readonly mountId: string
  readonly alias: string
  readonly isDirectory: boolean
}

/** Bounded range slice returned by {@link readMountFileRange}. */
export interface MountFileRangeResult {
  readonly startLine: number
  readonly endLine: number
  readonly totalLines: number
  readonly contentHash: string
  readonly snippet: string
  readonly truncated: boolean
}

/** Default empty manifest returned when no `counter/session-mounts` event exists yet. */
export const EMPTY_SESSION_MOUNTS_MANIFEST: SessionMountsManifest = {
  revision: 0,
  mounts: [],
  updatedAt: 0,
}

/** Sensitive filenames blocked across all mount reads, listings, and Atlas scans. */
export const MOUNT_SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials\.yaml|id_rsa|id_ed25519|.*\.pem|.*\.key)$/iu

/** Directory names skipped during recursive read-only mount scans. */
export const MOUNT_SKIP_DIRS = new Set<string>([
  'node_modules', '.git', 'dist', 'lib', '.next', '.nuxt', '.turbo', '.cache', 'coverage', '.desktop-build',
])

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const MOUNT_PREFIX_RE = /^@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\/(.*))?$/u
const RESERVED_ALIASES = new Set<string>(['.', '..', 'primary', '*'])
const MAX_READ_BYTES = 256 * 1024

function sha256Short(text: string, len = 16): string {
  return createHash('sha256').update(text).digest('hex').slice(0, len)
}

function normalizePosix(pathStr: string): string {
  return pathStr.replaceAll('\\', '/')
}

/** Return true when `candidateParent` equals or contains `childPath` lexically. */
export function isAncestorPath(candidateParent: string, childPath: string): boolean {
  const rel = relative(candidateParent, childPath)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** Inspect a canonical directory's Git repository and checkout identity for M3 shared-repo guards. */
export function inspectMountGitIdentity(canonicalDir: string): { readonly repoId?: string; readonly checkoutId?: string } {
  return tryInspectGitIdentity(canonicalDir)
}

function tryInspectGitIdentity(canonicalDir: string): { readonly repoId?: string; readonly checkoutId?: string } {
  try {
    const toplevelRaw = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim()
    if (toplevelRaw === '') return {}
    const canonicalToplevel = existsSync(toplevelRaw) ? realpathSync(toplevelRaw) : resolve(toplevelRaw)
    let repoKey = canonicalToplevel
    try {
      const commonDirRaw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: canonicalDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim()
      if (commonDirRaw !== '') {
        const resolvedCommon = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(canonicalDir, commonDirRaw)
        repoKey = existsSync(resolvedCommon) ? realpathSync(resolvedCommon) : resolvedCommon
      }
    } catch {
      // Fall back to canonical toplevel path when common-dir is unavailable.
    }
    let checkoutId: string | undefined
    try {
      const head = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], {
        cwd: canonicalDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim()
      if (head !== '') checkoutId = head
    } catch {
      // Unborn HEAD or empty repo has no commit SHA yet.
    }
    return {
      repoId: `git:${sha256Short(repoKey, 12)}`,
      ...checkoutId === undefined ? {} : { checkoutId },
    }
  } catch {
    return {}
  }
}

/** Validate and inspect a candidate mount directory (canonical path + optional Git identity). */
export function inspectMountDirectory(dirPath: string): {
  readonly canonicalPath: string
  readonly repoId?: string
  readonly checkoutId?: string
} {
  const trimmed = dirPath.trim()
  if (trimmed === '') {
    throw new Error('Mount directory path must not be empty.')
  }
  if (!existsSync(trimmed)) {
    throw new Error(`Mount directory does not exist: ${trimmed}`)
  }
  const canonicalPath = realpathSync(trimmed)
  const st = statSync(canonicalPath)
  if (!st.isDirectory()) {
    throw new Error(`Mount target is not a directory: ${trimmed}`)
  }
  const git = tryInspectGitIdentity(canonicalPath)
  return {
    canonicalPath,
    ...git.repoId === undefined ? {} : { repoId: git.repoId },
    ...git.checkoutId === undefined ? {} : { checkoutId: git.checkoutId },
  }
}

function normalizeAndValidateAlias(rawAlias: string | undefined, canonicalDir: string): string {
  const candidate = rawAlias !== undefined && rawAlias.trim() !== ''
    ? rawAlias.trim()
    : basename(canonicalDir).replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  if (candidate === '' || RESERVED_ALIASES.has(candidate.toLowerCase()) || !ALIAS_RE.test(candidate)) {
    throw new Error(
      `Invalid mount alias "${candidate}". Use 1-64 characters matching [a-zA-Z0-9][a-zA-Z0-9._-]* (reserved: primary, *, ., ..).`,
    )
  }
  return candidate
}

/** Attach one read-only reference directory to a session mount manifest. */
export function attachSessionMount(
  manifest: SessionMountsManifest,
  input: { readonly primaryRoot: string; readonly dirPath: string; readonly alias?: string },
): { readonly manifest: SessionMountsManifest; readonly mount: SessionMountRecord } {
  if (!existsSync(input.primaryRoot)) {
    throw new Error(`Primary project root does not exist: ${input.primaryRoot}`)
  }
  const canonicalPrimary = realpathSync(input.primaryRoot)
  const inspected = inspectMountDirectory(input.dirPath)
  const canonicalDir = inspected.canonicalPath

  if (canonicalDir === canonicalPrimary) {
    throw new Error('Cannot attach the primary project directory as a reference mount.')
  }
  if (canonicalDir === '/' || isAncestorPath(canonicalDir, canonicalPrimary)) {
    throw new Error(
      'Cannot attach an ancestor of the primary project root; attach specific sibling or child reference directories instead.',
    )
  }

  const alias = normalizeAndValidateAlias(input.alias, canonicalDir)
  const aliasLower = alias.toLowerCase()
  if (manifest.mounts.some(m => m.alias.toLowerCase() === aliasLower)) {
    throw new Error(`Mount alias "@${alias}" is already attached to this session.`)
  }
  const duplicateRoot = manifest.mounts.find(m => m.rootPath === canonicalDir)
  if (duplicateRoot !== undefined) {
    throw new Error(`Directory "${canonicalDir}" is already attached as "@${duplicateRoot.alias}".`)
  }

  if (manifest.mounts.some(m => isAncestorPath(m.rootPath, canonicalDir) || isAncestorPath(canonicalDir, m.rootPath))) {
    throw new Error('Attached folders cannot overlap. Use a path within the existing attachment.')
  }

  const now = Date.now()
  const mount: SessionMountRecord = {
    mountId: `mnt-${sha256Short(canonicalDir, 10)}`,
    alias,
    rootPath: canonicalDir,
    access: 'read-only',
    environmentId: 'local',
    ...inspected.repoId === undefined ? {} : { repoId: inspected.repoId },
    ...inspected.checkoutId === undefined ? {} : { checkoutId: inspected.checkoutId },
    attachedAt: now,
  }
  const nextManifest: SessionMountsManifest = {
    revision: manifest.revision + 1,
    mounts: [...manifest.mounts, mount],
    updatedAt: now,
  }
  return { manifest: nextManifest, mount }
}

/** Remove an attached reference mount by `mountId` or `alias`. */
export function removeSessionMount(
  manifest: SessionMountsManifest,
  target: { readonly mountId?: string; readonly alias?: string },
): { readonly manifest: SessionMountsManifest; readonly removed: SessionMountRecord } {
  const mountId = target.mountId?.trim() ?? ''
  const alias = target.alias?.trim() ?? ''
  if (mountId === '' && alias === '') {
    throw new Error('Removing a session mount requires mountId or alias.')
  }
  const idx = manifest.mounts.findIndex(m => (
    (mountId === '' || m.mountId === mountId)
    && (alias === '' || m.alias.toLowerCase() === alias.toLowerCase())
  ))
  if (idx === -1) {
    throw new Error(`Attached directory "${mountId || alias}" was not found in this session.`)
  }
  const removed = manifest.mounts[idx]
  if (removed === undefined) {
    throw new Error(`Attached directory "${mountId || alias}" was not found in this session.`)
  }
  const remaining = manifest.mounts.filter((_, i) => i !== idx)
  return {
    manifest: {
      revision: manifest.revision + 1,
      mounts: remaining,
      updatedAt: Date.now(),
    },
    removed,
  }
}

/** Promote or revoke write authorization on an existing attached mount (§04 M2). */
export function setSessionMountAccess(
  manifest: SessionMountsManifest,
  target: { readonly mountId?: string; readonly alias?: string },
  access: SessionMountAccess,
): { readonly manifest: SessionMountsManifest; readonly mount: SessionMountRecord } {
  const mountId = target.mountId?.trim() ?? ''
  const alias = target.alias?.trim() ?? ''
  if (mountId === '' && alias === '') {
    throw new Error('Updating mount access requires mountId or alias.')
  }
  const idx = manifest.mounts.findIndex(m => (
    (mountId === '' || m.mountId === mountId)
    && (alias === '' || m.alias.toLowerCase() === alias.toLowerCase())
  ))
  if (idx === -1) {
    throw new Error(`Attached directory "${mountId || alias}" was not found in this session.`)
  }
  const current = manifest.mounts[idx]
  if (current === undefined) {
    throw new Error(`Attached directory "${mountId || alias}" was not found in this session.`)
  }
  const updated: SessionMountRecord = {
    ...current,
    access,
  }
  const nextMounts = manifest.mounts.map((m, i) => i === idx ? updated : m)
  return {
    manifest: {
      revision: manifest.revision + 1,
      mounts: nextMounts,
      updatedAt: Date.now(),
    },
    mount: updated,
  }
}

/**
 * Resolve one single execution write root for a directed task or subagent branch (§04 M2).
 * Refuses missing/removed mounts and refuses mounts that are still `read-only`.
 */
export function resolveDirectedWriteTarget(input: {
  readonly primaryRoot: string
  readonly manifest: SessionMountsManifest
  readonly targetMount?: string
  readonly inspectGit?: boolean
}): DirectedWriteTarget {
  const rawTarget = input.targetMount?.trim().replace(/^@/u, '') ?? ''
  if (rawTarget === '' || rawTarget === 'primary') {
    if (!existsSync(input.primaryRoot)) {
      throw new Error(`Primary project root does not exist: ${input.primaryRoot}`)
    }
    const canonicalPrimary = realpathSync(input.primaryRoot)
    if (!statSync(canonicalPrimary).isDirectory()) throw new Error('Execution root is not a directory.')
    const git = input.inspectGit === false ? {} : tryInspectGitIdentity(canonicalPrimary)
    return {
      kind: 'primary',
      mountId: 'primary',
      alias: 'primary',
      executionRoot: canonicalPrimary,
      ...git.repoId === undefined ? {} : { repoId: git.repoId },
      ...git.checkoutId === undefined ? {} : { checkoutId: git.checkoutId },
    }
  }
  const lower = rawTarget.toLowerCase()
  const mount = input.manifest.mounts.find(m => m.mountId === rawTarget || m.alias.toLowerCase() === lower)
  if (mount === undefined) {
    throw new Error(`Write target denied: attached directory "${rawTarget}" not found or was removed.`)
  }
  if (mount.access !== 'read-write') {
    throw new Error(
      `Write target denied: attached directory "@${mount.alias}" is read-only. `
      + (mount.mountId.startsWith('ws_')
        ? 'Ask the user to switch this folder to Read-write in Edit workspace.'
        : 'Ask the user to authorize write access to the attached folder.')
      + ' Do not retry with a command or another tool.',
    )
  }
  if (realpathSync(mount.rootPath) !== mount.rootPath || !statSync(mount.rootPath).isDirectory()) {
    throw new Error('Write target changed. Reattach the directory.')
  }
  return {
    kind: 'mount',
    mountId: mount.mountId,
    alias: mount.alias,
    executionRoot: mount.rootPath,
    ...mount.repoId === undefined ? {} : { repoId: mount.repoId },
    ...mount.checkoutId === undefined ? {} : { checkoutId: mount.checkoutId },
  }
}

function isValidMountRecord(raw: unknown): raw is SessionMountRecord {
  if (typeof raw !== 'object' || raw === null) return false
  const rec = raw as Partial<SessionMountRecord>
  return typeof rec.mountId === 'string' && rec.mountId.trim() !== ''
    && typeof rec.alias === 'string' && rec.alias.trim() !== ''
    && typeof rec.rootPath === 'string' && rec.rootPath.trim() !== ''
    && (rec.access === 'read-only' || rec.access === 'read-write')
    && typeof rec.environmentId === 'string' && rec.environmentId.trim() !== ''
    && typeof rec.attachedAt === 'number' && Number.isFinite(rec.attachedAt)
}

/** Reconstruct the latest valid `counter/session-mounts` manifest from session events. */
export function findLatestSessionMounts(
  events: readonly { readonly type?: unknown; readonly data?: unknown }[],
): SessionMountsManifest {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'counter/session-mounts') continue
    const data = ev.data as Partial<SessionMountsManifest> | null | undefined
    if (data === undefined || data === null) continue
    if (typeof data.revision !== 'number' || !Number.isFinite(data.revision)) continue
    if (!Array.isArray(data.mounts)) continue
    const mounts: SessionMountRecord[] = []
    for (const item of data.mounts) {
      if (!isValidMountRecord(item)) continue
      mounts.push({
        mountId: item.mountId,
        alias: item.alias,
        rootPath: item.rootPath,
        access: item.access === 'read-write' ? 'read-write' : 'read-only',
        environmentId: item.environmentId,
        ...typeof item.repoId === 'string' && item.repoId !== '' ? { repoId: item.repoId } : {},
        ...typeof item.checkoutId === 'string' && item.checkoutId !== '' ? { checkoutId: item.checkoutId } : {},
        attachedAt: item.attachedAt,
      })
    }
    return {
      revision: data.revision,
      mounts,
      updatedAt: typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    }
  }
  return EMPTY_SESSION_MOUNTS_MANIFEST
}

/** Parse an `@alias/subpath` reference into mount alias and relative subpath. */
export function parseMountPrefixedPath(rawPath: string): { readonly alias: string; readonly subpath: string } | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed.startsWith('@')) return undefined
  const match = MOUNT_PREFIX_RE.exec(trimmed)
  if (match === null) return undefined
  const alias = match[1]
  if (alias === undefined || alias === '') return undefined
  const subpath = match[2] ?? ''
  return { alias, subpath }
}

function findMount(manifest: SessionMountsManifest, key: string): SessionMountRecord | undefined {
  const trimmed = key.trim()
  const lower = trimmed.toLowerCase()
  return manifest.mounts.find(m => m.mountId === trimmed || m.alias.toLowerCase() === lower)
}

/**
 * Resolve a reference path against either the primary project root or one session-attached
 * read-only mount, enforcing strict canonical boundary and sensitive-file checks.
 */
export function resolveMountReference(input: {
  readonly primaryRoot: string
  readonly manifest: SessionMountsManifest
  readonly referencePath?: string
  readonly mount?: string
}): ResolvedMountPath {
  const rawRef = input.referencePath?.trim() ?? ''
  const rawMount = input.mount?.trim() ?? ''
  let targetMount: SessionMountRecord | undefined
  let subpath = rawRef || '.'

  if (rawMount !== '' && rawMount !== 'primary') {
    targetMount = findMount(input.manifest, rawMount)
    if (targetMount === undefined) {
      throw new Error(`Mount access denied: attached directory "${rawMount}" not found or was removed.`)
    }
    const prefixed = parseMountPrefixedPath(rawRef)
    if (prefixed !== undefined && prefixed.alias.toLowerCase() === targetMount.alias.toLowerCase()) {
      subpath = prefixed.subpath || '.'
    }
  } else if (rawRef.startsWith('@')) {
    const prefixed = parseMountPrefixedPath(rawRef)
    if (prefixed === undefined) {
      throw new Error(`Mount access denied: invalid mount reference "${rawRef}".`)
    }
    targetMount = findMount(input.manifest, prefixed.alias)
    if (targetMount === undefined) {
      throw new Error(`Mount access denied: attached directory "@${prefixed.alias}" not found or was removed.`)
    }
    subpath = prefixed.subpath || '.'
  }

  const rootPath = targetMount !== undefined ? targetMount.rootPath : input.primaryRoot
  if (!existsSync(rootPath)) {
    throw new Error(`Mount root does not exist: ${rootPath}`)
  }
  const canonicalRoot = realpathSync(rootPath)
  if (targetMount !== undefined && canonicalRoot !== rootPath) throw new Error('Mount root changed. Reattach the directory.')
  const resolved = isAbsolute(subpath) ? resolve(subpath) : resolve(canonicalRoot, subpath)
  const rel = relative(canonicalRoot, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Mount access denied: path "${subpath}" is outside mount boundary`)
  }
  const relPosix = normalizePosix(rel) || '.'
  if (relPosix.split('/').includes('.git') || MOUNT_SENSITIVE_FILE_RE.test(relPosix)) {
    throw new Error(`Mount access denied: sensitive path "${relPosix}" is excluded`)
  }

  let absPath = resolved
  let finalRel = relPosix
  let hasEntry = false
  try {
    lstatSync(resolved)
    hasEntry = true
  } catch {
    hasEntry = existsSync(resolved)
  }
  if (hasEntry) {
    if (!existsSync(resolved)) {
      throw new Error(`Mount access denied: symlink "${subpath}" escapes mount boundary`)
    }
    const canonicalTarget = realpathSync(resolved)
    const canonicalRel = relative(canonicalRoot, canonicalTarget)
    if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
      throw new Error(`Mount access denied: symlink "${subpath}" escapes mount boundary`)
    }
    const canonicalRelPosix = normalizePosix(canonicalRel) || '.'
    if (canonicalRelPosix.split('/').includes('.git') || MOUNT_SENSITIVE_FILE_RE.test(canonicalRelPosix)) {
      throw new Error(`Mount access denied: sensitive path "${canonicalRelPosix}" is excluded`)
    }
    absPath = canonicalTarget
    finalRel = canonicalRelPosix
  }

  if (targetMount !== undefined) {
    const displayPath = finalRel === '.' ? `@${targetMount.alias}` : `@${targetMount.alias}/${finalRel}`
    return {
      environmentId: targetMount.environmentId,
      mountId: targetMount.mountId,
      alias: targetMount.alias,
      access: targetMount.access,
      rootPath: canonicalRoot,
      absPath,
      relativePath: finalRel,
      displayPath,
      ...targetMount.repoId === undefined ? {} : { repoId: targetMount.repoId },
      ...targetMount.checkoutId === undefined ? {} : { checkoutId: targetMount.checkoutId },
      revision: input.manifest.revision,
    }
  }

  return {
    environmentId: 'local',
    mountId: 'primary',
    alias: 'primary',
    access: 'primary',
    rootPath: canonicalRoot,
    absPath,
    relativePath: finalRel,
    displayPath: finalRel,
    revision: input.manifest.revision,
  }
}

function isSafeInsideRoot(canonicalRoot: string, entryAbs: string): boolean {
  try {
    const canonicalEntry = realpathSync(entryAbs)
    const rel = relative(canonicalRoot, canonicalEntry)
    return !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}

/** Bounded read-only listing of files inside one attached reference mount. */
export function listMountFiles(
  mount: SessionMountRecord,
  options: { readonly query?: string; readonly limit?: number } = {},
): readonly MountFileListItem[] {
  if (!existsSync(mount.rootPath)) return []
  const canonicalRoot = realpathSync(mount.rootPath)
  if (canonicalRoot !== mount.rootPath) return []
  const queryLower = options.query?.trim().toLowerCase() ?? ''
  const limit = Math.min(200, Math.max(1, options.limit ?? 80))
  const out: MountFileListItem[] = []
  let visited = 0
  const MAX_VISITED = 2_000

  const walk = (dirAbs: string, relDir: string, depth: number): void => {
    if (out.length >= limit || visited >= MAX_VISITED || depth > 6) return
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= limit || visited >= MAX_VISITED) return
      visited += 1
      if (MOUNT_SKIP_DIRS.has(entry.name)) continue
      const childRel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (MOUNT_SENSITIVE_FILE_RE.test(childRel)) continue
      const childAbs = join(dirAbs, entry.name)
      let isDir = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        if (!isSafeInsideRoot(canonicalRoot, childAbs)) continue
        try {
          isDir = statSync(childAbs).isDirectory()
        } catch {
          continue
        }
      }
      const matches = queryLower === '' || childRel.toLowerCase().includes(queryLower)
      if (matches) {
        out.push({
          path: `@${mount.alias}/${childRel}`,
          relativePath: childRel,
          mountId: mount.mountId,
          alias: mount.alias,
          isDirectory: isDir,
        })
      }
      if (isDir) walk(childAbs, childRel, depth + 1)
    }
  }

  walk(canonicalRoot, '', 0)
  return out
}

/** Read a bounded line range from a verified file inside a resolved mount path. */
export function readMountFileRange(
  resolved: ResolvedMountPath,
  options: { readonly startLine?: number; readonly endLine?: number } = {},
): MountFileRangeResult {
  if (!existsSync(resolved.absPath)) {
    throw new Error(`File not found: ${resolved.displayPath}`)
  }
  const st = statSync(resolved.absPath)
  if (!st.isFile()) {
    throw new Error(`Mount read_range target is not a file: ${resolved.displayPath}`)
  }
  if (st.size > MAX_READ_BYTES) {
    throw new Error(`Mount read_range target exceeds ${String(MAX_READ_BYTES)} bytes: ${resolved.displayPath}`)
  }
  const raw = readFileSync(resolved.absPath, 'utf8')
  const allLines = raw.split(/\r?\n/u)
  const start = Math.max(1, options.startLine ?? 1)
  const requestedEnd = options.endLine ?? Math.min(allLines.length, start + 119)
  const end = Math.min(allLines.length, Math.max(start, Math.min(requestedEnd, start + 199)))
  const snippet = allLines
    .slice(start - 1, end)
    .map((line, i) => `${String(start + i)}: ${line}`)
    .join('\n')
  return {
    startLine: start,
    endLine: end,
    totalLines: allLines.length,
    contentHash: sha256Short(raw),
    snippet,
    truncated: end < allLines.length,
  }
}

/** Read only session-authorized aliases. Never fall back to a primary-relative path. */
export function readWorkspaceReference(
  manifest: SessionMountsManifest,
  path: string,
  startLine?: number,
  endLine?: number,
): string {
  const ref = parseMountPrefixedPath(path)
  if (!ref) throw new Error('Expected @alias or @alias/relative/path.')
  const mount = manifest.mounts.find(m => m.alias.toLowerCase() === ref.alias.toLowerCase())
  if (!mount) throw new Error(`Unknown workspace folder @${ref.alias}.`)
  const target = resolveMountReference({ primaryRoot: mount.rootPath, manifest, referencePath: path })
  if (statSync(target.absPath).isDirectory()) {
    const entries = readdirSync(target.absPath, { withFileTypes: true })
      .filter(e => !e.isSymbolicLink() && !MOUNT_SKIP_DIRS.has(e.name) && !MOUNT_SENSITIVE_FILE_RE.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    const lines = entries.slice(0, 200).map(e => e.name + (e.isDirectory() ? '/' : ''))
    if (entries.length > lines.length) lines.push('[truncated]')
    return [target.displayPath, ...lines].join('\n')
  }
  const range = readMountFileRange(target, {
    ...startLine === undefined ? {} : { startLine },
    ...endLine === undefined ? {} : { endLine },
  })
  return `${target.displayPath} (${String(range.totalLines)} lines)\n${range.snippet}`
}
