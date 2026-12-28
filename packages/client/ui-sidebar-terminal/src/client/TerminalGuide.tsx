/** Shell launch menu owned by the terminal provider's guide entry. */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  Button,
  Check,
  ChevronDown,
  Kbd,
  KbdGroup,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Spinner,
  Terminal,
  cn,
} from '@counter/ui/client'
import type { TerminalLaunchShells } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from './locales.ts'

/** Provider-owned discovery and browser preference writes. */
export interface TerminalGuideInjected {
  readonly hooks: { readonly shortcuts: HostObservable<readonly ShortcutCatalogEntry[]> }
  /** @param signal - open menu lifetime. @returns current Host choices and browser preference. */
  readonly loadShells: (signal: AbortSignal) => Promise<TerminalLaunchShells>
  /** @param path - Host-discovered shell selected for the next terminal. */
  readonly selectShell: (path: string) => void
}

/** Session guide owner props, framework hooks and terminal actions. */
export type TerminalGuideProps = PropsRuntime<'sidebar.right.tab.guide.entry'> & PropsLocale<'sidebarTerminal'> & InjectFace<TerminalGuideInjected>

type MenuState = { phase: 'loading' } | { phase: 'ready'; choices: TerminalLaunchShells } | { phase: 'failed'; message: string }

function ShellChoiceButton({ name, path, selected, onSelect }: {
  readonly name: string
  readonly path: string
  readonly selected: boolean
  readonly onSelect: (path: string) => void
}): ReactNode {
  const handleClick = useCallback((): void => { onSelect(path) }, [onSelect, path])
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-8 w-full justify-between gap-2 px-2.5 text-left text-xs font-normal"
      onClick={handleClick}
    >
      <span className="truncate">{name}</span>
      {selected && <Check className="size-3.5 shrink-0 text-signal" />}
    </Button>
  )
}

/**
 * Open the remembered shell from the card or choose another shell from its menu.
 * The card displays its effective shortcut; the shell menu sits beside the title.
 * @param props - guide copy, enclosing tab actions and cancellable discovery.
 * @returns separate launch and menu buttons within one guide card.
 */
export function TerminalGuide({
  title, description, kind, useTabInfo, loadShells, selectShell, t, useShortcuts,
}: TerminalGuideProps): ReactNode {
  const shortcut = useShortcuts(entries => entries.find(entry => entry.id === 'terminal.new'))
  const { tab } = useTabInfo()
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<MenuState>({ phase: 'loading' })
  useEffect(() => {
    if (!open) return
    const lifetime = new AbortController()
    void loadShells(lifetime.signal).then((choices) => {
      if (!lifetime.signal.aborted) setState({ phase: 'ready', choices })
    }, (error: unknown) => {
      if (!lifetime.signal.aborted) setState({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
    })
    return () => { lifetime.abort() }
  }, [open, attempt, loadShells])
  const launchShell = useCallback(() => {
    tab.actions.openTab('terminal', { replaceTab: true })
  }, [tab.actions])
  const selectShellPath = useCallback((path: string) => {
    if (state.phase === 'failed') {
      setState({ phase: 'loading' })
      setAttempt(value => value + 1)
      return
    }
    selectShell(path)
    setOpen(false)
    tab.actions.openTab('terminal', { replaceTab: true, params: { shellPath: path } })
  }, [selectShell, state.phase, tab.actions])
  const handleRetryShells = useCallback((): void => { selectShellPath('retry') }, [selectShellPath])
  const handleOpenChange = useCallback((next: boolean) => {
    if (next) setState({ phase: 'loading' })
    setOpen(next)
  }, [])
  return (
    <div
      data-sidebar-right-guide-entry={kind}
      className={cn(
        'counter-ui-root group relative flex w-full min-w-0 items-center gap-3.5 rounded-lg bg-transparent px-3 py-3',
        'transition-colors duration-150 hover:bg-foreground/[0.035]',
      )}
    >
      <Button
        type="button"
        variant="ghost"
        aria-label={description === undefined ? title : `${title} ${description}`}
        aria-keyshortcuts={shortcut?.aria}
        className="absolute inset-0 h-full w-full rounded-lg bg-transparent shadow-none hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring"
        onClick={launchShell}
      />
      <span className="pointer-events-none flex size-5 shrink-0 items-center justify-center text-muted-foreground transition-colors duration-150 group-hover:text-foreground" aria-hidden="true">
        <Terminal className="size-4" />
      </span>
      <span className="relative z-10 flex min-w-0 flex-1 flex-col gap-0.5 pointer-events-none">
        <span className="flex items-center gap-1">
          <span className="truncate text-[13.5px] font-medium tracking-[-0.01em] leading-snug text-foreground" aria-hidden="true">{title}</span>
          <Popover open={open} onOpenChange={handleOpenChange}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('shell')}
                aria-haspopup="menu"
                aria-expanded={open}
                className="pointer-events-auto size-5 rounded-md text-muted-foreground/80 hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <ChevronDown className={cn('size-3.5 transition-transform duration-150 motion-reduce:transition-none', open && 'rotate-180')} />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" sideOffset={6} className="counter-ui-root w-56 rounded-xl border-border bg-popover p-1 shadow-md">
              {state.phase === 'loading' && (
                <div className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t('shellLoading')}</span>
                </div>
              )}
              {state.phase === 'failed' && (
                <div className="flex flex-col gap-1 p-1">
                  <p className="px-2 py-1 text-xs text-destructive">{t('failed', { message: state.message })}</p>
                  <Button type="button" variant="ghost" size="sm" className="h-7 justify-start text-xs" onClick={handleRetryShells}>
                    {t('retry')}
                  </Button>
                </div>
              )}
              {state.phase === 'ready' && state.choices.shells.length === 0 && (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">{t('shellEmpty')}</p>
              )}
              {state.phase === 'ready' && state.choices.shells.map((shell) => {
                const selected = state.choices.selectedShell === shell.path
                return (
                  <ShellChoiceButton
                    key={shell.path}
                    name={shell.name}
                    path={shell.path}
                    selected={selected}
                    onSelect={selectShellPath}
                  />
                )
              })}
            </PopoverContent>
          </Popover>
        </span>
        {description !== undefined && (
          <span className="truncate text-[12px] leading-snug text-muted-foreground/85" aria-hidden="true">{description}</span>
        )}
      </span>
      {shortcut !== undefined && shortcut.keys.length > 0 && (
        <KbdGroup className="pointer-events-none shrink-0 gap-1" aria-hidden="true">
          {shortcut.keys.map((key, index) => (
            <Kbd
              key={`${key}-${String(index)}`}
              className="h-5 min-w-5 border border-border/60 bg-transparent px-1.5 font-mono text-[10px] font-normal text-muted-foreground/80 shadow-none"
            >
              {key}
            </Kbd>
          ))}
        </KbdGroup>
      )}
    </div>
  )
}
