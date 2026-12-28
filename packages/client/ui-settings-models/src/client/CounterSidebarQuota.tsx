/** Desktop sidebar quota overview and per-source windows. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ModelDirectoryResolver } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  Badge, Button, ChartContainer, Clock3, Gauge, cn, Pin, PolarAngleAxis, Popover, PopoverContent, PopoverTrigger,
  Progress, RadialBar, RadialBarChart, RefreshCw, ScrollArea, Separator, Settings2,
} from '@counter/ui/client'
import {
  fetchQuotaSnapshots,
  MODEL_HUB_UPDATED_EVENT,
  openModelsSettings,
  refreshQuotaSnapshots,
  type NormalizedQuotaWindow,
  type QuotaSnapshot,
} from './counter-model-hub-storage.ts'
import { en } from './locales.ts'

type SessionId = Parameters<ModelDirectoryResolver['directoryFor']>[0]
type Translate = (key: keyof typeof en) => string
type Directory = {
  subscribe(listener: () => void): () => void
  getSnapshot(): { current: { provider: string } | null }
}

/** Root sidebar slot, with the current conversation's shared model directory. */
export interface CounterSidebarQuotaProps extends Partial<Pick<PropsRuntime<'root'>, 'useSessions'>> {
  readonly wide?: boolean
  readonly t?: Translate
  readonly modelStore?: (id: SessionId) => Directory | undefined
}

const PIN_KEY = 'counter.quota.pins'
const LIMIT = 4
const palette = ['var(--counter-signal)', 'var(--counter-foreground)', 'var(--counter-success)', 'var(--counter-warning)']

function readPins(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(0, LIMIT - 1) : []
  } catch {
    return []
  }
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function formatCountdown(
  resetAtMs: number | undefined,
  fallbackText: string | undefined,
  t: (key: keyof typeof en) => string,
): string | undefined {
  if (resetAtMs !== undefined && Number.isFinite(resetAtMs)) {
    const diffMs = resetAtMs - Date.now()
    if (diffMs <= 60_000) return t('quotaResetsSoon')
    const totalMins = Math.ceil(diffMs / 60_000)
    const days = Math.floor(totalMins / (24 * 60))
    const remHours = Math.floor((totalMins % (24 * 60)) / 60)
    const remMins = totalMins % 60
    let duration: string
    if (days >= 1) {
      duration = remHours > 0 && days < 3 ? `${String(days)}d ${String(remHours)}h` : `${String(days)}d`
    } else if (remHours >= 1) {
      duration = remMins > 0 ? `${String(remHours)}h ${String(remMins)}m` : `${String(remHours)}h`
    } else {
      duration = `${String(remMins)}m`
    }
    return t('quotaResetsIn').replace('{duration}', duration)
  }
  if (fallbackText !== undefined && fallbackText.trim() !== '') {
    return t('quotaResetsIn').replace('{duration}', fallbackText.trim())
  }
  return undefined
}

function compactWindowLabel(win: NormalizedQuotaWindow): string {
  if (win.group !== undefined && win.group !== '') {
    const shortGroup = win.group.replace(/\s+models?$/iu, '').trim()
    const tail = win.shortTag ?? win.label
    return tail !== '' ? `${shortGroup} · ${tail}` : shortGroup
  }
  return win.label || win.shortTag || ''
}

function groupWindows(
  windows: readonly NormalizedQuotaWindow[],
): readonly { readonly group?: string; readonly items: readonly NormalizedQuotaWindow[] }[] {
  const groups: Array<{ group?: string; items: NormalizedQuotaWindow[] }> = []
  const byName = new Map<string, { group?: string; items: NormalizedQuotaWindow[] }>()
  for (const win of windows) {
    const key = win.group ?? ''
    let bucket = byName.get(key)
    if (bucket === undefined) {
      bucket = key === '' ? { items: [] } : { group: key, items: [] }
      byName.set(key, bucket)
      groups.push(bucket)
    }
    bucket.items.push(win)
  }
  return groups
}

