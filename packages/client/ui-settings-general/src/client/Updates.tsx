import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Switch } from '@counter/ui/client'
import type { DesktopUpdater, UpdateAction, UpdateSnapshot } from '../types.ts'
import css from './GeneralSection.module.css'

export function Updates({ open }: { open?: () => void }) {
  const api = (window as Window & { dshDesktop?: { updater?: DesktopUpdater } }).dshDesktop?.updater
  const [state, set] = useState<UpdateSnapshot>()
  const [failed, fail] = useState(false)
  const zh = document.documentElement.lang.startsWith('zh')
  const text = (en: string, cn: string) => zh ? cn : en
  useEffect(() => {
    if (!api) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      const value = await api('status').catch(() => undefined)
      if (!active) return
      set(value)
      timer = setTimeout(() => { void refresh() }, value?.phase === 'downloading' ? 600 : open ? 10000 : 2000)
    }
    void refresh()
    return () => { active = false; clearTimeout(timer) }
  }, [api, open !== undefined])
  const send = useCallback((action: UpdateAction) => {
    fail(false)
    void api?.(action).then(set, () => { fail(true) })
  }, [api])
  const primary = useCallback(() => send(state?.phase === 'ready' ? 'install' : state?.phase === 'available'
    ? 'download' : 'check'), [send, state?.phase])
  const toggle = useCallback((value: boolean) => send(value ? 'enable' : 'disable'), [send])
  const manual = useCallback(() => send('manual'), [send])
  if (!state || !api) return null
  const { next, phase, current, automatic, progress, channel, checked } = state
  const busy = ['checking', 'downloading', 'installing'].includes(phase)
  const label = phase === 'downloading' ? text('Downloading ', '正在下载 ') + progress + '%'
    : phase === 'ready' ? text('Restart to update', '重启并更新')
      : phase === 'installing' ? text('Preparing update…', '正在准备更新…')
        : phase === 'checking' ? text('Checking…', '正在检查…')
          : next && phase === 'available' ? text('Download update', '下载更新') : text('Check for updates', '检查更新')
  if (open) return next && phase !== 'error' ? <Button size="sm" variant="ghost" onClick={open}>
    ↑ {phase === 'available' ? text('Update available', '发现新版本') : label} · {next.version}
  </Button> : null
  return <section className={css.group}>
    <h3 className={css.groupTitle}>{text('Updates', '版本更新')}</h3>
    <Card className={css.card}>
      <div className="flex flex-col gap-3 py-4 text-sm">
        <div className="flex items-center justify-between">Counter {current}
          <Button disabled={busy} size="sm" onClick={primary}>{label}</Button>
        </div>
        <label className="flex items-center justify-between">{text('Check automatically', '自动检查更新')}
          <Switch checked={automatic} disabled={busy} onCheckedChange={toggle} />
        </label>
        <label className="flex items-center justify-between">{text('Update channel', '更新渠道')}
          <select disabled={busy} value={channel} onChange={event => send(event.target.value === 'beta' ? 'beta' : 'stable')}>
            <option value="stable">Stable</option><option value="beta">Beta</option>
          </select>
        </label>
        {checked > 0 && <small>{text('Last checked ', '上次检查 ')}{new Date(checked).toLocaleString()}</small>}
        {next && <details><summary>{next.version} · {Math.ceil(next.size / 1048576)} MB · {text('Release notes', '更新日志')}</summary>
          <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{next.notes}</div></details>}
        {phase === 'downloading' && <progress className="w-full" max={100} value={progress} />}
        {phase === 'idle' && checked > 0 && <small>{text('Up to date', '已是最新版本')}</small>}
        {(failed || state.message) && <div role="alert">{state.message ?? text('Update failed', '更新失败')}
          <Button size="sm" variant="ghost" onClick={manual}>{text('Open releases', '前往下载')}</Button></div>}
      </div>
    </Card>
  </section>
}
