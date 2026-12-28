/**
 * Pure `@counter/ui` (`shadcn/ui`) collapsible parallel-group card for Counter `flow_parallel`
 * tool calls. Registered into the keyed `tool.call.toolview` slot (`key: 'flow_parallel'`).
 * - Collapsed single row matching Counter's restrained aesthetic: semantic status dot,
 *   `并行任务 · <title>`, tabular `已完成 X / Y` badge, optional failure count, and hairline `Progress`.
 * - Smooth native Radix `Accordion` expansion (`animate-accordion-down/up` + opacity fade):
 *   lists each branch's role, title, status, duration, per-branch `ContextRing`, concise summary/error,
 *   and inline single-branch Retry (when failed) or group Cancel (when running).
 * - Live updates via `/api/counter/flow/parallel` + SSE `/api/counter/flow/events`, with lossless
 *   fallback to durable `block.meta` & `block.call.argsRaw` after restart.
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterParallelGroupCard
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  Card,
  cn,
  ContextRing,
  Progress,
} from '@counter/ui/client'
import { en } from './locales.ts'

/** Wire tool name owned by this keyed `tool.call.toolview` card. */
export const COUNTER_FLOW_PARALLEL_TOOL_NAME = 'flow_parallel'

type BranchStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked'
type GroupStatus = 'running' | 'succeeded' | 'partial_failed' | 'cancelled'

interface ParallelBranchDto {
  readonly id: string
  readonly roleId: string
  readonly roleName?: string
  readonly title: string
  readonly status: BranchStatus
  readonly attempt?: number
  readonly startedAt?: number
  readonly durationMs?: number
  readonly provider?: string
  readonly model?: string
  readonly contextPercent?: number
  readonly contextEstimated?: boolean
  readonly summary?: string
  readonly error?: string
  readonly dependsOn?: readonly string[]
}

interface ParallelGroupDto {
  readonly groupId?: string
  readonly callId?: string
  readonly title?: string
  readonly status?: GroupStatus
  readonly isolationStrategy?: string
  readonly isolationReasons?: readonly string[]
  readonly integrationMessage?: string
  readonly integration?: { readonly ok?: boolean; readonly message?: string }
  readonly counts?: {
    readonly total: number
    readonly succeeded: number
    readonly failed: number
    readonly running: number
    readonly queued: number
    readonly blocked: number
    readonly cancelled: number
  }
  readonly branches?: readonly ParallelBranchDto[]
}

interface ParallelArgsDto {
  readonly title?: string
  readonly branches?: readonly {
    readonly id?: string
    readonly roleId?: string
    readonly title?: string
    readonly dependsOn?: readonly string[]
  }[]
}

/** Minimal slice of `ToolCallViewProps` consumed by {@link CounterParallelGroupCard}. */
export interface CounterParallelGroupCardProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly callId: string
  readonly block: {
    readonly argsRaw?: string
    readonly call?: { readonly argsRaw?: string }
    readonly meta?: unknown
    readonly isError?: boolean
  }
  readonly t?: (key: keyof typeof en) => string
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function parseParallelArgs(raw: string | undefined): ParallelArgsDto {
  if (raw === undefined || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    return parsed as ParallelArgsDto
  } catch {
    return {}
  }
}

function parseParallelMeta(meta: unknown): ParallelGroupDto | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const record = meta as { readonly kind?: string } & ParallelGroupDto
  if (record.kind !== 'counter-parallel-group') return undefined
  return record
}

function localizeRoleName(roleId: string | undefined, roleName: string | undefined, t: (key: keyof typeof en) => string): string {
  if (roleId === 'developer') return t('flowRoleDeveloper')
  if (roleId === 'ui-designer') return t('flowRoleUiDesigner')
  if (roleId === 'plugin') return t('flowRolePlugin')
  if (roleId === 'git') return t('flowRoleGit')
  if (roleId === 'research') return t('flowRoleResearch')
  if (roleId === 'assistant') return t('flowRoleAssistant')
  if (roleId === 'atlas') return t('flowRoleAtlas')
  if (roleId === 'main') return t('flowRoleMain')
  return roleName ?? roleId ?? ''
}

function formatDurationMs(ms: number | undefined): string | null {
  if (ms === undefined || ms <= 0) return null
  if (ms < 1000) return `${String(Math.round(ms))}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${String(mins)}m ${String(rem).padStart(2, '0')}s`
}

