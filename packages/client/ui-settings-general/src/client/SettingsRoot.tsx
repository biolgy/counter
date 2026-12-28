import { Updates } from './Updates.tsx'
/** Settings and connection state share the sidebar launcher. Section owners provide their own content. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Archive, Badge, Button, Check, Cpu, Dialog, DialogClose, DialogContent, DialogTitle, RefreshCw,
  Settings2, Spinner, TooltipHint, Users, Wifi, X, cn, counterMark,
} from '@counter/ui/client'
import type { SettingsRootComponentProps, SettingsSectionRow } from './shell-contract.ts'
import css from './SettingsRoot.module.css'

const RECOVERY_CONFIRMATION_MS = 2_000

/** Minimum visible time for the connecting pill; shorter attempts read as flicker. */
const CONNECTING_MIN_VISIBLE_MS = 800

/** Nav glyph by section id; unknown ids fall back to the settings gear. */
function navIcon(id: string) {
  const icons = new Map([['models', Cpu], ['agent-presets', Users], ['archived-sessions', Archive], ['remote-connection', Wifi]])
  const Icon = icons.get(id) ?? Settings2
  return <Icon size={16} data-icon={icons.has(id) ? id : 'general'} />
}

type PanelProps = {
  rows: readonly SettingsSectionRow[]
  renderSlot: SettingsRootComponentProps['renderSlot']
  renderFactorySlot: SettingsRootComponentProps['renderFactorySlot']
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: () => void
}

