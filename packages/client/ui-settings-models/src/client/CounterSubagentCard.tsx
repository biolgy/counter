/**
 * Counter `subagent / fork` parallel execution track component.
 * Uses native `@counter/ui/client` `Collapsible` + `Spinner` primitives styled as
 * a quiet spatial rail (hairline dividers, left branching vertical track, `a1`/`a2`
 * tabular ticks, oxide-red running dot/spinner, and bottom convergence node).
 * Shared uniformly across API (`tool.call.toolview`) and CLI MCP (`conversation.chat.acp-tool.view`).
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterSubagentCard
 */

import { useMemo, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronRight,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Spinner,
  TriangleAlert,
  cn,
} from '@counter/ui/client'

export const COUNTER_SUBAGENT_TOOL_NAME = 'subagent'

interface SubagentBranchView {
  readonly title: string
  readonly status: string
  readonly output: string
  readonly targetMount?: string
  readonly touchedFiles?: readonly string[]
}

interface SubagentMeta {
  readonly kind?: string
  readonly mode?: string
  readonly jobId?: string
  readonly status?: string
  readonly title?: string
  readonly durationMs?: number
  readonly results?: readonly SubagentBranchView[]
  readonly mergeNote?: string
}

export interface CounterSubagentCardProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly callId: string
  readonly block: {
    readonly argsRaw?: string
    readonly result?: {
      readonly ok: boolean
      readonly content?: string
    }
    readonly meta?: Record<string, unknown>
  }
}

function parseMeta(raw: Record<string, unknown> | undefined): SubagentMeta | undefined {
  if (raw === undefined || raw['kind'] !== 'counter-subagent') return undefined
  return raw
}

