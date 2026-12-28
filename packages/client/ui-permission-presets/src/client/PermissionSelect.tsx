import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, Badge, Checkbox, Eye, FolderPen, Label, Select, SelectContent, SelectItem,
  SelectTrigger, ShieldAlert, ShieldCheck,
} from '@counter/ui/client'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PresetOption } from '@deepseek-ai/dsh-permission-presets/client'
// Type-only: pulls the conversation-owned permission slot declaration and
// the standard session projection hook into this package's Client face.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PermissionCatalogState } from './catalog.ts'
import { PERMISSION_ACCESS_NS } from './locales.ts'
import {
  AUTO_REVIEW_PRESET as AUTO_REVIEW,
  displayPermissionPreset,
  FULL_ACCESS_PRESET as FULL_ACCESS,
} from './presentation.ts'
import css from './PermissionSelect.module.css'

const permissionGlyphs = new Map([
  ['read-only', Eye],
  ['workspace-write', FolderPen],
  [FULL_ACCESS, ShieldAlert],
  [AUTO_REVIEW, ShieldCheck],
])

function permissionLabel(
  value: string,
  name: string,
  t: PermissionSelectProps['t'],
): string {
  if (value === AUTO_REVIEW) return t('auto.label')
  return displayPermissionPreset(value, name, key => t(key))
}

function optionBadge(value: string, t: PermissionSelectProps['t']): string | undefined {
  return value === AUTO_REVIEW ? t('auto.badge') : undefined
}

/** Resolve locale-owned copy for the shipped Auto option; preserve host copy for other presets. */
function optionDescription(
  option: PresetOption,
  t: PermissionSelectProps['t'],
): string | undefined {
  return option.value === AUTO_REVIEW ? t('auto.description') : option.description
}

/** Business face injected by the permission package's slot registration. */
export interface PermissionSelectInjected {
  hooks: {
    /** One process catalog shared with the slash popup. */
    permissionCatalog: HostObservable<PermissionCatalogState>
  }
  /** Submit one current-session preset through the existing command writer. */
  select: (preset: string) => Promise<boolean>
}

/** Complete props derived from the conversation slot, injected hooks, and locale. */
export type PermissionSelectProps =
  PropsRuntime<'conversation.input.permission'>
  & InjectFace<PermissionSelectInjected>
  & PropsLocale<typeof PERMISSION_ACCESS_NS>

