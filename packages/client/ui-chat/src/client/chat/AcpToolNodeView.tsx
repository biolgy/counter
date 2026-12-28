import { Check, FileText, Terminal, TriangleAlert, Wrench } from '@counter/ui/client'
import { memo, useCallback, useMemo, useState } from 'react'
import { DisclosureRow } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import css from './ContextInjectionRow.module.css'

function statusLabel(status: ChatNodeViewProps<'acp-tool'>['node']['data']['status'], exitCode: number | null | undefined): string {
  switch (status) {
    case 'pending': return '准备中'
    case 'in_progress': return '执行中'
    case 'completed': return exitCode !== undefined && exitCode !== null ? `完成 · exit ${String(exitCode)}` : '完成'
    case 'failed': return exitCode !== undefined && exitCode !== null ? `失败 · exit ${String(exitCode)}` : '失败'
    case 'denied': return '权限已拒绝'
  }
}

function pickIcon(kind: string | undefined, status: ChatNodeViewProps<'acp-tool'>['node']['data']['status']) {
  if (status === 'failed' || status === 'denied') return <TriangleAlert size={14} />
  if (kind === 'execute') return <Terminal size={14} />
  if (kind === 'read' || kind === 'edit' || kind === 'delete' || kind === 'move') return <FileText size={14} />
  if (status === 'completed') return <Check size={14} />
  return <Wrench size={14} />
}

const DUPLICATE_RICH_MCP_TITLE_RE = /^MCP Tool\s+(?:design_publish|subagent|flow_parallel|flow_delegate)\b/u

/**
 * Collapsible native CLI tool card projected from `acp/tool-event`.
 * Shares `DisclosureRow` rhythm and chrome with `ContextInjectionRow` / `SystemPromptRow`.
 */
export const AcpToolNodeView = memo(function AcpToolNodeView({
  node,
  renderSlot,
}: ChatNodeViewProps<'acp-tool'> & PropsRenderSlots<'conversation.chat.acp-tool.view'>) {
  const { data } = node
  const [open, setOpen] = useState(data.status === 'failed' || data.status === 'denied')
  const toggleOpen = useCallback(() => { setOpen(value => !value) }, [])

  const cardOwner = useMemo(() => {
    const phase: 'start' | 'result' = data.status === 'pending' || data.status === 'in_progress' ? 'start' : 'result'
    const hasResult = phase === 'result'
    return {
      phase,
      callId: data.callId,
      block: {
        ...data.argsRaw === undefined ? {} : { argsRaw: data.argsRaw },
        ...hasResult ? {
          result: {
            ok: data.status === 'completed',
            ...data.contentText === undefined ? {} : { content: data.contentText },
          },
        } : {},
        ...data.meta === undefined ? {} : { meta: data.meta },
      },
    }
  }, [data.argsRaw, data.callId, data.contentText, data.meta, data.status])

  const headline = data.command ?? data.title ?? data.name ?? data.kind ?? 'CLI Tool'
  const compactHeadline = headline.replace(/\s+/gu, ' ').trim()
  const truncatedHeadline = compactHeadline.length > 96 ? `${compactHeadline.slice(0, 96)}…` : compactHeadline
  const kindLabel = data.kind ?? data.name ?? 'tool'
  const stateLabel = statusLabel(data.status, data.exitCode)
  const hasDetail = (data.contentText !== undefined && data.contentText.trim() !== '')
    || data.locations.length > 0
    || (data.command !== undefined && data.command.trim() !== '')

  const fallback = (
    <DisclosureRow
      className={css.root}
      icon={pickIcon(data.kind, data.status)}
      chevronClassName={css.chevron}
      title={kindLabel}
      collapsedContent={(
        <>
          <span className={css.sep} aria-hidden />
          <span className={css.summary} data-acp-tool-summary>{truncatedHeadline}</span>
          <span className={css.sep} aria-hidden />
          <span className={css.source} data-acp-tool-status={data.status}>{stateLabel}</span>
        </>
      )}
      keepContentWhenOpen
      open={open}
      expandable={hasDetail}
      expandOnRowClick={hasDetail}
      onToggle={toggleOpen}
    >
      {hasDetail ? (
        <div className={css.body} data-acp-tool-body>
          {data.command !== undefined && data.command.trim() !== '' ? (
            <div style={{ marginBottom: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{data.command}</div>
          ) : null}
          {data.locations.length > 0 ? (
            <div style={{ marginBottom: 6, opacity: 0.85 }}>
              {data.locations.map((loc, idx) => (
                <div key={`${loc.path}:${String(loc.line ?? idx)}`}>
                  {loc.line !== undefined ? `${loc.path}:${String(loc.line)}` : loc.path}
                </div>
              ))}
            </div>
          ) : null}
          {data.contentText !== undefined && data.contentText.trim() !== '' ? (
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', font: 'inherit' }}>
              {data.contentText}
            </pre>
          ) : null}
        </div>
      ) : null}
    </DisclosureRow>
  )

  // Suppress duplicate generic `MCP Tool <name>` rows emitted by the CLI alongside
  // Counter's dedicated rich card (`meta !== undefined`) for the exact same call.
  if (data.meta === undefined && data.status !== 'failed' && data.status !== 'denied' && data.title !== undefined && DUPLICATE_RICH_MCP_TITLE_RE.test(data.title)) {
    return null
  }

  if (data.meta !== undefined && data.name !== undefined && data.name !== '') {
    return (
      <>
        {renderSlot('conversation.chat.acp-tool.view', cardOwner, {
          entryKey: data.name,
          fallback,
        })}
      </>
    )
  }

  return fallback
})
