/** Counter model sources, sidebar quota, conversation cards and project panels. */
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
// Type-only: pulls the shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (settings/credentials invalidations ride the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { ModelsSection } from './ModelsSection.tsx'
import type { ModelsSectionInjected } from './ModelsSection.tsx'
import { CounterSidebarQuota, type CounterSidebarQuotaProps } from './CounterSidebarQuota.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { CounterNavigation, CounterWorkspace, FLOW_PANEL, TIMELINE_PANEL } from './CounterWorkspace.tsx'
import {
  COUNTER_ATLAS_QUERY_TOOL_NAME,
  COUNTER_FLOW_DELEGATE_TOOL_NAME,
  CounterAtlasQueryCard,
  CounterDelegationCard,
} from './CounterDelegationCard.tsx'
import {
  COUNTER_FLOW_PARALLEL_TOOL_NAME,
  CounterParallelGroupCard,
} from './CounterParallelGroupCard.tsx'
import {
  COUNTER_DESIGN_PUBLISH_TOOL_NAME,
  CounterDesignCard,
} from './CounterDesignCard.tsx'
import {
  COUNTER_SUBAGENT_TOOL_NAME,
  CounterSubagentCard,
} from './CounterSubagentCard.tsx'
import {
  COUNTER_DESIGN_KIND,
  COUNTER_DESIGN_TAB_ID,
  CounterDesignIcon,
  CounterDesignLibrary,
  CounterDesignTabTitle,
} from './CounterDesignPanel.tsx'
import { ModelsSettingsStore } from './store.ts'
import { registerCounterCliCommandSource } from './counter-cli-commands.ts'
import { registerCounterMountReferenceSource } from './counter-mount-references.ts'
import { createModelsOperations } from './operations.ts'
import { createSettingsSchemaOperations } from './schema-operations.ts'
import { de, en, es, fr, ja, pt, ru, zh, type ModelsKey } from './locales.ts'
import type { ModelsConfig } from '../types.ts'

