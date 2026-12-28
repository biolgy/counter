import type * as React from 'react'
import { Progress as ProgressPrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

/** Props for {@link Progress}. */
export interface ProgressProps extends React.ComponentProps<typeof ProgressPrimitive.Root> {
  /** Optional class override for the filled indicator bar. */
  indicatorClassName?: string
}

/**
 * Linear progress bar backed by Radix Progress.
 * @param props - Radix Progress root props plus optional `indicatorClassName`.
 * @returns Rendered progress bar.
 */
export function Progress({
  className,
  indicatorClassName,
  value,
  ...props
}: ProgressProps): React.JSX.Element {
  const clamped = Math.max(0, Math.min(100, value ?? 0))
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={clamped}
      className={cn(
        'bg-secondary relative h-2 w-full overflow-hidden rounded-full',
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn(
          'bg-primary h-full w-full flex-1 transition-transform duration-150',
          indicatorClassName,
        )}
        style={{ transform: `translateX(-${String(100 - clamped)}%)` }}
      />
    </ProgressPrimitive.Root>
  )
}
