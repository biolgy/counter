/** Adapted from https://ui.shadcn.com/r/styles/new-york-v4/spinner.json (MIT). */
import { Loader2Icon } from 'lucide-react'
import type { ComponentProps, JSX } from 'react'
import { cn } from '../../lib/utils.ts'

/**
 * Decorative activity indicator paired with a localized status announcement.
 * @param props - SVG attributes, including the size and pause state.
 * @returns A static glyph when reduced motion is requested.
 */
export function Spinner({ className, ...props }: ComponentProps<'svg'>): JSX.Element {
  return <Loader2Icon aria-hidden="true" data-slot="spinner" className={cn('size-4 motion-safe:animate-spin', className)} {...props} />
}
