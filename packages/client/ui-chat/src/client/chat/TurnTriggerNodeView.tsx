/** Recorded Turn triggers and compact manual-continuation receipts. */
import { type ReactNode } from 'react'
import {
  Badge, ChevronDown, Clock3, Collapsible, CollapsibleContent, CollapsibleTrigger, FileText, GitBranch, Globe,
  Play, Plug, Send, Separator, Target, Terminal, Users,
} from '@counter/ui/client'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import { formatMessageClock } from './message-chrome.ts'
import { NoticeBody } from './ContextBody.tsx'
import { turnTriggerDetails, type TurnTriggerIcon } from './turn-trigger.ts'
import css from './TurnTriggerNodeView.module.css'

const TRIGGER_ICONS: Record<TurnTriggerIcon, typeof Play> = {
  continue: Play,
  request: FileText,
  goal: Target,
  agent: Send,
  team: Users,
  subagent: Users,
  github: GitBranch,
  webhook: Globe,
  schedule: Clock3,
  job: Terminal,
  plugin: Plug,
}

function renderInlineFormatted(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/gu)
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return <code key={i} className={css.inlineCode}>{tok.slice(1, -1)}</code>
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return <strong key={i} className={css.inlineStrong}>{tok.slice(2, -2)}</strong>
    }
    return tok
  })
}

function extractRawText(content: ChatNodeViewProps<'turn-trigger'>['node']['data']['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { readonly type: 'text'; readonly text: string } =>
      typeof b === 'object' && b !== null && (b as { readonly type?: unknown }).type === 'text' && typeof (b as { readonly text?: unknown }).text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim()
}

function JobNoticeBody({ text }: { readonly text: string }): ReactNode {
  const lines = text.split('\n')
  const headerMatch = /^\[Background job\s+(\S+)\s+\(([^)]+)\)\s+(\S+)(?:\s+after\s+(\d+)ms)?\]$/u.exec((lines[0] ?? '').trim())
  const bodyLines = headerMatch !== null ? lines.slice(1) : lines

  return (
    <div className={css.jobNotice}>
      {headerMatch !== null ? (
        <div className={css.jobMeta}>
          <span className={css.jobId}>{headerMatch[1]}</span>
          <Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px] font-normal">
            {headerMatch[2]}
          </Badge>
          <span className={css.jobStatus}>{headerMatch[3]}</span>
          {headerMatch[4] !== undefined ? (
            <span className={css.jobDuration}>{(Number(headerMatch[4]) / 1000).toFixed(1)}s</span>
          ) : null}
        </div>
      ) : null}
      {headerMatch !== null ? <Separator className="my-2 bg-border/60" /> : null}
      <div className={css.jobLines}>
        {bodyLines.map((line, idx) => {
          const trimmed = line.trim()
          if (trimmed === '') return <div key={idx} className={css.spacer} />
          const headingMatch = /^###\s+(.+)$/u.exec(trimmed)
          if (headingMatch !== null) {
            return <div key={idx} className={css.jobHeading}>{headingMatch[1]}</div>
          }
          if (trimmed.startsWith('**Merge:**')) {
            return (
              <div key={idx} className={css.jobMerge}>
                {renderInlineFormatted(trimmed)}
              </div>
            )
          }
          return <p key={idx} className={css.jobParagraph}>{renderInlineFormatted(line)}</p>
        })}
      </div>
    </div>
  )
}

/** Render recorded trigger attribution above the whole-Turn disclosure. */
export function TurnTriggerNodeView({ node, t }: Pick<ChatNodeViewProps<'turn-trigger'>, 'node' | 't'>) {
  const details = turnTriggerDetails(node.data)
  const TriggerIcon = TRIGGER_ICONS[details.icon]
  if (details.compact) return (
    <div className={css.continuation} data-generation-continuation>
      <span className={css.icon} aria-hidden><TriggerIcon size={14} /></span>
      <span>{t(details.title)}</span>
    </div>
  )
  const date = new Date(node.data.time)
  const time = formatMessageClock(node.data.time, t)
  const isToolJob = (node.data.source as { readonly kind?: string }).kind === 'tool-jobs'
  const rawJobText = isToolJob ? extractRawText(node.data.content) : ''
  return (
    <Collapsible className={css.root} data-turn-trigger>
      <CollapsibleTrigger asChild>
        <button className={css.header} type="button">
          <span className={css.icon} aria-hidden><TriggerIcon size={13} /></span>
          <span className={css.title}>{t(details.title)}</span>
          <time className={css.time} dateTime={date.toISOString()}>{time}</time>
          <ChevronDown size={13} className={css.chevron} />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent data-counter-disclosure="">
        <div className={css.body}>
          {isToolJob && rawJobText !== '' ? (
            <JobNoticeBody text={rawJobText} />
          ) : (
            <>
              <p className={css.explanation}>{t('message.trigger.explanation')}</p>
              <div className={css.content}><NoticeBody content={node.data.content} source={node.data.source} t={t} /></div>
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