function SettingsPanel({ rows, renderSlot, renderFactorySlot, activeId, onSelect, onClose }: PanelProps) {
  // Opened without a requested section, the panel shows the first row and keeps showing that section when another row
  // registers ahead of it.
  const [openedOn] = useState(() => rows[0]?.id)
  const wanted = activeId ?? openedOn
  // Entries can unmount underneath the wanted id, so the render-time
  // projection falls back to the first row when the id is gone.
  const active = rows.find(r => r.id === wanted)?.id ?? rows[0]?.id
  const current = useRef<HTMLButtonElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const changeOpen = useCallback((next: boolean) => { if (!next) onClose() }, [onClose])
  const focusPanel = useCallback((event: Event) => {
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    event.preventDefault()
    const first = current.current ?? title.current
    first?.focus({ preventScroll: true })
  }, [])
  const restore = useCallback((event: Event) => {
    event.preventDefault()
    origin.current?.focus({ preventScroll: true })
  }, [])
  const scroll = useCallback((event: React.FocusEvent<HTMLButtonElement>) => {
    event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])
  const select = useCallback((event: React.MouseEvent<HTMLButtonElement>) => { onSelect(event.currentTarget.value) }, [onSelect])
  return (
    <Dialog open onOpenChange={changeOpen}>
      <DialogContent data-shortcut-modal="settings" showCloseButton={false} aria-describedby={undefined}
        className="counter-ui-root flex h-[min(820px,90dvh)] w-[min(860px,96vw)] max-w-none flex-col gap-0 overflow-hidden rounded-2xl bg-background p-0 sm:max-w-none"
        onOpenAutoFocus={focusPanel} onCloseAutoFocus={restore}>
        <header className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/30 px-4 py-3 md:px-6 md:[&>h2]:min-w-36">
          <DialogTitle ref={title} tabIndex={-1} className="mr-auto flex items-center gap-2 text-sm font-semibold tracking-tight">
            {counterMark}{renderSlot('settings.header', {})}
          </DialogTitle>
          <nav className="order-last flex w-full min-w-0 items-center gap-1 overflow-x-auto rounded-xl bg-muted p-1 md:order-none md:w-auto md:max-w-[48%]">
            {rows.map(row => (
              <Button key={row.id} size="sm" variant="ghost" ref={row.id === active ? current : undefined}
                className={cn('flex-1 rounded-lg px-4 text-[13px] md:flex-none',
                  row.id === active ? 'bg-background shadow-sm hover:bg-background' : 'text-muted-foreground')}
                aria-current={row.id === active ? 'true' : undefined}
                value={row.id} onFocus={scroll} onClick={select}>
                <span className={row.id === active ? 'text-signal' : undefined} aria-hidden="true">
                  {renderSlot('settings.section.icon', { size: 16, active: row.id === active }, {
                    only: row.id, fallback: navIcon(row.id),
                  })}
                </span>
                {row.label}
              </Button>
            ))}
          </nav>
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {renderSlot('settings.action', {})}
            <DialogClose asChild>
              <Button variant="ghost" size="icon" className="size-8">
                <X /><span className="sr-only">{renderSlot('settings.close', {})}</span>
              </Button>
            </DialogClose>
          </div>
        </header>
        <div key={active} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 sm:px-10 sm:py-8 motion-safe:animate-in motion-safe:fade-in">
          {active !== undefined && renderFactorySlot('settings.section.view', { id: active, close: onClose })}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsRoot(props: SettingsRootComponentProps) {
  const {
    wide, reconnect, useConnectionState, useSections, useOnboardingSteps, useSessions, renderSlot, renderFactorySlot, t,
    useStore, actions, useShortcuts,
  } = props
  const { open, activeId } = useStore(state => state)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'settings.open'))
  const { close, openSection } = actions
  const [requestedOnboarding, setRequestedOnboarding] = useState<string | undefined>()
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(() => new Set())
  const [showRecovery, setShowRecovery] = useState(false)
  const [holdConnecting, setHoldConnecting] = useState(false)
  const connectingShownAt = useRef<number | undefined>(undefined)

  // The ledger tick keeps the nav rows fresh: registrants re-register with
  // freshly localized text on locale change, and the trigger/header/close
  // seats re-render through their own outlets' subscriptions.
  const rows = useSections(s => s)
  const connectionState = useConnectionState(state => state)
  const previousConnectionState = useRef(connectionState)
  const onboardingSteps = useOnboardingSteps(s => s)
  const onboardingActive = useSessions((state) => {
    const main = Object.values(state.byId)
      .find(session => (session.retainedBy.mainView ?? 0) > 0)
    return state.phase === 'ready' && (main === undefined || main.blank)
  })
  const onboardingStep = requestedOnboarding !== undefined
    ? onboardingSteps.find(step => step.id === requestedOnboarding)
    : onboardingActive
      ? onboardingSteps.find(step => !completedOnboarding.has(step.id))
      : undefined

  useEffect(() => {
    if (onboardingActive) return
    setCompletedOnboarding(new Set())
  }, [onboardingActive])

  const onboardingStepSeen = useRef(onboardingStep)
  // An onboarding step owns the viewport and marks `#root` inert. The panel portals
  // beside `#root`, outside that mark, so a step that appears while the panel is open
  // takes the panel down rather than leaving it focusable behind the onboarding mask.
  useEffect(() => {
    const appeared = onboardingStepSeen.current === undefined && onboardingStep !== undefined
    onboardingStepSeen.current = onboardingStep
    if (appeared && open) close()
  }, [onboardingStep, open, close])

  useLayoutEffect(() => {
    const previous = previousConnectionState.current
    previousConnectionState.current = connectionState
    if (connectionState !== 'connected') {
      setShowRecovery(false)
      return
    }
    if (previous !== 'disconnected' && previous !== 'connecting') return
    setShowRecovery(true)
  }, [connectionState])

  // The confirmation window starts when the recovered pill becomes visible,
  // which the connecting minimum-visible hold can delay past the transition.
  useLayoutEffect(() => {
    if (!showRecovery || holdConnecting) return
    const timeout = window.setTimeout(() => { setShowRecovery(false) }, RECOVERY_CONFIRMATION_MS)
    return () => { window.clearTimeout(timeout) }
  }, [showRecovery, holdConnecting])

  useLayoutEffect(() => {
    if (connectionState === 'connecting') {
      connectingShownAt.current = Date.now()
      return
    }
    const shownAt = connectingShownAt.current
    if (shownAt === undefined) return
    connectingShownAt.current = undefined
    const remaining = CONNECTING_MIN_VISIBLE_MS - (Date.now() - shownAt)
    if (remaining <= 0) return
    setHoldConnecting(true)
    const timeout = window.setTimeout(() => { setHoldConnecting(false) }, remaining)
    return () => {
      window.clearTimeout(timeout)
      setHoldConnecting(false)
    }
  }, [connectionState])

  const completeOnboardingStep = useCallback((id: string) => {
    setRequestedOnboarding(undefined)
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous
      return new Set([...previous, id])
    })
  }, [])

  let connectionIndicator: 'connecting' | 'disconnected' | 'recovered' | undefined
  if (connectionState === 'connecting' || holdConnecting) {
    connectionIndicator = 'connecting'
  } else if (connectionState === 'disconnected') {
    connectionIndicator = 'disconnected'
  } else if (showRecovery) {
    connectionIndicator = 'recovered'
  }

  const showUpdates = useCallback(() => actions.openSection('general'), [actions])
  const openSettings = (sectionId?: string): void => {
    if (sectionId === undefined) actions.open()
    else actions.openSection(sectionId)
  }

  return (
    <>
      {wide && <Updates open={showUpdates} />}
      <div className={css.noticeRow} hidden={!wide}><div className={css.notice}>{renderSlot('settings.notice', { openSettings })}</div></div>
      <div className={cn(css.triggerRow, !wide && css.railRow)}>
        {renderSlot('settings.launcher', {
          wide, settingsOpen: open, openSettings,
          ...(shortcut?.keys.length ? { settingsShortcut: { keys: shortcut.keys, aria: shortcut.aria } } : {}),
          openOnboarding: (id) => { close(); setRequestedOnboarding(id) },
        }, { fallback: <TooltipHint disabled={open} label={t('trigger')} shortcutKeys={shortcut?.keys}>
          <Button variant="ghost"
            type="button"
            className={cn(css.trigger, wide ? 'justify-start' : 'justify-center', !wide && css.rail)}
            aria-label={t('trigger')}
            aria-keyshortcuts={shortcut?.aria}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={actions.open}
          >
            {renderSlot('settings.trigger', { wide })}
          </Button>
        </TooltipHint> })}
        {wide && connectionIndicator === 'recovered' && (
          <Badge variant="secondary" role="status" aria-label={t('connection.connected')}><Check />{t('connection.connected')}</Badge>
        )}
        {wide && connectionIndicator && connectionIndicator !== 'recovered' && (
          <Button variant="outline" size="sm" data-phase={connectionIndicator} onClick={reconnect}
            aria-label={t(connectionIndicator === 'connecting' ? 'connection.restart' : 'connection.reconnect')}>
            {connectionIndicator === 'connecting' ? <Spinner /> : <RefreshCw />}
            {connectionIndicator === 'connecting' ? t('connection.connecting') + '...' : t('connection.error')}
          </Button>
        )}
      </div>
      {open && (
        <SettingsPanel
          rows={rows}
          renderSlot={renderSlot}
          renderFactorySlot={renderFactorySlot}
          activeId={activeId}
          onSelect={actions.select}
          onClose={close}
        />
      )}
      {/* Dialog chrome and `#root` inert ownership live inside each step's
          visible branch. A step still deciding (private facts loading)
          renders null, so nothing paints or blocks while it decides. */}
      {onboardingStep !== undefined && renderSlot('settings.onboarding', {
        stepId: onboardingStep.id,
        explicit: requestedOnboarding !== undefined,
        complete: () => { completeOnboardingStep(onboardingStep.id) },
        openSection,
      }, { only: onboardingStep.id })}
    </>
  )
}
