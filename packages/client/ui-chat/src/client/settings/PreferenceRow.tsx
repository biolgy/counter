import { flushSync } from 'react-dom'
import { useCallback, useRef, useState } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@counter/ui/client'
import css from './PreferenceRow.module.css'

function keepFocus(event: Event): void {
  const trigger = document.activeElement
  if (trigger?.getAttribute('role') === 'combobox') event.preventDefault()
}

/**
 * Render a preference label and its menu; selection restores focus before publishing the new value.
 * @param props - localized copy, selected value, choices, and mutation callback.
 * @returns the settings row.
 */
export function PreferenceRow({ title, description, value, selectedLabel, options, onSelect }: {
  title: string
  description: string
  value: string
  selectedLabel: string
  options: readonly { id: string; label: string }[]
  onSelect: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const selectorRef = useRef<HTMLButtonElement>(null)
  const selectMode = useCallback((id: string): void => {
    // Release the Select focus trap before the preference changes the visible transcript rows.
    flushSync(() => { setOpen(false) })
    selectorRef.current?.focus({ preventScroll: true })
    onSelect(id)
  }, [onSelect])
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{title}</div>
        <div className={css.desc}>{description}</div>
      </div>
      <Select open={open} onOpenChange={setOpen} value={value} onValueChange={selectMode}>
        <SelectTrigger aria-label={selectedLabel} ref={selectorRef} size="sm" className="w-auto max-w-[55%] shrink-0">
          <SelectValue>{selectedLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent onCloseAutoFocus={keepFocus}>
          {options.map(option => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )
}
