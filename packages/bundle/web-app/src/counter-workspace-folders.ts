/**
 * Workspace folder validation, session projection and legacy workspace-folders.json compatibility.
 *
 * Each Workspace keeps its single primary directory in `WorkspaceRegistry.path` so every
 * existing session/project/git/editor path stays 100% compatible, while storing its ordered
 * folder list on the same record (`primary` + extra folders with optional `@alias` and `read-only` | `read-write`
 * access) here and projecting non-primary folders automatically into session mounts.
 * @module @deepseek-ai/dsh-web-app/counter-workspace-folders
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, normalize } from 'node:path'
import {
  inspectMountGitIdentity,
  isAncestorPath,
  type SessionMountAccess,
  type SessionMountRecord,
  type SessionMountsManifest,
} from './counter-session-mounts.ts'

export type ResolveWorkspace = (session: Session, inspectGit?: boolean) => {
  readonly manifest: SessionMountsManifest
  readonly context: string
}

export interface WorkspaceFolderEntry {
  readonly path: string
  readonly alias?: string
  readonly primary: boolean
  readonly access: SessionMountAccess
}

export interface WorkspaceFolderInput {
  readonly path: string
  readonly alias?: string | null
  readonly primary?: boolean
  readonly access?: SessionMountAccess
}

interface StoredWorkspaceFoldersDoc {
  readonly version: 1
  readonly byWorkspaceId: Record<string, readonly WorkspaceFolderEntry[]>
}

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const RESERVED_ALIASES = new Set<string>(['.', '..', 'primary', '*'])

function canonicalDir(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '') throw new Error('Folder path is required.')
  if (!existsSync(trimmed)) throw new Error(`Folder does not exist: ${trimmed}`)
  const canonical = realpathSync(trimmed)
  if (!statSync(canonical).isDirectory()) throw new Error(`Path is not a directory: ${canonical}`)
  return canonical
}

function sanitizeOptionalAlias(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().replace(/^@+/u, '')
  if (cleaned === '') return undefined
  if (RESERVED_ALIASES.has(cleaned.toLowerCase()) || !ALIAS_RE.test(cleaned)) {
    throw new Error(`Invalid folder alias "${cleaned}". Use letters, numbers, ".", "_", or "-".`)
  }
  return cleaned
}

function deriveFallbackAlias(dirPath: string, used: Set<string>): string {
  const base = basename(dirPath).replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'folder'
  const safeBase = (RESERVED_ALIASES.has(base.toLowerCase()) || !/^[a-zA-Z0-9]/u.test(base) ? `dir-${base}` : base).slice(0, 64)
  if (!used.has(safeBase.toLowerCase())) return safeBase
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${safeBase.slice(0, 63 - String(i).length)}-${String(i)}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  return `dir-${createHash('sha256').update(dirPath).digest('hex').slice(0, 8)}`
}

/**
 * Validate and normalize an ordered list of workspace folder inputs.
 * Enforces at least one folder, exactly one primary folder, unique canonical paths,
 * unique optional aliases, and no ancestor/descendant nesting between primary and extras.
 */
