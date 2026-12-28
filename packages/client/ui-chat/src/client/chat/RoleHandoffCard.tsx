/**
 * Flow transitions from in-place session events and scheduled handoffs.
 * Fetches durable `role_handoffs` records from `/api/counter/session/handoffs` and
 * subscribes to `/api/counter/flow/events` SSE for instant live updates.
 * Strictly reuses `@counter/ui/client` primitives and P8 warm-neutral + `--counter-signal` tokens.
 * @module @deepseek-ai/dsh-client-ui-chat/RoleHandoffCard
 */

import { memo, useEffect, useState, type ReactNode } from 'react'
import {
  Spinner,
} from '@counter/ui/client'

export type RoleHandoffLivePhase = 'scheduled' | 'compacting' | 'switching' | 'completed'

/** Live transition snapshot emitted by the Host during automatic `switch_role` execution. */
export interface RoleHandoffLiveStateDto {
  readonly phase: RoleHandoffLivePhase
  readonly fromRoleName: string
  readonly toRoleName: string
  readonly toModel: string | null
  readonly beforeTokens: number | null
  readonly afterTokens: number | null
  readonly compacted: boolean
  readonly updatedAt: number
}

/** One durable stage-handoff entry returned by `GET /api/counter/session/handoffs`. */
export interface RoleHandoffDto {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  readonly fromRoleId: string
  readonly toRoleId: string
  readonly fromRoleName: string
  readonly toRoleName: string
  readonly fromModel: string | null
  readonly toModel: string | null
  readonly fromEffort: string | null
  readonly toEffort: string | null
  readonly compacted: boolean
  readonly summarySeq: number | null
  readonly beforeTokens: number | null
  readonly afterTokens: number | null
  readonly summaryPreview: string
  readonly createdAt: string
}

const handoffCache = new Map<string, readonly RoleHandoffDto[]>()
const stateCache = new Map<string, RoleHandoffLiveStateDto | null>()
const listeners = new Map<string, Set<() => void>>()
let sseStarted = false
let sseSource: EventSource | null = null

function ensureHandoffSse(): void {
  if (sseStarted || typeof window === 'undefined' || typeof EventSource === 'undefined') return
  sseStarted = true
  try {
    sseSource = new EventSource('/api/counter/flow/events')
    sseSource.addEventListener('flow-updated', (event: MessageEvent) => {
      try {
        const payload = JSON.parse(String(event.data)) as { readonly reason?: string }
        if (
          typeof payload.reason === 'string'
          && !payload.reason.startsWith('role_handoff:')
          && !payload.reason.startsWith('role_handoff_state:')
        ) return
      } catch {
        // Refresh active sessions on malformed payload.
      }
      for (const sid of listeners.keys()) {
        void fetchHandoffs(sid, true)
      }
    })
  } catch {
    sseStarted = false
  }
}

