/** Keyed recorded-result rows sharing the compact detail body. */
import { useCallback, useMemo, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Check, ChevronRight, GitBranch, Spinner, TriangleAlert } from '@counter/ui/client'
import {
  IconAgentPresetOutlineRegular, IconAgentsOutlineRegular, IconBranchOutlineRegular, IconChecklistOutlineRegular,
  IconClockOutlineRegular, IconCodeOutlineRegular, IconCordisPluginOutlineRegular, IconGoalOutlineRegular,
  IconSearchOutlineRegular, IconTerminalOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { CONVERSATION_NS as NS } from '../../locale.ts'
import { ToolRow } from '../components/ToolRow.tsx'
import { detailsCardModel } from '../models/details-card-model.ts'
import { parsedToolCall } from '../models/raw-tool-call.ts'
import { toolRowModel } from '../models/tool-call-model.ts'

type DetailsRowProps = ToolCallViewProps & PropsLocale<'conversation'>

const LSP_TITLE_KEYS = {
  goToDefinition: 'tool.title.findDefinition',
  findReferences: 'tool.title.findReferences',
  goToImplementation: 'tool.title.findImplementation',
  hover: 'tool.title.hoverSymbol',
} as const

/** Agent delegation, discovery, and coordination share the dual-bot agents icon. */
const AGENT_TOOLS = new Set(['subagent', 'subagent_fork', 'atlas', 'switch_role', 'flow_dispatch', 'atlas_ask', 'list_subagent_models', 'spawn_teammate', 'list_agents', 'send_message', 'session_send_message', 'interrupt_agent', 'wait_agent'])

function detailIcon(toolName: string) {
  if (AGENT_TOOLS.has(toolName)) return <IconAgentsOutlineRegular size={14} />
  if (toolName.startsWith('schedule_')) return <IconClockOutlineRegular size={14} />
  if (toolName.endsWith('_goal')) return <IconGoalOutlineRegular size={14} />
  if (toolName.startsWith('cordis_')) return <IconCordisPluginOutlineRegular />
  if (toolName.startsWith('terminal_')) return <IconCodeOutlineRegular size={14} />
  if (toolName.startsWith('session_') || toolName === 'lsp') return <IconSearchOutlineRegular size={14} />
  if (toolName.startsWith('job_')) return <IconTerminalOutlineRegular size={14} />
  if (toolName.startsWith('team_task_')) return <IconChecklistOutlineRegular />
  if (toolName === 'workflow' || toolName === 'ralph') return <IconBranchOutlineRegular size={14} />
  return <IconAgentPresetOutlineRegular size={14} />
}

/** Read the streamed description directly; old complete calls may use their prompt instead. */
function subagentSummary(block: ToolCallViewProps['block']): string {
  const description = block.args.text('description')?.trimStart()
  if (description) return description.split(/\r?\n/u, 1)[0] ?? ''
  const title = block.args.text('title')?.trimStart()
  if (title) return title.split(/\r?\n/u, 1)[0] ?? ''
  const query = block.args.text('query')?.trimStart()
  if (query) return query.split(/\r?\n/u, 1)[0] ?? ''
  const question = block.args.text('question')?.trimStart()
  if (question) return question.split(/\r?\n/u, 1)[0] ?? ''
  const roleId = block.args.text('roleId')?.trimStart()
  if (roleId && !block.args.text('prompt')) {
    const note = block.args.text('handoffNote')?.trimStart().split(/\r?\n/u, 1)[0] ?? ''
    return note ? `${roleId} · ${note}` : roleId
  }
  if (!('kind' in block) && block.phase === 'preparing') return ''
  return block.args.text('prompt')?.trimStart().split(/\r?\n/u, 1)[0] ?? ''
}

function flowDispatchSummary(block: ToolCallViewProps['block']): string {
  const parsed = parsedToolCall(block)
  const tasks = parsed?.args.tasks
  if (Array.isArray(tasks) && tasks.length > 0) {
    const labels = tasks
      .map((item) => {
        if (typeof item !== 'object' || item === null) return ''
        const rec = item as { readonly roleId?: unknown; readonly title?: unknown }
        const role = typeof rec.roleId === 'string' ? rec.roleId : ''
        const title = typeof rec.title === 'string' ? rec.title.trim() : ''
        return role && title ? `${role}: ${title}` : (title || role)
      })
      .filter(Boolean)
    if (labels.length > 0) return labels.join(' · ')
  }
  return ''
}

interface ForkBranchEntry {
  readonly key: string
  readonly title: string
  readonly status: 'running' | 'done' | 'error'
}

function extractForkBranches(
  block: ToolCallViewProps['block'],
  state: string,
): {
  readonly isFork: boolean
  readonly branches: readonly ForkBranchEntry[]
} | null {
  const parsed = parsedToolCall(block)
  const tasks = parsed?.args.tasks
  const isFork = parsed?.args.fork === true
  if (!Array.isArray(tasks) || tasks.length < 2) return null
  const overallRunning = state === 'running'
  const overallError = state === 'error'
  const branches = tasks.map((item, idx): ForkBranchEntry => {
    const rec = typeof item === 'object' && item !== null ? item as { readonly title?: unknown; readonly prompt?: unknown } : {}
    const title = typeof rec.title === 'string' && rec.title.trim() !== ''
      ? rec.title.trim()
      : (typeof rec.prompt === 'string' ? rec.prompt.trim().split(/\r?\n/u, 1)[0] ?? `branch-${idx + 1}` : `branch-${idx + 1}`)
    return {
      key: `a${idx + 1}`,
      title,
      status: overallRunning ? 'running' : overallError ? 'error' : 'done',
    }
  })
  return { isFork, branches }
}

function ForkParallelTrack({
  isFork,
  branches,
  running,
  hasError,
  output,
  inspect,
}: {
  readonly isFork: boolean
  readonly branches: readonly ForkBranchEntry[]
  readonly running: boolean
  readonly hasError: boolean
  readonly output: string | null | undefined
  readonly inspect?: (() => void) | undefined
}) {
  const [expanded, setExpanded] = useState(running || hasError)
  const handleToggle = useCallback(() => {
    setExpanded(prev => !prev)
  }, [])
  const handleInspect = useCallback(() => {
    inspect?.()
  }, [inspect])
  const zh = document.documentElement.lang.toLowerCase().startsWith('zh')
  const count = branches.length
  const headline = running
    ? (zh ? `基线分叉 · ${count} 项并行` : `Forked · ${count} parallel`)
    : hasError
      ? (zh ? `并行 ${count} 分支 · 存在异常` : `${count} parallel · issue`)
      : (zh ? `并行 ${count} 分支 · 已汇合` : `${count} parallel · merged`)

  return (
    <div className="counter-ui-root my-2 w-full" data-fork-parallel-track={running ? 'running' : hasError ? 'error' : 'merged'}>
      <button
        type="button"
        onClick={handleToggle}
        className="flex w-full items-center gap-3 px-0.5 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="h-px flex-1 bg-border/55" aria-hidden />
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {running
            ? <span className="counter-todo-active-dot size-1.5 shrink-0 rounded-full bg-signal" aria-hidden />
            : hasError
              ? <TriangleAlert className="size-3 shrink-0 text-signal" aria-hidden />
              : <GitBranch className="size-3 shrink-0 text-signal/85" aria-hidden />}
          <span className="truncate font-medium text-foreground/90">{headline}</span>
          {isFork ? (
            <span className="hidden shrink-0 font-mono text-[10.5px] text-muted-foreground/75 sm:inline">· fork</span>
          ) : null}
          <ChevronRight
            size={13}
            className={`shrink-0 text-muted-foreground/75 transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
            aria-hidden
          />
        </span>
        <span className="h-px flex-1 bg-border/55" aria-hidden />
      </button>

      {expanded && (
        <div className="mt-2 pl-2">
          <div className="space-y-1 border-l border-border/70 pl-4">
            {branches.map(branch => (
              <div key={branch.key} className="relative flex min-w-0 items-center gap-2 py-0.5 text-[12px]">
                <span className="absolute -left-4 top-1/2 h-px w-3 bg-border/70" aria-hidden />
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80">{branch.key}</span>
                {branch.status === 'running'
                  ? <Spinner className="size-3 shrink-0 text-signal" />
                  : branch.status === 'error'
                    ? <TriangleAlert className="size-3 shrink-0 text-signal" aria-hidden />
                    : <Check className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
                <span className="truncate text-foreground/85">{branch.title}</span>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 pl-0.5 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <GitBranch className={`size-3 shrink-0 ${hasError ? 'text-signal' : 'text-muted-foreground/75'}`} aria-hidden />
              <span>
                {running
                  ? (zh ? '分支完成后将自动汇总回当前基线' : 'Will merge back once branches finish')
                  : hasError
                    ? (zh ? '请检查分支详情或冲突补丁' : 'Review branch details or conflict patches')
                    : (zh ? '结果已汇总回当前基线' : 'Results merged back to baseline')}
              </span>
            </span>
            {(inspect !== undefined || (typeof output === 'string' && output.trim() !== '')) && (
              <button
                type="button"
                onClick={handleInspect}
                className="shrink-0 text-[10.5px] text-muted-foreground underline-offset-2 hover:text-signal hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {zh ? '查看汇总' : 'View output'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Present recorded entities, receipts, and report fields in the existing expandable row.
 * @param props - Tool call, row actions, and locale supplied by the keyed slot.
 * @returns A Tool row with structured details or generic input/output.
 */
export function DetailsRow({ toolName, block, cwd, home, openFile, inspect, useDisclosure, t }: DetailsRowProps) {
  const model = toolRowModel(toolName, block, cwd, home)
  const locale = document.documentElement.lang
  const forkParallel = toolName === 'subagent' || toolName === 'subagent_fork'
    ? extractForkBranches(block, model.state)
    : null
  if (forkParallel !== null) {
    return (
      <ForkParallelTrack
        isFork={forkParallel.isFork}
        branches={forkParallel.branches}
        running={model.state === 'running'}
        hasError={model.state === 'error'}
        output={typeof model.output === 'string' ? model.output : undefined}
        inspect={inspect}
      />
    )
  }
  const taskSummary = toolName === 'subagent' || toolName === 'subagent_fork' || toolName === 'atlas' || toolName === 'switch_role' || toolName === 'atlas_ask'
    ? (flowDispatchSummary(block) || subagentSummary(block))
    : toolName === 'flow_dispatch'
      ? (flowDispatchSummary(block) || undefined)
      : undefined
  const details = useMemo(() => {
    const result = detailsCardModel(block, t, locale)
    return result !== null && taskSummary !== undefined
      ? { ...result, summary: taskSummary, expandedSummary: taskSummary }
      : result
  }, [block, t, locale, taskSummary])
  const operation = toolName === 'lsp' ? parsedToolCall(block)?.args.operation : undefined
  const titleKey = typeof operation === 'string' && Object.hasOwn(LSP_TITLE_KEYS, operation)
    ? LSP_TITLE_KEYS[operation as keyof typeof LSP_TITLE_KEYS]
    : toolName === 'cordis_inspect'
      ? parsedToolCall(block)?.args.query === undefined ? 'tool.title.inspectProviders' : 'tool.title.queryRuntime'
      : model.titleKey
  const isWait = toolName === 'wait_agent'
  return (
    <ToolRow
      useDisclosure={useDisclosure}
      t={t}
      variant={model.variant}
      toolName={toolName}
      icon={detailIcon(toolName)}
      title={isWait ? details?.summary ?? t(titleKey) : t(titleKey)}
      summary={isWait ? '' : taskSummary ?? details?.summary ?? details?.items[0]?.title ?? details?.empty ?? model.summary}
      details={details}
      bodyRaw={model.bodyRaw}
      output={model.output}
      errorSummary={model.errorSummary}
      state={model.state}
      inspect={inspect}
      onOpenFile={openFile}
    />
  )
}

/** Register recorded-result details through the standard atomic Tool slot. */
export const detailsToolview = {
  name: 'details-toolview',
  inject: ['slots'],
  apply(ctx: Context): void {
    ctx.slots.inject('tool.call.toolview', function* () {
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'create_goal', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'get_goal', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'update_goal', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_create', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_list', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_view', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_edit', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_delete', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'schedule_update', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'cordis_inspect', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'cordis_inspect_list', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'cordis_inspect_query', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'cordis_inspect_self', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'workflow', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'ralph', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_event_read', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_event_search', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_event_trace', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_search', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_trace', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'list_subagent_models', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'subagent', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'subagent_fork', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'atlas', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'switch_role', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'flow_dispatch', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'atlas_ask', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'list_agents', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'send_message', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'session_send_message', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'interrupt_agent', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'job_list', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'job_output', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'job_kill', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'terminal_open', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'terminal_read', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'terminal_list', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'terminal_signal', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'terminal_close', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'lsp', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'spawn_teammate', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'team_task_create', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'team_task_get', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'team_task_update', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'team_task_list', locale: NS }, DetailsRow)
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'wait_agent', locale: NS }, DetailsRow)
    })
  },
}
