/**
 * Standalone `@` autocomplete source projecting session-attached reference directories
 * (`GET /api/counter/session-mounts` and `/files`) without modifying single-directory
 * `@file` / `@session` references or pulling Node/backend imports into the browser.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'

interface MountItem {
  readonly mountId: string
  readonly alias: string
  readonly access: 'read-only' | 'read-write'
  readonly repoId?: string
}

interface MountFileItem {
  readonly mountId: string
  readonly path: string
  readonly relativePath: string
  readonly alias: string
  readonly isDirectory: boolean
}

interface CacheEntry {
  readonly fetchedAt: number
  readonly mounts: readonly MountItem[]
}

interface EncodedMountRef {
  readonly sessionId: string
  readonly alias: string
  readonly mountId?: string
  readonly ref: string
}

const CACHE_TTL_MS = 15_000
const INVALIDATING_EVENTS = [
  'connection/reset',
  'settings/document-updated',
  'plugin-manager/changed',
] as const

function encodeRef(payload: EncodedMountRef): string {
  return JSON.stringify(payload)
}

function decodeRef(raw: string | undefined): EncodedMountRef | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<EncodedMountRef>
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId === '') return undefined
    if (typeof parsed.alias !== 'string' || parsed.alias === '') return undefined
    if (typeof parsed.ref !== 'string' || !parsed.ref.startsWith('@')) return undefined
    return { sessionId: parsed.sessionId, alias: parsed.alias, ...typeof parsed.mountId === 'string' ? { mountId: parsed.mountId } : {}, ref: parsed.ref }
  } catch {
    return undefined
  }
}

/**
 * Register the independent `counter-session-mount` `@` trigger source when `inputTriggers` is available.
 */
