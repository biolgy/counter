/** Desktop project memory. Navigation and inspection never issue a mutation. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { TimelineSnapshot } from '@counter/project'
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger,
  ArrowUpRight, Boxes, Button, CircleCheck, CircleDashed, FileText, History, Input, LayoutDashboard, BookOpen, Layers, GitFork, Search,
  ListTree, PieChart, Pie, ChartContainer, RefreshCw, Tabs, TabsContent, TabsList, TabsTrigger, TriangleAlert, cn,
} from '@counter/ui/client'
import { WorkspaceRail } from './CounterWorkspaceRail.tsx'
import { TimelinePlan } from './CounterTimelinePlan.tsx'
import { Architecture, TimelineHistory } from './CounterTimelineEvidence.tsx'
import { day, history, links, statuses, type TimelineEntry, type TimelineFocus, type TimelineView, type TimelineTranslate } from './timeline-model.ts'
import { en } from './locales.ts'

const views = [
  ['overview', 'timelineOverview', LayoutDashboard], ['plan', 'timelineZonePlan', ListTree],
  ['architecture', 'timelineArchitecture', Boxes], ['history', 'timelineEventHistory', History],
] as const

const groups = [
  ['global', 'timelineSectionGlobal'], ['targeted', 'timelineSectionTargeted'],
  ['design', 'timelineSectionDesigns'], ['library', 'timelineSectionLibrary'],
] as const

const DEFAULT_RAIL_GROUPS = groups.map(([id]) => id)

function readRailGroups(projectId: string): string[] {
  if (typeof window === 'undefined') return [...DEFAULT_RAIL_GROUPS]
  try {
    const raw = window.localStorage.getItem(`counter.timeline.rail-groups:${projectId}`)
    if (!raw) return [...DEFAULT_RAIL_GROUPS]
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return [...DEFAULT_RAIL_GROUPS]
    const allowed = new Set<string>(DEFAULT_RAIL_GROUPS)
    return parsed.filter((item): item is string => typeof item === 'string' && allowed.has(item))
  } catch {
    return [...DEFAULT_RAIL_GROUPS]
  }
}

function saveRailGroups(projectId: string, values: string[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(`counter.timeline.rail-groups:${projectId}`, JSON.stringify(values))
  } catch { /* Ignore storage errors. */ }
}

function readView(projectId: string): string {
  if (typeof window === 'undefined') return 'overview'
  try {
    const raw = window.localStorage.getItem(`counter.timeline.view:${projectId}`)
    if (raw === 'overview' || raw === 'plan' || raw === 'architecture' || raw === 'history') return raw
  } catch { /* Ignore storage errors. */ }
  return 'overview'
}

function saveView(projectId: string, view: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(`counter.timeline.view:${projectId}`, view)
  } catch { /* Ignore storage errors. */ }
}