export function PermissionSelect({
  locked, select, usePermissionCatalog, useProjection, t,
}: PermissionSelectProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const acknowledgementId = useId()
  const selection = useProjection('permissions')
  const catalog = usePermissionCatalog(state => state.value)
  const [pick, setPick] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)

  useEffect(() => {
    if (!locked && selection !== undefined && catalog !== null
      && (confirmation === null || catalog.options.some(option => option.value === confirmation))) return
    setOpen(false)
    setAcknowledged(false)
    setConfirmation(null)
  }, [catalog, confirmation, locked, selection])

  const submit = useCallback((id: string): void => {
    setPick(id)
    void select(id)
      .catch(() => false)
      .then(() => { setPick(null) })
  }, [select])

  const closeConfirmation = useCallback((): void => {
    setAcknowledged(false)
    setConfirmation(null)
  }, [])

  // The dialog opens only for the two presets that need a risk acknowledgement.
  const confirmationPreset = confirmation === AUTO_REVIEW ? AUTO_REVIEW : FULL_ACCESS
  const confirmSelection = useCallback((): void => {
    if (!acknowledged || locked || !catalog?.options.some(option => option.value === confirmation)) return
    closeConfirmation()
    submit(confirmationPreset)
  }, [acknowledged, catalog, closeConfirmation, confirmation, confirmationPreset, locked, submit])

  const closeOptions = useCallback((event: Event) => {
    if (trigger.current?.disabled) event.preventDefault()
  }, [])
  const restoreFocus = useCallback((event: Event) => {
    event.preventDefault()
    trigger.current?.focus()
  }, [])
  const acknowledge = useCallback((value: boolean | 'indeterminate') => { setAcknowledged(value === true) }, [])
  const changeConfirmation = useCallback((next: boolean) => {
    if (!next) closeConfirmation()
  }, [closeConfirmation])

  const choose = useCallback((id: string): void => {
    /* v8 ignore next -- the menu renders only after the selection and catalog load */
    if (selection === undefined) return
    setOpen(false)
    if (id === selection.currentValue) return
    if (id === FULL_ACCESS || id === AUTO_REVIEW) {
      setAcknowledged(false)
      setConfirmation(id)
      return
    }
    submit(id)
  }, [selection, submit])
  if (selection === undefined || catalog === null) return null

  const currentValue = pick !== null && catalog.options.some(option => option.value === pick)
    ? pick : selection.currentValue
  const current = catalog.options.find(option => option.value === currentValue)
  const currentLabel = current === undefined
    ? permissionLabel(currentValue, currentValue, t)
    : permissionLabel(current.value, current.name, t)
  const busy = pick !== null || confirmation !== null

  const Icon = permissionGlyphs.get(currentValue)
  const confirmationTitle = confirmation === AUTO_REVIEW
    ? t('auto.confirm.title')
    : t('confirm.title')
  const confirmationDescription = confirmation === AUTO_REVIEW
    ? t('auto.confirm.description')
    : t('confirm.description')
  const confirmationAcknowledge = confirmation === AUTO_REVIEW
    ? t('auto.confirm.acknowledge')
    : t('confirm.acknowledge')
  const confirmationEnable = confirmation === AUTO_REVIEW
    ? t('auto.confirm.enable')
    : t('confirm.enable')

  return (
    <>
      <Select open={open} onOpenChange={setOpen} value={currentValue} onValueChange={choose} disabled={locked || busy}>
        <SelectTrigger ref={trigger} className={css.trigger} size="sm" aria-label={t('mode', { name: currentLabel })}
          title={current === undefined ? undefined : optionDescription(current, t)}>
          {Icon && <span className={css.triggerIcon} aria-hidden><Icon /></span>}
          <span className={css.triggerLabel}>{currentLabel}</span>
        </SelectTrigger>
        <SelectContent side="top" align="start" collisionPadding={12} className={css.menu}
          onCloseAutoFocus={closeOptions}>
          {catalog.options.map((option) => {
            const Glyph = permissionGlyphs.get(option.value)
            const label = permissionLabel(option.value, option.name, t)
            const badge = optionBadge(option.value, t)
            return (
              <SelectItem key={option.value} value={option.value} textValue={label}
                title={optionDescription(option, t)}>
                <span className={css.optionLabel} aria-label={badge === undefined ? label : `${label} ${badge}`}>
                  {Glyph && <Glyph aria-hidden />}
                  <span className={css.optionLabelText}>{label}</span>
                  {badge && <Badge variant="secondary" className={css.badge}>{badge}</Badge>}
                </span>
              </SelectItem>
            )
          })}
        </SelectContent>
      </Select>
      {confirmation !== null && (
        <AlertDialog open onOpenChange={changeConfirmation}>
          <AlertDialogContent className={css.confirm} onCloseAutoFocus={restoreFocus}>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirmationTitle}</AlertDialogTitle>
              <AlertDialogDescription>{confirmationDescription}</AlertDialogDescription>
            </AlertDialogHeader>
            <Label htmlFor={acknowledgementId} className={css.consent}>
              <Checkbox id={acknowledgementId} checked={acknowledged} disabled={locked}
                onCheckedChange={acknowledge} />
              {confirmationAcknowledge}
            </Label>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('confirm.cancel')}</AlertDialogCancel>
              <AlertDialogAction disabled={locked || !acknowledged} onClick={confirmSelection}>
                {confirmationEnable}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}