export function registerCounterMountReferenceSource(
  ctx: ClientContext,
  t: (key: 'wsDialogFoldersLabel' | 'mountsReadOnly' | 'mountsReadWrite') => string,
): void {
  const cache = new Map<string, CacheEntry>()

  const loadMounts = async (sessionId: string, force = false): Promise<readonly MountItem[]> => {
    const hit = cache.get(sessionId)
    if (!force && hit !== undefined && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
      return hit.mounts
    }
    try {
      const response = await fetch(`/api/counter/session-mounts?view=references&sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return []
      const payload = (await response.json()) as { readonly ok?: boolean; readonly mounts?: unknown }
      if (payload.ok !== true || !Array.isArray(payload.mounts)) return []
      const mounts = payload.mounts.filter((item): item is MountItem => (
        typeof item === 'object'
        && item !== null
        && typeof (item as Partial<MountItem>).alias === 'string'
        && (item as Partial<MountItem>).alias !== ''
      ))
      cache.set(sessionId, { fetchedAt: Date.now(), mounts })
      return mounts
    } catch {
      return []
    }
  }

  const loadMountFiles = async (
    sessionId: string,
    alias: string,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly MountFileItem[]> => {
    try {
      const url = `/api/counter/session-mounts/files?sessionId=${encodeURIComponent(sessionId)}`
        + `&mount=${encodeURIComponent(alias)}&query=${encodeURIComponent(query)}&limit=25`
      const response = await fetch(url, { headers: { accept: 'application/json' }, signal })
      if (!response.ok) return []
      const payload = (await response.json()) as { readonly ok?: boolean; readonly files?: unknown }
      if (payload.ok !== true || !Array.isArray(payload.files)) return []
      return payload.files.filter((item): item is MountFileItem => (
        typeof item === 'object'
        && item !== null
        && typeof (item as Partial<MountFileItem>).path === 'string'
        && typeof (item as Partial<MountFileItem>).relativePath === 'string'
      ))
    } catch {
      return []
    }
  }

  const source: InputTriggerSource = {
    trigger: '@',
    name: 'counter-session-mount',
    showGroupTitle: false,
    order: -10,
    async candidates(session, { query, signal }) {
      const sessionId = String(session.sessionId)
      const mounts = await loadMounts(sessionId)
      if (signal.aborted || mounts.length === 0) return []
      const trimmed = query.trim().replace(/^@+/u, '')
      const slashIdx = trimmed.indexOf('/')
      const aliasPart = (slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx)).toLowerCase()
      const fileQuery = slashIdx === -1 ? '' : trimmed.slice(slashIdx + 1)

      const exactMount = mounts.find(m => m.alias.toLowerCase() === aliasPart)
      if (exactMount !== undefined && slashIdx !== -1) {
        const files = await loadMountFiles(sessionId, exactMount.alias, fileQuery, signal)
        if ((signal as { readonly aborted: boolean }).aborted) return []
        const modeLabel = t(exactMount.access === 'read-write' ? 'mountsReadWrite' : 'mountsReadOnly')
        return files.filter(f => f.alias === exactMount.alias && f.mountId === exactMount.mountId).map(f => ({
          name: f.path,
          description: modeLabel,
          icon: f.isDirectory ? 'folder' as const : 'file' as const,
          drill: f.isDirectory,
          section: t('wsDialogFoldersLabel'),
          value: encodeRef({ sessionId, mountId: exactMount.mountId, alias: exactMount.alias, ref: f.path }),
        }))
      }

      return mounts
        .filter(m => aliasPart === '' || m.alias.toLowerCase().includes(aliasPart))
        .map(m => ({
          name: `@${m.alias}`,
          description: t(m.access === 'read-write' ? 'mountsReadWrite' : 'mountsReadOnly'),
          icon: 'folder' as const,
          drill: true,
          section: t('wsDialogFoldersLabel'),
          value: encodeRef({ sessionId, mountId: m.mountId, alias: m.alias, ref: `@${m.alias}` }),
        }))
    },
    onPick({ candidate, session, action }) {
      const encoded = candidate.value
      const decoded = decodeRef(encoded)
      if (!encoded || !decoded || decoded.sessionId !== String(session.sessionId)) return undefined
      const ref = decoded.ref
      if (action === 'drill' && candidate.drill) return { text: `${ref}/`, continue: true }
      return {
        insert: {
          source: 'counter-session-mount',
          ref: encoded,
          label: ref.slice(1),
          clipboardText: ref,
        },
      }
    },
    codec: {
      clipboardText(ref) {
        return decodeRef(ref)?.ref ?? ref
      },
      async serialize(ref, signal) {
        const decoded = decodeRef(ref)
        if (decoded === undefined) {
          throw new Error('Attached mount reference is malformed.')
        }
        const mounts = await loadMounts(decoded.sessionId, true)
        if (signal.aborted) throw new Error('Aborted while validating attached mount reference.')
        const stillMounted = mounts.some(m => m.alias === decoded.alias
          && (decoded.mountId === undefined || decoded.mountId === m.mountId)
          && (decoded.ref === `@${m.alias}` || decoded.ref.startsWith(`@${m.alias}/`)))
        if (!stillMounted) {
          throw new Error(`Attached directory "@${decoded.alias}" is no longer mounted in this session.`)
        }
        return decoded.ref
      },
    },
  }

  const injectable = ctx as {
    inject?(deps: readonly string[], cb: (scoped: ClientContext) => void): void
  }
  if (typeof injectable.inject === 'function') {
    injectable.inject(['inputTriggers'], (scoped) => {
      const triggers = (scoped as { get(name: string): unknown }).get('inputTriggers') as {
        registerSource(src: InputTriggerSource): () => void
      } | undefined
      if (triggers === undefined) return
      scoped.effect(() => {
        const unregister = triggers.registerSource(source)
        const remote = (ctx as {
          remote?: { $on?(event: string, listener: () => void): (() => void) | undefined }
        }).remote
        const unsubs: (() => void)[] = []
        if (typeof remote?.$on === 'function') {
          for (const eventName of INVALIDATING_EVENTS) {
            const unsub = remote.$on(eventName, () => { cache.clear() })
            if (typeof unsub === 'function') unsubs.push(unsub)
          }
        }
        const onFoldersChanged = (): void => { cache.clear() }
        if (typeof window !== 'undefined') {
          window.addEventListener('counter:workspace-folders-changed', onFoldersChanged)
        }
        return () => {
          if (typeof window !== 'undefined') {
            window.removeEventListener('counter:workspace-folders-changed', onFoldersChanged)
          }
          for (const unsub of unsubs) unsub()
          unregister()
          cache.clear()
        }
      }, 'counter: session mount @ reference source')
    })
  }
}