function Overview({ data, t, locate, entries, showHistory }: TimelineView & {
  entries: TimelineEntry[]
  showHistory: () => void
}): ReactNode {
  const { stats, tasks, phases, project } = data
  const phase = new Map([
    ['discovery', t('timelinePhaseDiscovery')], ['design_and_plan', t('timelinePhaseDesignPlan')],
    ['executing', t('timelinePhaseExecuting')], ['needs_review', t('timelinePhaseNeedsReview')], ['completed', t('timelinePhaseCompleted')],
  ]).get(data.currentPhase)
  const percent = stats.totalTasks ? Math.round(100 * stats.doneTasks / stats.totalTasks) : 0
  const running = tasks.filter(n => n.task.status === 'running')
  const blocked = tasks.filter(n => n.task.status === 'blocked'
    || links(n).some(link => link.conflicts.length))
  const next = ['running', 'ready', 'planned'].flatMap(status => tasks.filter(n =>
    n.task.status === status && !blocked.includes(n)
    && n.task.dependsOn.every(id => tasks.some(other => other.task.id === id && other.task.status === 'done'))))[0]
  const decisions = data.assets.filter(asset => asset.type === 'decision')
  void running
  const narrative = entries.filter(entry => !entry.isAudit)
  return (
    <div className="mx-auto max-w-[1360px] pb-12">
      <section className="counter-project-cover relative flex items-center justify-between gap-4 overflow-hidden px-[5%] py-8">
        <div className="relative z-10 min-w-0 space-y-4">
          <p className="flex items-center gap-2 text-xs font-medium text-signal">
            <span className="size-2 rounded-full bg-signal ring-4 ring-signal/10" />{phase ?? t('timelineProject')}
          </p>
          <h1 className="text-[clamp(26px,4.7cqw,54px)] font-semibold leading-[1.07] tracking-[-0.055em] [overflow-wrap:anywhere]">
            {project.root.split(/[\\/]/u).filter(Boolean).at(-1)}
          </h1>
          {project.description && project.description !== project.root &&
            <p className="max-w-xl whitespace-pre-wrap text-[15px] leading-6">{project.description}</p>}
          {data.planSummary && <p className="max-w-xl whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{data.planSummary}</p>}
        </div>
        <div className="relative mr-[2%] size-[clamp(128px,25cqw,290px)] shrink-0" role="img"
          aria-label={t('timelineProgress') + ' ' + String(percent) + '%'}>
          <ChartContainer config={{}} className="absolute inset-0 aspect-square" initialDimension={{ width: 228, height: 228 }}>
            <PieChart accessibilityLayer={false}>
              <Pie data={Array.from({ length: 56 }, (_, i) => ({
                value: 1, fill: i < Math.round(percent * 0.56) ? 'var(--counter-signal)' : 'var(--counter-input)',
              }))} dataKey="value" startAngle={-32} endAngle={-328} innerRadius="81%" outerRadius="99%"
              paddingAngle={3.3} stroke="none" isAnimationActive={false} />
              <Pie data={[{ value: percent, fill: 'var(--counter-signal)' }, { value: 100 - percent, fill: 'var(--counter-border)' }]}
                dataKey="value" startAngle={-32} endAngle={-328} innerRadius="71%" outerRadius="73%"
                stroke="none" isAnimationActive={false} />
            </PieChart>
          </ChartContainer>
          <div className="pointer-events-none absolute inset-0 grid content-center justify-items-center tabular-nums">
            <span className="text-[clamp(26px,5.6cqw,64px)] font-medium leading-none tracking-[-0.06em]">
              {percent}<span className="ml-1 text-[0.48em] text-muted-foreground">%</span>
            </span>
            <span className="mt-1 font-mono text-[10px] text-muted-foreground @md:text-xs">
              {stats.doneTasks} / {stats.totalTasks} {t('timelineStatTasks')}
            </span>
            <span className="absolute right-[3%] top-1/2 size-[6%] -translate-y-1/2 rounded-full bg-signal" />
          </div>
        </div>
      </section>
      <div className="mx-[5%] mb-9 flex overflow-x-auto pb-2 pt-3" aria-label={t('timelineStatPhases')}>
        {phases.map((group, i) => (
          <Button key={group.key} variant="ghost" disabled={!group.tasks.length} title={group.label}
            className="group relative h-auto min-w-36 flex-1 flex-col items-start gap-1 rounded-none px-0 py-3 pr-5 text-left hover:bg-transparent"
            onClick={() => {
              const node = group.tasks.find(item => item.task.status !== 'done') ?? group.tasks[0]
              if (node) locate({ task: node.task.id })
            }}>
            <span className={cn('absolute left-0 right-1 top-0 h-[3px] rounded-full bg-border group-hover:bg-signal',
              group.status === 'completed' && 'bg-foreground',
              group.status === 'active' && 'bg-signal',
              group.tasks.some(n => n.task.status === 'running') && 'animate-pulse motion-reduce:animate-none')} />
            <span className="flex w-full justify-between font-mono text-[11px] font-normal text-muted-foreground">
              <span>{String(i + 1).padStart(2, '0')}</span>{group.doneCount}/{group.totalCount}
            </span>
            <span className="flex w-full items-center gap-2 text-[13px]">
              {group.status === 'completed' && <CircleCheck className="size-3.5" />}
              <span className="truncate">{group.label.replace(/^\d{2}\s+/u, '') || group.label}</span>
            </span>
          </Button>
        ))}
        {!tasks.length && <p className="text-sm">{t('timelineEmptyTasks')}</p>}
      </div>
      <div className="grid gap-10 px-[5%] @2xl:grid-cols-[1.32fr_1fr]">
        <section className="min-w-0 space-y-7">
          {next && <div>
            <h2 className="mb-3 text-base font-semibold tracking-tight">{t('timelineNext')}</h2>
            <Button variant="default" className="h-auto w-full justify-start gap-4 rounded-2xl p-6 text-left"
              onClick={() => { locate({ task: next.task.id }) }}>
              <CircleDashed className="size-5 text-current" />
              <span className="min-w-0 flex-1 whitespace-normal text-base font-medium">{next.task.title}
                {next.task.goal && next.task.goal !== next.task.title &&
                  <span className="mt-2 line-clamp-2 text-[13px] font-normal leading-5 opacity-75">{next.task.goal}</span>}
              </span><ArrowUpRight />
            </Button>
          </div>}
          {blocked.length > 0 && (
            <div>
              <h2 className="mb-2 text-[13px] font-medium text-muted-foreground">{t('timelineVerification')} · {blocked.length}</h2>
              {blocked.map(({ task }) => (
                <Button key={task.id} variant="ghost" className="w-full justify-start px-1 text-xs"
                  onClick={() => { locate({ task: task.id }) }}>
                  <span className="truncate">{task.title}</span>
                  <span className="ml-auto text-signal">{task.needsReview ? t('timelineTaskNeedsReview') : t(statuses[task.status])}</span>
                </Button>
              ))}
            </div>
          )}
        </section>
        <section className="min-w-0 space-y-6">
          {!!decisions.length && <div>
            <h2 className="mb-3 text-base font-semibold tracking-tight">{t('timelineKindDecision')}</h2>
            {decisions.map(asset => (
              <Button key={asset.id} variant="ghost" className="w-full justify-start px-1 text-xs"
                onClick={() => { locate({ asset: asset.id, version: asset.latestVersion }) }}>
                <FileText /><span className="truncate">{asset.title}</span>
              </Button>
            ))}
          </div>}
          <div>
            <Button variant="ghost" size="sm" onClick={showHistory} className="-ml-2 text-base font-semibold tracking-tight">
              {t('timelineRecent')}<ArrowUpRight />
            </Button>
            {narrative.slice(0, 5).map(entry => (
              <Button key={entry.id} variant="ghost" onClick={() => {
                if (entry.target) locate(entry.target)
                else if (entry.task) locate({ task: entry.task })
                else showHistory()
              }} className="h-auto w-full justify-start gap-4 border-b border-border px-1 py-3 text-left text-[13px]">
                <span className="font-mono text-[11px] text-muted-foreground">{day(entry.at).slice(5)}</span>
                <span className="line-clamp-2 whitespace-normal leading-5">{entry.title}</span>
              </Button>
            ))}
            {!narrative.length && <p className="py-3 text-xs text-muted-foreground">{t('timelineNoEvents')}</p>}
          </div>
        </section>
      </div>
    </div>
  )
}

function ProjectViews({ data, t, request, refresh }: Omit<TimelineView, 'locate'> & { refresh: () => void }): ReactNode {
  const [view, setView] = useState<string>(() => readView(data.project.id))
  const [railGroups, setRailGroups] = useState<string[]>(() => readRailGroups(data.project.id))
  const [origin, setOrigin] = useState('plan')
  const [selection, setSelection] = useState<TimelineFocus[]>([])
  const [search, setSearch] = useState('')
  const activeRuns = data.activeRuns ?? []
  useEffect(() => {
    setView(readView(data.project.id))
    setRailGroups(readRailGroups(data.project.id))
  }, [data.project.id])
  const entries = useMemo(() => history(data), [data])
  const focus = view === 'plan' ? selection.at(-1) : undefined
  const selected = focus && 'task' in focus ? data.tasks.find(n => n.task.id === focus.task) : undefined
  const related = new Map(selected ? links(selected).filter(row => row.origin !== 'scope').map(row => [row.assetId, row.version]) : [])
  const locate = (target: TimelineFocus): void => {
    setSearch('')
    setView('plan')
    saveView(data.project.id, 'plan')
    if (view !== 'plan') setOrigin(view)
    setSelection(previous => view === 'plan' ? [...previous.slice(-15), target] : [target])
  }
  const back = (): void => {
    if (selection.length === 1) {
      setView(origin)
      saveView(data.project.id, origin)
    }
    setSelection(previous => previous.slice(0, -1))
  }
  const props = { data, t, locate, request }
  const filtered = data.assets.filter(asset =>
    [asset.title, asset.summary, asset.id].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  const effectiveRailGroups = search.trim() !== ''
    ? groups.map(([id]) => id)
    : railGroups
  return (
    <Tabs value={view} onValueChange={(value) => {
      if (value === 'plan') setOrigin('plan')
      setView(value)
      saveView(data.project.id, value)
    }} className="@container min-h-0 flex-1 gap-0 text-foreground">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-[4%]">
        <WorkspaceRail label={t('timelineShowAssets')}>
          <div className="mb-3 flex items-center justify-between px-2 pt-2 text-sm font-semibold">
            {t('timelineColumnAssets')}<span className="font-mono text-xs text-muted-foreground">{data.assets.length}</span>
          </div>
          <div className="relative mb-2">
            <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
            <Input aria-label={t('timelineSearchAssets')} placeholder={t('timelineSearchAssets')} value={search}
              onChange={(event) => { setSearch(event.target.value) }} className="h-8 rounded-lg border-border bg-card/60 pl-8 text-xs" />
          </div>
          <Accordion type="multiple" value={effectiveRailGroups} onValueChange={(next) => {
            if (search.trim() !== '') return
            setRailGroups(next)
            saveRailGroups(data.project.id, next)
          }} className="w-full">
            {groups.map(([placement, key]) => {
              const Icon = { global: BookOpen, targeted: GitFork, design: Layers, library: FileText }[placement]
              const assets = filtered.filter(asset => asset.placement === placement)
              if (!assets.length) return null
              const hasLinked = assets.some(asset => related.has(asset.id))
              return (
                <AccordionItem key={placement} value={placement} className="border-b border-border/60 last:border-b-0">
                  <AccordionTrigger className="px-2 py-2.5 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:no-underline">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate">{t(key)}</span>
                      {hasLinked && <span className="size-1.5 shrink-0 rounded-full bg-signal" aria-hidden />}
                      <span className="ml-auto font-mono text-[10px] text-muted-foreground/80">{assets.length}</span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent className="pb-2">
                    <div className="space-y-0.5">
                      {assets.map((asset) => {
                        const active = focus && 'asset' in focus && focus.asset === asset.id
                        const linked = related.has(asset.id)
                        const version = active ? focus.version : related.get(asset.id) ?? asset.latestVersion
                        return (
                          <Button variant={active ? 'secondary' : 'ghost'} key={asset.id} title={asset.title}
                            data-navigate="" data-asset-card={asset.id} aria-pressed={!!active}
                            className={cn('h-8.5 w-full justify-start gap-2 rounded-lg px-2 text-[13px] font-normal', linked && 'bg-signal/10 text-signal')}
                            onClick={() => { locate({ asset: asset.id, version }) }}>
                            <Icon className={cn('size-3.5 shrink-0', active || linked ? 'text-signal' : 'text-muted-foreground')} />
                            <span className="truncate">{asset.title}</span>
                            <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">v{version}</span>
                          </Button>
                        )
                      })}
                    </div>
                  </AccordionContent>
                </AccordionItem>
              )
            })}
          </Accordion>
          {!filtered.length && <p className="p-2 text-xs text-muted-foreground">{t(search ? 'timelineNoMatchingAssets' : 'timelineEmptyAssets')}</p>}
        </WorkspaceRail>
        <TabsList aria-label={t('timelineTabTitle')} className="h-14 min-w-0 gap-3 bg-transparent p-0">
          {views.map(([id, label, Icon]) => (
            <TabsTrigger key={id} value={id} title={t(label)} aria-label={t(label)}
              className="h-full gap-2 rounded-none border-b-2 border-transparent px-2 text-[13px] data-[state=active]:border-signal data-[state=active]:shadow-none">
              <Icon className="size-3.5" /><span className="hidden @md:inline">{t(label)}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <Button variant="ghost" size="icon" className="ml-auto size-8 shrink-0 text-muted-foreground"
          title={t('hubRefresh')} aria-label={t('hubRefresh')} onClick={refresh}><RefreshCw className="size-3.5" /></Button>
      </div>
      {activeRuns.length > 0 && (
        <div role="status" aria-live="polite"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-signal/25 bg-signal/5 px-[4%] py-2 text-xs">
          <span className="size-2 shrink-0 rounded-full bg-signal animate-pulse motion-reduce:animate-none" aria-hidden />
          <span className="font-medium text-signal">{t('timelineRunningNow')}</span>
          {activeRuns.slice(0, 3).map(run => (
            <button key={run.runId} type="button"
              disabled={run.ephemeral === true}
              onClick={() => { if (!run.ephemeral) locate({ task: run.taskId }) }}
              className="inline-flex max-w-xs items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-left transition-colors hover:border-signal/50 disabled:cursor-default disabled:hover:border-border">
              <span className="shrink-0 font-medium text-foreground">{run.roleName}</span>
              <span className="truncate text-muted-foreground">{run.title}</span>
            </button>
          ))}
          {activeRuns.length > 3 && (
            <span className="font-mono text-[11px] text-muted-foreground">+{activeRuns.length - 3}</span>
          )}
        </div>
      )}
      <TabsContent value="overview" className="min-h-0 flex-1 overflow-y-auto">
        <Overview {...props} entries={entries} showHistory={() => { setView('history'); saveView(data.project.id, 'history') }} />
      </TabsContent>
      <TabsContent value="plan" className="min-h-0 flex-1 overflow-hidden">
        <TimelinePlan {...props} focus={focus} back={back} close={() => { setSelection([]) }} />
      </TabsContent>
      <TabsContent value="architecture" className="min-h-0 flex-1 overflow-hidden"><Architecture {...props} /></TabsContent>
      <TabsContent value="history" forceMount className="min-h-0 flex-1 overflow-y-auto data-[state=inactive]:hidden">
        <TimelineHistory {...props} entries={entries} />
      </TabsContent>
    </Tabs>
  )
}

/**
 * Mount one read-only Timeline per active project. A refresh retains navigation and the last successful snapshot.
 * @param props - Registered root, localized labels and optional draft handoff.
 * @returns Desktop project workspace.
 */
export function CounterTimelinePanel({ workspaceRoot, onRequest, t = key => en[key] }: {
  workspaceRoot?: string
  onRequest?: (text: string) => boolean
  t?: TimelineTranslate
}): ReactNode {
  const [data, setData] = useState<TimelineSnapshot>()
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState(false)
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  const freshRef = useRef(false)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refresh = useCallback(() => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = null
    freshRef.current = true
    setReload(value => value + 1)
  }, [])
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      setReload(value => value + 1)
    }, 300)
  }, [])
  useEffect(() => () => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
  }, [])
  useEffect(() => {
    if (!workspaceRoot) return
    const abort = new AbortController()
    const query = new URLSearchParams({ root: workspaceRoot, view: 'workspace' })
    if (freshRef.current) {
      query.set('fresh', '1')
      freshRef.current = false
    }
    void fetch('/api/counter/timeline?' + query.toString(), { signal: abort.signal }).then(async (response) => {
      if (response.status === 404 && !abort.signal.aborted) {
        setMissing(true)
        setData(undefined)
        setError(false)
        return
      }
      if (!response.ok) throw new Error('Timeline unavailable')
      const result = await response.json() as { ok: boolean; timeline: TimelineSnapshot }
      if (!result.ok || result.timeline.project.root !== workspaceRoot || !Array.isArray(result.timeline.tasks)
        || !Array.isArray(result.timeline.assets)) throw new Error('Invalid project')
      if (!abort.signal.aborted) {
        setError(false)
        setMissing(false)
        setData(result.timeline)
      }
    }).catch(() => { if (!abort.signal.aborted) setError(true) })
    return () => { abort.abort() }
  }, [workspaceRoot, reload])
  useEffect(() => {
    const source = typeof EventSource === 'undefined' ? undefined : new EventSource('/api/counter/flow/events')
    source?.addEventListener('flow-updated', scheduleRefresh)
    window.addEventListener('focus', scheduleRefresh)
    return () => {
      window.removeEventListener('focus', scheduleRefresh)
      source?.close()
    }
  }, [scheduleRefresh])
  const request = async (text: string): Promise<void> => {
    if (onRequest?.(text)) return
    try {
      await navigator.clipboard.writeText(text)
      setNotice(t('timelinePromptCopied'))
    } catch { setNotice(t('timelinePromptFailed')) }
  }
  return (
    <div className="counter-ui-root flex min-h-0 min-w-0 flex-1 flex-col text-sm [overflow-wrap:anywhere]">
      {error && <div role="alert" className="flex items-center gap-2 p-3 text-xs text-signal">
        <TriangleAlert className="size-4" />{t('timelineLoadError')}
        <Button variant="outline" size="sm" onClick={refresh}>{t('timelineRetry')}</Button>
      </div>}
      {notice && <Button variant="ghost" onClick={() => { setNotice('') }}>{notice}</Button>}
      {missing && workspaceRoot && <Button variant="ghost" onClick={refresh}>{t('timelineEmptyHint')}</Button>}
      {!workspaceRoot ? <p className="p-6">{t('timelineNoProject')}</p>
        : data?.project.root === workspaceRoot
          ? <ProjectViews data={data} t={t} refresh={refresh} request={(text) => { void request(text) }} />
          : !missing && !error && <p className="p-6">{t('timelineLoading')}</p>}
    </div>
  )
}
