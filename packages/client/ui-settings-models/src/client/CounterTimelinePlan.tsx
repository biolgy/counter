/** Hierarchical plan directory with interruptible disclosure motion and resizable evidence inspector. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { CodeAnchorRecord, TimelineTaskNode } from '@counter/project'
import {
  Badge, Button, ChevronRight, Circle, CircleCheck, CircleDashed, CirclePause, CircleX,
  Collapsible, CollapsibleContent, CollapsibleTrigger, GitFork, Globe, Layers, TriangleAlert, cn,
} from '@counter/ui/client'
import { openCounterDesignDetail } from './CounterDesignCard.tsx'
import { TimelineContentBlocks, TimelineDetailShell } from './CounterTimelineDetail.tsx'
import { links, statuses, type TimelineFocus, type TimelineView, type TimelineTranslate } from './timeline-model.ts'

const states = {
  confirmed: 'timelineAssetConfirmed', superseded: 'timelineAssetSuperseded',
  draft: 'timelineAssetDraft', archived: 'timelineAssetArchived',
} as const

const origins = {
  direct: 'timelineDirect', inherited: 'timelineInherited', pinned: 'timelinePinned', scope: 'timelineScope',
} as const

function planClosedKey(projectId: string): string {
  return `counter.timeline.plan-closed:${projectId}`
}

function readClosedKeys(projectId: string): Set<string> {
  if (typeof window === 'undefined') return new Set()
  try {
    const raw = window.localStorage.getItem(planClosedKey(projectId))
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string').slice(0, 200))
  } catch {
    return new Set()
  }
}

function saveClosedKeys(projectId: string, keys: Set<string>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(planClosedKey(projectId), JSON.stringify([...keys].slice(0, 200)))
  } catch { /* Ignore storage errors. */ }
}

/** Present a source location together with the recorded relocation state.
 * @param props - Anchor and translator.
 * @returns File location, symbol, status and optional risk note.
 */
export function AnchorEvidence({ anchor, t }: { anchor: CodeAnchorRecord; t: TimelineTranslate }): ReactNode {
  const pending = anchor.validity === 'pending_relocation'
  return (
    <div className="space-y-1 py-2 text-xs">
      <p className="font-mono [overflow-wrap:anywhere]">{anchor.path}:{anchor.startLine}–{anchor.endLine} {anchor.symbol}</p>
      <p className={pending ? 'text-signal' : 'text-muted-foreground'}>
        {t(pending ? 'timelineAnchorPending' : anchor.validity === 'valid' ? 'timelineAnchorValid' : 'timelineAnchorRelocated')}
        {anchor.gitRev && ' · ' + anchor.gitRev.slice(0, 10)} {anchor.candidateNote}
      </p>
    </div>
  )
}

