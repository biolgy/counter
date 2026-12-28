/**
 * Pure `@counter/ui` (`shadcn/ui`) chat card for Counter `flow_delegate` tool calls.
 * Registered into the keyed `tool.call.toolview` slot (`key: 'flow_delegate'`).
 * - Collapsed by default: displays role name, L0 task title, display provider/model, status badge,
 *   live elapsed time while running, and child session `ContextRing`.
 * - Smooth native Radix `Accordion` expansion (`animate-accordion-down/up` + opacity fade):
 *   renders clean formatted summary (never raw Markdown or mid-sentence cuts), clickable changed files,
 *   human-readable scope/attempt metadata (no internal DB IDs), and an in-flight Cancel action.
 * - Derives settled state from durable tool call args & `block.meta` so restart recovery is lossless.
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterDelegationCard
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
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
  Separator,
} from '@counter/ui/client'
import { CounterDesignCard } from './CounterDesignCard.tsx'
import { en } from './locales.ts'

/** Wire tool name owned by this keyed `tool.call.toolview` card. */
export const COUNTER_FLOW_DELEGATE_TOOL_NAME = 'flow_delegate'

/** Wire tool name for Atlas read-only codebase intelligence calls. */
export const COUNTER_ATLAS_QUERY_TOOL_NAME = 'atlas_query'

const MAX_DISPLAY_SUMMARY_LINES = 6
const MAX_DISPLAY_SUMMARY_CHARS = 420

interface DelegationArgs {
  readonly roleId?: string
  readonly title?: string
  readonly objective?: string
  readonly acceptance?: readonly string[]
  readonly writeScope?: readonly string[]
  readonly l2Refs?: readonly string[]
}

interface DelegationMeta {
  readonly kind?: string
  readonly issues?: readonly string[]
  readonly runId?: string
  readonly taskId?: string
  readonly packId?: string
  readonly attempt?: number
  readonly roleId?: string
  readonly roleName?: string
  readonly title?: string
  readonly status?: 'succeeded' | 'failed' | 'cancelled'
  readonly provider?: string
  readonly model?: string
  readonly summary?: string
  readonly changedFiles?: readonly string[]
  readonly acceptance?: readonly string[]
  readonly writeScope?: readonly string[]
  readonly l2Refs?: readonly string[]
  readonly contextPercent?: number
  readonly contextEstimated?: boolean
  readonly publishedDesigns?: readonly {
    readonly designId: string
    readonly title: string
    readonly mode: 'style' | 'page' | 'motion'
    readonly version: number
    readonly summary: string
    readonly buildStatus: 'ready' | 'error'
    readonly projectRoot: string
  }[]
}

interface LiveRunDto {
  readonly runId: string
  readonly callId?: string
  readonly roleName: string
  readonly provider: string | null
  readonly model: string | null
  readonly startedAt?: number
  readonly contextMetric?: { readonly percent: number; readonly estimated: boolean }
}

/** Minimal slice of `ToolCallViewProps` consumed by {@link CounterDelegationCard}. */
export interface CounterDelegationCardProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly callId: string
  readonly block: {
    readonly argsRaw?: string
    readonly call?: { readonly argsRaw?: string }
    readonly meta?: unknown
    readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    readonly isError?: boolean
    readonly error?: { readonly code?: string }
    readonly time?: number
    readonly callTime?: number | null
  }
  readonly inspect?: (id: string) => void
  readonly openFile?: (path: string) => void
  readonly t?: (key: keyof typeof en) => string
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function parseDelegationArgs(raw: string | undefined): DelegationArgs {
  if (raw === undefined || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    return parsed
  } catch {
    return {}
  }
}

function parseDelegationMeta(meta: unknown): DelegationMeta | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const record = meta as DelegationMeta
  if (record.kind !== 'counter-delegation') return undefined
  return record
}

function extractResultText(content: readonly { readonly type?: string; readonly text?: string }[] | undefined): string | null {
  if (content === undefined || content.length === 0) return null
  const lines: string[] = []
  for (const part of content) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
      lines.push(part.text.trim())
    }
  }
  return lines.length > 0 ? lines.join('\n') : null
}

