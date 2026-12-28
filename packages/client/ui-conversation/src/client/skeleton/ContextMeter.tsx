/** Composer context-occupancy meter: a ring and percentage below the card fed by the
 * `contextPressure` projection, with a click-open panel of the heuristic
 * `contextBreakdown` composition (system prompt, tools, conversation).
 * Renders nothing until a provider reports both pressure and a route
 * capacity. */

import { useEffect, useState } from 'react'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: the `contextPressure` / `contextBreakdown` projection key merges.
import type {} from '@deepseek-ai/dsh-token-meter/client'
import { Button, ContextRing, Popover, PopoverContent, PopoverTrigger, TooltipHint as Tooltip } from '@counter/ui/client'
import type { ComposerBarProps } from '../contract/slots.ts'
import { contextOccupancy } from '../context-occupancy.ts'
import css from './ContextMeter.module.css'

/**
 * Marker the localized occupancy sentence is split on, so the panel headline
 * keeps the reading in its own tone while each locale still owns the word
 * order (`45% of context used` / `上下文已用 45%`).
 */
const READING_SLOT = '\u0000'

/** Panel legend rows, in bar-segment order; each color class carries the shared swatch/segment tint. */
const ROWS = [
  { key: 'systemTokens', label: 'context.system', color: css.colorSystem },
  { key: 'toolsTokens', label: 'context.tools', color: css.colorTools },
  { key: 'messageTokens', label: 'context.messages', color: css.colorMessages },
] as const

/**
 * Format a token count for the compact context panel.
 * @param value - token count.
 * @param t - Conversation locale seat with shared compact-number templates.
 * @returns Compact localized count using K or M when needed.
 */
function formatTokens(value: number, t: ComposerBarProps['t']): string {
  const scaled = (candidate: number): string => candidate >= 100
    ? String(Math.round(candidate))
    : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return t('number.thousand', { value: scaled(value / 1_000) })
  return t('number.million', { value: scaled(value / 1_000_000) })
}

export interface ContextMeterProps {
  useProjection: UseProjection
  /** The owning bar's locale seat, passed down as a plain prop. */
  t: ComposerBarProps['t']
}

export function ContextMeter({ useProjection, t }: ContextMeterProps) {
  const pressure = useProjection('contextPressure')
  const breakdown = useProjection('contextBreakdown')
  const [open, setOpen] = useState(false)
  const [overrideWindow, setOverrideWindow] = useState<number | 'max' | null | undefined>(undefined)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onMainContextWindow = (event: Event): void => {
      const value = (event as CustomEvent<{ contextWindow?: unknown } | null>).detail?.contextWindow
      if (value === null || value === 'max' || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) {
        setOverrideWindow(value)
      }
    }
    window.addEventListener('counter:main-context-window', onMainContextWindow)
    return () => { window.removeEventListener('counter:main-context-window', onMainContextWindow) }
  }, [])

  // Clear local idle preview override once a fresh durable request/context arrives from a new turn.
  const durableWindow = pressure?.contextWindow
  useEffect(() => {
    setOverrideWindow(undefined)
  }, [durableWindow])

  const effectivePressure = pressure === undefined || typeof overrideWindow !== 'number'
    ? pressure
    : { ...pressure, contextWindow: overrideWindow }
  const context = contextOccupancy(effectivePressure)
  const available = context !== null

  // A model switch can temporarily remove capacity while this component stays
  // mounted. Close the now-unavailable panel instead of preserving stale UI.
  useEffect(() => {
    if (!available && open) setOpen(false)
  }, [available, open])

  if (context === null) return null
  const percent = context.percent
  const reading = `${percent}%`
  const [headBefore = '', headAfter = ''] = t('context.aria', { percent: READING_SLOT })
    .split(READING_SLOT)
    .map(part => part.trim())

  // The bar's overall length stays the provider-exact percent; the heuristic
  // breakdown only proportions its colored parts. A zero-width part is dropped
  // instead of rendered: `.segment`'s min-width keeps a hairline part visible,
  // which at 0% occupancy would draw a filled bar over an empty context.
  const isCli = pressure?.provider?.startsWith('cli:') === true
  const visibleBreakdown = isCli ? undefined : breakdown
  const breakdownTotal = visibleBreakdown === undefined
    ? 0
    : visibleBreakdown.systemTokens + visibleBreakdown.toolsTokens + visibleBreakdown.messageTokens
  const parts = visibleBreakdown === undefined || breakdownTotal === 0
    ? [{ key: 'total', color: undefined, width: percent }]
    : ROWS.map(row => ({ key: row.key, color: row.color, width: percent * visibleBreakdown[row.key] / breakdownTotal }))
  const segments = parts.filter(part => part.width > 0)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip label={t('context.aria', { percent: reading })} side="top" delayMs={200} disabled={open} portal>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="sm" type="button" className={css.trigger} aria-label={t('context.aria', { percent: reading })}>
            <ContextRing percent={percent} size={14} />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent side="top" collisionPadding={12} className={css.panel} aria-label={t('context.used')}>
        <div className={css.header}>
          {/* Empty sides collapse through `.headline:empty` so the locale that
              needs no leading (or trailing) text spends no header gap. */}
          <span className={css.headline}>{headBefore}</span>
          <span className={css.percent}>{reading}</span>
          <span className={css.headline}>{headAfter}</span>
          {/* `~`: usedTokens prefers projectedTokens, whose surface delta is
              heuristically repriced on top of the provider-anchored sample. */}
          <span className={css.figures}>
            {`${isCli ? '' : '~'}${formatTokens(context.usedTokens, t)} / ${formatTokens(context.contextWindow, t)}`}
          </span>
        </div>
        <div className={css.bar}>
          {segments.map(segment => (
            <div
              key={segment.key} data-context-part={segment.key}
              className={segment.color === undefined ? css.segment : `${css.segment} ${segment.color}`}
              style={{ width: `${segment.width}%` }}
            />
          ))}
        </div>
        {visibleBreakdown !== undefined && (
          <dl className={css.rows}>
            {ROWS.map(row => (
              <div key={row.key} className={css.row}>
                <dt>
                  <span className={`${css.swatch} ${row.color}`} aria-hidden />
                  {t(row.label)}
                </dt>
                <dd>{`~${formatTokens(visibleBreakdown[row.key], t)}`}</dd>
              </div>
            ))}
          </dl>
        )}
      </PopoverContent>
    </Popover>
  )
}