export function normalizeWorkspaceFolders(
  inputs: readonly WorkspaceFolderInput[],
  previous: readonly WorkspaceFolderEntry[] = [],
): readonly WorkspaceFolderEntry[] {
  if (inputs.length === 0) {
    throw new Error('At least one folder is required.')
  }
  if (inputs.filter(item => item.primary === true).length > 1) throw new Error('Only one primary folder is allowed.')
  let primaryIdx = inputs.findIndex(item => item.primary === true)
  if (primaryIdx === -1) primaryIdx = 0

  const seenPaths = new Set<string>()
  const seenAliases = new Set<string>()
  const normalized: WorkspaceFolderEntry[] = []

  for (let i = 0; i < inputs.length; i += 1) {
    const item = inputs[i]
    if (item === undefined) continue
    const path = canonicalDir(item.path)
    if (seenPaths.has(path)) {
      throw new Error(`Duplicate folder path: ${path}`)
    }
    seenPaths.add(path)
    const alias = sanitizeOptionalAlias(item.alias)
    if (alias !== undefined) {
      const lower = alias.toLowerCase()
      if (seenAliases.has(lower)) {
        throw new Error(`Duplicate folder alias "@${alias}".`)
      }
      seenAliases.add(lower)
    }
    const primary = i === primaryIdx
    // Missing access means a new project folder, or a partial update from an older client.
    // Never promote a stored read-only folder just because the request omitted its mode.
    const requested: unknown = item.access
    if (requested !== undefined && requested !== 'read-write' && requested !== 'read-only') {
      throw new Error('Folder access must be read-write or read-only.')
    }
    const access = requested ?? previous.find(f => f.path === path)?.access ?? 'read-write'
    if (primary && access !== 'read-write') throw new Error('Choose a writable primary folder or explicitly enable read-write access.')
    normalized.push({
      path,
      ...alias === undefined ? {} : { alias },
      primary,
      access,
    })
  }

  const primaryFolder = normalized.find(f => f.primary)
  if (primaryFolder === undefined) {
    throw new Error('A primary folder is required.')
  }
  for (const folder of normalized) {
    if (folder.primary) continue
    if (isAncestorPath(primaryFolder.path, folder.path) || isAncestorPath(folder.path, primaryFolder.path)) {
      throw new Error(`Additional folder "${folder.path}" cannot overlap with primary folder "${primaryFolder.path}".`)
    }
  }

  const extras = normalized.filter(f => !f.primary)
  for (const [index, folder] of extras.entries()) {
    if (extras.slice(0, index).some(other => isAncestorPath(folder.path, other.path) || isAncestorPath(other.path, folder.path))) {
      throw new Error(`Additional folder "${folder.path}" overlaps another workspace folder.`)
    }
  }
  // Keep primary first in stored display order while preserving relative order of extras.
  return [primaryFolder, ...normalized.filter(f => !f.primary)]
}

/** Read all persisted workspace folder maps from disk. */
export function loadWorkspaceFoldersMap(filePath: string): Record<string, readonly WorkspaceFolderEntry[]> {
  // Legacy files are migration input. Never turn a parse or IO failure into an empty grant set.
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const invalid = () => new Error('Invalid workspace-folders.json. Restore the original file before editing these workspaces.')
  let doc: { version?: unknown; byWorkspaceId?: unknown } | null
  try { doc = JSON.parse(text) as typeof doc } catch { throw invalid() }
  if (doc?.version !== 1 || !doc.byWorkspaceId || typeof doc.byWorkspaceId !== 'object' || Array.isArray(doc.byWorkspaceId)) throw invalid()
  const result: Record<string, WorkspaceFolderEntry[]> = {}
  for (const [id, list] of Object.entries(doc.byWorkspaceId as Record<string, unknown>)) {
    if (!Array.isArray(list) || !list.length || Object.hasOwn(Object.prototype, id)) throw invalid()
    const aliases = new Set<string>()
    const folders: WorkspaceFolderEntry[] = []
    for (const value of list as unknown[]) {
      if (!value || typeof value !== 'object') throw invalid()
      const { path, primary, access, alias } = value as Record<string, unknown>
      if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path
        || primary !== (folders.length === 0) || (access !== 'read-only' && access !== 'read-write')
        || (primary && access !== 'read-write')) throw invalid()
      if (alias !== undefined) {
        if (typeof alias !== 'string' || sanitizeOptionalAlias(alias) !== alias || aliases.has(alias.toLowerCase())) throw invalid()
        aliases.add(alias.toLowerCase())
      }
      if (folders.some(f => isAncestorPath(f.path, path) || isAncestorPath(path, f.path))) throw invalid()
      folders.push({ path, primary, access, ...alias === undefined ? {} : { alias } })
    }
    result[id] = folders
  }
  return result
}

function writeWorkspaceFoldersMap(filePath: string, byWorkspaceId: Record<string, readonly WorkspaceFolderEntry[]>): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const doc: StoredWorkspaceFoldersDoc = { version: 1, byWorkspaceId }
  const tmpPath = `${filePath}.tmp-${String(process.pid)}-${String(Date.now())}`
  writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, filePath)
}

/** Persist normalized folders for one workspaceId atomically. */
export function saveWorkspaceFolders(
  filePath: string,
  workspaceId: string,
  folders: readonly WorkspaceFolderEntry[],
): Record<string, readonly WorkspaceFolderEntry[]> {
  const map = loadWorkspaceFoldersMap(filePath)
  map[workspaceId] = folders
  writeWorkspaceFoldersMap(filePath, map)
  return map
}