function percent(snapshot: QuotaSnapshot, win = snapshot.primary): number | undefined {
  if (snapshot.status !== 'ok' && snapshot.status !== 'stale') return undefined
  const pct = win.remainingPercent
  return pct !== undefined && Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : undefined
}

function label(snapshot: QuotaSnapshot, t: Translate, win = snapshot.primary): string {
  if (snapshot.status === 'unsupported') return t('quotaUnsupported')
  if (snapshot.status === 'loading') return t('quotaLoading')
  if (snapshot.status === 'unavailable') return t('quotaUnavailable')
  const text = win.valueText || '—'
  if (percent(snapshot, win) === 0) return `${text} · ${t('quotaEmpty')}`
  return win.isEstimate === true ? `${t('quotaEstimateBadge')} ${text}` : text
}

function fill(snapshot: QuotaSnapshot, index: number): string {
  if (snapshot.status === 'stale') return 'var(--counter-muted-foreground)'
  return palette[index] ?? 'var(--counter-muted-foreground)'
}

function QuotaPlot({ sources }: { readonly sources: readonly QuotaSnapshot[] }): ReactNode {
  if (!sources.length) return <Gauge aria-hidden="true" className="size-5 text-muted-foreground" />
  const data = sources.map((item, index) => ({
    name: item.id,
    remaining: percent(item) ?? 0,
    fill: fill(item, index),
  })).reverse()
  return (
    <ChartContainer
      aria-hidden="true"
      className="size-9 shrink-0 aspect-square"
      initialDimension={{ width: 36, height: 36 }}
      config={{ track: { color: 'color-mix(in oklab, var(--counter-foreground) 12%, transparent)' } }}
    >
      <RadialBarChart
        accessibilityLayer={false}
        data={data}
        innerRadius={17 - 3.5 * data.length}
        outerRadius={17}
        startAngle={90}
        endAngle={-270}
        barSize={2.5}
      >
        <PolarAngleAxis type="number" domain={[0, 100]} tick={false} axisLine={false} />
        <RadialBar dataKey="remaining" isAnimationActive={false} background={{ fill: 'var(--color-track)' }} cornerRadius={2} />
      </RadialBarChart>
    </ChartContainer>
  )
}

function summarize(snapshot: QuotaSnapshot, t: Translate): string {
  const stale = snapshot.status === 'stale' ? ` · ${t('quotaStale')}` : ''
  return `${snapshot.displayName} · ${label(snapshot, t)}${stale}`
}

function SourceWindows({ snapshot, t }: { readonly snapshot: QuotaSnapshot; readonly t: Translate }): ReactNode {
  if (snapshot.status !== 'ok' && snapshot.status !== 'stale') {
    return <p className="break-words text-xs text-muted-foreground">{snapshot.error || label(snapshot, t)}</p>
  }
  return (
    <>
      {groupWindows(snapshot.windows.length ? snapshot.windows : [snapshot.primary]).map((group, index) => (
        <div key={index} className="grid min-w-0 gap-2">
          {group.group && <span className="truncate text-xs font-medium">{group.group}</span>}
          {group.items.map((win, i) => {
            const reset = formatCountdown(win.resetAtMs, win.resetText, t)
            return (
              <div key={i} className="min-w-0 text-xs tabular-nums">
                <div className="flex min-w-0 justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{win.label || snapshot.displayName}</span>
                  <span className={cn('shrink-0 font-medium', percent(snapshot, win) === 0 && 'text-destructive')}>
                    {label(snapshot, t, win)}
                  </span>
                </div>
                {reset && <span className="mt-1 flex min-w-0 items-center gap-1 truncate text-muted-foreground"><Clock3 className="size-3 shrink-0" /><span className="truncate">{reset}</span></span>}
              </div>
            )
          })}
        </div>
      ))}
      {snapshot.status === 'stale' && <span className="text-xs text-muted-foreground">{t('quotaStaleHint')}</span>}
    </>
  )
}

