/**
 * shadcn/ui ChartContainer, adapted from the new-york-v4 chart registry.
 * Only the responsive chart and scoped color tokens are used by the desktop client.
 * @module @counter/ui/chart
 */
import type * as React from 'react'
import { ResponsiveContainer } from 'recharts'
import { cn } from '../../lib/utils.ts'

/** Series labels and colors scoped to this chart. Use theme variables for light and dark values. */
export type ChartConfig = Record<string, { label?: React.ReactNode; color?: string }>

/**
 * Size a Recharts plot and supply the shadcn series color variables.
 * @param props - Container attributes, series configuration, initial size and plot.
 * @returns Chart with local CSS variables and a responsive viewport.
 */
export function ChartContainer({
  className,
  children,
  config,
  initialDimension = { width: 320, height: 200 },
  style,
  ...props
}: React.ComponentProps<'div'> & {
  config: ChartConfig
  children: React.ComponentProps<typeof ResponsiveContainer>['children']
  initialDimension?: { width: number; height: number }
}): React.JSX.Element {
  const colors = Object.fromEntries(Object.entries(config).map(([key, series]) => [`--color-${key}`, series.color]))
  return (
    <div
      data-slot="chart"
      className={cn('flex aspect-video justify-center text-xs [&_.recharts-surface]:outline-hidden', className)}
      style={{ ...colors, ...style }}
      {...props}
    >
      <ResponsiveContainer initialDimension={initialDimension}>{children}</ResponsiveContainer>
    </div>
  )
}
