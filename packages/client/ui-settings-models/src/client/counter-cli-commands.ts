/**
 * Standalone `/` autocomplete source projecting session-scoped unified slash entries
 * (`GET /api/counter/cli-commands`) and resolving picks with source preservation
 * (`POST /api/counter/cli-commands/resolve`) without touching Harness `ui-commands`
 * (avoiding its strict host/contribution collision error).
 */
import { createElement } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { Terminal } from '@counter/ui/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'

function CliCommandIcon(props: { readonly size?: number | undefined }) {
  return createElement(Terminal, props.size === undefined ? {} : { size: props.size })
}

type SlashEntryKind = 'cli-command' | 'counter-tool' | 'counter-plugin'
type SlashEntryOwner = 'cli' | 'counter'

interface SlashCatalogEntryLike {
  readonly id: string
  readonly kind: SlashEntryKind
  readonly owner: SlashEntryOwner
  readonly scope: 'current-session'
  readonly name: string
  readonly actionId: string
  readonly label?: string
  readonly description?: string
  readonly provider?: string
  readonly extensionId?: string
}

interface SlashSelectionPayloadLike {
  readonly scope: 'current-session'
  readonly owner: SlashEntryOwner
  readonly kind: SlashEntryKind
  readonly provider?: string
  readonly extensionId?: string
  readonly actionId: string
  readonly catalogRevision?: number
}

interface EncodedSlashRef {
  readonly sessionId: string
  readonly selection: SlashSelectionPayloadLike
}

interface CacheEntry {
  readonly fetchedAt: number
  readonly catalogRevision?: number
  readonly entries: readonly SlashCatalogEntryLike[]
}

const CACHE_TTL_MS = 2_000
const INVALIDATING_EVENTS = [
  'connection/reset',
  'settings/document-updated',
  'llm/adapters-updated',
  'plugin-manager/changed',
] as const

function encodeSlashRef(ref: EncodedSlashRef): string {
  return JSON.stringify(ref)
}

function decodeSlashRef(raw: string | undefined): EncodedSlashRef | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<EncodedSlashRef>
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId === '') return undefined
    const sel = parsed.selection
    if (sel === undefined || typeof sel !== 'object' || sel.scope !== 'current-session') return undefined
    if (sel.owner !== 'cli' && sel.owner !== 'counter') return undefined
    if (typeof sel.actionId !== 'string' || sel.actionId.trim() === '') return undefined
    return { sessionId: parsed.sessionId, selection: sel }
  } catch {
    return undefined
  }
}

function normalizeLegacyCommands(rawCommands: unknown): readonly SlashCatalogEntryLike[] {
  if (!Array.isArray(rawCommands)) return []
  const out: SlashCatalogEntryLike[] = []
  for (const item of rawCommands) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as { name?: unknown; description?: unknown; provider?: unknown }
    if (typeof rec.name !== 'string' || rec.name.trim() === '') continue
    const name = rec.name.trim()
    const provider = typeof rec.provider === 'string' && rec.provider !== '' ? rec.provider : 'cli'
    out.push({
      id: `cli:${provider}:${name}`,
      kind: 'cli-command',
      owner: 'cli',
      scope: 'current-session',
      name,
      actionId: name,
      label: `/${name}`,
      provider,
      ...typeof rec.description === 'string' && rec.description.trim() !== ''
        ? { description: rec.description.trim() }
        : {},
    })
  }
  return out
}

function isCatalogEntry(item: unknown): item is SlashCatalogEntryLike {
  if (typeof item !== 'object' || item === null) return false
  const rec = item as Partial<SlashCatalogEntryLike>
  return typeof rec.id === 'string'
    && (rec.owner === 'cli' || rec.owner === 'counter')
    && (rec.kind === 'cli-command' || rec.kind === 'counter-tool' || rec.kind === 'counter-plugin')
    && rec.scope === 'current-session'
    && typeof rec.name === 'string'
    && rec.name.trim() !== ''
    && typeof rec.actionId === 'string'
    && rec.actionId.trim() !== ''
}

function formatEntryDescription(entry: SlashCatalogEntryLike): string {
  const sourceTag = entry.owner === 'cli'
    ? `CLI · ${entry.provider ?? 'cli'}`
    : entry.kind === 'counter-plugin'
      ? `Counter plugin · ${entry.extensionId ?? entry.actionId}`
      : `Counter · ${entry.extensionId ?? 'counter'}`
  return entry.description !== undefined && entry.description.trim() !== ''
    ? `${sourceTag} — ${entry.description.trim()}`
    : sourceTag
}

/**
 * Register the independent `counter-cli-command` `/` trigger source when `inputTriggers` is available.
 */
