/** Adapted from https://ui.shadcn.com/r/styles/new-york-v4/resizable.json (MIT) for react-resizable-panels v4. */
import type * as React from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { GripVertical } from 'lucide-react'
import { cn } from '../../lib/utils.ts'

/**
 * Resizable layout container backed by `react-resizable-panels` v4.
 * @param props - Group props including `orientation` (`horizontal` | `vertical`).
 * @returns The resizable panel group element.
 */
function ResizablePanelGroup({
  className,
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<typeof Group>): React.JSX.Element {
  return (
    <Group
      data-slot="resizable-panel-group"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        'flex h-full w-full min-h-0 min-w-0 data-[orientation=vertical]:flex-col',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Individual resizable panel inside {@link ResizablePanelGroup}.
 * @param props - Panel props including `defaultSize`, `minSize`, and `maxSize`.
 * @returns The resizable panel element.
 */
function ResizablePanel({
  className,
  ...props
}: React.ComponentProps<typeof Panel>): React.JSX.Element {
  return (
    <Panel
      data-slot="resizable-panel"
      className={cn('min-h-0 min-w-0', className)}
      {...props}
    />
  )
}

/**
 * Draggable divider handle between two {@link ResizablePanel} elements.
 * @param props - Separator props and optional `withHandle` grip indicator.
 * @returns The resizable handle element.
 */
function ResizableHandle({
  withHandle,
  className,
  ...props
}: React.ComponentProps<typeof Separator> & {
  withHandle?: boolean
}): React.JSX.Element {
  return (
    <Separator
      data-slot="resizable-handle"
      className={cn(
        'relative flex w-px shrink-0 items-center justify-center bg-border transition-colors duration-140 outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-2 after:-translate-x-1/2 hover:bg-signal/50 focus-visible:bg-signal focus-visible:ring-1 focus-visible:ring-ring data-[separator=active]:bg-signal',
        className,
      )}
      {...props}
    >
      {withHandle && (
        <div className="z-10 flex h-6 w-3 items-center justify-center rounded-sm border border-border bg-card text-muted-foreground shadow-xs">
          <GripVertical className="size-2.5" />
        </div>
      )}
    </Separator>
  )
}

export { ResizablePanelGroup, ResizablePanel, ResizableHandle }
