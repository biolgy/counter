/** Project architecture and chronological evidence, both driven by the current checkout. */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Boxes, Button, Calendar, CalendarDays, ChevronDown, CircleCheck, Collapsible, CollapsibleContent, CollapsibleTrigger,
  FileText, GitCommitHorizontal, Label, Layers, Popover, PopoverContent, PopoverTrigger,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SlidersHorizontal,
  ToggleGroup, ToggleGroupItem, TriangleAlert, X, cn,
} from '@counter/ui/client'
import { day, type TimelineEntry, type TimelineView } from './timeline-model.ts'
import { AnchorEvidence, TimelineAssetDetailBody } from './CounterTimelinePlan.tsx'
import { TimelineDetailShell } from './CounterTimelineDetail.tsx'

type ArchFocus =
  | { readonly kind: 'asset'; readonly id: string; readonly version: number }
  | { readonly kind: 'feature'; readonly featureId: string }
  | { readonly kind: 'package'; readonly path: string }
  | { readonly kind: 'module'; readonly module: string }

/** Render observed manifest cards, architecture assets, and anchors with in-place resizable details.
 * @param props - Current workspace and read-only navigation.
 * @returns Architecture view.
 */
export function Architecture({ data, locate, t, request }: TimelineView): ReactNode {
  const [selected, setSelected] = useState<ArchFocus>()
  const [openModule, setOpenModule] = useState('')
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({})
  const [showRawModules, setShowRawModules] = useState(false)
  const detailRef = useRef<HTMLElement>(null)
  const lastTriggerRef = useRef<string>('')
  const assets = data.assets.filter(a => a.type === 'architecture' || a.type === 'decision' || a.category === 'architecture')
  const features = data.features ?? []
  const featuresByDomain = useMemo(() => {
    const groups = new Map<string, Array<(typeof features)[number]>>()
    for (const item of features) {
      const list = groups.get(item.domain) ?? []
      list.push(item)
      groups.set(item.domain, list)
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [features])

  const openFeature = (featureId: string): void => {
    lastTriggerRef.current = `arch-feature-${featureId}`
    setSelected({ kind: 'feature', featureId })
    requestAnimationFrame(() => { detailRef.current?.focus({ preventScroll: true }) })
  }

  const openAsset = (id: string, version: number): void => {
    lastTriggerRef.current = `arch-asset-${id}`
    setSelected({ kind: 'asset', id, version })
    requestAnimationFrame(() => { detailRef.current?.focus({ preventScroll: true }) })
  }

  const openPackage = (path: string): void => {
    lastTriggerRef.current = `package-${path}`
    setSelected({ kind: 'package', path })
    requestAnimationFrame(() => { detailRef.current?.focus({ preventScroll: true }) })
  }

  const openModuleCard = (moduleName: string): void => {
    lastTriggerRef.current = `code-module-${moduleName}`
    setSelected({ kind: 'module', module: moduleName })
    requestAnimationFrame(() => { detailRef.current?.focus({ preventScroll: true }) })
  }

  const closeDetail = (): void => {
    const triggerId = lastTriggerRef.current
    setSelected(undefined)
    requestAnimationFrame(() => {
      if (triggerId) document.getElementById(triggerId)?.focus({ preventScroll: true })
    })
  }

  const selectedPkg = selected?.kind === 'package'
    ? data.manifests?.find(pkg => pkg.path === selected.path)
    : undefined

  const pkgAnchors = useMemo(() => {
    if (!selectedPkg) return []
    const dir = selectedPkg.path.replace(/\/?package\.json$/u, '')
    return data.modules.flatMap(group => group.anchors.filter(anchor => (
      dir === '' || anchor.path.replaceAll('\\', '/').startsWith(dir + '/')
    )))
  }, [data.modules, selectedPkg])

  const selectedModule = selected?.kind === 'module'
    ? data.codeIndex?.modules.find(mod => mod.module === selected.module)
    : undefined

  const moduleAnchors = useMemo(() => {
    if (!selectedModule) return []
    const modDir = selectedModule.module === '.' ? '' : selectedModule.module
    return data.modules.flatMap(group => group.anchors.filter((anchor) => {
      const p = anchor.path.replaceAll('\\', '/')
      return modDir === '' ? !p.includes('/') : (p === modDir || p.startsWith(modDir + '/'))
    }))
  }, [data.modules, selectedModule])

  const selectedFeature = selected?.kind === 'feature'
    ? features.find(item => item.featureId === selected.featureId)
    : undefined

  const detailTitle = selected?.kind === 'asset'
    ? (data.assets.find(a => a.id === selected.id)?.title ?? t('timelineArchitecture'))
    : selectedFeature
      ? selectedFeature.title
      : selected?.kind === 'package'
        ? selected.path
        : selected?.kind === 'module'
          ? selected.module
          : t('timelineArchitecture')

  const detailBody = selectedFeature ? (
    <>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className="font-mono text-[11px]">{selectedFeature.domain}</Badge>
          <span className="font-mono text-[11px] text-muted-foreground">{selectedFeature.featureId}</span>
          {selectedFeature.lastCommit && (
            <Badge variant="secondary" className="font-mono text-[10px]">{selectedFeature.lastCommit.slice(0, 8)}</Badge>
          )}
        </div>
        <h2 className="text-base font-semibold tracking-tight">{selectedFeature.title}</h2>
        <p className="text-sm leading-6 text-muted-foreground">{selectedFeature.summary}</p>
      </div>
      {selectedFeature.callChain && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Call Chain</h3>
          <p className="rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-[11px] leading-5 [overflow-wrap:anywhere]">
            {selectedFeature.callChain}
          </p>
        </div>
      )}
      {selectedFeature.entryPoints.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Entry Points · {selectedFeature.entryPoints.length}</h3>
          <div className="divide-y divide-border rounded-lg border border-border">
            {selectedFeature.entryPoints.map(ep => (
              <div key={ep.file} className="space-y-1 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs">{ep.file}</span>
                  <Badge variant="outline" className="shrink-0 font-mono text-[10px]">{ep.layer}</Badge>
                </div>
                {ep.symbols.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {ep.symbols.map(sym => (
                      <span key={sym} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {sym}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {selectedFeature.testFiles.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Tests · {selectedFeature.testFiles.length}</h3>
          <div className="space-y-0.5 rounded-lg border border-border/70 bg-muted/20 p-2.5">
            {selectedFeature.testFiles.map(tf => (
              <p key={tf} className="truncate font-mono text-[11px] text-muted-foreground">{tf}</p>
            ))}
          </div>
        </div>
      )}
      {selectedFeature.ruleRefs.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Rules</h3>
          <div className="flex flex-wrap gap-1.5">
            {selectedFeature.ruleRefs.map(ref => (
              <Badge key={ref} variant="outline" className="font-mono text-[11px]">{ref}</Badge>
            ))}
          </div>
        </div>
      )}
    </>
  ) : selected?.kind === 'asset' ? (
    <TimelineAssetDetailBody
      data={data}
      assetId={selected.id}
      version={selected.version}
      t={t}
      request={request}
      locate={(target) => {
        if ('asset' in target && target.asset === selected.id) {
          setSelected({ kind: 'asset', id: target.asset, version: target.version })
        } else {
          locate(target)
        }
      }}
      onLocatePlan={() => { locate({ asset: selected.id, version: selected.version }) }}
    />
  ) : selectedPkg ? (
    <>
      <h2 className="font-mono text-base font-semibold tracking-tight [overflow-wrap:anywhere]">{selectedPkg.path}</h2>
      {selectedPkg.name && <Badge variant="outline" className="font-mono">{selectedPkg.name}</Badge>}
      {selectedPkg.description && <p className="leading-6 text-muted-foreground">{selectedPkg.description}</p>}
      {([
        ['timelineEntries', selectedPkg.entries],
        ['timelineInterfaces', selectedPkg.interfaces],
        ['timelineDependencies', selectedPkg.dependencies],
      ] as const).map(([key, values]) => values.length > 0 && (
        <div key={key} className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{t(key)}</h3>
          <div className="flex flex-wrap gap-1.5">
            {values.map(val => (
              <span key={val} className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">
                {val}
              </span>
            ))}
          </div>
        </div>
      ))}
      {pkgAnchors.length > 0 && (
        <div className="space-y-1 border-t border-border pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">{t('timelineAnchorsHeading')} · {pkgAnchors.length}</h3>
          <div className="divide-y divide-border rounded-lg border border-border px-3">
            {pkgAnchors.map(anchor => (
              <div key={anchor.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                <AnchorEvidence anchor={anchor} t={t} />
                <Button size="sm" variant="ghost" className="h-7 text-xs"
                  onClick={() => { locate({ task: anchor.taskId }) }}>{anchor.taskId}</Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  ) : selectedModule ? (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-mono text-base font-semibold tracking-tight">{selectedModule.module}</h2>
        <Badge variant="outline" className="font-mono text-[11px]">{selectedModule.fileCount} files · {selectedModule.lineCount} lines</Badge>
      </div>
      {selectedModule.dependencies.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{t('timelineDependencies')}</h3>
          <div className="flex flex-wrap gap-1.5">
            {selectedModule.dependencies.map(dep => (
              <Button key={dep} size="sm" variant="outline" className="h-6 rounded-md px-2 font-mono text-[11px]"
                onClick={() => { openModuleCard(dep) }}>{dep}</Button>
            ))}
          </div>
        </div>
      )}
      {selectedModule.exports.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{t('timelineExportsLabel')}</h3>
          <div className="flex flex-wrap gap-1.5">
            {selectedModule.exports.map(sym => (
              <span key={sym} className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">{sym}</span>
            ))}
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">{t('timelineFiles')} · {selectedModule.files.length}</h3>
        <div className="space-y-0.5 rounded-lg border border-border/70 bg-muted/20 p-2.5">
          {selectedModule.files.map(file => (
            <p key={file} className="truncate font-mono text-[11px] leading-5 text-muted-foreground">{file}</p>
          ))}
        </div>
      </div>
      {moduleAnchors.length > 0 && (
        <div className="space-y-1 border-t border-border pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">{t('timelineAnchorsHeading')} · {moduleAnchors.length}</h3>
          <div className="divide-y divide-border rounded-lg border border-border px-3">
            {moduleAnchors.map(anchor => (
              <div key={anchor.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                <AnchorEvidence anchor={anchor} t={t} />
                <Button size="sm" variant="ghost" className="h-7 text-xs"
                  onClick={() => { locate({ task: anchor.taskId }) }}>{anchor.taskId}</Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  ) : null

  return (
    <TimelineDetailShell
      open={selected !== undefined}
      title={detailTitle}
      closeLabel={t('timelineDrawerClose')}
      resizeLabel={t('timelineDetailResize')}
      onClose={closeDetail}
      detailRef={detailRef}
      detail={detailBody}
    >
      <div className="mx-auto max-w-5xl space-y-6 px-[5%] py-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-2xl font-semibold tracking-tight">{t('timelineArchitecture')}</h2>
            {data.codeIndex && data.codeIndex.fileCount > 0 && (
              <Badge variant="outline" className="font-mono text-[11px] font-normal text-muted-foreground">
                {t('timelineAtlasIndexed')
                  .replace('{modules}', String(data.codeIndex.moduleCount))
                  .replace('{files}', String(data.codeIndex.fileCount))
                  .replace('{anchors}', String(data.stats.validAnchors))}
              </Badge>
            )}
          </div>
        </div>
        {assets.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {assets.map((asset) => {
              const active = selected?.kind === 'asset' && selected.id === asset.id
              return (
                <Button key={asset.id} id={`arch-asset-${asset.id}`} size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className={cn('max-w-full gap-1.5 text-xs', active && 'border-signal/60 text-signal')}
                  onClick={() => { openAsset(asset.id, asset.latestVersion) }}>
                  <Boxes className="size-3.5 shrink-0" />
                  <span className="truncate">{asset.title}</span>
                  <span className="font-mono text-[10px] text-muted-foreground">v{asset.latestVersion}</span>
                </Button>
              )
            })}
          </div>
        )}
        {featuresByDomain.length > 0 && (
          <div className="space-y-2.5">
            {featuresByDomain.map(([domain, items]) => {
              const isOpen = expandedDomains[domain] ?? true
              return (
                <Collapsible
                  key={domain}
                  open={isOpen}
                  onOpenChange={(next) => { setExpandedDomains(prev => ({ ...prev, [domain]: next })) }}
                  className="rounded-xl border border-border bg-card/60"
                >
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" className="w-full justify-start gap-2 rounded-xl px-4 py-2.5 text-sm font-medium">
                      <Layers className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono">{domain}</span>
                      <Badge variant="outline" className="ml-1 font-mono text-[10px] font-normal">{items.length}</Badge>
                      <ChevronDown className={cn('ml-auto size-4 transition-transform duration-140', !isOpen && '-rotate-90')} />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent data-counter-disclosure="">
                    <div className="divide-y divide-border/70 border-t border-border/60">
                      {items.map((feat) => {
                        const active = selected?.kind === 'feature' && selected.featureId === feat.featureId
                        return (
                          <button
                            key={feat.featureId}
                            id={`arch-feature-${feat.featureId}`}
                            type="button"
                            aria-pressed={active}
                            onClick={() => { openFeature(feat.featureId) }}
                            className={cn(
                              'flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left text-[13px] transition-colors duration-140 outline-none hover:bg-accent/40 focus-visible:bg-accent/40',
                              active && 'bg-signal/5 text-signal',
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{feat.title}</span>
                                <span className="font-mono text-[11px] text-muted-foreground">{feat.featureId}</span>
                              </div>
                              <p className="truncate text-xs text-muted-foreground">{feat.summary}</p>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {feat.entryPoints.length} files
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              )
            })}
          </div>
        )}
        {((data.codeIndex?.modules.length ?? 0) > 0 || (data.manifests?.length ?? 0) > 0 || data.modules.length > 0) && (
          <Collapsible
            open={showRawModules || featuresByDomain.length === 0}
            onOpenChange={setShowRawModules}
            className="rounded-xl border border-border/70 bg-card/40"
          >
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="w-full justify-start gap-2 rounded-xl px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                <Boxes className="size-3.5 shrink-0" />
                <span>{t('timelineRawModulesSection')}</span>
                <Badge variant="outline" className="ml-1 font-mono text-[10px] font-normal">
                  {(data.codeIndex?.modules.length ?? 0) + data.modules.length}
                </Badge>
                <ChevronDown className={cn('ml-auto size-4 transition-transform duration-140', !(showRawModules || featuresByDomain.length === 0) && '-rotate-90')} />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent data-counter-disclosure="">
              <div className="space-y-4 border-t border-border/60 p-4">
                {data.codeIndex && data.codeIndex.modules.length > 0 && (
                  <div className="grid items-stretch gap-3 @3xl:grid-cols-2">
                    {data.codeIndex.modules.map((mod) => {
                      const active = selected?.kind === 'module' && selected.module === mod.module
                      return (
                        <button
                          key={mod.module}
                          id={`code-module-${mod.module}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => { openModuleCard(mod.module) }}
                          className={cn(
                            'group flex min-w-0 cursor-pointer flex-col gap-2 rounded-xl border border-border bg-card p-4 text-left text-[13px] transition-colors duration-140 outline-none hover:border-signal/45 hover:bg-accent/30 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35',
                            active && 'border-signal bg-signal/5',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="truncate font-mono text-[13px] font-medium">{mod.module}</h3>
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {mod.fileCount} files · {mod.lineCount}L
                            </span>
                          </div>
                          {mod.exports.length > 0 && (
                            <p className="truncate font-mono text-[11px] text-muted-foreground">
                              {mod.exports.slice(0, 5).join(' · ')}
                            </p>
                          )}
                          {mod.dependencies.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {mod.dependencies.slice(0, 4).map(dep => (
                                <span key={dep} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                  → {dep}
                                </span>
                              ))}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
                {(data.manifests?.length ?? 0) > (data.codeIndex?.modules.length ? 1 : 0) && (
                  <div className="grid items-stretch gap-3 @3xl:grid-cols-2">
                    {data.manifests?.map((pkg) => {
                      const active = selected?.kind === 'package' && selected.path === pkg.path
                      return (
                        <button
                          key={pkg.path}
                          id={'package-' + pkg.path}
                          type="button"
                          data-current={active}
                          aria-pressed={active}
                          onClick={() => { openPackage(pkg.path) }}
                          className={cn(
                            'group flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border border-border bg-card p-4 text-left text-[13px] transition-colors duration-140 outline-none hover:border-signal/45 hover:bg-accent/30 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35',
                            active && 'border-signal bg-signal/5',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="truncate font-mono text-[13px] font-medium">{pkg.path}</h3>
                            {pkg.dependencies.length > 0 && (
                              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                                {pkg.dependencies.length} deps
                              </span>
                            )}
                          </div>
                          {pkg.description && <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">{pkg.description}</p>}
                          {pkg.entries.length > 0 && (
                            <p className="truncate font-mono text-[11px] text-muted-foreground">{pkg.entries.join(' · ')}</p>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
                {data.modules.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-medium text-muted-foreground">{t('timelineAnchorsHeading')}</h3>
                    {data.modules.map(group => (
                      <Collapsible
                        key={group.module}
                        open={openModule === 'module:' + group.module}
                        onOpenChange={(open) => { setOpenModule(open ? 'module:' + group.module : 'closed') }}
                        className="rounded-xl border border-border/70 bg-card/50"
                      >
                        <CollapsibleTrigger asChild>
                          <Button id={'package-module:' + group.module} className="w-full justify-start gap-2 rounded-xl px-3.5 font-mono text-xs" variant="ghost">
                            <Boxes className="size-3.5 text-muted-foreground" />
                            <span>{group.module}</span>
                            <span className="ml-auto text-muted-foreground">{group.anchorCount}</span>
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent data-counter-disclosure="">
                          <div className="border-t border-border/60">
                            {group.anchors.map(anchor => (
                              <div key={anchor.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3.5 py-2 last:border-b-0">
                                <AnchorEvidence anchor={anchor} t={t} />
                                <Button size="sm" variant="outline" className="h-7 max-w-full truncate text-xs"
                                  onClick={() => { locate({ task: anchor.taskId }) }}>{anchor.taskId}</Button>
                              </div>
                            ))}
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    ))}
                  </div>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </TimelineDetailShell>
  )
}

function formatDateKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}

function parseDateKey(value: string | undefined): Date | undefined {
  if (!value) return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (!match) return undefined
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isFinite(date.getTime()) ? date : undefined
}

/** Inspect versioned changes without resolving historical references to the newest asset.
 * @param props - Workspace and chronological evidence.
 * @returns Filterable history grouped by local day.
 */
export function TimelineHistory({ entries, t, locate, request, data }: TimelineView & { entries: TimelineEntry[] }): ReactNode {
  const [filters, setFilters] = useState<{
    task?: string
    module?: string
    role?: string
    kind?: string
    date?: string
    attribution?: 'all' | 'assigned' | 'unclassified'
  }>({})
  const [dateOpen, setDateOpen] = useState(false)
  const [showAudit, setShowAudit] = useState(false)
  const [limit, setLimit] = useState(60)

  const taskTitles = useMemo(
    () => new Map(data.tasks.map(node => [node.task.id, node.task.title])),
    [data.tasks],
  )

  const taskOptions = useMemo(
    () => [...new Set(entries.flatMap(e => e.task ? [e.task] : []))],
    [entries],
  )
  const moduleOptions = useMemo(
    () => [...new Set(entries.flatMap(e => e.modules))],
    [entries],
  )
  const roleOptions = useMemo(
    () => [...new Set(entries.flatMap(e => e.role ? [e.role] : []))],
    [entries],
  )
  const kindOptions = useMemo(
    () => [...new Set(entries.map(e => e.kind))],
    [entries],
  )

  const kindLabel = (kind: TimelineEntry['kind']): string => kind === 'Git' ? 'Git' : t(kind)

  const visibleEntries = useMemo(
    () => showAudit ? entries : entries.filter(entry => !entry.isAudit),
    [entries, showAudit],
  )
  const hiddenAuditCount = entries.length - visibleEntries.length

  const matches = useMemo(() => visibleEntries.filter((entry) => {
    if (filters.date && day(entry.at) !== filters.date) return false
    if (filters.task && entry.task !== filters.task) return false
    if (filters.module && !entry.modules.includes(filters.module)) return false
    if (filters.role && entry.role !== filters.role) return false
    if (filters.kind && entry.kind !== filters.kind) return false
    if (filters.attribution === 'assigned' && entry.kind === 'Git' && !entry.task) return false
    if (filters.attribution === 'unclassified' && !(entry.kind === 'Git' && !entry.task)) return false
    return true
  }), [visibleEntries, filters])

  const update = <K extends keyof typeof filters>(field: K, value: (typeof filters)[K]): void => {
    setLimit(60)
    setFilters((previous) => {
      const next = { ...previous }
      if (!value || value === 'all') {
        switch (field) {
          case 'task': delete next.task; break
          case 'module': delete next.module; break
          case 'role': delete next.role; break
          case 'kind': delete next.kind; break
          case 'date': delete next.date; break
          case 'attribution': delete next.attribution; break
        }
        return next
      }
      next[field] = value
      return next
    })
  }

  const activeChips: Array<{ key: keyof typeof filters; label: string }> = []
  if (filters.kind) activeChips.push({ key: 'kind', label: kindLabel(filters.kind as TimelineEntry['kind']) })
  if (filters.task) activeChips.push({ key: 'task', label: taskTitles.get(filters.task) ?? filters.task })
  if (filters.module) activeChips.push({ key: 'module', label: filters.module })
  if (filters.role) activeChips.push({ key: 'role', label: filters.role })
  if (filters.date) activeChips.push({ key: 'date', label: filters.date })
  if (filters.attribution === 'assigned') activeChips.push({ key: 'attribution', label: t('timelineFilterAssigned') })
  if (filters.attribution === 'unclassified') activeChips.push({ key: 'attribution', label: t('timelineFilterUnclassified') })

  const activeCount = activeChips.length

  return (
    <div className="mx-auto max-w-5xl px-[5%] pb-10">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2.5 bg-background/95 py-5 backdrop-blur">
        <h2 className="mr-auto text-2xl font-semibold tracking-tight">{t('timelineEventHistory')}</h2>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {t('timelineFilterCount').replace('{shown}', String(matches.length)).replace('{total}', String(visibleEntries.length))}
          {!showAudit && hiddenAuditCount > 0 ? ` · +${String(hiddenAuditCount)}` : ''}
        </span>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5 rounded-lg">
              <SlidersHorizontal className="size-3.5" />
              {t('timelineFilters')}
              {activeCount > 0 && (
                <Badge variant="secondary" className="h-4 min-w-4 rounded-sm px-1 font-mono text-[10px] tabular-nums">
                  {activeCount}
                </Badge>
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 space-y-4 rounded-xl border-border p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">{t('timelineFilters')}</span>
              {activeCount > 0 && (
                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => { setFilters({}); setLimit(60) }}>
                  {t('timelineReset')}
                </Button>
              )}
            </div>
            <div className="grid gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-normal text-muted-foreground">{t('timelineKind')}</Label>
                <Select value={filters.kind ?? '*'} onValueChange={(value) => { update('kind', value === '*' ? undefined : value) }}>
                  <SelectTrigger className="h-9 w-full rounded-lg text-xs focus-visible:ring-2 focus-visible:ring-ring/35" aria-label={t('timelineKind')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="*">{t('timelineFilterAllValues')}</SelectItem>
                    {kindOptions.map(kind => (
                      <SelectItem key={kind} value={kind}>{kindLabel(kind)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-normal text-muted-foreground">{t('timelineTask')}</Label>
                <Select value={filters.task ?? '*'} onValueChange={(value) => { update('task', value === '*' ? undefined : value) }}>
                  <SelectTrigger className="h-9 w-full rounded-lg text-xs focus-visible:ring-2 focus-visible:ring-ring/35" aria-label={t('timelineTask')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="*">{t('timelineFilterAllValues')}</SelectItem>
                    {taskOptions.map(taskId => (
                      <SelectItem key={taskId} value={taskId}>{taskTitles.get(taskId) ?? taskId}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1.5">
                  <Label className="text-xs font-normal text-muted-foreground">{t('timelineModule')}</Label>
                  <Select value={filters.module ?? '*'} onValueChange={(value) => { update('module', value === '*' ? undefined : value) }}>
                    <SelectTrigger className="h-9 w-full rounded-lg text-xs focus-visible:ring-2 focus-visible:ring-ring/35" aria-label={t('timelineModule')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="*">{t('timelineFilterAllValues')}</SelectItem>
                      {moduleOptions.map(mod => (
                        <SelectItem key={mod} value={mod}>{mod}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-normal text-muted-foreground">{t('timelineRole')}</Label>
                  <Select value={filters.role ?? '*'} onValueChange={(value) => { update('role', value === '*' ? undefined : value) }}>
                    <SelectTrigger className="h-9 w-full rounded-lg text-xs focus-visible:ring-2 focus-visible:ring-ring/35" aria-label={t('timelineRole')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="*">{t('timelineFilterAllValues')}</SelectItem>
                      {roleOptions.map(role => (
                        <SelectItem key={role} value={role}>{role}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-normal text-muted-foreground">{t('timelineFilterAttribution')}</Label>
                <ToggleGroup type="single" variant="outline" size="sm" className="w-full"
                  value={filters.attribution ?? 'all'}
                  onValueChange={(value) => {
                    if (value === 'all' || value === 'assigned' || value === 'unclassified') {
                      update('attribution', value)
                    }
                  }}>
                  <ToggleGroupItem value="all" className="h-8 flex-1 text-xs">{t('timelineFilterAllValues')}</ToggleGroupItem>
                  <ToggleGroupItem value="assigned" className="h-8 flex-1 text-xs">{t('timelineFilterAssigned')}</ToggleGroupItem>
                  <ToggleGroupItem value="unclassified" className="h-8 flex-1 text-xs">{t('timelineFilterUnclassified')}</ToggleGroupItem>
                </ToggleGroup>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-normal text-muted-foreground">{t('timelineDate')}</Label>
                <div className="flex items-center gap-1.5">
                  <Popover open={dateOpen} onOpenChange={setDateOpen}>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" aria-label={t('timelineDate')}
                        className={cn('h-9 flex-1 justify-start gap-2 rounded-lg font-mono text-xs font-normal', !filters.date && 'font-sans text-muted-foreground')}>
                        <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" />
                        <span>{filters.date ?? t('timelineDate')}</span>
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-auto rounded-xl border-border p-0">
                      <Calendar
                        mode="single"
                        selected={parseDateKey(filters.date)}
                        onSelect={(selectedDate) => {
                          update('date', selectedDate ? formatDateKey(selectedDate) : undefined)
                          setDateOpen(false)
                        }}
                      />
                    </PopoverContent>
                  </Popover>
                  {filters.date && (
                    <Button variant="ghost" size="icon" className="size-9 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                      aria-label={t('timelineFilterClear')} onClick={() => { update('date', undefined) }}>
                      <X className="size-3.5" />
                    </Button>
                  )}
                </div>
              </div>
              <div className="border-t border-border pt-3">
                <Button type="button" variant={showAudit ? 'secondary' : 'outline'} size="sm"
                  aria-pressed={showAudit}
                  className="h-8 w-full justify-start gap-2 rounded-lg text-xs font-normal"
                  onClick={() => { setShowAudit(prev => !prev); setLimit(60) }}>
                  <span className={cn('size-2 rounded-full', showAudit ? 'bg-signal' : 'bg-muted-foreground/40')} aria-hidden />
                  <span>{t('timelineShowAuditLogs')}</span>
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      {activeChips.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {activeChips.map(chip => (
            <Badge key={chip.key} variant="secondary" className="gap-1 rounded-md py-0.5 pl-2 pr-1 text-xs font-normal">
              <span className="max-w-44 truncate">{chip.label}</span>
              <Button type="button" variant="ghost" size="icon" aria-label={t('timelineFilterClear')}
                className="size-4 rounded-sm p-0 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                onClick={() => { update(chip.key, undefined) }}>
                <X className="size-3" />
              </Button>
            </Badge>
          ))}
          <Button variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground"
            onClick={() => { setFilters({}); setLimit(60) }}>
            {t('timelineReset')}
          </Button>
        </div>
      )}
      {matches.slice(0, limit).map((entry, index) => {
        const { task, git, target } = entry
        const Icon = git ? GitCommitHorizontal : target ? FileText : entry.kind === 'timelineFailure'
          ? TriangleAlert : entry.kind === 'timelineEventAcceptance' ? CircleCheck : Layers
        const date = new Date(entry.at)
        return (
          <div key={entry.id}>
            {day(entry.at) !== day(matches[index - 1]?.at ?? '') &&
              <h3 className="pb-4 pt-7 font-mono text-sm font-semibold tracking-tight">{day(entry.at)}</h3>}
            <Collapsible className="ml-4 border-l border-border pl-6">
              <CollapsibleTrigger asChild>
                <Button variant="ghost" className="relative h-auto w-full flex-wrap justify-start gap-4 whitespace-normal py-4 text-left">
                  <span className="absolute -left-[39px] grid size-7 place-items-center rounded-full border border-border bg-card text-signal">
                    <Icon className="size-3.5" />
                  </span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {Number.isFinite(date.getTime()) && date.toTimeString().slice(0, 5)}
                  </span>
                  <span className="min-w-32 flex-1 text-[13px] [overflow-wrap:anywhere]">{entry.title}</span>
                  {entry.kind === 'Git' && !entry.task && <span className="text-xs text-signal">{t('timelineUnknown')}</span>}
                  <Badge variant="outline">{kindLabel(entry.kind)}</Badge>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent data-counter-disclosure="">
                <div className="space-y-3 px-3 pb-4 text-[13px]">
                  <p className="whitespace-pre-wrap leading-6">{entry.summary}</p>
                  <p className="text-xs text-muted-foreground">
                    {[entry.status, entry.role, entry.git, entry.evidence, ...entry.modules].filter(Boolean).join(' · ')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {task && <Button size="sm" variant="outline" onClick={() => { locate({ task }) }}>{taskTitles.get(task) ?? task}</Button>}
                    {target && 'asset' in target && (
                      <Button size="sm" variant="outline" onClick={() => { locate(target) }}>
                        {target.asset} · v{target.version}
                      </Button>
                    )}
                    {entry.refs?.map((ref) => {
                      const parts = /^asset:(.+)@(\d+)$/u.exec(ref)
                      const asset = parts?.[1]
                      const version = Number(parts?.[2])
                      return asset && Number.isSafeInteger(version)
                        ? <Button key={ref} size="sm" variant="outline" className="max-w-full"
                          onClick={() => { locate({ asset, version }) }}>
                          <span className="truncate">{data.assets.find(a => a.id === asset)?.title ?? asset} · v{version}</span>
                        </Button>
                        : <span key={ref}>{ref}</span>
                    })}
                    {git && (
                      <Button size="sm" variant="ghost" onClick={() => { request(t('timelineRevert') + ' · ' + git) }}>
                        {t('timelineAskToRollback')}
                      </Button>
                    )}
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </div>
        )
      })}
      {limit < matches.length && <Button variant="ghost" onClick={() => { setLimit(limit + 60) }}>{t('timelineShowMore')}</Button>}
      {!matches.length && <p className="py-8 text-muted-foreground">{t(entries.length ? 'timelineNoResult' : 'timelineNoEvents')}</p>}
    </div>
  )
}
