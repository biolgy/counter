/**
 * Reusable project-scoped directory mount presets (§04 M4).
 * Stored as atomic `0o600` JSON files under `<COUNTER_RUNTIME_HOME>/mount-presets/`
 * with zero SQLite migrations. Never persists `read-write` auto-grants: applying a
 * preset always restores mounts as `read-only`, requiring explicit per-session promotion.
 * @module @deepseek-ai/dsh-web-app/counter-mount-presets
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  attachSessionMount,
  type SessionMountRecord,
  type SessionMountsManifest,
} from './counter-session-mounts.ts'

/** One directory alias/path pair stored inside a reusable mount preset (never includes write grants). */
export interface MountPresetEntry {
  readonly alias: string
  readonly rootPath: string
}

/** Persisted reusable mount preset scoped to one primary project. */
export interface MountPresetRecord {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly entries: readonly MountPresetEntry[]
  readonly createdAt: number
  readonly updatedAt: number
}

/** Outcome of applying a mount preset to one live session manifest. */
export interface ApplyMountPresetResult {
  readonly manifest: SessionMountsManifest
  readonly applied: readonly SessionMountRecord[]
  readonly skipped: readonly {
    readonly alias: string
    readonly rootPath: string
    readonly reason: string
  }[]
}

function presetFilePath(storeDir: string, projectId: string): string {
  const safeId = projectId.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(0, 120) || 'default'
  return join(storeDir, `${safeId}.json`)
}

function readPresetsFile(storeDir: string, projectId: string): MountPresetRecord[] {
  const filePath = presetFilePath(storeDir, projectId)
  if (!existsSync(filePath)) return []
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!Array.isArray(raw)) return []
    const out: MountPresetRecord[] = []
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Partial<MountPresetRecord>
      if (typeof rec.id !== 'string' || typeof rec.name !== 'string' || !Array.isArray(rec.entries)) continue
      const entries: MountPresetEntry[] = rec.entries
        .filter((e): e is MountPresetEntry => (
          typeof e === 'object'
          && e !== null
          && typeof (e as MountPresetEntry).alias === 'string'
          && (e as MountPresetEntry).alias.trim() !== ''
          && typeof (e as MountPresetEntry).rootPath === 'string'
          && (e as MountPresetEntry).rootPath.trim() !== ''
        ))
        .map(e => ({ alias: e.alias.trim(), rootPath: e.rootPath.trim() }))
      if (entries.length === 0) continue
      out.push({
        id: rec.id,
        projectId: typeof rec.projectId === 'string' ? rec.projectId : projectId,
        name: rec.name,
        entries,
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
      })
    }
    return out
  } catch {
    return []
  }
}

function writePresetsFile(storeDir: string, projectId: string, presets: readonly MountPresetRecord[]): void {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 })
  const target = presetFilePath(storeDir, projectId)
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(presets, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, target)
}

/** List all reusable directory mount presets saved for `projectId`. */
export function listMountPresets(storeDir: string, projectId: string): readonly MountPresetRecord[] {
  return readPresetsFile(storeDir, projectId)
}

/** Create or update one reusable directory mount preset for `projectId` (strictly read-only entries). */
export function saveMountPreset(
  storeDir: string,
  projectId: string,
  input: { readonly id?: string; readonly name: string; readonly entries: readonly MountPresetEntry[] },
): MountPresetRecord {
  const name = input.name.trim()
  if (name === '') throw new Error('Mount preset name must not be empty.')
  const entries = input.entries
    .map(e => ({ alias: e.alias.trim(), rootPath: e.rootPath.trim() }))
    .filter(e => e.alias !== '' && e.rootPath !== '')
  if (entries.length === 0) {
    throw new Error('Mount preset requires at least one valid { alias, rootPath } entry.')
  }
  const existingList = readPresetsFile(storeDir, projectId)
  const requestedId = input.id?.trim()
  const now = Date.now()
  const prev = requestedId !== undefined && requestedId !== ''
    ? existingList.find(p => p.id === requestedId)
    : undefined
  const record: MountPresetRecord = {
    id: prev?.id ?? (requestedId !== undefined && requestedId !== '' ? requestedId : `mp-${randomUUID().slice(0, 8)}`),
    projectId,
    name,
    entries,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  }
  const nextList = prev !== undefined
    ? existingList.map(p => p.id === prev.id ? record : p)
    : [...existingList, record]
  writePresetsFile(storeDir, projectId, nextList)
  return record
}

/** Delete one mount preset by ID. Returns true when an entry was removed. */
export function deleteMountPreset(storeDir: string, projectId: string, presetId: string): boolean {
  const targetId = presetId.trim()
  if (targetId === '') return false
  const existing = readPresetsFile(storeDir, projectId)
  const next = existing.filter(p => p.id !== targetId)
  if (next.length === existing.length) return false
  writePresetsFile(storeDir, projectId, next)
  return true
}

/**
 * Apply a saved mount preset to a live session manifest.
 * Every restored mount starts strictly as `read-only` (explicit per-session re-authorization required).
 * Missing, ancestor, duplicate, or invalid directories are recorded in `skipped` without aborting others.
 */
export function applyMountPresetToSession(
  manifest: SessionMountsManifest,
  input: { readonly primaryRoot: string; readonly preset: MountPresetRecord },
): ApplyMountPresetResult {
  let current = manifest
  const applied: SessionMountRecord[] = []
  const skipped: { readonly alias: string; readonly rootPath: string; readonly reason: string }[] = []

  for (const entry of input.preset.entries) {
    try {
      const next = attachSessionMount(current, {
        primaryRoot: input.primaryRoot,
        dirPath: entry.rootPath,
        alias: entry.alias,
      })
      current = next.manifest
      applied.push(next.mount)
    } catch (error) {
      skipped.push({
        alias: entry.alias,
        rootPath: entry.rootPath,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { manifest: current, applied, skipped }
}
