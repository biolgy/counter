import type * as React from 'react'
import { Tabs as TabsPrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

/**
 * Root container for segmented tab views (e.g. Model Hub API / CLI Switch Tab).
 * @param props - Radix Tabs root props.
 * @returns Rendered tabs root.
 */
export function Tabs({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>): React.JSX.Element {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn('flex flex-col gap-3', className)}
      {...props}
    />
  )
}

/**
 * Segmented control bar containing {@link TabsTrigger} buttons.
 * @param props - Radix Tabs list props.
 * @returns Rendered tabs list.
 */
export function TabsList({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List>): React.JSX.Element {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        'bg-muted text-muted-foreground inline-flex h-9 w-fit items-center justify-center rounded-lg p-1',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Interactive tab trigger button.
 * @param props - Radix Tabs trigger props.
 * @returns Rendered tab trigger.
 */
export function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>): React.JSX.Element {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        'data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs focus-visible:ring-2 focus-visible:ring-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-[color,box-shadow,background-color] duration-150 outline-none disabled:pointer-events-none disabled:opacity-50 cursor-pointer [&_svg]:size-3.5',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Content panel associated with an active tab.
 * @param props - Radix Tabs content props.
 * @returns Rendered tab content container.
 */
export function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>): React.JSX.Element {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  )
}