export type { ModelsSectionInjected, ModelsSectionProps } from './ModelsSection.tsx'
export type { ModelsFooterOwnerProps, ProviderCardExtrasOwnerProps } from './slot-contract.ts'
export type { ModelsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Counter model hub and project panel copy. */
    'settings.models': ModelsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.models'

export type {
  ModelsSettingsState, ProviderDirectoryEntry, ProviderRow,
} from './store.ts'
export type { ModelDiscoveryOutcome, ModelsOperations, SettingsWriteOutcome } from './operations.ts'

/**
 * Refetch the page snapshot only after its first load: an unopened Models
 * page must not fetch on background invalidations.
 * @param controller - the page store.
 */
export function refreshIfLoaded(controller: ModelsSettingsStore): void {
  if (controller.store.getSnapshot().status === 'idle') return
  void controller.load()
}

/**
 * Required services (cordis fiber inject). The target slot is declared by
 * ui-settings' apply, whose activation order relative to this one is NOT
 * constrained; registration depends on each slot through `slots.inject()`.
 */
export const inject = [
  'slots', 'locale', 'remote', 'remote.credentials', 'remote.llm', 'remote.settings',
  'configForms', 'settingsSchema',
]

/**
 * Register the Models section once the `settings.section` declaration is on
 * the ledger, wire its store to the connection, and keep it fresh on every
 * pushed invalidation (settings, credentials, or provider topology).
 * @param ctx - client root context.
 * @param _config - Accepted for existing host profiles.
 */
export function apply(ctx: ClientContext, _config: SyncedConfig<ModelsConfig>): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-models: copy dictionaries')

  const schema = createSettingsSchemaOperations(ctx.settingsSchema)
  // Bound once here, where the Remote namespaces are declared in this plugin's
  // own `inject`; the cards receive callbacks and never a context.
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, schema, ctx.configForms.describe())
  // Registration-time text (the nav label thunk) and the inject faces share
  // one bound translate; copy freshness rides the locale revision.
  const t = ctx.locale.bind(NS) as ModelsSectionInjected['t']
  const openCliBridge = (commandHint?: string): void => {
    const trimmed = commandHint?.trim() ?? ''
    const prompt = t('hubCliBridgePrompt').replace('{command}', () => JSON.stringify(trimmed))
    const uiWorkspace = (ctx as { get(name: string): unknown }).get('uiWorkspace') as
      | { startSession: (workspaceId?: undefined, options?: { prompt?: string; whenDraftExists?: 'append' | 'replace' }) => void }
      | undefined
    const layout = (ctx as { get(name: string): unknown }).get('layout') as
      | { selectPanel: (id: string | null) => void }
      | undefined
    layout?.selectPanel(null)
    uiWorkspace?.startSession(undefined, { prompt, whenDraftExists: 'append' })
  }
  const injected = (): ModelsSectionInjected => ({
    controller,
    hooks: { snapshot: controller.store },
    operations,
    schema,
    t,
    onOpenCliBridge: openCliBridge,
  })

  // Pushed invalidations converge every open surface without polling.
  ctx.effect(() => {
    const refreshModels = (): void => { refreshIfLoaded(controller) }
    const disposers = [
      ctx.remote.$on('settings/document-updated', () => { refreshModels() }),
      ctx.remote.$on('credentials/record-updated', refreshModels),
      ctx.remote.$on('credentials/reference-updated', refreshModels),
      ctx.remote.$on('llm/adapters-updated', refreshModels),
      ctx.on('connection/reset', refreshModels),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'ui-settings-models: pushed invalidations')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'models',
    order: 10,
    label: () => t('nav'),
    inject: injected,
    children: {
      'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
      'settings.models.footer': { kind: 'list', scope: 'root' },
    },
  }, ModelsSection))

  // Mount live Counter quota widget into the left sidebar footer when the sidebar slot is present.
  ctx.inject(['sessions', 'modelDirectories', 'slots'], (scope) => {
    const modelStore: CounterSidebarQuotaProps['modelStore'] = (id) => {
      if (!scope.sessions.scope(id) || !scope.sessions.binding(id)) return undefined
      return scope.modelDirectories.directoryFor(id).store
    }
    scope.slots.inject('sidebar.footer.action' as never, () => scope.slots.register({
      name: 'sidebar.footer.action' as never,
      id: 'counter-sidebar-quota',
      order: -10,
      inject: () => ({ t, modelStore }),
    } as never, CounterSidebarQuota as never))
  })

  ctx.inject(['layout', 'slots', 'sessions'], (scope) => {
    const appendDraft = (id: Parameters<typeof scope.sessions.binding>[0], text: string): boolean => {
      const binding = scope.sessions.binding(id)
      const input = binding?.ctx.get('conversation')?.input
      if (!binding || !input) return false
      const result = input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
      if (result !== 'applied') return false
      scope.layout.selectPanel(null)
      return true
    }
    const onWorkspaceCreated = (workspaceId: string): void => {
      const uiWorkspace = (ctx as { get(name: string): unknown }).get('uiWorkspace') as {
        openWorkspace?: (id: string) => Promise<void>
      } | undefined
      const workspaces = (ctx as { get(name: string): unknown }).get('workspaces') as {
        list?: {
          getSnapshot(): { items: readonly { workspaceId: string }[] }
          subscribe(listener: () => void): () => void
        }
      } | undefined
      const openNow = (): void => { void uiWorkspace?.openWorkspace?.(workspaceId) }
      const list = workspaces?.list
      if (list === undefined || list.getSnapshot().items.some(item => item.workspaceId === workspaceId)) {
        openNow()
        return
      }
      let settled = false
      const timer = window.setTimeout(() => {
        if (settled) return
        settled = true
        unsub()
        openNow()
      }, 2_000)
      const unsub = list.subscribe(() => {
        if (settled || !list.getSnapshot().items.some(item => item.workspaceId === workspaceId)) return
        settled = true
        window.clearTimeout(timer)
        unsub()
        openNow()
      })
    }
    const workspaceTitleForRoot = (root: string): string | undefined => {
      const workspaces = (ctx as { get(name: string): unknown }).get('workspaces') as {
        list?: { getSnapshot(): { items: readonly { path: string; title: string }[] } }
      } | undefined
      const match = workspaces?.list?.getSnapshot().items.find(item => item.path === root)
      return match?.title.trim() || undefined
    }
    scope.slots.inject('shell.navigation', () => scope.slots.register({
      name: 'shell.navigation',
      inject: () => ({
        translate: t,
        appendDraft,
        select: scope.layout.selectPanel.bind(scope.layout),
        onWorkspaceCreated,
        workspaceTitleForRoot,
      }),
    }, CounterNavigation))
    for (const key of [TIMELINE_PANEL, FLOW_PANEL]) {
      scope.slots.inject('main', () => scope.slots.register({
        name: 'main', key, inject: () => ({ translate: t, panel: key, appendDraft }),
      }, CounterWorkspace))
    }
  })

  ctx.inject(['sidebarRightTabs' as never], (rightCtx) => {
    const tabsRegistry = (rightCtx as {
      get(name: string): { register(def: Record<string, unknown>): () => void } | undefined
    }).get('sidebarRightTabs')
    if (tabsRegistry === undefined) return

    rightCtx.effect(() => tabsRegistry.register({
      id: COUNTER_DESIGN_TAB_ID,
      kind: COUNTER_DESIGN_KIND,
      priority: 'builtin',
      title: () => t('designTabTitle'),
      guide: [{
        id: 'counter-design',
        order: 6,
        title: () => t('designTabTitle'),
        description: () => t('designGuideDescription'),
        icon: CounterDesignIcon,
      }],
    }), 'counter: right-sidebar design tab type')

    rightCtx.effect(() => rightCtx.slots.inject('sidebar.right.pane.tab' as never, () => rightCtx.slots.register({
      name: 'sidebar.right.pane.tab' as never,
      key: COUNTER_DESIGN_TAB_ID,
      inject: () => ({ t }),
    } as never, CounterDesignLibrary as never)), 'counter: right-sidebar design tab body')

    rightCtx.effect(() => rightCtx.slots.inject('sidebar.right.pane.tab.title' as never, () => rightCtx.slots.register({
      name: 'sidebar.right.pane.tab.title' as never,
      key: COUNTER_DESIGN_TAB_ID,
      inject: () => ({ t }),
    } as never, CounterDesignTabTitle as never)), 'counter: right-sidebar design tab title')
  })

  // Render Counter `flow_delegate` tool calls inside the Main chat flow using pure shadcn/ui Card + Accordion.
  ctx.slots.inject('tool.call.toolview' as never, () => ctx.slots.register({
    name: 'tool.call.toolview' as never,
    key: COUNTER_FLOW_DELEGATE_TOOL_NAME,
    inject: () => ({ t, inspect: (id: string) => {
      sessionStorage.setItem('counter.flow.attempt', id)
      ctx.layout.selectPanel(FLOW_PANEL)
    } }),
  } as never, CounterDelegationCard as never))

  // Render Counter `atlas_query` calls (full Atlas AI card for `op: "ask"`, compact row for atomic ops).
  ctx.slots.inject('tool.call.toolview' as never, () => ctx.slots.register({
    name: 'tool.call.toolview' as never,
    key: COUNTER_ATLAS_QUERY_TOOL_NAME,
    inject: () => ({ t }),
  } as never, CounterAtlasQueryCard as never))

  // Render Counter `flow_parallel` tool calls as collapsible shadcn/ui parallel DAG cards with per-branch retry.
  ctx.slots.inject('tool.call.toolview' as never, () => ctx.slots.register({
    name: 'tool.call.toolview' as never,
    key: COUNTER_FLOW_PARALLEL_TOOL_NAME,
    inject: () => ({ t }),
  } as never, CounterParallelGroupCard as never))

  // Render Counter `design_publish` tool calls inside chat as live sandboxed shadcn/ui Design Cards.
  ctx.slots.inject('tool.call.toolview' as never, () => ctx.slots.register({
    name: 'tool.call.toolview' as never,
    key: COUNTER_DESIGN_PUBLISH_TOOL_NAME,
    inject: () => ({ t }),
  } as never, CounterDesignCard as never))

  // Render Counter `subagent` (`fork` / `fork_parallel` / `spawn`) runs in API chats too.
  ctx.slots.inject('tool.call.toolview' as never, () => ctx.slots.register({
    name: 'tool.call.toolview' as never,
    key: COUNTER_SUBAGENT_TOOL_NAME,
    priority: -10,
  } as never, CounterSubagentCard as never))

  // Mirror Counter rich cards onto `conversation.chat.acp-tool.view` so native CLI MCP calls
  // render the exact same Design / Fork / Parallel / Delegation / Atlas cards as API chats.
  ctx.slots.inject('conversation.chat.acp-tool.view' as never, function* () {
    yield ctx.slots.register({
      name: 'conversation.chat.acp-tool.view' as never,
      key: COUNTER_DESIGN_PUBLISH_TOOL_NAME,
      inject: () => ({ t }),
    } as never, CounterDesignCard as never)
    yield ctx.slots.register({
      name: 'conversation.chat.acp-tool.view' as never,
      key: COUNTER_SUBAGENT_TOOL_NAME,
    } as never, CounterSubagentCard as never)
    yield ctx.slots.register({
      name: 'conversation.chat.acp-tool.view' as never,
      key: COUNTER_FLOW_PARALLEL_TOOL_NAME,
      inject: () => ({ t }),
    } as never, CounterParallelGroupCard as never)
    yield ctx.slots.register({
      name: 'conversation.chat.acp-tool.view' as never,
      key: COUNTER_FLOW_DELEGATE_TOOL_NAME,
      inject: () => ({ t, inspect: (id: string) => {
        sessionStorage.setItem('counter.flow.attempt', id)
        ctx.layout.selectPanel(FLOW_PANEL)
      } }),
    } as never, CounterDelegationCard as never)
    yield ctx.slots.register({
      name: 'conversation.chat.acp-tool.view' as never,
      key: COUNTER_ATLAS_QUERY_TOOL_NAME,
      inject: () => ({ t }),
    } as never, CounterAtlasQueryCard as never)
  })

  // Project native CLI slash commands into `/` autocomplete without colliding with `ui-commands`.
  registerCounterCliCommandSource(ctx)
  // Project session-attached reference directories into `@<alias>` autocomplete.
  registerCounterMountReferenceSource(ctx, t)

  // Register permanent Delete action on sidebar session context menus (without altering upstream ui-workspace).
  ctx.inject(['contextMenus'], (menuScope) => {
    const contextMenus = (menuScope as { get(name: string): unknown }).get('contextMenus') as {
      register?(contribution: Record<string, unknown>): () => void
    } | undefined
    const registerMenu = contextMenus?.register?.bind(contextMenus)
    if (registerMenu === undefined) return
    menuScope.effect(() => registerMenu({
      id: 'counter.session.delete',
      target: 'session',
      order: 650,
      observe: () => [ctx.locale],
      resolve: (target: { readonly sessionId: string }) => [{
        id: 'counter-delete-session',
        label: t('deleteSessionTitle'),
        icon: { key: 'workspace.delete' },
        danger: true,
        afterContent: true,
        run: async () => {
          if (!window.confirm(t('deleteSessionConfirm'))) return
          try {
            const response = await fetch('/api/counter/sessions/delete', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ sessionId: target.sessionId }),
            })
            const payload = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null
            if (!response.ok || payload?.ok !== true) {
              window.alert(t('deleteSessionFailed').replace('{reason}', payload?.error ?? `HTTP ${String(response.status)}`))
              return
            }
            const sessions = (ctx as { get(name: string): unknown }).get('sessions') as
              | { handleSessionRemoved?: (id: string) => void }
              | undefined
            sessions?.handleSessionRemoved?.(target.sessionId)
          } catch (error) {
            window.alert(t('deleteSessionFailed').replace('{reason}', error instanceof Error ? error.message : String(error)))
          }
        },
      }],
    }), 'counter: delete session context menu action')
  })
}
