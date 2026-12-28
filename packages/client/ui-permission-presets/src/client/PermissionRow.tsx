/**
 * Permission preference row: the default preset for subsequently created
 * sessions. Current-session switches remain on the composer `/permission`
 * control.
 */

import { useCallback, useEffect, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@counter/ui/client'
import {
  AlertDialogCancel, AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription,
  AlertDialogFooter, Button, Checkbox, Label,
} from '@counter/ui/client'
import type { PermissionSettingsState } from './settings-store.ts'
import type { PermissionSettingsKey } from './locales.ts'
import { displayPermissionPreset, FULL_ACCESS_PRESET } from './presentation.ts'
import css from './PermissionRow.module.css'

/** Registration-side business face for the host-backed preference. */
export interface PermissionRowInjected {
  hooks: {
    /** Permission settings snapshot bound by the renderer as usePermission. */
    permission: SnapshotStore<PermissionSettingsState>
  }
  /** Load the descriptor when the row first renders. */
  load: () => Promise<void>
  /** Persist one advertised preset. */
  select: (preset: string) => Promise<void>
}

/** Full component props. */
export type PermissionRowProps =
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'settings.permission'>
  & InjectFace<PermissionRowInjected>

/**
 * Render the new-session Permission default selector.
 * @param props - composed slot props.
 * @returns the row, or null when the host does not expose permission settings.
 */
export function PermissionRow({ load, select, usePermission, t }: PermissionRowProps) {
  const state = usePermission(snapshot => snapshot)
  const [open, setOpen] = useState(false)
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (state.writable && state.status !== 'unavailable') return
    setOpen(false)
    setAcknowledged(false)
    setConfirmingFullAccess(false)
  }, [state.status, state.writable])

  const selectPreset = useCallback((id: string): void => {
    setOpen(false)
    if (id === state.currentValue) return
    if (id === FULL_ACCESS_PRESET) {
      setAcknowledged(false)
      setConfirmingFullAccess(true)
      return
    }
    void select(id)
  }, [select, state.currentValue])
  const cancelFullAccess = useCallback((): void => {
    setAcknowledged(false)
    setConfirmingFullAccess(false)
  }, [])
  const confirmFullAccess = useCallback((): void => {
    setAcknowledged(false)
    setConfirmingFullAccess(false)
    void select(FULL_ACCESS_PRESET)
  }, [select])

  const changeConfirmation = useCallback((next: boolean) => { if (!next) cancelFullAccess() }, [cancelFullAccess])
  const acknowledge = useCallback((value: boolean | 'indeterminate') => { setAcknowledged(value === true) }, [])
  if (state.status === 'unavailable') return null
  const selected = state.options.find(option => option.id === state.currentValue)
  const busy = state.status === 'loading' || state.status === 'saving' || confirmingFullAccess
  const optionLabel = (option: PermissionSettingsState['options'][number]): string =>
    displayPermissionPreset(option.id, option.label, t)
  const label = selected !== undefined ? optionLabel(selected) : (busy ? t('loading') : t('unavailable'))
  const description: string = state.error ?? t('description')

  return (
    <>
      <div className={css.row}>
        <div className={css.rowText}>
          <div className={css.title}>{t('title')}</div>
          <div className={css.desc} role={state.error === null ? undefined : 'alert'}>{description}</div>
        </div>
        <Select value={state.currentValue} onValueChange={selectPreset} open={open} onOpenChange={setOpen}
          disabled={busy || !state.writable || state.options.length === 0}>
          <SelectTrigger aria-label={label} size="sm" className="w-auto max-w-[55%] shrink-0">
            <SelectValue>{label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {state.options.map(option => <SelectItem key={option.id} value={option.id}>{optionLabel(option)}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <AlertDialog open={confirmingFullAccess} onOpenChange={changeConfirmation}>
        <AlertDialogContent className="counter-ui-root">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('confirm.title')}</AlertDialogTitle>
            <AlertDialogDescription>{t('confirm.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <Label className="flex items-start gap-2">
            <Checkbox checked={acknowledged} onCheckedChange={acknowledge} />
            {t('confirm.acknowledge')}
          </Label>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('confirm.cancel')}</AlertDialogCancel>
            <Button variant="destructive" disabled={!acknowledged || !state.writable || state.status === 'saving'}
              onClick={confirmFullAccess}>{t('confirm.enable')}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Permission row copy. */
    'settings.permission': PermissionSettingsKey
  }
}
