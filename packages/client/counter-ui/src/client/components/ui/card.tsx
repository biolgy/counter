import type * as React from 'react'
import { cn } from '../../lib/utils.ts'

/**
 * Surface container card for grouped Counter content.
 * @param props - Standard `div` attributes.
 * @returns Rendered card container.
 */
export function Card({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card"
      className={cn(
        'bg-card text-card-foreground flex flex-col gap-4 rounded-xl border border-border py-5 shadow-xs',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Header layout row for a {@link Card}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card header.
 */
export function CardHeader({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-header"
      className={cn(
        'grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-5 has-data-[slot=card-action]:grid-cols-[1fr_auto]',
        className,
      )}
      {...props}
    />
  )
}

/**
 * Primary heading inside a {@link CardHeader}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card title.
 */
export function CardTitle({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-title"
      className={cn('leading-snug font-semibold tracking-tight text-sm', className)}
      {...props}
    />
  )
}

/**
 * Secondary description text inside a {@link CardHeader}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card description.
 */
export function CardDescription({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-description"
      className={cn('text-muted-foreground text-xs leading-relaxed', className)}
      {...props}
    />
  )
}

/**
 * Right-aligned action slot inside a {@link CardHeader}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card action container.
 */
export function CardAction({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-action"
      className={cn('col-start-2 row-span-2 row-start-1 self-start justify-self-end', className)}
      {...props}
    />
  )
}

/**
 * Main content body of a {@link Card}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card content container.
 */
export function CardContent({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-content"
      className={cn('px-5', className)}
      {...props}
    />
  )
}

/**
 * Footer action row of a {@link Card}.
 * @param props - Standard `div` attributes.
 * @returns Rendered card footer container.
 */
export function CardFooter({ className, ...props }: React.ComponentProps<'div'>): React.JSX.Element {
  return (
    <div
      data-slot="card-footer"
      className={cn('flex items-center px-5', className)}
      {...props}
    />
  )
}