function SourceSummary({ snapshot, t, pinned }: {
  readonly snapshot: QuotaSnapshot
  readonly t: Translate
  readonly pinned: boolean
}): ReactNode {
  const multi = snapshot.windows.length > 1 && (snapshot.status === 'ok' || snapshot.status === 'stale')
  const windows = multi ? snapshot.windows.slice(0, 2) : [snapshot.primary]
  return (
    <>
      <span className="flex w-full items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-left font-medium">{snapshot.displayName}</span>
        {pinned && <Pin className="size-3 text-muted-foreground" />}
        {snapshot.status === 'stale' && <span className="text-muted-foreground">{t('quotaStale')}</span>}
        {!multi && <span className="tabular-nums">{label(snapshot, t)}</span>}
      </span>
      {windows.map((win, index) => {
        const pct = percent(snapshot, win)
        return (
          <span key={index} className="grid w-full gap-1">
            {multi && (
              <span className="flex min-w-0 justify-between gap-1 text-xs text-muted-foreground">
                <span className="truncate">{compactWindowLabel(win)}</span>
                <span className="shrink-0 tabular-nums">{label(snapshot, t, win)}</span>
              </span>
            )}
            {pct !== undefined && (
              <Progress
                aria-label={compactWindowLabel(win) || snapshot.displayName}
                value={pct}
                className="h-[3px] bg-foreground/10"
                indicatorClassName={cn('bg-foreground/80', pct < 20 && 'bg-destructive', snapshot.status === 'stale' && 'bg-muted-foreground')}
              />
            )}
          </span>
        )
      })}
    </>
  )
}

/**
 * Display enabled quota sources from the Host without combining their units or windows.
 * @param props - Sidebar state, session selector, model directory and translation service.
 * @returns Expanded source controls or a single compact quota plot.
 */