function displayRoleLabel(roleId: string | undefined, roleName: string | undefined, t: (key: keyof typeof en) => string): string {
  if (roleId === 'developer') return t('flowRoleDeveloper')
  if (roleId === 'ui-designer') return t('flowRoleUiDesigner')
  if (roleId === 'plugin') return t('flowRolePlugin')
  if (roleId === 'git') return t('flowRoleGit')
  if (roleId === 'research') return t('flowRoleResearch')
  if (roleId === 'assistant') return t('flowRoleAssistant')
  if (roleId === 'atlas') return t('flowRoleAtlas')
  if (roleId === 'main') return t('flowRoleMain')
  if (roleName !== undefined && roleName !== '') return roleName
  return roleId ?? ''
}

function formatElapsed(elapsedSec: number): string {
  const sec = Math.max(0, Math.floor(elapsedSec))
  if (sec < 60) return `${String(sec)}s`
  const mins = Math.floor(sec / 60)
  const rem = sec % 60
  return `${String(mins)}m ${String(rem).padStart(2, '0')}s`
}

/** Trim text cleanly at a sentence or clause boundary so we never cut mid-parenthesis or mid-word. */
function cleanSentenceTruncate(raw: string, maxChars: number): string {
  const normalized = raw.trim()
  if (normalized.length <= maxChars) return normalized
  const slice = normalized.slice(0, maxChars)
  const sentenceEnd = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('\n'),
  )
  if (sentenceEnd >= Math.floor(maxChars * 0.45)) {
    return `${slice.slice(0, sentenceEnd + 1).trimEnd()}…`
  }
  const safeStop = slice.replace(/[（([【「《,，、:：;；\s]+$/u, '')
  return `${safeStop}…`
}

/** Render lightweight inline formatting (`**bold**` and `` `code` ``) without raw Markdown syntax. */
function renderInlineTokens(text: string): ReactNode {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/gu)
  return tokens.map((token, idx) => {
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      return <strong key={idx} className="font-medium text-foreground">{token.slice(2, -2)}</strong>
    }
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      return (
        <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground/90">
          {token.slice(1, -1)}
        </code>
      )
    }
    return <Fragment key={idx}>{token}</Fragment>
  })
}

/** Format delegation summary into crisp, restrained paragraphs/headings/bullets (zero raw `##` or `**`). */
function FormattedSummary({ text }: { readonly text: string }): ReactNode {
  const blocks = useMemo(() => {
    const cleaned = cleanSentenceTruncate(text, MAX_DISPLAY_SUMMARY_CHARS)
    const rawLines = cleaned
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line !== '' && !/^[-*_]{3,}$/u.test(line))
    return rawLines.slice(0, MAX_DISPLAY_SUMMARY_LINES)
  }, [text])

  if (blocks.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5 text-[12px] leading-relaxed text-foreground/85">
      {blocks.map((line, index) => {
        const headingMatch = /^#{1,4}\s+(.+)$/u.exec(line)
        if (headingMatch?.[1] !== undefined) {
          return (
            <div key={index} className="text-[12px] font-medium text-foreground">
              {renderInlineTokens(headingMatch[1])}
            </div>
          )
        }
        const bulletMatch = /^(?:[-*•]|\d+\.)\s+(.+)$/u.exec(line)
        if (bulletMatch?.[1] !== undefined) {
          return (
            <div key={index} className="flex items-start gap-2 pl-0.5">
              <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden="true" />
              <span className="min-w-0 flex-1">{renderInlineTokens(bulletMatch[1])}</span>
            </div>
          )
        }
        return <p key={index} className="m-0">{renderInlineTokens(line)}</p>
      })}
    </div>
  )
}

/**
 * Compact `shadcn/ui` delegation card rendered inside the Main conversation stream.
 * @param props - Keyed `tool.call.toolview` props plus locale translator.
 * @returns Rendered delegation card.
 */
