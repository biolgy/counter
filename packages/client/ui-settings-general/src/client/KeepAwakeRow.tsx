/** General Settings control that keeps the machine awake while work is running (Desktop only). */
import { useCallback, useState } from 'react'
import { Switch } from '@counter/ui/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { KeepAwakeSnapshot } from './keep-awake.ts'
import css from './KeepAwakeRow.module.css'

/** Accepted setting and ordered mutation supplied by the settings owner. */
export interface KeepAwakeRowInjected {
  hooks: { keepAwake: ObservableSnapshot<KeepAwakeSnapshot> }
  setPreventSleep(enabled: boolean): Promise<void>
}

/**
 * Render the keep-awake toggle and whether it holds right now.
 * @param props - accepted preference, writer and localized copy.
 * @returns the General Settings row.
 */
export function KeepAwakeRow({ useKeepAwake, setPreventSleep, t }:
  PropsRuntime<'settings.general.item'> & PropsLocale<'settings'> & InjectFace<KeepAwakeRowInjected>) {
  const { preventSleep, busy } = useKeepAwake(value => value)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const changePreventSleep = useCallback((next: boolean): void => {
    setFailed(false)
    setPending(true)
    void setPreventSleep(next).catch(() => { setFailed(true) }).finally(() => { setPending(false) })
  }, [setPreventSleep])
  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('keepAwake.title')}</div>
      {/* Only an enabled preference says anything about the moment; the off state needs no badge. */}
      {preventSleep && <div className={css.state}>
        <span aria-hidden="true" className={busy ? css.holding : css.waiting} />
        {busy ? t('keepAwake.holding') : t('keepAwake.waiting')}
      </div>}
      {failed && <div role="alert" className={css.error}>{t('keepAwake.error')}</div>}
    </div>
    <Switch checked={preventSleep} disabled={pending} aria-label={t('keepAwake.title')}
      onCheckedChange={changePreventSleep} />
  </div>
}
