import type * as React from 'react'
import { AlertTriangle, WifiOff } from 'lucide-react'
import { Badge } from '../components/ui/badge.tsx'
import { Progress } from '../components/ui/progress.tsx'
import { cn } from '../lib/utils.ts'

/** Discriminated quota display state defined by develop.md Section 8.3. */
export type QuotaDisplayState =
  | { readonly kind: 'ratio'; readonly remainingPercent: number; readonly label: string; readonly cycle?: string }
  | { readonly kind: 'balance-only'; readonly amountText: string }
  | { readonly kind: 'estimated-cost'; readonly costText: string }
  | { readonly kind: 'stale'; readonly lastValueText: string; readonly updatedAt: string; readonly remainingPercent?: number }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'zero'; readonly label: string }

/** Props for {@link QuotaBarSample}. */
export interface QuotaBarSampleProps {
  /** Short name of the active model source (e.g. OpenAI, Anthropic, Codex CLI). */
  sourceLabel: string
  /** Current quota display state. */
  state: QuotaDisplayState
  /** Optional class override. */
  className?: string
}

/**
 * Single canonical sidebar-footer quota widget (develop.md Section 8.3).
 * Uses remaining-quota semantics for every ratio and hides the bar whenever no real ratio exists.
 * @param props - Active source label and discriminated quota state.
 * @returns Rendered sidebar footer quota block.
 */
export function QuotaBarSample({ sourceLabel, state, className }: QuotaBarSampleProps): React.JSX.Element {
  const showBar = state.kind === 'ratio' || state.kind === 'zero' || (state.kind === 'stale' && state.remainingPercent !== undefined)
  let barPercent = 0
  if (state.kind === 'ratio' || state.kind === 'stale') {
    barPercent = state.remainingPercent ?? 0
  }

  const isLow = state.kind === 'ratio' && state.remainingPercent <= 15
  const isZero = state.kind === 'zero'

  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-xs',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground truncate">{sourceLabel}</span>
        {state.kind === 'ratio' && (
          <span className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
            {isLow && <Badge variant="warning" className="px-1.5 py-0 text-[10px]">低额度</Badge>}
            <span className="font-medium">{state.label}</span>
          </span>
        )}
        {state.kind === 'balance-only' && (
          <span className="font-medium tabular-nums text-foreground">{state.amountText}</span>
        )}
        {state.kind === 'estimated-cost' && (
          <span className="inline-flex items-center gap-1 text-muted-foreground tabular-nums">
            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">估算成本</Badge>
            <span>{state.costText}</span>
          </span>
        )}
        {state.kind === 'stale' && (
          <span className="inline-flex items-center gap-1 text-warning tabular-nums">
            <AlertTriangle className="size-3" />
            <span>{state.lastValueText}</span>
            <span className="text-muted-foreground">· 过期 ({state.updatedAt})</span>
          </span>
        )}
        {state.kind === 'unavailable' && (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <WifiOff className="size-3" />
            <span>暂不可用</span>
          </span>
        )}
        {state.kind === 'zero' && (
          <span className="inline-flex items-center gap-1.5 text-destructive tabular-nums">
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">已耗尽</Badge>
            <span className="font-medium">{state.label}</span>
          </span>
        )}
      </div>

      {showBar && (
        <Progress
          value={barPercent}
          className="h-1.5"
          indicatorClassName={cn(
            isZero && 'bg-destructive',
            isLow && 'bg-warning',
            state.kind === 'stale' && 'bg-muted-foreground/60',
          )}
          aria-label={`${sourceLabel} 剩余额度 ${String(barPercent)}%`}
        />
      )}

      {state.kind === 'ratio' && state.cycle !== undefined && (
        <div className="text-[11px] text-muted-foreground">剩余口径 · {state.cycle}</div>
      )}
    </div>
  )
}
