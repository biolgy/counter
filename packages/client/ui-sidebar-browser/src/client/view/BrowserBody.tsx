/** Common browser chrome; a presentation adapter attaches the page inside its content container. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { SyntheticEvent, ReactNode } from 'react'
import {
  Badge,
  Button,
  Card,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Input,
  Link2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Spinner,
  TooltipHint as Tooltip,
  cn,
} from '@counter/ui/client'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BrowserInjected } from '../browser/BrowserController.ts'
import { emptyBrowserFrame } from '../browser/BrowserFrame.ts'
import { currentBrowserTarget } from '../browser/BrowserPersistence.ts'
import type { BrowserStore } from '../browser/store.ts'
import css from './Browser.module.css'

const EMPTY_FRAME = emptyBrowserFrame()

function SandboxPolicyIcon({ sandboxed }: { readonly sandboxed: boolean }): ReactNode {
  return sandboxed
    ? <ShieldCheck className="size-4" aria-hidden />
    : <ShieldAlert className="size-4" aria-hidden />
}

/** Browser body props assembled by the tab seat. */
export type BrowserBodyProps = PropsRuntime<'sidebar.right.pane.tab'>
  & PropsStore<BrowserStore>
  & PropsLocale<'sidebarBrowser'>
  & InjectFace<BrowserInjected>

function useBrowserDraft(url: string | undefined, revision: number): readonly [string, (value: string) => void] {
  const [edit, setEdit] = useState<{ readonly revision: number; readonly value: string }>()
  return [edit?.revision === revision ? edit.value : url ?? '',
    (value) => { setEdit({ revision, value }) }]
}

