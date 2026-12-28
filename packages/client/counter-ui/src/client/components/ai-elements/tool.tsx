/** Adapted from https://registry.ai-sdk.dev/tool.json (MIT) for controlled desktop tool events. */
import type { ComponentProps, JSX } from 'react'
import { cn } from '../../lib/utils.ts'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.tsx'

/**
 * Preserve per-call expansion state across streaming updates and conversation switches.
 * @param props - Controlled disclosure state and the tool's header and details.
 * @returns A compact, full-width AI Elements tool.
 */
export function Tool({ className, ...props }: ComponentProps<typeof Collapsible>): JSX.Element {
  return <Collapsible className={cn('not-prose w-full min-w-0', className)} {...props} />
}

export { CollapsibleTrigger as ToolHeader, CollapsibleContent as ToolContent }