async function fetchHandoffs(sessionId: string, force = false): Promise<readonly RoleHandoffDto[]> {
  if (!force && handoffCache.has(sessionId)) {
    return handoffCache.get(sessionId) ?? []
  }
  try {
    const res = await fetch(`/api/counter/session/handoffs?sessionId=${encodeURIComponent(sessionId)}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!res.ok) return handoffCache.get(sessionId) ?? []
    const body = (await res.json()) as {
      readonly ok?: boolean
      readonly handoffs?: readonly RoleHandoffDto[]
      readonly activeState?: RoleHandoffLiveStateDto | null
    }
    const list: readonly RoleHandoffDto[] = body.ok === true && Array.isArray(body.handoffs) ? body.handoffs : []
    handoffCache.set(sessionId, list)
    if (body.ok === true) {
      stateCache.set(sessionId, body.activeState ?? null)
    }
    const set = listeners.get(sessionId)
    if (set !== undefined) {
      for (const notify of set) notify()
    }
    return list
  } catch {
    return handoffCache.get(sessionId) ?? []
  }
}

/**
 * Subscribe to the durable `role_handoffs` list for a conversation session.
 * @param sessionId - Target session identifier.
 * @returns Cached handoff records refreshed on `role_handoff:` SSE events.
 */
export function useSessionRoleHandoffs(sessionId: string): readonly RoleHandoffDto[] {
  const [items, setItems] = useState<readonly RoleHandoffDto[]>(() => handoffCache.get(sessionId) ?? [])
  useEffect(() => {
    ensureHandoffSse()
    let active = true
    const notify = (): void => {
      if (active) setItems(handoffCache.get(sessionId) ?? [])
    }
    let set = listeners.get(sessionId)
    if (set === undefined) {
      set = new Set()
      listeners.set(sessionId, set)
    }
    set.add(notify)
    void fetchHandoffs(sessionId, false).then((next) => {
      if (active) setItems(next)
    })
    return () => {
      active = false
      const current = listeners.get(sessionId)
      current?.delete(notify)
      if (current?.size === 0) listeners.delete(sessionId)
    }
  }, [sessionId])
  return items
}

/**
 * Subscribe to the live automatic `switch_role` transition state for a session.
 * @param sessionId - Target session identifier.
 * @returns Active transition state (`scheduled` / `compacting` / `switching`) or `null`.
 */
export function useSessionRoleHandoffState(sessionId: string): RoleHandoffLiveStateDto | null {
  const [live, setLive] = useState<RoleHandoffLiveStateDto | null>(() => stateCache.get(sessionId) ?? null)
  useEffect(() => {
    ensureHandoffSse()
    let active = true
    const notify = (): void => {
      if (active) setLive(stateCache.get(sessionId) ?? null)
    }
    let set = listeners.get(sessionId)
    if (set === undefined) {
      set = new Set()
      listeners.set(sessionId, set)
    }
    set.add(notify)
    void fetchHandoffs(sessionId, false).then(() => {
      if (active) setLive(stateCache.get(sessionId) ?? null)
    })
    return () => {
      active = false
      const current = listeners.get(sessionId)
      current?.delete(notify)
      if (current?.size === 0) listeners.delete(sessionId)
    }
  }, [sessionId])
  return live
}

function shortModel(model: string | null): string {
  if (model === null || model.trim() === '') return ''
  const parts = model.split('/')
  return parts.at(-1) ?? model
}

function formatCompactTokens(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1000) {
    const k = tokens / 1000
    return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`
  }
  return String(tokens)
}

function isZhLocale(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.lang.toLowerCase().startsWith('zh')
}

const SWITCH_ROLE_TEXT_RE = /^Stage switched to \*\*(.+?)\*\* \(`([^`]+)`\)\./u

export interface ParsedRoleSwitchMessage {
  readonly handoffId: string | null
  readonly toRoleName: string
  readonly toRoleId: string | null
}

/**
 * Detect an internal `switch_role` followup message so the UI never renders it
 * as a user chat bubble or exposes raw handoff prompt text.
 */
export function parseInternalRoleSwitchMessage(
  content: readonly { readonly type: string; readonly text?: string }[],
  source: unknown,
): ParsedRoleSwitchMessage | null {
  const rpcId = typeof source === 'object' && source !== null && 'rpcId' in source && typeof source.rpcId === 'string'
    ? source.rpcId
    : null
  const handoffIdFromRpc = rpcId !== null && rpcId.startsWith('switch-role-')
    ? rpcId.slice('switch-role-'.length)
    : null
  const text = content
    .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  const match = SWITCH_ROLE_TEXT_RE.exec(text)
  if (handoffIdFromRpc === null && match === null) return null
  return {
    handoffId: handoffIdFromRpc,
    toRoleName: match?.[1]?.trim() ?? '',
    toRoleId: match?.[2]?.trim() ?? null,
  }
}

/**
 * Quiet P8.5D hairline divider marking a completed stage switch inside the chat stream.
 * Never shows raw handoff prompt text or a right-aligned user bubble.
 */
export const RoleSwitchDivider = memo(function RoleSwitchDivider({
  fromRoleName,
  toRoleName,
  toModel,
  compacted,
  beforeTokens,
  afterTokens,
}: {
  readonly fromRoleName?: string | undefined
  readonly toRoleName: string
  readonly toModel?: string | null | undefined
  readonly compacted?: boolean | undefined
  readonly beforeTokens?: number | null | undefined
  readonly afterTokens?: number | null | undefined
}): ReactNode {
  const zh = isZhLocale()
  const modelLabel = shortModel(toModel ?? null)
  const beforeLabel = formatCompactTokens(beforeTokens ?? null)
  const afterLabel = formatCompactTokens(afterTokens ?? null)
  const tokenDelta = compacted && beforeLabel !== '' && afterLabel !== ''
    ? `${beforeLabel} → ${afterLabel}`
    : ''
  return (
    <div
      className="counter-ui-root my-4 flex w-full items-center gap-3 px-1 select-none"
      role="separator"
      data-role-switch-divider=""
    >
      <span className="h-px flex-1 bg-border/55" aria-hidden />
      <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <span className="size-1.5 shrink-0 rounded-full bg-signal/85" aria-hidden />
        {fromRoleName !== undefined && fromRoleName !== '' ? (
          <>
            <span className="truncate text-muted-foreground/85">{fromRoleName}</span>
            <span className="shrink-0 text-muted-foreground/60" aria-hidden>→</span>
          </>
        ) : (
          <span className="shrink-0">{zh ? '已切换至' : 'Switched to'}</span>
        )}
        <span className="truncate font-medium text-foreground/90">{toRoleName}</span>
        {modelLabel !== '' ? (
          <span className="hidden truncate font-mono text-[10.5px] text-muted-foreground/75 sm:inline">
            · {modelLabel}
          </span>
        ) : null}
        {compacted ? (
          <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/70 md:inline">
            · {zh ? '已压缩' : 'compacted'}{tokenDelta !== '' ? ` ${tokenDelta}` : ''}
          </span>
        ) : null}
      </span>
      <span className="h-px flex-1 bg-border/55" aria-hidden />
    </div>
  )
})

export interface RoleHandoffCardProps {
  readonly handoff: Pick<RoleHandoffDto, 'id' | 'fromRoleName' | 'toRoleName' | 'toModel'
    | 'fromEffort' | 'toEffort' | 'compacted' | 'beforeTokens' | 'afterTokens'>
}

/**
 * Render the live automatic stage-handoff status band (`scheduled` -> `compacting` -> `switching`).
 * Styled as a quiet P8.5D hairline divider that vanishes once the durable divider lands.
 * @param props - Owning session ID.
 * @returns Live status band or `null` when idle.
 */
export const RoleHandoffStatusBanner = memo(function RoleHandoffStatusBanner({
  sessionId,
}: { readonly sessionId: string }): ReactNode {
  const live = useSessionRoleHandoffState(sessionId)
  if (live === null || live.phase === 'completed') return null
  const zh = isZhLocale()
  const toModel = shortModel(live.toModel)
  const statusText = live.phase === 'scheduled'
    ? (zh ? '即将切换' : 'Scheduled')
    : live.phase === 'compacting'
      ? (zh ? '压缩中' : 'Compacting')
      : (zh ? '切换中' : 'Switching')

  return (
    <div
      className="counter-ui-root my-4 flex w-full items-center gap-3 px-1 transition-opacity duration-200 motion-reduce:transition-none"
      role="status"
      aria-live="polite"
      data-role-handoff-live={live.phase}
    >
      <span className="h-px flex-1 bg-border/55" aria-hidden />
      <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
        {live.phase === 'scheduled'
          ? <span className="counter-todo-active-dot size-1.5 shrink-0 rounded-full bg-signal" aria-hidden />
          : <Spinner className="size-3 shrink-0 text-signal" />}
        <span className="truncate text-muted-foreground/85">{live.fromRoleName}</span>
        <span className="shrink-0 text-muted-foreground/60" aria-hidden>→</span>
        <span className="truncate font-medium text-signal">{live.toRoleName}</span>
        {toModel !== '' ? (
          <span className="hidden truncate font-mono text-[10.5px] text-muted-foreground/75 sm:inline">
            · {toModel}
          </span>
        ) : null}
        <span className="shrink-0 font-mono text-[10.5px] text-signal/90">· {statusText}</span>
      </span>
      <span className="h-px flex-1 bg-border/55" aria-hidden />
    </div>
  )
})

/**
 * A durable Flow transition, independent of compaction.
 * Deliberately hides internal handoff prompt text from the user.
 */
export const RoleHandoffCard = memo(function RoleHandoffCard({
  handoff,
}: RoleHandoffCardProps): ReactNode {
  const zh = isZhLocale()
  const effort = handoff.fromEffort && handoff.toEffort && handoff.fromEffort !== handoff.toEffort
    ? `${handoff.fromEffort} → ${handoff.toEffort}` : handoff.toEffort
  const toModel = [shortModel(handoff.toModel), effort].filter(Boolean).join(' · ')
  const beforeLabel = formatCompactTokens(handoff.beforeTokens)
  const afterLabel = formatCompactTokens(handoff.afterTokens)
  const tokenDelta = handoff.compacted && beforeLabel !== afterLabel && beforeLabel !== '' && afterLabel !== ''
    ? `${beforeLabel} → ${afterLabel}`
    : ''

  return (
    <div
      className="counter-ui-root my-4 flex w-full items-center gap-3 px-1 select-none"
      role="separator"
      data-role-handoff-id={handoff.id}
    >
      <span className="h-px flex-1 bg-border/55" aria-hidden />
      <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <span className="size-1.5 shrink-0 rounded-full bg-signal/85" aria-hidden />
        <span className="truncate text-muted-foreground/85">{handoff.fromRoleName}</span>
        <span className="shrink-0 text-muted-foreground/60" aria-hidden>→</span>
        <span className="truncate font-medium text-foreground/90">{handoff.toRoleName}</span>
        {toModel !== '' ? (
          <span className="hidden truncate font-mono text-[10.5px] text-muted-foreground/75 sm:inline">
            · {toModel}
          </span>
        ) : null}
        {handoff.compacted ? (
          <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/70 md:inline">
            · {zh ? '已压缩' : 'compacted'}{tokenDelta !== '' ? ` ${tokenDelta}` : ''}
          </span>
        ) : null}
      </span>
      <span className="h-px flex-1 bg-border/55" aria-hidden />
    </div>
  )
})