/** Render provider-neutral navigation state and optional controls. */
export function BrowserBody(props: BrowserBodyProps): ReactNode {
  const { mount, loadUrl, restore, goBack, goForward, reload, setSandbox, useBrowserState, useStore, useTabInfo, t } = props
  const { tab } = useTabInfo()
  useEffect(() => tab.actions.bindCommands({ refresh: () => { reload(tab.id) } }), [tab.actions, tab.id, reload])
  const saved = useStore(state => state.byTab[tab.id])
  const initial = useRef(saved)
  const initialUrl = useRef(tab.navigation.params?.url)
  const viewportId = useId()
  const [mountEpoch, setMountEpoch] = useState(0)
  const state = useBrowserState(tab.id)
  const frame = state?.frame ?? EMPTY_FRAME
  const restoreTarget = state === undefined ? currentBrowserTarget(initial.current) : state.restoreTarget
  const target = frame.target ?? restoreTarget
  const [draft, setDraft] = useBrowserDraft(target?.url ?? initialUrl.current, state?.addressRevision ?? 0)

  useLayoutEffect(() => {
    const hide = mount({
      tabId: tab.id, signal: tab.signal, viewportId, applicationOrigin: window.location.origin,
      initial: initial.current, initialUrl: initialUrl.current,
      openTab: (url) => { tab.actions.openTab('browser', { params: { url }, revealIfOpened: false }) },
    })
    setMountEpoch(value => value + 1)
    return hide
  }, [mount, tab.id, tab.signal, tab.actions, viewportId, props.actions])

  const unknown = frame.address === 'unknown'
  const externalUrl = unknown ? undefined : target?.url
  const sandboxed = frame.sandboxEnabled
  const failure = state?.addressFailure
  const error = frame.error
  const submit = (event: SyntheticEvent): void => { event.preventDefault(); loadUrl(tab.id, draft) }

  const restoreTab = useCallback((): void => { restore(tab.id) }, [restore, tab.id])
  const handleBack = useCallback((): void => { goBack(tab.id) }, [goBack, tab.id])
  const handleForward = useCallback((): void => { goForward(tab.id) }, [goForward, tab.id])
  const handleReload = useCallback((): void => { reload(tab.id) }, [reload, tab.id])
  const handleDraftChange = useCallback((event: React.ChangeEvent<HTMLInputElement>): void => {
    setDraft(event.currentTarget.value)
  }, [setDraft])
  const handleOpenExternal = useCallback((): void => {
    if (externalUrl !== undefined) window.open(externalUrl, '_blank', 'noopener,noreferrer')
  }, [externalUrl])
  const handleToggleSandbox = useCallback((): void => {
    if (sandboxed !== undefined) setSandbox(tab.id, !sandboxed)
  }, [setSandbox, tab.id, sandboxed])

  return (
    <div className={cn(css.root, 'counter-ui-root')}>
      <form className="flex min-h-10 items-center gap-1 border-b border-border/70 bg-background px-2 py-1.5" onSubmit={submit}>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground" aria-label={t('back')} title={t('back')} disabled={!frame.canGoBack} onClick={handleBack}><ChevronLeft size={14} /></Button>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground" aria-label={t('forward')} title={t('forward')} disabled={!frame.canGoForward} onClick={handleForward}><ChevronRight size={14} /></Button>
        <Tooltip label={t('reload')} shortcutKeys={tab.refreshShortcut?.keys} side="bottom" delayMs={500}>
          <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground" aria-label={t('reload')} aria-keyshortcuts={tab.refreshShortcut?.aria} disabled={target === undefined || mountEpoch === 0} onClick={handleReload}><RefreshCw size={14} /></Button>
        </Tooltip>
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1 rounded-lg border border-border/80 bg-card px-1.5 transition-colors focus-within:border-ring/60">
          <Input
            className={cn(
              'h-7 min-w-0 flex-1 border-0 bg-transparent px-1 font-mono text-[12px] shadow-none focus-visible:ring-0',
              unknown && 'text-muted-foreground',
            )}
            value={draft}
            aria-label={t('address.placeholder')}
            placeholder={t('address.placeholder')}
            spellCheck={false}
            onChange={handleDraftChange}
          />
          {unknown && <Badge variant="secondary" className="shrink-0 font-normal text-[10.5px]">{t('address.changed')}</Badge>}
          <Button type="submit" variant="ghost" size="icon" className="size-6 shrink-0 rounded-md text-muted-foreground hover:text-foreground" aria-label={t('go')} title={t('go')}><Link2 size={14} /></Button>
        </div>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground" aria-label={t('external')} title={t('external')} disabled={externalUrl === undefined}
          onClick={externalUrl === undefined ? undefined : handleOpenExternal}
        ><ExternalLink size={14} /></Button>
        {sandboxed !== undefined && <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn('size-7 shrink-0 rounded-md', sandboxed ? 'text-muted-foreground hover:text-foreground' : 'text-signal hover:text-signal')}
          aria-label={t(sandboxed ? 'sandbox.disable' : 'sandbox.enable')}
          title={t(sandboxed ? 'sandbox.disable' : 'sandbox.enable')}
          aria-pressed={!sandboxed}
          onClick={handleToggleSandbox}
        ><SandboxPolicyIcon sandboxed={sandboxed} /></Button>}
      </form>
      {sandboxed === false && <div className="border-b border-signal/25 bg-signal/8 px-3 py-1.5 text-[12px] text-signal" role="status">{t('sandbox.warning')}</div>}
      {error !== undefined && <div className="border-b border-destructive/25 bg-destructive/8 px-3 py-1.5 text-[12px] text-destructive" role="status">{error.code !== undefined && error.description !== undefined
        ? t('load.failed.detail', { code: String(error.code), description: error.description })
        : t('load.failed')}</div>}
      {failure !== undefined && <div className="border-b border-destructive/25 bg-destructive/8 px-3 py-1.5 text-[12px] text-destructive" role="alert">{t(`error.${failure}`)}</div>}
      <div className={css.content} aria-busy={frame.loading}>
        <div id={viewportId} className={css.viewport} aria-label={t('type.label')} />
        {restoreTarget !== undefined && <Card className="absolute inset-x-6 top-1/2 z-10 mx-auto max-w-md -translate-y-1/2 gap-2 rounded-xl border-border/80 bg-card/95 p-5 shadow-md" aria-label={t('restore.previous')}>
          <p className="font-mono text-[11px] uppercase tracking-wide text-muted-foreground">{t('restore.previous')}</p>
          <p className="truncate text-[14px] font-medium text-foreground">{restoreTarget.title}</p>
          <p className="truncate font-mono text-[12px] text-muted-foreground">{restoreTarget.url}</p>
          <Button className="mt-2 w-fit" variant="default" size="sm" disabled={mountEpoch === 0} onClick={restoreTab}>
            {t('restore.action')}
          </Button>
        </Card>}
        {restoreTarget === undefined && (target === undefined || frame.loading) && error === undefined && <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            {frame.loading && <Spinner className="size-3.5 text-signal" />}
            <span>{t(target === undefined ? 'start' : 'loading')}</span>
          </div>
        </div>}
      </div>
      {unknown && <p className="border-t border-border/70 bg-muted/35 px-3 py-1.5 text-[11.5px] text-muted-foreground">{t('address.unknown')}</p>}
    </div>
  )
}
