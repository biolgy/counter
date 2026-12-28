import type * as React from 'react'
import { Popover as PopoverPrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

/**
 * Root controller for an anchored floating popover surface.
 * @param props - Radix Popover root props.
 * @returns Rendered popover root.
 */
export function Popover(
  props: React.ComponentProps<typeof PopoverPrimitive.Root>,
): React.JSX.Element {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

/**
 * Element that opens or toggles its enclosing {@link Popover}.
 * @param props - Radix Popover trigger props.
 * @returns Rendered popover trigger.
 */
export function PopoverTrigger(
  props: React.ComponentProps<typeof PopoverPrimitive.Trigger>,
): React.JSX.Element {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

/**
 * Optional anchor override for positioning {@link PopoverContent}.
 * @param props - Radix Popover anchor props.
 * @returns Rendered popover anchor.
 */
export function PopoverAnchor(
  props: React.ComponentProps<typeof PopoverPrimitive.Anchor>,
): React.JSX.Element {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

/**
 * Portaled floating popover panel styled with Counter's restrained elevation and surface tokens.
 * @param props - Radix Popover content props including `align` and `sideOffset`.
 * @returns Rendered portaled popover content.
 */
export function PopoverContent({
  className,
  align = 'center',
  sideOffset = 8,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content>): React.JSX.Element {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'counter-popover-content bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-[var(--counter-z-popover,1300)] w-72 origin-(--radix-popover-content-transform-origin) rounded-xl border border-border/90 p-0 outline-none',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}
