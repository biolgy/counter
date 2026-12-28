import type * as React from 'react'
import { cn } from '../lib/utils.ts'

/** Props for {@link ContextRing}. */
export interface ContextRingProps {
  /** Context usage ratio from 0 to 100; omit when unknown. */
  percent?: number
  /** Whether the value is an estimate rather than provider-metered. */
  estimated?: boolean
  /** Ring outer diameter in pixels. */
  size?: number
  /** Optional class override. */
  className?: string
}

/**
 * Circular context-window occupancy indicator for a single agent session instance.
 * Renders a neutral dashed track when occupancy is unknown instead of fabricating a number.
 * @param props - Usage percentage, estimate flag, and size.
 * @returns Accessible SVG context ring with numeric label.
 */
export function ContextRing({
  percent,
  estimated = false,
  size = 20,
  className,
}: ContextRingProps): React.JSX.Element {
  const strokeWidth = 2.2
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const known = percent !== undefined && Number.isFinite(percent)
  const clamped = known ? Math.max(0, Math.min(100, percent)) : 0
  const offset = circumference - (clamped / 100) * circumference

  let toneClass = 'text-primary'
  if (!known) toneClass = 'text-muted-foreground'
  else if (clamped >= 80) toneClass = 'text-destructive'
  else if (clamped >= 60) toneClass = 'text-warning'

  let label: string
  let displayText = '—'
  if (!known) {
    label = '上下文未知'
  } else {
    label = `${estimated ? '约 ' : ''}${String(Math.round(clamped))}%`
    displayText = `${estimated ? '~' : ''}${String(Math.round(clamped))}%`
  }

  return (
    <span
      className={cn('inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground', className)}
      title={label}
      aria-label={label}
    >
      <svg width={size} height={size} viewBox={`0 0 ${String(size)} ${String(size)}`} className="-rotate-90 shrink-0">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeDasharray={known ? undefined : '2.5 2.5'}
          className="text-border"
        />
        {known && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className={cn('transition-[stroke-dashoffset] duration-150', toneClass)}
          />
        )}
      </svg>
      <span>{displayText}</span>
    </span>
  )
}
