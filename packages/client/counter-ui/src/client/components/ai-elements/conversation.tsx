/** Desktop subset of AI Elements message and prompt-input (MIT). Keep Lexical as the only input owner. */
import type { ComponentProps, JSX } from 'react'
import { ArrowUp, LoaderCircle, Play, Square } from 'lucide-react'
import { Button, type ButtonProps } from '../ui/button.tsx'
import { cn } from '../../lib/utils.ts'

type Region = ComponentProps<'div'>

/**
 * Keep the transcript role on the existing row so virtual scrolling measures one box.
 * @param props - Message role and row attributes.
 * @returns Role-specific message group.
 */
export function Message({ from, className, ...props }: Region & { from: 'user' | 'assistant' }): JSX.Element {
  return <div data-slot="message" className={cn('group flex w-full min-w-0 flex-col',
    from === 'user' ? 'is-user ml-auto max-w-[95%] items-end' : 'is-assistant text-foreground', className)} {...props} />
}

/**
 * Group related actions without introducing a form submit path.
 * @param props - Toolbar attributes including the layout observer ref.
 * @returns Composer tools row.
 */
export function PromptInputTools({ className, ...props }: Region): JSX.Element {
  return <div data-slot="prompt-input-tools" className={cn('flex items-center gap-1', className)} {...props} />
}

/**
 * Bind an accessory to the editor's command surface.
 * @param props - Button attributes and command handlers.
 * @returns Compact action.
 */
export function PromptInputButton(props: ButtonProps): JSX.Element {
  return <Button variant="ghost" size="icon" type="button" {...props} />
}

/**
 * Display the action selected by the session's submission policy.
 * @param props - Current action, accessible label and editor-owned click handler.
 * @returns A single action with no implicit form submission.
 */
export function PromptInputSubmit({ action, ...props }: ButtonProps & {
  action: 'send' | 'pending' | 'stop' | 'retry'
}): JSX.Element {
  return (
    <PromptInputButton variant="default" data-action={action} {...props}>
      {action === 'stop' ? <Square className="size-3 fill-current" />
        : action === 'pending' ? <LoaderCircle className="motion-safe:animate-spin" />
          : action === 'retry' ? <Play className="size-3.5 fill-current" /> : <ArrowUp strokeWidth={2.3} />}
    </PromptInputButton>
  )
}

/**
 * Contain user text without clipping selections, attachment references or inline actions.
 * @param props - Role-specific content layout and selection attributes.
 * @returns A width-limited message body.
 */
export function MessageContent({ className, ...props }: Region): JSX.Element {
  return <div data-slot="message-content" className={cn('flex w-fit min-w-0 max-w-full flex-col gap-2 text-foreground', className)} {...props} />
}
