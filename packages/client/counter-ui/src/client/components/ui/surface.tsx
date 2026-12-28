/** Shared floating overlay surface styled with Counter popover tokens and z-index layers. */
import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '../../lib/utils.ts'

/** Props for {@link FloatingSurface}. */
export interface FloatingSurfaceProps extends ComponentPropsWithoutRef<'div'> {
  /** Use compact corner radius matching dense action menus. */
  readonly compact?: boolean
}

/**
 * Render a floating popover or menu surface without coupling callers to legacy backing portals.
 * Preserves native div attributes, refs, and caller-owned positioning styles.
 */
export const FloatingSurface = forwardRef<HTMLDivElement, FloatingSurfaceProps>(function FloatingSurface({
  compact = false, className, ...props
}, ref) {
  return (
    <div
      {...props}
      ref={ref}
      className={cn(
        'z-[var(--counter-z-popover)] border border-border bg-popover/95 text-popover-foreground shadow-lg backdrop-blur-md motion-reduce:transition-none',
        compact ? 'rounded-lg' : 'rounded-xl',
        className,
      )}
    />
  )
})