/** Remove persisted folders entry for a deleted workspaceId. */
export function deleteWorkspaceFolders(filePath: string, workspaceId: string): void {
  const map = loadWorkspaceFoldersMap(filePath)
  if (!(workspaceId in map)) return
  const next: Record<string, readonly WorkspaceFolderEntry[]> = {}
  for (const [key, value] of Object.entries(map)) {
    if (key !== workspaceId) next[key] = value
  }
  writeWorkspaceFoldersMap(filePath, next)
}

/**
 * Project a workspace's non-primary folders into a `SessionMountsManifest` merged with any
 * session-specific mount overrides (workspace folders serve as the base; session mounts add extras).
 */
export function mergeWorkspaceFoldersIntoSessionMounts(
  workspaceFolders: readonly WorkspaceFolderEntry[] | undefined,
  sessionManifest: SessionMountsManifest,
  inspectGit = true,
): SessionMountsManifest {
  // Old versions copied derived ws_* entries into session events. They must never
  // restore a folder (or its write grant) after the workspace has changed.
  const own = sessionManifest.mounts.filter(m => !m.mountId.startsWith('ws_'))
  const folders = workspaceFolders ?? []
  const reserved = new Set(folders.flatMap(f => f.alias ? [f.alias.toLowerCase()] : []))
  const merged: SessionMountRecord[] = []
  for (const folder of folders) {
    if (folder.primary) continue
    const alias = folder.alias ?? deriveFallbackAlias(folder.path, reserved)
    reserved.add(alias.toLowerCase())
    // Keep aliases stable even if an earlier volume is temporarily unavailable.
    if (!isCurrentDirectory(folder.path)) continue
    const git = inspectGit ? inspectMountGitIdentity(folder.path) : {}
    merged.push({
      mountId: `ws_${createHash('sha256').update(folder.path).digest('hex').slice(0, 12)}`,
      alias,
      rootPath: folder.path,
      access: folder.access,
      environmentId: 'local',
      ...git,
      attachedAt: 0,
    })
  }
  for (const mount of own) {
    if (folders.some(f => !f.primary && (isAncestorPath(f.path, mount.rootPath) || isAncestorPath(mount.rootPath, f.path)))) continue
    if (folders.some(f => f.primary && isAncestorPath(mount.rootPath, f.path))) continue
    if (!isCurrentDirectory(mount.rootPath)) continue
    if (reserved.has(mount.alias.toLowerCase())) continue
    reserved.add(mount.alias.toLowerCase())
    merged.push(mount)
  }
  return { ...sessionManifest, mounts: merged }
}

function isCurrentDirectory(path: string): boolean {
  try {
    return realpathSync(path) === path && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Required runtime context, re-emitted by the harness only when the mapping changes. */
export function formatWorkspaceContext(
  primaryRoot: string,
  mounts: readonly SessionMountRecord[],
  primaryAlias?: string,
): string {
  if (!mounts.length && !primaryAlias) return ''
  return [
    `Counter workspace: ${String(mounts.length + 1)} folders. Primary${primaryAlias ? ` @${primaryAlias}` : ''} = ${JSON.stringify(primaryRoot)} (Git and Timeline anchor; keep the assigned execution cwd).`,
    ...mounts.map(m => `@${m.alias} = ${JSON.stringify(m.rootPath)} (${m.access === 'read-write'
      ? `read-write; run_command(targetMount:"${m.alias}",command:"…")`
      : 'read-only; reference only, no edits or write delegation'})`),
    ...mounts.some(m => m.access === 'read-only') ? [
      'Before planning writes, check each target. Never try a read-only write via CLI, shell, Git, plugins or workers.',
      'Continue independent work. If blocked, name the folder and ask the user to enable Read-write in Edit workspace.',
    ] : [],
    'These @names denote separate roots, never children of cwd. Native file tools and shell use the assigned cwd only. For other roots go straight to workspace_read(path="@name[/file]") or Atlas (atlas_query with mount="name" for Atlas agents). For small edits and tests use run_command with targetMount and relative paths. Delegate independent work only.',
  ].join('\n')
}
