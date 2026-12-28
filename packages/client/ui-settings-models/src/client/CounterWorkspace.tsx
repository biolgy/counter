/** Desktop workspace selection and root-scoped project panels. */
import { useEffect, useState, type ReactNode } from 'react'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { GitBranch, History, MessageSquare, ToggleGroup, ToggleGroupItem, Workflow } from '@counter/ui/client'
import { DesignStudio } from './CounterDesignPanel.tsx'
import { CounterFlowPanel } from './CounterFlowPanel.tsx'
import { CounterTimelinePanel } from './CounterTimelinePanel.tsx'
import { CounterWorkspaceDialog } from './CounterWorkspaceDialog.tsx'
import type { ModelsKey } from './locales.ts'

/** Registered main-column keys. Chat keeps the layout's null selection. */
export const TIMELINE_PANEL = 'counter-timeline' as MainPanelId
/** Registered main-column key for the selected project's Flow. */
export const FLOW_PANEL = 'counter-flow' as MainPanelId

type SessionProps = Pick<PropsRuntime<'root'>, 'useSessions'> & { translate: (key: ModelsKey) => string }

function useProject(useSessions: SessionProps['useSessions']) {
  const session = useSessions(state => Object.values(state.byId).find(row => (row.retainedBy.mainView ?? 0) > 0))
  return { id: session?.id, root: session?.cwd }
}

const spaces = [
  { key: 'conversation', label: 'counterChat', icon: MessageSquare },
  { key: TIMELINE_PANEL, label: 'timelineTabTitle', icon: History },
  { key: FLOW_PANEL, label: 'flowTabTitle', icon: Workflow },
] as const

/**
 * Navigate without creating a session or mutating the Timeline.
 * @param props - Layout selector and action, current sessions and localized labels.
 * @returns Keyboard-navigable workspace selector and current Git checkout.
 */
export function CounterNavigation({
  useSessions, usePanelInfo, select, translate, appendDraft, onWorkspaceCreated, workspaceTitleForRoot,
}: SessionProps
  & Pick<PropsRuntime<'root'>, 'usePanelInfo'> & {
    select: (panel: MainPanelId | null) => void
    appendDraft: (id: NonNullable<ReturnType<typeof useProject>['id']>, text: string) => boolean
    onWorkspaceCreated?: (workspaceId: string) => void
    workspaceTitleForRoot?: (root: string) => string | undefined
  }): ReactNode {
  const active = usePanelInfo(state => state.activePanelId)
  const { root, id } = useProject(useSessions)
  const [identity, setIdentity] = useState<{ root: string; checkout: string | null }>()
  useEffect(() => {
    setIdentity(undefined)
    if (!root) return
    let controller: AbortController | undefined
    const read = (): void => {
      controller?.abort()
      const request = new AbortController()
      controller = request
      const query = new URLSearchParams({ root, view: 'checkout' })
      void fetch(`/api/counter/timeline?${query.toString()}`, { signal: request.signal })
        .then(async (response) => {
          if (!response.ok) return
          const result = await response.json() as { root?: unknown; checkout?: unknown }
          if (!request.signal.aborted && result.root === root) {
            setIdentity({ root, checkout: typeof result.checkout === 'string' ? result.checkout : null })
          }
        }).catch(() => { if (!request.signal.aborted) setIdentity(undefined) })
    }
    read()
    window.addEventListener('focus', read)
    return () => {
      controller?.abort()
      window.removeEventListener('focus', read)
    }
  }, [root, active])
  const checkout = identity?.root === root ? identity?.checkout : null
  const branch = checkout?.startsWith('refs/heads/') ? checkout.slice(11) : checkout?.slice(0, 8)
  return (
    <nav aria-label={translate('counterSpaces')} className="counter-ui-transparent relative flex h-[52px] items-center justify-center">
      {root && id && <DesignStudio key={id} root={root} sessionId={id} t={translate} request={text => appendDraft(id, text)} />}
      <CounterWorkspaceDialog
        translate={translate}
        {...onWorkspaceCreated === undefined ? {} : { onWorkspaceCreated }}
      />
      <ToggleGroup
        type="single"
        aria-label={translate('counterSpaces')}
        value={active ?? 'conversation'}
        onValueChange={(key) => {
          if (key === 'conversation') select(null)
          else if (key === TIMELINE_PANEL) select(TIMELINE_PANEL)
          else if (key === FLOW_PANEL) select(FLOW_PANEL)
        }}
        size="sm"
        className="gap-0.5 rounded-xl bg-foreground/[0.045] p-1"
      >
        {spaces.map(({ key, label, icon: Icon }) => (
          <ToggleGroupItem
            key={key}
            value={key}
            aria-label={translate(label)}
            title={translate(label)}
            className="h-7 flex-none gap-1.5 rounded-lg px-3 text-xs text-muted-foreground first:rounded-l-lg last:rounded-r-lg data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs"
          >
            <Icon className="size-3.5" aria-hidden="true" />
            <span data-counter-space-label="">{translate(label)}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {root && (
        <div data-counter-project="" className="absolute right-4 flex max-w-[25%] items-center gap-2 text-xs">
          <span className="min-w-0 truncate">
            {workspaceTitleForRoot?.(root) || root.split(/[\\/]/u).filter(Boolean).at(-1)}
          </span>
          {branch && (
            <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
              <GitBranch className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate font-mono">{branch}</span>
            </span>
          )}
        </div>
      )}
    </nav>
  )
}

/**
 * Scope each full-size workspace to the retained main session and remount on project changes.
 * @param props - Registered workspace key, sessions and translation service.
 * @returns Selected project surface.
 */
export function CounterWorkspace({ useSessions, translate, panel, appendDraft }: SessionProps & {
  panel: MainPanelId
  appendDraft: (id: NonNullable<ReturnType<typeof useProject>['id']>, text: string) => boolean
}): ReactNode {
  const { id, root } = useProject(useSessions)
  const Panel = panel === TIMELINE_PANEL ? CounterTimelinePanel : CounterFlowPanel
  return (
    <div className="counter-ui-root flex min-h-0 flex-1 flex-col overflow-hidden">
      <Panel
        key={root}
        onRequest={(text: string) => !!id && appendDraft(id, text)}
        t={translate}
        {...id ? { sessionId: id } : {}}
        {...root ? { workspaceRoot: root } : {}}
      />
    </div>
  )
}
