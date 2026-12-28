import { useCallback } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, ChevronDown, Minus, Plus } from '@counter/ui/client'
import { FONT_SIZE_SPECS, type FontRole } from '../theme-settings.ts'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { createFontRowStore } from './settings-store.ts'
import css from './FontSizeRow.module.css'

/** Injected business face: the row's font role and its write (t rides the standard locale seat). */
export interface FontSizeRowInjected {
  /** Font role this row edits. */
  role: FontRole
  /** Change this role's font size (integer px within its FONT_SIZE_SPECS range). */
  setFontSize: (px: number) => void
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type FontSizeRowComponentProps =
  PropsRuntime<'settings.general.item'> & PropsStore<ReturnType<typeof createFontRowStore>>
  & PropsLocale<'settings.theme'> & FontSizeRowInjected & {
    /** Disclosure button after the unit label; the font settings group passes it for the text row. */
    expander?: FontSizeRowExpander | undefined
  }

/** Controlled disclosure state for the button that expands more font settings. */
export interface FontSizeRowExpander {
  /** Whether the controlled region is shown. */
  open: boolean
  /** Id of the controlled region. */
  controls: string
  /** Toggle the region. */
  onToggle: () => void
}

/**
 * Render the font-size row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function FontSizeRow({ t, role, setFontSize, useStore, expander }: FontSizeRowComponentProps) {
  const fontSize = useStore(s => s.fontSizes[role])
  const decrease = useCallback(() => { setFontSize(fontSize - 1) }, [fontSize, setFontSize])
  const increase = useCallback(() => { setFontSize(fontSize + 1) }, [fontSize, setFontSize])
  const { min, max } = FONT_SIZE_SPECS[role]
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t(`fontSize.${role}.title`)}</div>
        <div className={css.desc}>{t(`fontSize.${role}.description`)}</div>
      </div>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon" className="size-7" aria-label={t(`fontSize.${role}.decrease`)}
          disabled={fontSize <= min} onClick={decrease}><Minus /></Button>
        <span className="min-w-10 text-center font-mono text-xs"><span>{fontSize}</span> <span>{t('fontSize.unit')}</span></span>
        <Button variant="ghost" size="icon" className="size-7" aria-label={t(`fontSize.${role}.increase`)}
          disabled={fontSize >= max} onClick={increase}><Plus /></Button>
        {expander && <Button variant="ghost" size="icon" className="size-7"
          aria-label={t('fontSize.more')} title={t('fontSize.more')} aria-expanded={expander.open}
          aria-controls={expander.controls} onClick={expander.onToggle}>
          <ChevronDown className={expander.open ? 'rotate-180' : undefined} />
        </Button>}
      </div>
    </div>
  )
}
