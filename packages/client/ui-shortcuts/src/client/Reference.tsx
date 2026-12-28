/** Searchable editable shortcut reference and its General Settings row. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Button, Input, Kbd, KbdGroup, X, RefreshCw, Search, Dialog, DialogContent, DialogTitle, TooltipHint, ToastBanner,
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel,
  Pencil, CircleCheck, TriangleAlert,
} from '@counter/ui/client'
import { focusWithoutRing, isBehindModal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot, PropsStore } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry, ShortcutPlatform, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import { ShortcutEditor } from './Editor.tsx'
import { shortcutFailure, shortcutReadFailure } from './feedback.ts'
import type { createShortcutsStore } from './store.ts'
import css from './Reference.module.css'

/** Catalog and device labels delivered through renderer-bound hooks. */
export interface ReferenceInjected {
  platform: ShortcutPlatform
  runtime: Shortcuts['runtime']
  edit: Shortcuts['edit']
  recording: Shortcuts['recording']
  describeBinding: Shortcuts['describeBinding']
  hooks: { catalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]>; config: Shortcuts['config']; fixedCatalog: Shortcuts['fixedCatalog'] }
}
type Store = PropsStore<ReturnType<typeof createShortcutsStore>>
type Locale = PropsLocale<'shortcuts'>

/** Core reference positions are independent of labels and plugin registration order. */
const coreActionOrder = new Map<string, number>([
  'shortcuts.open',
  'session.new',
  'sidebar.left.toggle',
  'session.search',
  'workspace.add',
  'session.rename',
  'session.fork',
  'session.archive',
  'settings.open',
  'fontSize.increase',
  'fontSize.decrease',
  'workspace.openLocal',
  'sidebar.right.toggle',
  'workspace.files',
  'browser.new',
  'terminal.new',
  'pane.split',
  'pane.fullscreen.toggle',
  'page.refresh',
  'page.close',
].map((id, index) => [id, index]))

/**
 * Render the General Settings action that opens the shortcut reference.
 * @param props - shared dialog action and localized labels.
 * @returns the settings row.
 */
export function ShortcutsRow({ actions, t, useCatalog }: PropsRuntime<'settings.general.group.interaction.item'> & Store & Locale & InjectFace<ReferenceInjected>) {
  const shortcut = useCatalog(rows => rows.find(row => row.id === 'shortcuts.open'))
  return <div className={css.setting}>
    <div className={css.settingText}>
      <div className={css.settingTitle}>{t('settings')}</div>
      <p className={css.settingDescription}>{t('description')}</p>
    </div>
    <TooltipHint disabled={!shortcut?.keys.length} label={t('global-hint')} shortcutKeys={shortcut?.keys}>
      <Button variant="outline" size="sm" type="button" aria-label={t('view')} aria-keyshortcuts={shortcut?.aria}
        onClick={actions.open}>{t('view')}</Button>
    </TooltipHint>
  </div>
}

/**
 * Render core actions in product order, then other commands by ID within each group. Search relevance takes precedence.
 * @param props - root store, effective catalog, and localized copy.
 * @returns the single reference dialog when open.
 */