/** Render a versioned asset or task inspector body shared across Plan and Architecture. */
export function TimelineAssetDetailBody({
  data, assetId, version, locate, request, t, onLocatePlan,
}: TimelineView & {
  readonly assetId: string
  readonly version: number
  readonly onLocatePlan?: () => void
}): ReactNode {
  const asset = data.assets.find(a => a.id === assetId)
  if (!asset) return <p className="text-muted-foreground">{t('timelineMissing')}</p>
  const versionRecord = asset.versions.find(row => row.version === version)
  const current = asset.latestVersion === version
  if (!current && !versionRecord && asset.designId) {
    const id = asset.designId
    return <Button onClick={() => { openCounterDesignDetail(id, version, data.project.root) }}>
      {t('timelineOpenDesign')} · {asset.title} v{version}
    </Button>
  }
  if (!current && !versionRecord) return <p className="text-muted-foreground">{t('timelineMissing')}</p>
  const isGlobal = asset.placement === 'global'
  const isLibrary = asset.placement === 'library'
  const related = data.tasks.filter(node => links(node).some((link) => {
    if (link.assetId !== asset.id || link.version !== version) return false
    if (isGlobal) return link.origin === 'pinned' || link.conflicts.length > 0
    return link.origin !== 'scope'
  }))
  const designId = asset.designId
  return (
    <>
      <h2 className="text-lg font-semibold tracking-tight">{current ? asset.title : versionRecord?.title}</h2>
      <div className="flex flex-wrap items-center gap-1.5">
        {asset.versions.map(row => (
          <Button key={row.version} variant={row.version === version ? 'secondary' : 'ghost'} size="sm"
            className="h-6 rounded-md px-2 font-mono text-xs" aria-pressed={row.version === version}
            onClick={() => { locate({ asset: asset.id, version: row.version }) }}>v{row.version}</Button>
        ))}
        <Badge variant="outline">{t(states[versionRecord?.state ?? asset.state])}</Badge>
      </div>
      <p className="text-muted-foreground">{current ? asset.summary : versionRecord?.summary}</p>
      <TimelineContentBlocks
        blocks={current ? asset.body : versionRecord?.body ?? []}
        mermaidErrorLabel={t('timelineMermaidError')}
      />
      <p className="text-xs text-muted-foreground">{t('timelineSourceLabel')} · {current ? asset.source : versionRecord?.source}</p>
      <div className="flex flex-wrap gap-2">
        {designId && (
          <Button size="sm" onClick={() => { openCounterDesignDetail(designId, version, data.project.root) }}>
            {t('timelineOpenDesign')}
          </Button>
        )}
        {onLocatePlan && (
          <Button variant="outline" size="sm" onClick={onLocatePlan}>{t('timelineAssetLocatePlan')}</Button>
        )}
        <Button variant="outline" size="sm" onClick={() => {
          request(t('timelineReviseAssetPrompt')
            .replace('{asset}', asset.id + '@' + String(version))
            .replace('{title}', versionRecord?.title || asset.title))
        }}>
          {t('timelineAskToRevise')}
        </Button>
      </div>
      <div className="space-y-2.5 border-t border-border pt-4">
        {(!isGlobal && !isLibrary || related.length > 0) && (
          <div>
            <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">
              {t(isGlobal ? 'timelineGlobalExceptions' : 'timelineRelated')} · {related.length}
            </h3>
            <div className="space-y-0.5">
              {related.map(node => (
                <Button key={node.task.id} className="h-auto w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left text-xs"
                  variant="ghost" onClick={() => { locate({ task: node.task.id }) }}>
                  <GitFork className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">{node.task.title}</span>
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  )
}

function Inspector({ data, focus, locate, request, t }: TimelineView & { focus: TimelineFocus }): ReactNode {
  const taskButton = (id: string): ReactNode => {
    const node = data.tasks.find(n => n.task.id === id)
    return (
      <Button key={id} className="h-auto w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left text-xs"
        variant="ghost" disabled={!node} onClick={() => { locate({ task: id }) }}>
        <GitFork className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">{node?.task.title ?? id}</span>
      </Button>
    )
  }
  if ('asset' in focus) {
    return (
      <TimelineAssetDetailBody
        data={data}
        assetId={focus.asset}
        version={focus.version}
        locate={locate}
        request={request}
        t={t}
      />
    )
  }
  const node = data.tasks.find(n => n.task.id === focus.task)
  if (!node) return <p className="text-muted-foreground">{t('timelineNoResult')}</p>
  const { task } = node
  const allTaskLinks = links(node)
  const specificLinks = allTaskLinks.filter(link => link.origin !== 'scope')
  const globalLinks = allTaskLinks.filter(link => link.origin === 'scope')
  return (
    <>
      <h2 className="text-lg font-semibold tracking-tight">{task.title}</h2>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="font-mono">{task.id}</span>
        <span>·</span>
        <span className="font-mono">r{task.revision}</span>
        <Badge variant="outline">{t(statuses[task.status])}</Badge>
        {task.needsReview && <Badge variant="outline" className="border-signal/40 text-signal">{t('timelineTaskNeedsReview')}</Badge>}
      </div>
      {task.goal && <p className="whitespace-pre-wrap leading-6">{task.goal}</p>}
      {task.acceptance.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('timelineAcceptanceHeading')}</h3>
          <div className="space-y-1.5">
            {task.acceptance.map((line, i) => (
              <p key={i} className="border-l-2 border-border pl-3 leading-5">{line}</p>
            ))}
          </div>
        </div>
      )}
      {task.dependsOn.length > 0 && (
        <div>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{t('timelineTaskDependsLabel')}</h3>
          {task.dependsOn.map(taskButton)}
        </div>
      )}
      <div className="space-y-2.5">
        <div>
          <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{t('timelineTaskSpecificAssets')}</h3>
          <div className="space-y-1">
            {specificLinks.map(link => (
              <Button key={link.assetId} variant="ghost" onClick={() => { locate({ asset: link.assetId, version: link.version }) }}
                className="h-auto w-full flex-col items-start gap-1 whitespace-normal rounded-lg border border-border/70 px-3 py-2 text-left text-xs">
                <span className="font-medium">{data.assets.find(asset => asset.id === link.assetId)?.title ?? link.assetId} · v{link.version}</span>
                <span className="font-normal text-muted-foreground">
                  {t(origins[link.origin])} · {link.source === 'project' ? t('timelineProject') : link.source}
                </span>
                {link.conflicts.length > 0 && <span className="text-signal">{t('timelineConflict')} · {link.conflicts.join(', ')}</span>}
              </Button>
            ))}
            {specificLinks.length === 0 && <p className="text-xs text-muted-foreground">{t('timelineNoConstraints')}</p>}
          </div>
        </div>
        {globalLinks.length > 0 && (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm"
                className="group h-7 w-full justify-start gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground">
                <ChevronRight className="size-3 shrink-0 transition-transform duration-140 group-data-[state=open]:rotate-90" />
                <Globe className="size-3 shrink-0" />
                <span>{t('timelineGlobalInheritedAssets')} · {globalLinks.length}</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent data-counter-disclosure="">
              <div className="mt-1 space-y-1">
                {globalLinks.map(link => (
                  <Button key={link.assetId} variant="ghost" onClick={() => { locate({ asset: link.assetId, version: link.version }) }}
                    className="h-auto w-full flex-col items-start gap-0.5 whitespace-normal rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5 text-left text-xs">
                    <span className="font-medium">{data.assets.find(asset => asset.id === link.assetId)?.title ?? link.assetId} · v{link.version}</span>
                    {link.conflicts.length > 0 && <span className="text-signal">{t('timelineConflict')} · {link.conflicts.join(', ')}</span>}
                  </Button>
                ))}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
      {task.writeScope.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-xs font-medium text-muted-foreground">{t('timelineFiles')}</h3>
          <p className="rounded-md bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-5">{task.writeScope.join(' · ')}</p>
        </div>
      )}
      {node.anchors.length > 0 && (
        <div className="divide-y divide-border rounded-lg border border-border px-3">
          {node.anchors.map(anchor => <AnchorEvidence key={anchor.id} anchor={anchor} t={t} />)}
        </div>
      )}
      {node.latestRun && (
        <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
          <p className="font-medium text-muted-foreground">{t('timelineLatestRunHeading')} · {node.latestRun.status}</p>
          {node.latestRun.summary && <p className="mt-1 leading-5">{node.latestRun.summary}</p>}
        </div>
      )}
      {task.gitCheckpoint && <p className="font-mono text-xs text-muted-foreground">Git · {task.gitCheckpoint}</p>}
      <Button variant="outline" size="sm" onClick={() => {
        request(t('timelineReviseTaskPrompt').replace('{task}', task.id).replace('{title}', task.title))
      }}>{t('timelineAskToRevise')}</Button>
    </>
  )
}

/** Render the hierarchical task outline directory with animated collapsible phases and resizable detail panel.
 * @param props - Read-only workspace and selection history.
 * @returns Responsive outline directory and animated resizable detail column.
 */
export function TimelinePlan(props: TimelineView & { focus: TimelineFocus | undefined; back: () => void; close: () => void }): ReactNode {
  const { data, t, focus, locate, back, close } = props
  const [closed, setClosed] = useState<Set<string>>(() => readClosedKeys(data.project.id))
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  const tree = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLElement>(null)

  useEffect(() => {
    setClosed(readClosedKeys(data.project.id))
    setOpened(new Set())
  }, [data.project.id])

  const updateClosed = (updater: (previous: Set<string>) => Set<string>): void => {
    setClosed((previous) => {
      const next = updater(previous)
      saveClosedKeys(data.project.id, next)
      return next
    })
  }

  const index = useMemo(() => new Map(data.tasks.map(node => [node.task.id, node])), [data])
  const children = useMemo(() => {
    const result = new Map<string, TimelineTaskNode[]>()
    for (const node of data.tasks) {
      const id = node.task.parentId
      if (!id || !index.has(id)) continue
      const list = result.get(id) ?? []
      list.push(node)
      result.set(id, list)
    }
    return result
  }, [data, index])
  const lastFocus = useRef<TimelineFocus | undefined>(undefined)
  const matches = useMemo(() => {
    const related = new Set<string>()
    const reveal = new Set<string>()
    if (focus) {
      const focusedAsset = 'asset' in focus ? data.assets.find(a => a.id === focus.asset) : undefined
      const focusedIsGlobal = focusedAsset?.placement === 'global'
      for (const node of data.tasks) {
        const matched = 'task' in focus
          ? node.task.id === focus.task
          : links(node).some(link => link.assetId === focus.asset && link.version === focus.version
            && (focusedIsGlobal ? (link.origin === 'pinned' || link.conflicts.length > 0) : link.origin !== 'scope'))
        if (!matched) continue
        related.add(node.task.id)
        let cursor = node.task.parentId
        while (cursor && !reveal.has(cursor)) {
          reveal.add(cursor)
          cursor = index.get(cursor)?.task.parentId ?? null
        }
      }
      for (const phase of data.phases) {
        const hitNodes = phase.tasks.filter(n => related.has(n.task.id) || reveal.has(n.task.id))
        if (hitNodes.length > 0) {
          reveal.add('phase:' + phase.key)
          if (hitNodes.some(n => n.task.status === 'done')) reveal.add('done:' + phase.key)
          if (hitNodes.some(n => n.task.status === 'cancelled')) reveal.add('cancelled:' + phase.key)
        }
      }
    }
    return { related, reveal }
  }, [data, index, focus])

  useEffect(() => {
    const previous = lastFocus.current
    if (focus === previous) return
    lastFocus.current = focus
    if (!focus) {
      if (previous && 'task' in previous) {
        const buttons = tree.current?.querySelectorAll<HTMLElement>('[data-task-card]') ?? []
        Array.from(buttons).find(button => button.dataset.taskCard === previous.task)?.focus()
      } else if (previous) {
        const buttons = document.querySelectorAll<HTMLElement>('[data-asset-card]')
        Array.from(buttons).find(button => button.dataset.assetCard === previous.asset)?.focus()
      }
      return
    }
    updateClosed(prev => new Set([...prev].filter(key => !matches.reveal.has(key))))
    if (matches.reveal.size > 0) {
      setOpened(prev => new Set([...prev, ...matches.reveal]))
    }
    const raf = requestAnimationFrame(() => {
      tree.current?.querySelector('[data-match="true"]')?.scrollIntoView({ block: 'nearest' })
      document.querySelector('[data-asset-card].text-signal')?.scrollIntoView({ block: 'nearest' })
      detail.current?.focus({ preventScroll: true })
      if (detail.current) detail.current.scrollTop = 0
    })
    return () => { cancelAnimationFrame(raf) }
  }, [focus, matches])

  const disclosure = (key: string, defaultOpen = true) => ({
    open: defaultOpen ? !closed.has(key) : opened.has(key),
    onOpenChange: (open: boolean) => {
      if (defaultOpen) {
        updateClosed((previous) => {
          const next = new Set(previous)
          if (open) next.delete(key)
          else next.add(key)
          return next
        })
      } else {
        setOpened((previous) => {
          const next = new Set(previous)
          if (open) next.add(key)
          else next.delete(key)
          return next
        })
      }
    },
  })

  const taskOrder = (a: TimelineTaskNode, b: TimelineTaskNode): number => {
    const liveA = a.task.status === 'running' || data.activeRuns?.some(r => r.taskId === a.task.id) === true
    const liveB = b.task.status === 'running' || data.activeRuns?.some(r => r.taskId === b.task.id) === true
    if (liveA !== liveB) return liveA ? -1 : 1
    return b.task.updatedAt.localeCompare(a.task.updatedAt)
      || b.task.sortOrder - a.task.sortOrder
      || b.task.createdAt.localeCompare(a.task.createdAt)
  }

  // Reverse-chronological / active-first phase order: active & newest phases on top, completed phases below.
  const orderedPhases = useMemo(() => {
    const indexed = data.phases.map((phase, idx) => ({
      phase,
      idx,
      running: phase.tasks.some(n => n.task.status === 'running' || data.activeRuns?.some(r => r.taskId === n.task.id)),
    }))
    return indexed.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1
      const doneA = a.phase.status === 'completed'
      const doneB = b.phase.status === 'completed'
      if (doneA !== doneB) return doneA ? 1 : -1
      return b.idx - a.idx
    }).map(item => item.phase)
  }, [data.phases, data.activeRuns])

  const renderTask = ({ task }: TimelineTaskNode): ReactNode => {
    const nested = children.get(task.id)
    const hit = matches.related.has(task.id)
    const dim = matches.related.size > 0 && !hit && !matches.reveal.has(task.id)
    const liveRun = data.activeRuns?.find(run => run.taskId === task.id)
    const isRunning = task.status === 'running' || liveRun !== undefined
    const Icon = task.needsReview || task.status === 'blocked' ? TriangleAlert : task.status === 'done' ? CircleCheck
      : isRunning ? CircleDashed : task.status === 'pending_review' ? CirclePause
        : task.status === 'cancelled' ? CircleX : Circle
    const depCount = task.dependsOn.filter(id => index.has(id)).length
    return (
      <Collapsible key={task.id} {...disclosure(task.id)}>
        <div className="flex items-center gap-1 py-0.5">
          {nested ? (
            <CollapsibleTrigger asChild>
              <Button size="icon" variant="ghost"
                className="size-6 shrink-0 rounded-md text-muted-foreground transition-colors duration-140 hover:text-foreground [&[data-state=open]>svg]:rotate-90"
                aria-label={t('timelineMilestone') + ' · ' + task.title}>
                <ChevronRight className="size-3.5 transition-transform duration-160" />
              </Button>
            </CollapsibleTrigger>
          ) : <span className="w-6 shrink-0" />}
          <Button variant="ghost" data-task-card={task.id} data-match={hit} aria-pressed={hit}
            onClick={() => { locate({ task: task.id }) }}
            className={cn(
              'h-auto min-h-9 min-w-0 flex-1 justify-start gap-2 whitespace-normal rounded-lg px-2.5 py-1.5 text-left text-[13px] font-normal transition-colors duration-140',
              dim && 'text-muted-foreground hover:text-foreground',
              isRunning && 'border border-signal/35 bg-signal/5',
              hit && 'bg-signal/10 text-signal hover:bg-signal/15',
              nested && 'font-medium',
            )}>
            {isRunning
              ? <span className="size-2 shrink-0 rounded-full bg-signal animate-pulse motion-reduce:animate-none" aria-hidden />
              : <Icon className={cn('size-3.5 shrink-0', (task.needsReview || task.status === 'blocked') && 'text-signal')} />}
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{task.title}</span>
            {depCount > 0 && (
              <span className="hidden shrink-0 font-mono text-[10px] text-muted-foreground @lg:inline">
                {t('timelineDependency')} {depCount}
              </span>
            )}
            {liveRun ? (
              <Badge variant="outline" className="shrink-0 border-signal/40 px-1.5 py-0 text-[10px] font-normal text-signal">
                {liveRun.roleName} · {t('timelineRunningNow')}
              </Badge>
            ) : (
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {t(task.needsReview ? 'timelineTaskNeedsReview' : statuses[task.status])}
              </span>
            )}
          </Button>
        </div>
        {nested && (
          <CollapsibleContent data-counter-disclosure="">
            <div className="ml-3 border-l border-border pl-1.5">{[...nested].sort(taskOrder).map(renderTask)}</div>
          </CollapsibleContent>
        )}
      </Collapsible>
    )
  }

  return (
    <TimelineDetailShell
      open={focus !== undefined}
      title={t('timelineEvidence')}
      closeLabel={t('timelineDrawerClose')}
      resizeLabel={t('timelineDetailResize')}
      onClose={close}
      detailRef={detail}
      headerActions={focus && (
        <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={back}>
          <ChevronRight className="size-3.5 rotate-180" />{t('timelineBack')}
        </Button>
      )}
      detail={focus ? <Inspector {...props} focus={focus} /> : null}
    >
      <div ref={tree} className="mx-auto max-w-4xl space-y-3 px-[5%] py-6">
        <div className="mb-5 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Layers className="size-4 text-signal" />
            {data.project.root.split(/[\\/]/u).filter(Boolean).at(-1)}
          </h2>
          <span className="font-mono text-xs text-muted-foreground">
            {data.stats.doneTasks} / {data.stats.totalTasks}
          </span>
        </div>
        {orderedPhases.map((phase) => {
          const roots = phase.tasks.filter(n => !n.task.parentId || !index.has(n.task.parentId))
          if (!roots.length && phase.tasks.length) return null
          const activeRoots = roots.filter(n => n.task.status !== 'done' && n.task.status !== 'cancelled').sort(taskOrder)
          const doneRoots = roots.filter(n => n.task.status === 'done').sort(taskOrder)
          const cancelledRoots = roots.filter(n => n.task.status === 'cancelled').sort(taskOrder)
          const phaseRunning = phase.tasks.some(n =>
            n.task.status === 'running' || data.activeRuns?.some(r => r.taskId === n.task.id))
          const phaseCompleted = phase.status === 'completed' && !phaseRunning
          return (
            <Collapsible key={phase.key} {...disclosure('phase:' + phase.key, !phaseCompleted)}
              className={cn(
                'rounded-xl border border-border/70 bg-card/50',
                phaseRunning && 'border-signal/40',
                phaseCompleted && 'opacity-85',
              )}>
              <CollapsibleTrigger asChild>
                <Button id={'phase:' + phase.key} variant="ghost"
                  className="group h-auto w-full justify-start gap-2 whitespace-normal rounded-xl px-3.5 py-2.5 text-left text-[13px] font-medium hover:bg-accent/50">
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-160 group-data-[state=open]:rotate-90" />
                  {phaseRunning && (
                    <span className="size-2 shrink-0 rounded-full bg-signal animate-pulse motion-reduce:animate-none" aria-hidden />
                  )}
                  {phaseCompleted && <CircleCheck className="size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="min-w-0 flex-1">{phase.label}</span>
                  <span className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
                    {phase.doneCount} / {phase.totalCount}
                  </span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent data-counter-disclosure="">
                <div className="space-y-1 border-t border-border/60 px-2.5 pb-3 pt-2">
                  {[
                    phase.summary,
                    phase.prerequisite && t('timelinePrerequisiteLabel') + ' · ' + phase.prerequisite,
                    phase.exitCriteria && t('timelineExitCriteriaLabel') + ' · ' + phase.exitCriteria,
                  ].map((line, i) => (
                    line && <p key={i} className="px-3 pb-1 text-xs leading-5 text-muted-foreground">{line}</p>
                  ))}
                  {activeRoots.map(renderTask)}
                  {doneRoots.length > 0 && (
                    <Collapsible {...disclosure('done:' + phase.key, false)} className="pt-1">
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm"
                          className="group h-7 w-full justify-start gap-1.5 rounded-md px-2 text-[11px] font-normal text-muted-foreground hover:text-foreground">
                          <ChevronRight className="size-3 shrink-0 transition-transform duration-140 group-data-[state=open]:rotate-90" />
                          <CircleCheck className="size-3 shrink-0" />
                          <span>{t('timelineCompletedGroup')} ({doneRoots.length})</span>
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent data-counter-disclosure="">
                        <div className="space-y-0.5 pt-1 opacity-80">{doneRoots.map(renderTask)}</div>
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                  {cancelledRoots.length > 0 && (
                    <Collapsible {...disclosure('cancelled:' + phase.key, false)} className="pt-1">
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm"
                          className="group h-7 w-full justify-start gap-1.5 rounded-md px-2 text-[11px] font-normal text-muted-foreground hover:text-foreground">
                          <ChevronRight className="size-3 shrink-0 transition-transform duration-140 group-data-[state=open]:rotate-90" />
                          <span>{t('timelineCancelledGroup')} ({cancelledRoots.length})</span>
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent data-counter-disclosure="">
                        <div className="space-y-0.5 pt-1 opacity-75">{cancelledRoots.map(renderTask)}</div>
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          )
        })}
        {!data.tasks.length && <p className="py-6 text-sm text-muted-foreground">{t('timelineEmptyTasks')}</p>}
      </div>
    </TimelineDetailShell>
  )
}
