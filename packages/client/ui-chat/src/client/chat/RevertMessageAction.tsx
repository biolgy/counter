/** User-message action that rewinds the conversation before this message and prefills the composer for editing. */

import { useCallback, useState } from 'react'
import { Button, TooltipHint as Tooltip, Undo2 } from '@counter/ui/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './MessageIconActions.module.css'

/** Injected callback & visibility flag for reverting a durable user message. */
export interface RevertMessageActionInjected {
  readonly enabled: boolean
  readonly revertMessage: (messageId: MessageId) => Promise<void>
}

type RevertMessageActionProps = { readonly messageId: MessageId }
  & InjectFace<RevertMessageActionInjected>
  & { readonly t: ChatViewSlotProps['t'] }

/** Icon button seated beside Copy on durable user messages to revert and re-edit. */
export function RevertMessageAction({ messageId, enabled, revertMessage, t }: RevertMessageActionProps) {
  const [busy, setBusy] = useState(false)
  const onClick = useCallback(() => {
    if (busy) return
    setBusy(true)
    void revertMessage(messageId).finally(() => { setBusy(false) })
  }, [busy, messageId, revertMessage])

  if (!enabled) return null
  return (
    <Tooltip label={t('message.revertAndEdit')} side="bottom">
      <Button variant="ghost" size="icon"
        type="button"
        className={css.action}
        aria-label={t('message.revertAndEdit')}
        disabled={busy}
        onClick={onClick}
      >
        <Undo2 />
      </Button>
    </Tooltip>
  )
}
