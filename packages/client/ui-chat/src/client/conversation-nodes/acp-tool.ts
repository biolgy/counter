import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { chatNode } from './common.ts'

/** View payload for one projected native CLI tool card (`acp/tool-event`). */
export interface AcpToolChatData {
  readonly callId: string
  readonly kind?: string
  readonly name?: string
  readonly title?: string
  readonly command?: string
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'denied'
  readonly exitCode?: number | null
  readonly locations: readonly { readonly path: string; readonly line?: number }[]
  readonly contentText?: string
  readonly argsRaw?: string
  readonly meta?: Record<string, unknown>
  readonly timestamp: number
  readonly anchorSeq: number
}

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Native CLI tool invocation projected from `acp/tool-event` (outside API surface). */
    'acp-tool': AcpToolChatData
  }
}

function foldEvent(prev: AcpToolChatData | undefined, match: ConversationMatch): AcpToolChatData | undefined {
  if (match.event.type !== 'acp/tool-event') return prev
  const ev = match.event as SessionEvent<'acp/tool-event'>
  const d = ev.data
  const kind = d.kind ?? prev?.kind
  const name = d.name ?? prev?.name
  const title = d.title ?? prev?.title
  const command = d.command ?? prev?.command
  const exitCode = d.exitCode !== undefined ? d.exitCode : prev?.exitCode
  const contentText = d.contentText ?? prev?.contentText
  const argsRaw = d.argsRaw ?? prev?.argsRaw
  const meta = d.meta ?? prev?.meta
  return {
    callId: d.callId,
    ...kind === undefined ? {} : { kind },
    ...name === undefined ? {} : { name },
    ...title === undefined ? {} : { title },
    ...command === undefined ? {} : { command },
    status: d.status,
    ...exitCode === undefined ? {} : { exitCode },
    locations: d.locations !== undefined && d.locations.length > 0 ? d.locations : (prev?.locations ?? []),
    ...contentText === undefined ? {} : { contentText },
    ...argsRaw === undefined ? {} : { argsRaw },
    ...meta === undefined ? {} : { meta },
    timestamp: d.timestamp,
    anchorSeq: prev?.anchorSeq ?? ev.seq,
  }
}

const RICH_CARD_TOOL_NAMES = new Set(['design_publish', 'subagent', 'flow_parallel', 'flow_delegate'])

const acpToolDefinition: ConversationNodeDefinition<AcpToolChatData> = {
  kind: 'acp-tool',
  target: 'chat',
  match: (event) => {
    if (event.type !== 'acp/tool-event') return null
    return { id: event.data.callId, role: 'start' }
  },
  start: (_context, match) => {
    const folded = foldEvent(undefined, match)
    if (folded === undefined) throw new Error('acp-tool start requires acp/tool-event')
    return folded
  },
  update: (context, match) => foldEvent(context.state, match) ?? context.state,
  publication: () => 'immediate',
  buildViewNode: (context: ConversationNodeContext<AcpToolChatData>) => {
    const data = context.state
    if (data === undefined) return null
    // Promote Counter deliverable/orchestration cards (`meta !== undefined`) outside the
    // folded `turn-process` thinking block so users see them directly in the chat stream.
    const isRichCard = data.meta !== undefined && data.name !== undefined && RICH_CARD_TOOL_NAMES.has(data.name)
    return chatNode(context, 'acp-tool', data.anchorSeq, data, {
      ...isRichCard ? { groupTree: 'turn' } : {},
    })
  },
}

/**
 * Register the projected native CLI tool card node (`acp/tool-event`).
 * @param ctx - owning UI Conversation context.
 */
export function registerAcpToolConversationNode(ctx: Context): void {
  const match = acpToolDefinition.match.bind(acpToolDefinition)
  ctx.uiConversation.events.register({
    ...acpToolDefinition,
    match: { 'acp/tool-event': match },
  })
}