export function CounterDelegationCard({
  phase,
  callId,
  block,
  openFile,
  inspect,
  t = defaultTranslate,
}: CounterDelegationCardProps): ReactNode {
  const [liveRun, setLiveRun] = useState<LiveRunDto | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const argsRaw = phase === 'result' ? block.call?.argsRaw : block.argsRaw
  const args = useMemo(() => parseDelegationArgs(argsRaw), [argsRaw])
  const meta = useMemo(() => (phase === 'result' ? parseDelegationMeta(block.meta) : undefined), [block.meta, phase])

  const isRunning = phase === 'preparing' || phase === 'start'

  // Observe live child ContextRing, route display name & runId while this delegation is running.
  useEffect(() => {
    if (!isRunning) {
      setLiveRun(null)
      return
    }
    let cancelled = false
    const pull = async (): Promise<void> => {
      try {
        const res = await fetch('/api/counter/flow/runs', { method: 'GET', credentials: 'same-origin' })
        const json = (await res.json()) as { readonly ok?: boolean; readonly runs?: readonly LiveRunDto[] }
        if (cancelled || json.ok !== true || json.runs === undefined) return
        const found = json.runs.find(r => r.callId === callId) ?? null
        setLiveRun(found)
      } catch {
        // Non-fatal: card still renders cleanly from call arguments.
      }
    }
    void pull()
    let source: EventSource | undefined
    if (typeof EventSource !== 'undefined') {
      source = new EventSource('/api/counter/flow/events')
      source.addEventListener('flow-updated', () => { void pull() })
    }
    return () => {
      cancelled = true
      source?.close()
    }
  }, [callId, isRunning])

  // Timer anchors to the durable tool-call timestamp so reopening the window or
  // replaying the session never restarts elapsed time from zero.
  useEffect(() => {
    if (!isRunning) return
    setNowMs(Date.now())
    const timer = setInterval(() => { setNowMs(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [isRunning])

  const durableStartTime = phase === 'result'
    ? (block.callTime ?? undefined)
    : block.time
  const anchorStartTime = liveRun?.startedAt ?? durableStartTime
  const elapsedSec = isRunning && anchorStartTime !== undefined
    ? Math.max(0, Math.floor((nowMs - anchorStartTime) / 1000))
    : 0

  const handleCancel = useCallback(async (): Promise<void> => {
    setCancelling(true)
    try {
      await fetch('/api/counter/flow/run/cancel', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(liveRun !== null ? { runId: liveRun.runId } : { callId }),
      })
    } finally {
      setCancelling(false)
    }
  }, [callId, liveRun])

  let status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  if (isRunning) status = 'running'
  else if (meta?.status !== undefined) status = meta.status
  else if (block.error?.code === 'interrupted') status = 'cancelled'
  else if (block.isError === true) status = 'failed'
  else status = 'succeeded'

  const roleId = meta?.roleId ?? args.roleId
  const roleLabel = displayRoleLabel(roleId, meta?.roleName ?? liveRun?.roleName, t)
  const title = meta?.title ?? args.title ?? (phase === 'preparing' ? t('flowDelegatePreparing') : '')
  const provider = meta?.provider ?? liveRun?.provider ?? undefined
  const model = meta?.model ?? liveRun?.model ?? undefined
  const routeLabel = provider !== undefined && model !== undefined ? `${provider} · ${model}` : model

  const contextPercent = meta?.contextPercent ?? liveRun?.contextMetric?.percent
  const contextEstimated = meta?.contextEstimated ?? liveRun?.contextMetric?.estimated

  const summary = meta?.summary ?? extractResultText(block.content) ?? args.objective ?? null
  const changedFiles = meta?.changedFiles ?? []

  const blocked = status === 'succeeded' && !!meta?.issues?.length
  let statusBadgeVariant: 'success' | 'destructive' | 'secondary' = 'secondary'
  if (status === 'succeeded') statusBadgeVariant = blocked ? 'destructive' : 'secondary'
  else if (status === 'failed') statusBadgeVariant = 'destructive'
  let statusText: string
  if (status === 'running') {
    statusText = elapsedSec > 0
      ? `${t('flowDelegateStatusRunning')} · ${formatElapsed(elapsedSec)}`
      : t('flowDelegateStatusRunning')
  } else if (status === 'succeeded') {
    statusText = t(blocked ? 'flowNeedsWork' : 'flowFinished')
  } else if (status === 'cancelled') {
    statusText = t('flowDelegateStatusCancelled')
  } else {
    statusText = t('flowDelegateStatusFailed')
  }
  let statusDotClass = 'bg-muted-foreground/50'
  if (status === 'running') statusDotClass = 'bg-primary animate-pulse'
  else if (status === 'succeeded') statusDotClass = blocked ? 'bg-destructive' : 'bg-muted-foreground'
  else if (status === 'failed') statusDotClass = 'bg-destructive'

  const footerMetaParts: string[] = []
  if (!isRunning && changedFiles.length === 0) footerMetaParts.push(t('flowDelegateNoFiles'))
  if (meta?.attempt !== undefined && meta.attempt > 1) {
    footerMetaParts.push(t('flowDelegateAttempt').replace('{attempt}', String(meta.attempt)))
  }

  const openChangedFile = (file: string) => () => { openFile?.(file) }
  return (
    <div className="counter-ui-transparent my-1.5 w-full max-w-[680px]">
      <Accordion type="single" collapsible className="w-full">
        <AccordionItem value={callId} className="group/item border-b-0">
          <Card className="gap-0 overflow-hidden border-border/80 py-0 shadow-xs transition-[border-color,box-shadow] duration-200 group-data-[state=open]/item:border-foreground/20 group-data-[state=open]/item:shadow-sm">
            <AccordionTrigger className="w-full rounded-none px-3.5 py-2.5 font-normal transition-colors duration-150 hover:bg-muted/40 hover:no-underline data-[state=open]:bg-muted/35">
              <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-0.5 text-left">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        statusDotClass,
                      )}
                      aria-hidden="true"
                    />
                    {roleLabel !== '' ? (
                      <span className="shrink-0 text-[12.5px] font-medium text-foreground">
                        {roleLabel}
                      </span>
                    ) : null}
                    {roleLabel !== '' && title !== '' ? (
                      <span className="shrink-0 text-muted-foreground/45" aria-hidden="true">·</span>
                    ) : null}
                    {title !== '' ? (
                      <span className="truncate text-[12.5px] text-foreground/90">
                        {title}
                      </span>
                    ) : null}
                  </div>
                  {routeLabel !== undefined ? (
                    <span className="truncate pl-3.5 text-[11px] text-muted-foreground">
                      {routeLabel}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant={statusBadgeVariant} className="h-5 px-2 text-[10.5px] font-normal tabular-nums">
                    {statusText}
                  </Badge>
                  <ContextRing
                    size={18}
                    {...contextPercent === undefined ? {} : { percent: contextPercent }}
                    {...contextEstimated === undefined ? {} : { estimated: contextEstimated }}
                  />
                </div>
              </div>
            </AccordionTrigger>

            <AccordionContent className="p-0">
              <div className="flex flex-col gap-3 border-t border-border/50 bg-muted/20 px-3.5 py-3 transition-opacity duration-200 group-data-[state=closed]/item:opacity-0 group-data-[state=open]/item:opacity-100">
                {isRunning ? (
                  <p className="m-0 text-[12px] text-muted-foreground">
                    {t('flowDelegateRunningDetail')}
                  </p>
                ) : null}

                {summary !== null ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t('flowDelegateSummaryLabel')}
                    </span>
                    <FormattedSummary text={summary} />
                  </div>
                ) : null}

                {changedFiles.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t('flowDelegateFilesLabel')}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {changedFiles.map(file => (
                        openFile !== undefined ? (
                          <Button variant="outline" size="sm"
                            key={file}
                            type="button"
                            onClick={openChangedFile(file)}
                            className="h-auto max-w-full whitespace-normal break-all px-2 py-0.5 font-mono text-[11px]"
                          >
                            {file}
                          </Button>
                        ) : (
                          <span
                            key={file}
                            className="rounded-md border border-border/70 bg-background px-2 py-0.5 font-mono text-[11px] text-foreground/85"
                          >
                            {file}
                          </span>
                        )
                      ))}
                    </div>
                  </div>
                ) : null}

                {(footerMetaParts.length > 0 || isRunning) && (
                  <>
                    <Separator className="bg-border/50" />
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>{footerMetaParts.join(' · ')}</span>
                      {meta?.runId && inspect && <Button size="sm" variant="ghost"
                        onClick={() => { if (meta.runId) inspect(meta.runId) }}>{t('flowDelivery')}</Button>}
                      {isRunning && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={cancelling}
                          onClick={() => { void handleCancel() }}
                          className="h-7 px-2.5 text-[11px]"
                        >
                          {cancelling ? t('flowDelegateCancelling') : t('flowDelegateCancel')}
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </div>
            </AccordionContent>
          </Card>
        </AccordionItem>
      </Accordion>

      {meta?.publishedDesigns !== undefined && meta.publishedDesigns.length > 0 && (
        <div className={cn('mt-2 grid grid-cols-1 gap-2', meta.publishedDesigns.length > 1 && '2xl:grid-cols-2')}>
          {meta.publishedDesigns.map(design => (
            <CounterDesignCard
              key={`${design.designId}@${String(design.version)}`}
              phase="result"
              callId={`${callId}:${design.designId}:${String(design.version)}`}
              t={t}
              block={{
                result: { ok: design.buildStatus === 'ready' },
                meta: {
                  kind: 'counter-design',
                  designId: design.designId,
                  title: design.title,
                  mode: design.mode,
                  version: design.version,
                  summary: design.summary,
                  buildStatus: design.buildStatus,
                  projectRoot: design.projectRoot,
                },
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Pure `@counter/ui` chat card for `atlas_query` calls:
 * - Renders `op: "ask"` (AI-powered Atlas codebase exploration) through {@link CounterDelegationCard}
 *   so users see Atlas's model badge, context ring, and structured findings cleanly.
 * - Renders atomic read-only ops (`project_map`, `symbol_find`, `search`, etc.) as a compact 1-line row.
 * @param props - Keyed `tool.call.toolview` props plus locale translator.
 * @returns Rendered Atlas card.
 */
export function CounterAtlasQueryCard(props: CounterDelegationCardProps): ReactNode {
  const { phase, block } = props
  const argsRaw = phase === 'result' ? block.call?.argsRaw : block.argsRaw
  const parsed = useMemo(() => {
    if (argsRaw === undefined || argsRaw.trim() === '') return {}
    try {
      const obj = JSON.parse(argsRaw) as Record<string, unknown>
      return {
        op: typeof obj['op'] === 'string' ? obj['op'] : undefined,
        question: typeof obj['question'] === 'string' ? obj['question'] : undefined,
        query: typeof obj['query'] === 'string' ? obj['query'] : undefined,
        path: typeof obj['path'] === 'string' ? obj['path'] : undefined,
        symbol: typeof obj['symbol'] === 'string' ? obj['symbol'] : undefined,
      }
    } catch {
      return {}
    }
  }, [argsRaw])

  const meta = useMemo(() => (phase === 'result' ? parseDelegationMeta(block.meta) : undefined), [block.meta, phase])
  const isAsk = parsed.op === 'ask' || meta?.roleId === 'atlas'

  if (isAsk) {
    const synthesizedArgs = JSON.stringify({
      roleId: 'atlas',
      title: (parsed.question ?? parsed.query ?? meta?.title ?? 'Codebase exploration').slice(0, 72),
    })
    return (
      <CounterDelegationCard
        {...props}
        block={{
          ...block,
          argsRaw: synthesizedArgs,
          call: { ...block.call, argsRaw: synthesizedArgs },
        }}
      />
    )
  }

  const targetHint = parsed.symbol ?? parsed.query ?? parsed.path ?? ''
  const isRunning = phase === 'preparing' || phase === 'start'
  let atlasDotClass = 'bg-success'
  if (isRunning) atlasDotClass = 'animate-pulse bg-primary'
  else if (block.isError === true) atlasDotClass = 'bg-destructive'
  return (
    <div className="counter-ui my-1">
      <div className="flex items-center gap-2 rounded-lg border border-border/65 bg-card/70 px-3 py-1.5 text-[12px]">
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            atlasDotClass,
          )}
          aria-hidden="true"
        />
        <span className="shrink-0 font-medium text-foreground">Atlas</span>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{parsed.op ?? 'query'}</span>
        {targetHint !== '' ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/85">
            {targetHint}
          </span>
        ) : null}
      </div>
    </div>
  )
}