function parseFallbackArgs(raw: string | undefined): {
  readonly fork?: boolean
  readonly title?: string
  readonly tasks?: readonly { readonly title?: string }[]
} {
  if (raw === undefined || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

function isRunningStatus(status: string | undefined): boolean {
  if (status === undefined) return false
  const s = status.toLowerCase()
  return s === 'running' || s === 'pending' || s === 'in_progress'
}

function isFailedStatus(status: string | undefined): boolean {
  if (status === undefined) return false
  const s = status.toLowerCase()
  return s === 'failed' || s === 'error' || s === 'cancelled' || s === 'aborted'
}

function TrackBranchRow({
  index,
  branch,
  isFork,
}: {
  readonly index: number
  readonly branch: SubagentBranchView
  readonly isFork: boolean
}): ReactNode {
  const running = isRunningStatus(branch.status)
  const failed = isFailedStatus(branch.status)
  const hasDetail = branch.output.trim() !== '' || (branch.touchedFiles !== undefined && branch.touchedFiles.length > 0)
  const [open, setOpen] = useState(failed)
  const tickId = isFork ? `a${String(index + 1)}` : `s${String(index + 1)}`

  const rowInner = (
    <div className="flex min-w-0 items-center gap-2.5 py-1.5">
      <span className="h-px w-3 shrink-0 bg-border" aria-hidden="true" />
      <span className="w-5 shrink-0 font-mono text-[11.5px] tabular-nums text-muted-foreground">
        {tickId}
      </span>
      <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
        {running
          ? <Spinner className="size-3.5 text-signal" />
          : failed
            ? <TriangleAlert className="size-3.5 text-destructive" />
            : <Check className="size-3.5 text-muted-foreground" />}
      </span>
      <span className="min-w-0 flex-1 truncate text-[13px] font-normal text-foreground">
        {branch.title}
      </span>
      {branch.targetMount && (
        <span className="max-w-[40%] truncate font-mono text-[11px] text-muted-foreground">
          {branch.targetMount === 'primary' ? '主目录' : branch.targetMount}
        </span>
      )}
    </div>
  )

  if (!hasDetail) return rowInner

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group/branch block w-full cursor-pointer rounded-md text-left transition-colors duration-150 hover:bg-muted/30"
        >
          {rowInner}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent data-counter-disclosure="" className="pb-2 pl-14 pr-2">
        {branch.touchedFiles !== undefined && branch.touchedFiles.length > 0 ? (
          <div className="mb-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {branch.touchedFiles.join(' · ')}
          </div>
        ) : null}
        {branch.output.trim() !== '' ? (
          <p className="m-0 whitespace-pre-wrap text-[12px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {branch.output.trim()}
          </p>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function CounterSubagentCard({ phase, block }: CounterSubagentCardProps): ReactNode {
  const meta = useMemo(() => parseMeta(block.meta), [block.meta])
  const args = useMemo(() => parseFallbackArgs(block.argsRaw), [block.argsRaw])

  const mode = meta?.mode ?? (args.fork === true ? (Array.isArray(args.tasks) && args.tasks.length > 1 ? 'fork_parallel' : 'fork') : 'spawn')
  const isFork = mode === 'fork' || mode === 'fork_parallel'
  const running = phase === 'preparing' || phase === 'start' || isRunningStatus(meta?.status)
  const failed = !running && (block.result?.ok === false || isFailedStatus(meta?.status))

  const branches: readonly SubagentBranchView[] = useMemo(() => {
    const results = meta?.results
    if (results?.length && Array.isArray(results)) return meta?.results ?? []
    const tasks = args.tasks
    if (tasks?.length && Array.isArray(tasks)) {
      return tasks.map((t: { readonly title?: string }) => ({
        title: t.title?.trim() || 'Branch',
        status: running ? 'running' : (failed ? 'failed' : 'completed'),
        output: '',
      }))
    }
    const singleTitle = meta?.title?.trim() || args.title?.trim() || (isFork ? 'Fork branch' : 'Subagent')
    return [{
      title: singleTitle,
      status: running ? 'running' : (failed ? 'failed' : 'completed'),
      output: block.result?.content ?? '',
    }]
  }, [args.tasks, args.title, block.result?.content, failed, isFork, meta?.results, meta?.title, running])

  const [open, setOpen] = useState(true)
  const total = branches.length
  const heading = isFork
    ? (total > 1 ? `基线分叉 · ${String(total)} 项并行` : '基线分叉')
    : (total > 1 ? `子任务 · ${String(total)} 项并行` : '子任务')
  const modeTag = isFork ? 'fork' : 'spawn'
  const durationLabel = typeof meta?.durationMs === 'number'
    ? `${(meta.durationMs / 1000).toFixed(1)}s`
    : undefined
  const footerText = meta?.mergeNote !== undefined && meta.mergeNote !== ''
    ? meta.mergeNote
    : running
      ? (isFork ? '结果将自动汇总回当前基线' : '结果将自动汇总回主对话')
      : failed
        ? '部分或全部分支执行失败'
        : (isFork ? '分支执行完成' : '子任务执行完成')

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="my-3 w-full">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-3 py-1 text-left transition-opacity duration-150 hover:opacity-85"
          aria-expanded={open}
        >
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
          <span className="flex shrink-0 items-center gap-2">
            <span
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                running ? 'bg-signal motion-safe:animate-pulse' : failed ? 'bg-destructive' : 'bg-foreground/45',
              )}
              aria-hidden="true"
            />
            <span className="text-[12.5px] font-medium tracking-tight text-foreground">{heading}</span>
            <span className="text-muted-foreground/60" aria-hidden="true">·</span>
            <span className="font-mono text-[11.5px] text-muted-foreground">{modeTag}</span>
            {durationLabel !== undefined ? (
              <>
                <span className="text-muted-foreground/60" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{durationLabel}</span>
              </>
            ) : null}
            <ChevronRight
              className={cn(
                'size-3.5 text-muted-foreground transition-transform duration-200 ease-out',
                open && 'rotate-90',
              )}
              aria-hidden="true"
            />
          </span>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent data-counter-disclosure="" className="pt-1.5">
        <div className="ml-2 border-l border-border py-0.5">
          {branches.map((branch, idx) => (
            <TrackBranchRow key={`${branch.title}-${String(idx)}`} index={idx} branch={branch} isFork={isFork} />
          ))}
        </div>
        <div className="mt-1.5 flex items-center gap-2 pl-[4px] text-[12px] text-muted-foreground">
          <span
            className={cn(
              'size-2.5 shrink-0 rounded-full border',
              running
                ? 'border-muted-foreground/60 bg-transparent'
                : failed
                  ? 'border-destructive bg-destructive/20'
                  : 'border-muted-foreground/60 bg-muted-foreground/20',
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">{footerText}</span>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