function formatSummaryLine(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const flat = raw.replace(/\s+/gu, ' ').replace(/[#*`]/gu, '').trim()
  if (flat === '') return null
  return flat.length <= 120 ? flat : `${flat.slice(0, 119).trimEnd()}…`
}

function branchStatusBadge(
  status: BranchStatus,
  t: (key: keyof typeof en) => string,
): { readonly label: string; readonly variant: 'success' | 'destructive' | 'secondary' | 'outline' } {
  if (status === 'succeeded') return { label: t('flowDelegateStatusSucceeded'), variant: 'success' }
  if (status === 'failed') return { label: t('flowDelegateStatusFailed'), variant: 'destructive' }
  if (status === 'running') return { label: t('flowDelegateStatusRunning'), variant: 'secondary' }
  if (status === 'cancelled') return { label: t('flowDelegateStatusCancelled'), variant: 'outline' }
  if (status === 'blocked') return { label: t('parallelBranchBlocked'), variant: 'outline' }
  return { label: t('parallelBranchQueued'), variant: 'outline' }
}

function isolationBadgeLabel(strategy: string | undefined, t: (key: keyof typeof en) => string): string | null {
  if (strategy === 'worktree_parallel') return t('parallelIsolationWorktree')
  if (strategy === 'serial_downgrade') return t('parallelIsolationSerial')
  if (strategy === 'read_only_parallel') return t('parallelIsolationReadOnly')
  return null
}

/**
 * Pure `shadcn/ui` collapsible card displaying a Counter parallel DAG task group.
 * @param props - Keyed `tool.call.toolview` props plus locale translator.
 * @returns Rendered parallel task group card.
 */
export function CounterParallelGroupCard({
  phase,
  callId,
  block,
  t = defaultTranslate,
}: CounterParallelGroupCardProps): ReactNode {
  const [liveGroup, setLiveGroup] = useState<ParallelGroupDto | null>(null)
  const [retryingBranchId, setRetryingBranchId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const argsRaw = phase === 'result' ? (block.call?.argsRaw ?? block.argsRaw) : block.argsRaw
  const args = useMemo(() => parseParallelArgs(argsRaw), [argsRaw])
  const meta = useMemo(() => (phase === 'result' ? parseParallelMeta(block.meta) : undefined), [block.meta, phase])

  const groupId = liveGroup?.groupId ?? meta?.groupId
  const isPhaseRunning = phase === 'preparing' || phase === 'start'
  const shouldSubscribeLive = isPhaseRunning || liveGroup?.status === 'running' || meta?.status === 'partial_failed'

  const pullLive = useCallback(async (): Promise<void> => {
    try {
      const qs = groupId !== undefined && groupId !== ''
        ? `groupId=${encodeURIComponent(groupId)}`
        : `callId=${encodeURIComponent(callId)}`
      const res = await fetch(`/api/counter/flow/parallel?${qs}`, { method: 'GET', credentials: 'same-origin' })
      const json = (await res.json()) as { readonly ok?: boolean; readonly groups?: readonly ParallelGroupDto[] }
      const firstGroup = Array.isArray(json.groups) ? (json.groups as readonly ParallelGroupDto[])[0] : undefined
      if (json.ok === true && firstGroup !== undefined) {
        setLiveGroup(firstGroup)
      }
    } catch {
      // Non-fatal: durable `meta` and `args` still render cleanly.
    }
  }, [callId, groupId])

  useEffect(() => {
    if (!shouldSubscribeLive) return
    let disposed = false
    const safePull = (): void => {
      if (!disposed) void pullLive()
    }
    safePull()
    let source: EventSource | undefined
    if (typeof EventSource !== 'undefined') {
      source = new EventSource('/api/counter/flow/events')
      source.addEventListener('flow-updated', safePull)
    }
    return () => {
      disposed = true
      source?.close()
    }
  }, [pullLive, shouldSubscribeLive])

  const effective = liveGroup ?? meta
  const branches: readonly ParallelBranchDto[] = useMemo(() => {
    if (effective?.branches !== undefined && effective.branches.length > 0) {
      return effective.branches
    }
    return (args.branches ?? []).map((b, idx) => {
      let branchStatus: ParallelBranchDto['status']
      if (isPhaseRunning) branchStatus = 'queued'
      else if (block.isError === true) branchStatus = 'failed'
      else branchStatus = 'succeeded'
      return {
        id: b.id ?? `B${String(idx + 1)}`,
        roleId: b.roleId ?? 'developer',
        title: b.title ?? '',
        status: branchStatus,
        ...b.dependsOn === undefined ? {} : { dependsOn: b.dependsOn },
      }
    })
  }, [args.branches, block.isError, effective?.branches, isPhaseRunning])

  const total = effective?.counts?.total ?? branches.length
  const succeeded = effective?.counts?.succeeded ?? branches.filter(b => b.status === 'succeeded').length
  const failed = effective?.counts?.failed ?? branches.filter(b => b.status === 'failed').length
  const running = effective?.counts?.running ?? branches.filter(b => b.status === 'running').length

  let status: GroupStatus
  if (effective?.status !== undefined) status = effective.status
  else if (isPhaseRunning) status = 'running'
  else if (block.isError === true || failed > 0) status = 'partial_failed'
  else status = 'succeeded'
  let groupDotClass = 'bg-muted-foreground/50'
  if (status === 'running') groupDotClass = 'bg-primary animate-pulse'
  else if (status === 'succeeded') groupDotClass = 'bg-success'
  else if (status === 'partial_failed') groupDotClass = 'bg-destructive'

  const progressPct = total > 0 ? Math.round((succeeded / total) * 100) : 0
  const title = effective?.title ?? args.title ?? ''
  const isolationLabel = isolationBadgeLabel(effective?.isolationStrategy, t)
  const integrationMessage = effective?.integrationMessage ?? effective?.integration?.message
  const integrationFailed = effective?.integration?.ok === false
  const hasRunningBranchWithStart = branches.some(b => b.status === 'running' && b.startedAt !== undefined)

  // Tick once per second while branches run so elapsed time stays live across SSE gaps and window reloads.
  useEffect(() => {
    if (!hasRunningBranchWithStart) return
    setNowMs(Date.now())
    const timer = setInterval(() => { setNowMs(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [hasRunningBranchWithStart])

  const handleRetryBranch = useCallback(async (branchId: string): Promise<void> => {
    if (groupId === undefined || groupId === '') return
    setRetryingBranchId(branchId)
    try {
      const res = await fetch('/api/counter/flow/parallel/retry', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupId, branchId }),
      })
      const json = (await res.json()) as { readonly ok?: boolean; readonly group?: ParallelGroupDto }
      if (json.ok === true && json.group !== undefined) {
        setLiveGroup(json.group)
      }
    } finally {
      setRetryingBranchId(null)
    }
  }, [groupId])

  const handleCancelGroup = useCallback(async (): Promise<void> => {
    setCancelling(true)
    try {
      const res = await fetch('/api/counter/flow/parallel/cancel', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(groupId !== undefined && groupId !== '' ? { groupId } : { callId }),
      })
      const json = (await res.json()) as { readonly ok?: boolean; readonly group?: ParallelGroupDto }
      if (json.ok === true && json.group !== undefined) {
        setLiveGroup(json.group)
      }
    } finally {
      setCancelling(false)
    }
  }, [callId, groupId])

  const progressText = t('parallelProgress')
    .replace('{done}', String(succeeded))
    .replace('{total}', String(total))

  return (
    <div className="counter-ui-transparent my-1.5 w-full max-w-[680px]">
      <Accordion type="single" collapsible className="w-full">
        <AccordionItem value={callId} className="group/item border-b-0">
          <Card className="gap-0 overflow-hidden border-border/80 py-0 shadow-xs transition-[border-color,box-shadow] duration-200 group-data-[state=open]/item:border-foreground/20 group-data-[state=open]/item:shadow-sm">
            <AccordionTrigger className="w-full rounded-none px-3.5 py-2.5 font-normal transition-colors duration-150 hover:bg-muted/40 hover:no-underline data-[state=open]:bg-muted/35">
              <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2 text-left">
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      groupDotClass,
                    )}
                    aria-hidden="true"
                  />
                  <span className="shrink-0 text-[12.5px] font-medium text-foreground">
                    {t('parallelTitlePrefix')}
                  </span>
                  {title !== '' ? (
                    <>
                      <span className="shrink-0 text-muted-foreground/45" aria-hidden="true">·</span>
                      <span className="truncate text-[12.5px] text-foreground/85">{title}</span>
                    </>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge variant="secondary" className="h-5 px-2 text-[10.5px] font-normal tabular-nums">
                    {progressText}
                  </Badge>
                  {failed > 0 ? (
                    <Badge variant="destructive" className="h-5 px-2 text-[10.5px] font-normal tabular-nums">
                      {t('parallelFailedCount').replace('{count}', String(failed))}
                    </Badge>
                  ) : null}
                </div>
              </div>
            </AccordionTrigger>

            <Progress
              value={progressPct}
              className="h-[2px] rounded-none bg-muted/60"
              aria-label={progressText}
            />

            <AccordionContent className="p-0">
              <div className="flex flex-col border-t border-border/50 bg-muted/20 transition-opacity duration-200 group-data-[state=closed]/item:opacity-0 group-data-[state=open]/item:opacity-100">
                <div className="divide-y divide-border/50 px-3.5">
                  {branches.map((branch) => {
                    const badge = branchStatusBadge(branch.status, t)
                    const roleLabel = localizeRoleName(branch.roleId, branch.roleName, t)
                    const dur = formatDurationMs(
                      branch.status === 'running' && branch.startedAt !== undefined
                        ? Math.max(0, nowMs - branch.startedAt)
                        : branch.durationMs,
                    )
                    const note = formatSummaryLine(branch.error ?? branch.summary)
                    const canRetry = groupId !== undefined
                      && (branch.status === 'failed' || branch.status === 'cancelled')
                    const isRetrying = retryingBranchId === branch.id
                    let branchDotClass = 'bg-muted-foreground/45'
                    if (branch.status === 'running') branchDotClass = 'bg-primary animate-pulse'
                    else if (branch.status === 'succeeded') branchDotClass = 'bg-success'
                    else if (branch.status === 'failed') branchDotClass = 'bg-destructive'

                    return (
                      <div key={branch.id} className="flex flex-col gap-1 py-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={cn(
                                'size-1.5 shrink-0 rounded-full',
                                branchDotClass,
                              )}
                              aria-hidden="true"
                            />
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {branch.id}
                            </span>
                            <span className="shrink-0 text-[12px] font-medium text-foreground">
                              {roleLabel}
                            </span>
                            <span className="truncate text-[12px] text-foreground/85" title={branch.title}>
                              {branch.title}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {dur !== null ? (
                              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                {dur}
                              </span>
                            ) : null}
                            <Badge variant={badge.variant} className="h-5 px-1.5 text-[10.5px] font-normal">
                              {badge.label}
                            </Badge>
                            <ContextRing
                              size={16}
                              {...branch.contextPercent === undefined ? {} : { percent: branch.contextPercent }}
                              {...branch.contextEstimated === undefined ? {} : { estimated: branch.contextEstimated }}
                            />
                            {canRetry && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isRetrying}
                                onClick={() => { void handleRetryBranch(branch.id) }}
                                className="h-5 gap-1 px-1.5 text-[10.5px]"
                              >
                                <svg
                                  viewBox="0 0 16 16"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth={1.6}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  aria-hidden="true"
                                  className="size-2.5 shrink-0"
                                >
                                  <path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.5 5.5" />
                                  <path d="M2.5 2.5v3h3" />
                                </svg>
                                {isRetrying ? t('parallelRetrying') : t('parallelRetryBranch')}
                              </Button>
                            )}
                          </div>
                        </div>

                        {branch.dependsOn !== undefined && branch.dependsOn.length > 0 ? (
                          <div className="pl-3.5 text-[10.5px] text-muted-foreground/85">
                            {t('parallelDependsOn').replace('{deps}', branch.dependsOn.join(', '))}
                          </div>
                        ) : null}

                        {note !== null && (
                          <p
                            className={cn(
                              'm-0 line-clamp-2 pl-3.5 text-[11.5px] leading-snug',
                              branch.status === 'failed' ? 'text-destructive/90' : 'text-muted-foreground',
                            )}
                          >
                            {note}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>

                {(isolationLabel !== null || integrationMessage !== undefined || status === 'running' || running > 0) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-3.5 py-2 text-[11px] text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {isolationLabel !== null ? (
                        <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                          {isolationLabel}
                        </span>
                      ) : null}
                      {integrationMessage !== undefined && (
                        <span className={cn('truncate', integrationFailed ? 'text-destructive' : 'text-muted-foreground')}>
                          {integrationMessage}
                        </span>
                      )}
                    </div>

                    {(status === 'running' || running > 0) && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={cancelling}
                        onClick={() => { void handleCancelGroup() }}
                        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      >
                        {cancelling ? t('flowDelegateCancelling') : t('parallelCancelGroup')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </AccordionContent>
          </Card>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
