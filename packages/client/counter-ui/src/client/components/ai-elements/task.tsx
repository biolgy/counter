// Adapted from Vercel AI Elements Task (Apache-2.0).
// Counter uses a keyboard-accessible trigger and compact spacing without slide animations for stable asset anchors.
import { Button } from '../ui/button.tsx'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible.tsx'
import { cn } from '../../lib/utils.ts'
import { ChevronDownIcon, SearchIcon } from 'lucide-react'
import type { ComponentProps } from 'react'

/** Properties for TaskItem. */
export type TaskItemProps = ComponentProps<'div'>

/**
 * AI Elements TaskItem for a collapsible group of work items.
 * @param props - Content and presentation properties.
 * @returns The rendered TaskItem element.
 */
export const TaskItem = ({ children, className, ...props }: TaskItemProps) => (
  <div className={cn('text-muted-foreground text-sm', className)} {...props}>
    {children}
  </div>
)

/** Properties for Task. */
export type TaskProps = ComponentProps<typeof Collapsible>

/**
 * AI Elements Task for a collapsible group of work items.
 * @param props - Content and presentation properties.
 * @returns The rendered Task element.
 */
export const Task = ({
  defaultOpen = true,
  className,
  ...props
}: TaskProps) => (
  <Collapsible className={cn(className)} defaultOpen={defaultOpen} {...props} />
)

/** Properties for TaskTrigger. */
export type TaskTriggerProps = ComponentProps<typeof CollapsibleTrigger> & {
  /** Phase title for the default trigger. */
  title: string
}

/**
 * AI Elements TaskTrigger for a collapsible group of work items.
 * @param props - Content and presentation properties.
 * @returns The rendered TaskTrigger element.
 */
export const TaskTrigger = ({
  children,
  className,
  title,
  ...props
}: TaskTriggerProps) => (
  <CollapsibleTrigger asChild className={cn('group', className)} {...props}>
    {children ?? (
      <Button type="button" variant="ghost" className="h-auto min-h-9 w-full min-w-0 justify-start whitespace-normal text-left text-muted-foreground">
        <SearchIcon className="size-4" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
        <ChevronDownIcon className="size-4 transition-transform group-data-[state=open]:rotate-180" />
      </Button>
    )}
  </CollapsibleTrigger>
)

/** Properties for TaskContent. */
export type TaskContentProps = ComponentProps<typeof CollapsibleContent>

/**
 * AI Elements TaskContent for a collapsible group of work items.
 * @param props - Content and presentation properties.
 * @returns The rendered TaskContent element.
 */
export const TaskContent = ({
  children,
  className,
  ...props
}: TaskContentProps) => (
  <CollapsibleContent
    className={cn(
      'text-popover-foreground outline-none',
      className,
    )}
    {...props}
  >
    <div className="ml-2 space-y-1.5 border-l border-border pl-2">
      {children}
    </div>
  </CollapsibleContent>
)
