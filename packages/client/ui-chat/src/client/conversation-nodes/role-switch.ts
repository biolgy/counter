import type { Context } from '@deepseek-ai/cordis'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { chatNode } from './common.ts'

type SwitchData = Extract<SessionEvent, { type: 'counter/role-switch' }>['data']

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    'role-switch': SwitchData
  }
}

const definition: ConversationNodeDefinition<{ data: SwitchData; anchorSeq: number }> = {
  kind: 'role-switch',
  target: 'chat',
  match: event => event.type === 'counter/role-switch' ? { id: event.data.id, role: 'start' } : null,
  start: (_, { event }) => {
    if (event.type !== 'counter/role-switch') throw new Error('Expected a Flow transition')
    return { data: event.data, anchorSeq: event.seq }
  },
  update: context => context.state,
  publication: () => 'immediate',
  buildViewNode: context => context.state === undefined ? null
    : chatNode(context, 'role-switch', context.state.anchorSeq, context.state.data, { groupTree: 'turn' }),
}

export function registerRoleSwitchConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register({
    ...definition,
    match: { 'counter/role-switch': definition.match.bind(definition) },
  })
}
