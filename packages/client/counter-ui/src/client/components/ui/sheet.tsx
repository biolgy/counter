/** Adapted from https://ui.shadcn.com/r/styles/new-york-v4/sheet.json (MIT). */
import type * as React from 'react'
import { Dialog as SheetPrimitive } from 'radix-ui'
import { X } from 'lucide-react'
import { cn } from '../../lib/utils.ts'
import { Button } from './button.tsx'

/**
 * shadcn/ui Sheet root backed by Radix Dialog.
 * @param props - Radix Dialog root props.
 * @returns The Sheet root element.
 */
function Sheet(props: React.ComponentProps<typeof SheetPrimitive.Root>): React.JSX.Element {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />
}

/**
 * Trigger element that opens its enclosing {@link Sheet}.
 * @param props - Radix Dialog trigger props.
 * @returns The Sheet trigger element.
 */
function SheetTrigger(props: React.ComponentProps<typeof SheetPrimitive.Trigger>): React.JSX.Element {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

/**
 * Close trigger element for its enclosing {@link Sheet}.
 * @param props - Radix Dialog close props.
 * @returns The Sheet close element.
 */
function SheetClose(props: React.ComponentProps<typeof SheetPrimitive.Close>): React.JSX.Element {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

/**
 * Backdrop overlay for {@link Sheet}.
 * @param props - Radix Dialog overlay props.
 * @returns The Sheet overlay element.
 */
function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>): React.JSX.Element {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        'fixed inset-0 z-[var(--counter-z-dialog,1200)] bg-black/35 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Animated slide-over Sheet content aligned to Counter motion tokens.
 * @param props - Content props, edge `side`, and optional close button settings.
 * @returns The portaled Sheet content element.
 */
function SheetContent({
  className,
  children,
  side = 'right',
  showCloseButton = true,
  closeLabel = 'Close',
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: 'top' | 'right' | 'bottom' | 'left'
  showCloseButton?: boolean
  closeLabel?: string
}): React.JSX.Element {
  return (
    <SheetPrimitive.Portal>
      <SheetOverlay />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        className={cn(
          'counter-portal-surface fixed z-[var(--counter-z-dialog,1200)] flex flex-col gap-4 border-border bg-card text-card-foreground shadow-xl transition ease-in-out outline-none data-[state=closed]:animate-out data-[state=closed]:duration-160 data-[state=open]:animate-in data-[state=open]:duration-200',
          side === 'right' && 'inset-y-0 right-0 h-full w-[min(92vw,420px)] border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right',
          side === 'left' && 'inset-y-0 left-0 h-full w-[min(92vw,360px)] border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left',
          side === 'top' && 'inset-x-0 top-0 h-auto border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top',
          side === 'bottom' && 'inset-x-0 bottom-0 h-auto border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom',
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={closeLabel}
              className="absolute top-3 right-3 size-7 rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </Button>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  )
}

/**
 * Sheet header section.
 * @param props - Div attributes.
 * @returns The Sheet header element.
 */
function SheetHeader({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-1 p-4 pb-0', className)} {...props} />
}

/**
 * Sheet footer section.
 * @param props - Div attributes.
 * @returns The Sheet footer element.
 */
function SheetFooter({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return <div data-slot="sheet-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />
}

/**
 * Accessible Sheet title.
 * @param props - Radix Dialog title props.
 * @returns The Sheet title element.
 */
function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>): React.JSX.Element {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('text-base font-semibold tracking-tight text-foreground', className)}
      {...props}
    />
  )
}

/**
 * Accessible Sheet description.
 * @param props - Radix Dialog description props.
 * @returns The Sheet description element.
 */
function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>): React.JSX.Element {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
}
