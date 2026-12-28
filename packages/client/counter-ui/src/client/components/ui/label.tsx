import type * as React from 'react'
import { Label as LabelPrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

/**
 * Accessible form label backed by Radix Label.
 * @param props - Radix label attributes.
 * @returns Rendered label element.
 */
export function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>): React.JSX.Element {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        'flex items-center gap-2 text-xs leading-none font-medium text-foreground select-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
        className,
      )}
      {...props}
    />
  )
}