export function registerCounterCliCommandSource(ctx: ClientContext): void {
  const cache = new Map<string, CacheEntry>()

  const getActiveProvider = (sessionId: string): string => {
    try {
      const sessions = (ctx as { get(name: string): unknown }).get('sessions') as {
        scope?(id: string): unknown
        binding?(id: string): unknown
      } | undefined
      const modelDirs = (ctx as { get(name: string): unknown }).get('modelDirectories') as {
        directoryFor?(id: string): { store?: { getSnapshot?(): { current?: { provider?: string } } } } | undefined
      } | undefined
      if (sessions?.scope?.(sessionId) && sessions?.binding?.(sessionId)) {
        const snap = modelDirs?.directoryFor?.(sessionId)?.store?.getSnapshot?.()
        if (typeof snap?.current?.provider === 'string' && snap.current.provider !== '') {
          return snap.current.provider
        }
      }
    } catch {
      // Ignore optional client service lookup errors.
    }
    return ''
  }

  const loadEntries = async (sessionId: string): Promise<CacheEntry> => {
    const providerKey = getActiveProvider(sessionId)
    const cacheKey = `${sessionId}::${providerKey}`
    const hit = cache.get(cacheKey)
    if (hit !== undefined && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
      return hit
    }
    try {
      const response = await fetch(`/api/counter/cli-commands?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return { fetchedAt: Date.now(), entries: [] }
      const payload = (await response.json()) as {
        readonly ok?: boolean
        readonly catalogRevision?: number
        readonly entries?: unknown
        readonly commands?: unknown
      }
      if (payload.ok !== true) return { fetchedAt: Date.now(), entries: [] }
      const entries = Array.isArray(payload.entries)
        ? payload.entries.filter(isCatalogEntry)
        : normalizeLegacyCommands(payload.commands)
      const entry: CacheEntry = {
        fetchedAt: Date.now(),
        entries,
        ...typeof payload.catalogRevision === 'number' ? { catalogRevision: payload.catalogRevision } : {},
      }
      cache.set(cacheKey, entry)
      return entry
    } catch {
      return { fetchedAt: Date.now(), entries: [] }
    }
  }

  const source: InputTriggerSource = {
    trigger: '/',
    name: 'counter-cli-command',
    order: 20,
    async candidates(session, { query, signal }) {
      const sessionId = String(session.sessionId)
      const catalog = await loadEntries(sessionId)
      if (signal.aborted || catalog.entries.length === 0) return []
      const needle = query.trim().toLowerCase()
      return catalog.entries
        .filter((entry) => {
          if (needle === '') return true
          return entry.name.toLowerCase().includes(needle)
            || (entry.label ?? '').toLowerCase().includes(needle)
            || (entry.extensionId ?? '').toLowerCase().includes(needle)
            || (entry.description ?? '').toLowerCase().includes(needle)
        })
        .map((entry) => {
          const encoded = encodeSlashRef({
            sessionId,
            selection: {
              scope: 'current-session',
              owner: entry.owner,
              kind: entry.kind,
              actionId: entry.actionId,
              ...entry.provider === undefined ? {} : { provider: entry.provider },
              ...entry.extensionId === undefined ? {} : { extensionId: entry.extensionId },
              ...catalog.catalogRevision === undefined ? {} : { catalogRevision: catalog.catalogRevision },
            },
          })
          return {
            name: entry.name,
            label: entry.label ?? `/${entry.name}`,
            description: formatEntryDescription(entry),
            icon: CliCommandIcon,
            section: entry.owner === 'cli'
              ? `CLI · ${entry.provider ?? 'cli'}`
              : `Counter · ${entry.extensionId ?? 'counter'}`,
            value: encoded,
          }
        })
    },
    onPick({ candidate, session }) {
      const label = candidate.label ?? `/${candidate.name}`
      const ref = candidate.value ?? encodeSlashRef({
        sessionId: String(session.sessionId),
        selection: {
          scope: 'current-session',
          owner: 'cli',
          kind: 'cli-command',
          actionId: candidate.name,
        },
      })
      return {
        insert: {
          source: 'counter-cli-command',
          ref,
          label,
          clipboardText: `/${candidate.name}`,
        },
      }
    },
    codec: {
      clipboardText(ref) {
        const decoded = decodeSlashRef(ref)
        return decoded === undefined ? ref : `/${decoded.selection.actionId}`
      },
      async serialize(ref, signal) {
        const decoded = decodeSlashRef(ref)
        if (decoded === undefined) {
          throw new Error('Selected slash entry reference is malformed or missing owner metadata.')
        }
        const response = await fetch('/api/counter/cli-commands/resolve', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(decoded),
          signal,
        })
        const payload = (await response.json().catch(() => null)) as {
          readonly ok?: boolean
          readonly serializedText?: string
          readonly error?: string
        } | null
        if (!response.ok || payload?.ok !== true || typeof payload.serializedText !== 'string') {
          throw new Error(payload?.error ?? `Failed to resolve slash selection (HTTP ${String(response.status)}).`)
        }
        return payload.serializedText
      },
    },
  }

  const maybeInject = (ctx as {
    inject?(deps: readonly string[], cb: (scoped: ClientContext) => void): void
  }).inject
  if (typeof maybeInject === 'function') {
    maybeInject.call(ctx, ['inputTriggers'], (scoped) => {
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
        return () => {
          for (const unsub of unsubs) unsub()
          unregister()
          cache.clear()
        }
      }, 'counter: cli slash command source')
    })
  }
}
