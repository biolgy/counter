import type * as React from 'react'
import { Accordion as AccordionPrimitive } from 'radix-ui'
import { ChevronDown } from 'lucide-react'
import { cn } from '../../lib/utils.ts'

/**
 * Vertically stacked interactive disclosure group backed by Radix Accordion.
 * @param props - Radix Accordion root props (`type="single"` or `"multiple"`).
 * @returns Rendered accordion root.
 */
export function Accordion(
  props: React.ComponentProps<typeof AccordionPrimitive.Root>,
): React.JSX.Element {
  return <AccordionPrimitive.Root data-slot="accordion" {...props} />
}

/**
 * Single collapsible section inside an {@link Accordion}.
 * @param props - Radix Accordion item props.
 * @returns Rendered accordion item container.
 */
export function AccordionItem({
  className,
  ...props
}: React.ComponentProps<typeof AccordionPrimitive.Item>): React.JSX.Element {
  return (
    <AccordionPrimitive.Item
      data-slot="accordion-item"
      className={cn('border-b border-border last:border-b-0', className)}
      {...props}
    />
  )
}

/**
 * Interactive heading button that expands or collapses its {@link AccordionItem}
 * with the standard shadcn/ui rotating chevron indicator.
 * @param props - Radix Accordion trigger props.
 * @returns Rendered accordion trigger wrapped in a Radix header.
 */
export function AccordionTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof AccordionPrimitive.Trigger>): React.JSX.Element {
  return (
    <AccordionPrimitive.Header className="flex">
      <AccordionPrimitive.Trigger
        data-slot="accordion-trigger"
        className={cn(
          'focus-visible:border-ring focus-visible:ring-ring/50 flex flex-1 cursor-pointer items-center justify-between gap-3 py-3 text-left text-sm font-medium transition-all outline-none focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-50 [&[data-state=open]>svg]:rotate-180',
          className,
        )}
        {...props}
      >
        {children}
        <ChevronDown className="text-muted-foreground pointer-events-none size-4 shrink-0 transition-transform duration-200" />
      </AccordionPrimitive.Trigger>
    </AccordionPrimitive.Header>
  )
}

/**
 * Collapsible body region animated via official shadcn/ui `--radix-accordion-content-height` keyframes.
 * @param props - Radix Accordion content props.
 * @returns Rendered animated accordion content panel.
 */
export function AccordionContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof AccordionPrimitive.Content>): React.JSX.Element {
  return (
    <AccordionPrimitive.Content
      data-slot="accordion-content"
      className="data-[state=closed]:animate-accordion-up data-[state=open]:animate-accordion-down overflow-hidden text-sm"
      {...props}
    >
      <div className={cn('pt-0 pb-4', className)}>{children}</div>
    </AccordionPrimitive.Content>
  )
}