export function CounterSidebarQuota({ wide = true, t = defaultTranslate, useSessions, modelStore }: CounterSidebarQuotaProps): ReactNode {
  const session = useSessions?.(state => Object.values(state.byId).find(item => (item.retainedBy.mainView ?? 0) > 0)?.id)
  const directory = useMemo(() => session ? modelStore?.(session) : undefined, [modelStore, session])
  const subscribe = useCallback((notify: () => void) => directory?.subscribe(notify) ?? (() => {}), [directory])
  const provider = useSyncExternalStore(subscribe, () => directory?.getSnapshot().current?.provider)
  const current = provider?.startsWith('cli:') ? provider : provider ? `api:${provider}` : undefined
  const [pins, setPins] = useState(readPins)
  const [sources, setSources] = useState<readonly QuotaSnapshot[]>([])
  const [opened, setOpened] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!opened) return
    const timer = setInterval(() => { tick(n => n + 1) }, 60_000)
    return () => { clearInterval(timer) }
  }, [opened])
  useEffect(() => { setOpened(undefined) }, [wide])
  const sequence = useRef(0)

  const sync = useCallback(async (manual = false, id?: string): Promise<void> => {
    const request = ++sequence.current
    setRefreshing(manual)
    const result = manual ? await refreshQuotaSnapshots(id) : await fetchQuotaSnapshots()
    if (sequence.current !== request) return
    setRefreshing(false)
    if (result !== undefined) setSources(result)
    else setSources(previous => previous.map(item => ({
      ...item, status: item.status === 'ok' ? 'stale' : item.status === 'loading' ? 'unavailable' : item.status,
    })))
  }, [])

  useEffect(() => {
    const update = (): void => { void sync() }
    update()
    const timer = setInterval(update, 300_000)
    window.addEventListener(MODEL_HUB_UPDATED_EVENT, update)
    return () => {
      sequence.current++
      clearInterval(timer)
      window.removeEventListener(MODEL_HUB_UPDATED_EVENT, update)
    }
  }, [sync])

  useEffect(() => {
    if (refreshing || !sources.some(item => item.status === 'loading')) return
    const timer = setTimeout(() => { void sync() }, 1500)
    return () => { clearTimeout(timer) }
  }, [sources, refreshing, sync])

  if (!sources.length) return null
  const priority = (item: QuotaSnapshot): number => {
    if (item.id === current) return -1
    const index = pins.indexOf(item.id)
    return index < 0 ? LIMIT : index
  }
  const ranked = [...sources].sort((a, b) => priority(a) - priority(b))
  const visible = ranked.filter(item => percent(item) !== undefined).slice(0, LIMIT)
  const pin = (id: string): void => {
    const next = pins.includes(id) ? pins.filter(item => item !== id) : [id, ...pins].slice(0, LIMIT - 1)
    setPins(next)
    try { localStorage.setItem(PIN_KEY, JSON.stringify(next)) } catch { /* Keep this window's selection. */ }
  }
  const more = sources.length - visible.length
  const hint = [t('quotaSummaryTitle'), ...ranked.slice(0, LIMIT).map(item => summarize(item, t)),
    ranked.length > LIMIT ? t('quotaMore').replace('{count}', String(ranked.length - LIMIT)) : ''].filter(Boolean).join('\n')
  const control = (source?: QuotaSnapshot): ReactNode => {
    const key = source?.id ?? 'rail'
    const items = source ? [source] : ranked
    return (
      <Popover key={key} open={opened === key} onOpenChange={(open) => { setOpened(open ? key : undefined) }}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            title={source ? summarize(source, t) : hint}
            aria-label={source ? summarize(source, t) : hint}
            className={cn('data-[state=open]:bg-accent', source
              ? 'h-auto w-full flex-col gap-1.5 rounded-lg px-2 py-2 text-xs font-normal'
              : 'size-10 rounded-xl p-0')}
          >
            {source ? <SourceSummary snapshot={source} t={t} pinned={pins.includes(source.id)} /> : <QuotaPlot sources={visible} />}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          aria-label={t('quotaSummaryTitle')}
          side="right"
          align="end"
          sideOffset={10}
          className="w-80 max-w-[calc(100vw-24px)] gap-0 overflow-hidden p-0"
        >
          <ScrollArea className="max-h-[min(55vh,440px)]">
            {items.map(item => (
              <section key={item.id} className="grid min-w-0 gap-2 border-b border-border px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  {!source && visible.includes(item) && (
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: fill(item, visible.indexOf(item)) }} />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{item.displayName}</span>
                  <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">{item.kind === 'api' ? 'API' : 'CLI'}</Badge>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    aria-label={`${pins.includes(item.id) ? t('quotaUnpin') : t('quotaPin')} · ${item.displayName}`}
                    aria-pressed={pins.includes(item.id)}
                    onClick={() => { pin(item.id) }}
                  >
                    <Pin className={cn('size-3.5', pins.includes(item.id) && 'fill-current')} />
                  </Button>
                </div>
                <SourceWindows snapshot={item} t={t} />
              </section>
            ))}
          </ScrollArea>
          <div className="flex items-center justify-between p-1.5">
            <Button type="button" variant="ghost" size="sm" disabled={refreshing} onClick={() => { void sync(true, source?.id) }}>
              <RefreshCw className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')} />
              {refreshing ? t('quotaRefreshing') : t('quotaRefreshNow')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setOpened(undefined); openModelsSettings() }}>
              <Settings2 className="size-3.5" />{t('quotaManage')}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    )
  }
  if (!wide) {
    return (
      <div className="counter-ui-transparent flex flex-col items-center gap-0.5 py-1">
        {control()}
        {more > 0 && <span aria-hidden="true" className="text-[10px] tabular-nums text-muted-foreground">+{more}</span>}
      </div>
    )
  }
  return (
    <div className="counter-ui-transparent w-full min-w-0 px-1.5 py-1">
      <Separator className="mb-1" />
      <ScrollArea className="w-full max-h-[min(36vh,224px)]">
        {ranked.map(item => control(item))}
      </ScrollArea>
    </div>
  )
}