export function ShortcutReference({
  useStore, actions, useCatalog, useConfig, useFixedCatalog, platform, runtime, edit, recording, describeBinding, t,
}:
  PropsRuntime<'shell.overlay'> & Store & Locale & InjectFace<ReferenceInjected>) {
  const { open, query, focusRequest } = useStore(state => state)
  const catalog = useCatalog(value => value)
  const config = useConfig(value => value)
  const fixedCatalog = useFixedCatalog(value => value)
  const [target, setTarget] = useState<ShortcutCatalogEntry | null>(null)
  const [resetRevision, setResetRevision] = useState<typeof config.revision | null>(null)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<{ text: string; error: boolean; seq: number } | null>(null)
  const mounted = useRef(true)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  const notify = useCallback((text: string, error = false): void => {
    setToast((previous) => {
      if (error && previous?.error && previous.text === text) return previous
      return { text, error, seq: (previous?.seq ?? 0) + 1 }
    })
  }, [])
  useEffect(() => {
    if (open && config.status === 'unreadable') notify(shortcutReadFailure(config, runtime, t), true)
  }, [open, config, runtime, notify, t])
  const closeEditor = useCallback((): void => {
    setTarget(null)
    const dialog = search.current?.closest<HTMLElement>('[role="dialog"]')
    /* v8 ignore next -- Editor callbacks run while its reference dialog and search input are mounted. */
    if (dialog != null) focusWithoutRing(dialog, { preventScroll: true })
  }, [])
  const closeReference = useCallback((): void => {
    if (busy) return
    /* v8 ignore next -- The confirmation modal blocks the reference's close control. */
    if (resetRevision !== null) setResetRevision(null)
    else if (target !== null) closeEditor()
    else actions.close()
  }, [actions, busy, closeEditor, resetRevision, target])
  useEffect(() => { if (!open) setResetRevision(null) }, [open])
  const persist = useCallback<typeof edit>(async (...args) => {
    setBusy(true)
    const result = await edit(...args)
    if (mounted.current) setBusy(false)
    return result
  }, [edit])
  const resetAll = useCallback(async (): Promise<void> => {
    /* v8 ignore next -- The reset control is accessible only while its confirmation is open. */
    if (resetRevision === null) return
    const result = await persist({ type: 'reset-all' }, resetRevision)
    if (!mounted.current) return
    if (result.status === 'saved' || result.status === 'stale') setResetRevision(null)
    notify(result.status === 'saved' ? t('reset-saved')
      : result.status === 'write-failed' ? t('reset-failed') : shortcutFailure(result, catalog, t, runtime), result.status !== 'saved')
  }, [catalog, notify, persist, resetRevision, runtime, t])
  const closeResetConfirmation = useCallback((): void => {
    if (!busy) setResetRevision(null)
  }, [busy])
  const cancelReset = useCallback((): void => { setResetRevision(null) }, [])
  const confirmReset = useCallback((): void => { void resetAll() }, [resetAll])
  const editorProps = { useCatalog, useConfig, useFixedCatalog, platform, runtime, edit: persist, recording, describeBinding, t,
    onClose: closeEditor,
    onSaved: () => { notify(t('saved')); closeEditor() },
    onError: (message: string) => { notify(message, true) } }
  useLayoutEffect(() => {
    const input = search.current
    if (open && input !== null && !isBehindModal(input)) focusWithoutRing(input)
  }, [open, focusRequest])
  // Stop stays after the other fixed input actions.
  const entryIndex = useMemo(() => new TextSearchIndex([
    ...catalog.map(row => ({
      ...row,
      names: [...row.aliases, row.keys.filter(key => key !== '+').join('+'), row.keys.filter(key => key !== '+').join(''), row.aria ?? '', row.aria?.replace('Meta', 'Cmd') ?? ''],
      group: 'application' as const,
    })),
    ...fixedCatalog.map(row => ({ ...row, names: [row.id, row.keys.join(' ')] })),
  ].sort((left, right) => Number(left.id === 'response.stop') - Number(right.id === 'response.stop')
    || (coreActionOrder.get(left.id) ?? coreActionOrder.size) - (coreActionOrder.get(right.id) ?? coreActionOrder.size)
    || Number(left.id > right.id) - Number(left.id < right.id)), row => ({ fuzzy: [row.label, ...row.names] })), [catalog, fixedCatalog])
  const matches = entryIndex.search(query)
  const modifiedCount = Object.keys(config.document.profiles[`${runtime}:${platform}`] ?? {}).length
  useLayoutEffect(() => {
    const input = search.current
    if (open && resetRevision === null && modifiedCount === 0 && document.activeElement === document.body && input !== null) {
      focusWithoutRing(input)
    }
  }, [open, resetRevision, modifiedCount])
  const origin = useRef<HTMLElement | null>(null)
  const resetButton = useRef<HTMLButtonElement>(null)
  const focusSearch = useCallback((event: Event) => {
    event.preventDefault()
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    search.current?.focus()
  }, [])
  const restoreFocus = useCallback((event: Event) => {
    event.preventDefault()
    origin.current?.focus({ preventScroll: true })
  }, [])
  const restoreReset = useCallback((event: Event) => {
    event.preventDefault()
    const next = resetButton.current?.disabled ? search.current : resetButton.current
    next?.focus()
  }, [])
  const clearSearch = useCallback(() => { actions.search(''); search.current?.focus() }, [actions])
  const changeSearch = useCallback((event: React.ChangeEvent<HTMLInputElement>) => { actions.search(event.target.value) }, [actions])
  const editRow = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const row = catalog.find(item => item.id === event.currentTarget.value)
    if (row) setTarget(row)
  }, [catalog])
  const requestReset = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus()
    setTarget(null)
    setResetRevision(config.revision)
  }, [config.revision])
  return <><Dialog open={open} onOpenChange={closeReference}>
    <DialogContent showCloseButton={false} aria-describedby={undefined} data-shortcut-modal="shortcuts"
      onOpenAutoFocus={focusSearch} onCloseAutoFocus={restoreFocus}
      className="counter-ui-root flex h-[min(740px,88dvh)] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-2xl">
      <div className={css.contents} onPointerDownCapture={(event) => {
      // A text target has no `closest`, so it keeps the editor open like a control does.
        if (target === null || busy
        || (event.target as Partial<Element>).closest?.('button, input, a, [contenteditable="true"], [role="group"]') !== null) return
        event.preventDefault()
        closeEditor()
      }}>
        <header className={css.header}>
          <DialogTitle className={css.title}>{t('title')}</DialogTitle>
          <Button variant="ghost" size="sm" type="button" className={css.close} aria-label={t('close')} disabled={busy} onClick={closeReference}>
            <X size={14} />
          </Button>
        </header>
        <div className={css.searchRow}>
          <div className={css.searchField} role="search" aria-label={t('search')}>
            <Search className={css.searchIcon} size={14} />
            <Input ref={search} data-modal-autofocus className={css.search} type="search" aria-label={t('search')}
              placeholder={t('search')} value={query} onChange={changeSearch} />
            {query !== '' && <Button variant="ghost" size="sm" type="button" className={css.clearSearch} aria-label={t('clear-search')}
              onClick={clearSearch}><X size={10} /></Button>}
          </div>
        </div>
        <div className={css.list} aria-busy={config.status === 'loading'}>
          {(['application', 'input', 'menus', 'approval'] as const).map((group) => {
            const rows = matches.filter(row => row.group === group)
            if (rows.length === 0) return null
            return <section key={group} aria-label={t(group)}>
              {group !== 'application' && <h3 className={css.group}>{t(group)}</h3>}
              <ul className={css.rows}>{rows.map(row => <li key={row.id} className={css.row}>
                {'modified' in row && target?.id !== row.id && <Button variant="ghost" size="sm" type="button" className={css.rowButton}
                  aria-label={t('edit-label', { command: row.label })} disabled={busy || config.status !== 'ready'}
                  value={row.id} onClick={editRow} />}
                <span className={css.commandLabel}>{row.label}</span>
                <span className={css.binding}>
                  {'modified' in row
                    ? target?.id === row.id
                      ? <ShortcutEditor key={row.id} target={row} {...editorProps} />
                      : <>
                        <span className={css.rowActions}><Pencil size={12} /></span>
                        {row.keys.length === 0 ? <span className={css.unbound}>{t('unbound')}</span> : <KbdGroup className={css.keyBadge}>
                          {row.keys.map((key, index) => <Kbd key={index} className={key === '+' ? 'min-w-0 bg-transparent px-0' : undefined}>{key}</Kbd>)}
                        </KbdGroup>}
                      </>
                    : <KbdGroup className={css.fixedKeyBadge}>
                      {row.keys.map((key, index) => <Kbd key={index} className={key === '+' ? 'min-w-0 bg-transparent px-0' : undefined}>{key}</Kbd>)}
                    </KbdGroup>}
                </span>
              </li>)}</ul>
            </section>
          })}
          {matches.length === 0 && <p className={css.hint} role="status">{t('empty')}</p>}
        </div>
        <footer className={css.footer}>
          <Button variant="ghost" size="sm" type="button" className={css.resetAll} disabled={busy || config.status !== 'ready' || modifiedCount === 0}
            ref={resetButton} onClick={requestReset}>
            <RefreshCw size={12} />{t('reset-all')}
          </Button>
          {modifiedCount > 0 && <span className={css.modifiedCount}>{t('modified-count', { count: modifiedCount })}</span>}
        </footer>
      </div>
    </DialogContent>
  </Dialog>
  <AlertDialog open={open && resetRevision !== null} onOpenChange={closeResetConfirmation}>
    <AlertDialogContent onCloseAutoFocus={restoreReset} className="counter-ui-root">
      <AlertDialogHeader>
        <AlertDialogTitle>{t('reset-title')}</AlertDialogTitle>
        <AlertDialogDescription>{t('reset-description')}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy} onClick={cancelReset}>{t('cancel')}</AlertDialogCancel>
        <Button disabled={busy || config.status !== 'ready'} onClick={confirmReset}>{t('reset')}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
  {toast !== null && <ToastBanner key={toast.seq} text={toast.text} onDone={dismissToast}
    icon={toast.error ? <TriangleAlert className={css.toastError} size={16} /> : <CircleCheck className={css.toastSuccess} size={16} />} />}
  </>
}
