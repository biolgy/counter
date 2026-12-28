/** Desktop Flow role map and selected role inspector. The Host owns effective model routing. */
import { type ActivityFeed } from './CounterFlowActivity.tsx'
import { WorkspaceRail } from './CounterWorkspaceRail.tsx'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Code2, Database, GitBranch, MessageSquare, Pencil, Plug, Search, UserRound,
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel,
  Badge,
  Button,
  Card,
  CardDescription,
  CardContent,
  CardHeader,
  CardTitle,
  Workflow, RefreshCw, cn,
  ContextRing,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Separator,
  ToggleGroup,
  ToggleGroupItem,
} from '@counter/ui/client'
import { MODEL_HUB_UPDATED_EVENT, openModelsSettings } from './counter-model-hub-storage.ts'
import { en } from './locales.ts'

type ContextWindowSetting = number | 'max' | null

const CONTEXT_WINDOW_PRESETS: readonly { readonly id: string; readonly label: string; readonly value: number | 'max' }[] = [
  { id: '200k', label: '200k', value: 200_000 },
  { id: '300k', label: '300k', value: 300_000 },
  { id: '400k', label: '400k', value: 400_000 },
  { id: '500k', label: '500k', value: 500_000 },
  { id: 'max', label: 'max', value: 'max' },
]

interface FlowRoleDto {
  readonly roleId: string
  readonly kind: 'main' | 'specialist' | 'atlas'
  readonly name: string
  readonly responsibility: string
  readonly tools: readonly string[]
  readonly sortOrder: number
}

interface FlowVersionDto {
  readonly version: number
  readonly summary: string
  readonly actor: string
  readonly createdAt: string
}

interface AIBindingDto {
  readonly targetId: string
  readonly provider: string | null
  readonly model: string | null
  readonly contextWindow: ContextWindowSetting
  readonly thresholdRatio: number
  readonly reasoningEffort: string | null
  readonly revision: number
}

interface FlowAvailableModelDto {
  readonly provider: string
  readonly providerName: string
  readonly kind: 'api' | 'cli'
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly reasoningEfforts: readonly { readonly id: string; readonly name: string }[]
}

interface FlowContextMetricDto {
  readonly usedTokens: number
  readonly maxTokens: number
  readonly percent: number
  readonly estimated: boolean
}

interface FlowApiResponse extends ActivityFeed {
  readonly roleHistory?: Record<number, FlowRoleDto[]>
  readonly ok: boolean
  readonly error?: string
  readonly flow?: {
    readonly project: { readonly id: string; readonly root: string }
    readonly currentVersion: number
    readonly versions: readonly FlowVersionDto[]
    readonly roles: readonly FlowRoleDto[]
    readonly bindings: Readonly<Record<string, AIBindingDto>>
  }
  readonly roleRoutes?: Readonly<Record<string, {
    readonly provider: string | null
    readonly model: string | null
    readonly inherited: boolean
    readonly running: number
  }>>
  readonly availableModels?: readonly FlowAvailableModelDto[]
  readonly contextMetrics?: Readonly<Record<string, FlowContextMetricDto>>
}

/** Props injected into {@link CounterFlowPanel} from the desktop workspace. */
export interface CounterFlowPanelProps {
  readonly onRequest?: (text: string) => boolean
  readonly sessionId?: string
  readonly useSessions?: (selector: (sessions: unknown) => unknown) => unknown
  readonly workspaceRoot?: string
  readonly t?: (key: keyof typeof en) => string
}

function readSessionCwd(sessions: unknown, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || typeof sessions !== 'object' || sessions === null) return undefined
  const rec = sessions as Record<string, unknown>
  const projections = rec['projectionsBySession']
  if (typeof projections === 'object' && projections !== null) {
    const projEntry = (projections as Record<string, unknown>)[sessionId]
    if (typeof projEntry === 'object' && projEntry !== null) {
      const vals = (projEntry as Record<string, unknown>)['values']
      if (typeof vals === 'object' && vals !== null) {
        const wd = (vals as Record<string, unknown>)['workingDirectory']
        if (typeof wd === 'string' && wd !== '') return wd
      }
    }
  }
  const map = rec['byId'] ?? rec['sessions']
  if (typeof map === 'object' && map !== null) {
    const entry = (map as Record<string, unknown>)[sessionId]
    if (typeof entry === 'object' && entry !== null) {
      const e = entry as Record<string, unknown>
      const pv = e['projectionValues']
      if (typeof pv === 'object' && pv !== null) {
        const wd = (pv as Record<string, unknown>)['workingDirectory']
        if (typeof wd === 'string' && wd !== '') return wd
      }
      if (typeof e['cwd'] === 'string' && e['cwd'] !== '') return e['cwd']
      if (typeof e['workingDirectory'] === 'string' && e['workingDirectory'] !== '') return e['workingDirectory']
    }
  }
  return undefined
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function encodeModelOption(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}

function decodeModelOption(encoded: string): { readonly provider: string | null; readonly model: string | null } {
  if (encoded === '') return { provider: null, model: null }
  const idx = encoded.indexOf('\u0000')
  if (idx === -1) return { provider: null, model: null }
  return { provider: encoded.slice(0, idx), model: encoded.slice(idx + 1) }
}

function contextSettingToToggleId(setting: ContextWindowSetting | undefined): string {
  if (setting === null || setting === undefined) return ''
  if (setting === 'max') return 'max'
  const match = CONTEXT_WINDOW_PRESETS.find(p => p.value === setting)
  return match?.id ?? ''
}

function toggleIdToContextSetting(id: string): ContextWindowSetting {
  if (id === '') return null
  const match = CONTEXT_WINDOW_PRESETS.find(p => p.id === id)
  return match?.value ?? null
}

const roleIcons = new Map([
  ['main', MessageSquare], ['coder', Code2], ['developer', Code2], ['ui-designer', Pencil], ['plugin', Plug],
  ['git', GitBranch], ['research', Search], ['assistant', UserRound], ['atlas', Database],
])

function displayRoleName(role: FlowRoleDto, t: (key: keyof typeof en) => string): string {
  if (role.roleId === 'main') return t('flowRoleMain')
  if (role.roleId === 'coder' || role.roleId === 'developer') return t('flowRoleDeveloper')
  if (role.roleId === 'ui-designer') return t('flowRoleUiDesigner')
  if (role.roleId === 'plugin') return t('flowRolePlugin')
  if (role.roleId === 'git') return t('flowRoleGit')
  if (role.roleId === 'research') return t('flowRoleResearch')
  if (role.roleId === 'assistant') return t('flowRoleAssistant')
  if (role.roleId === 'atlas') return t('flowRoleAtlas')
  return role.name
}

function displayRoleDescription(role: FlowRoleDto, t: (key: keyof typeof en) => string): string {
  if (role.roleId === 'main') return t('flowRoleMainDesc')
  if (role.roleId === 'coder' || role.roleId === 'developer') return t('flowRoleDeveloperDesc')
  if (role.roleId === 'ui-designer') return t('flowRoleUiDesignerDesc')
  if (role.roleId === 'plugin') return t('flowRolePluginDesc')
  if (role.roleId === 'git') return t('flowRoleGitDesc')
  if (role.roleId === 'research') return t('flowRoleResearchDesc')
  if (role.roleId === 'assistant') return t('flowRoleAssistantDesc')
  if (role.roleId === 'atlas') return t('flowRoleAtlasDesc')
  return role.responsibility
}

function RoleInspector({
  routeLabel,
  role,
  binding,
  contextMetric,
  availableModels,
  errorText,
  onPatchBinding,
  t,
}: {
  readonly routeLabel: string
  readonly role: FlowRoleDto
  readonly binding: AIBindingDto | undefined
  readonly contextMetric: FlowContextMetricDto | undefined
  readonly availableModels: readonly FlowAvailableModelDto[]
  readonly errorText: string | undefined
  readonly onPatchBinding: (patch: {
    readonly provider?: string | null
    readonly model?: string | null
    readonly thresholdRatio?: number
    readonly contextWindow?: ContextWindowSetting
    readonly reasoningEffort?: string | null
  }) => void
  readonly t: (key: keyof typeof en) => string
}): ReactNode {
  const hasModel = binding !== undefined && binding.provider !== null && binding.model !== null
  const selectedKey = hasModel
    ? encodeModelOption(binding.provider, binding.model)
    : ''

  const selectedModelMeta = useMemo(
    () => (binding === undefined ? undefined : availableModels.find(m => m.provider === binding.provider && m.id === binding.model)),
    [availableModels, binding],
  )

  const groupedModels = useMemo(() => {
    const groups = new Map<string, { readonly label: string; readonly items: FlowAvailableModelDto[] }>()
    for (const item of availableModels) {
      let bucket = groups.get(item.provider)
      if (bucket === undefined) {
        bucket = { label: `${item.providerName} · ${item.kind.toUpperCase()}`, items: [] }
        groups.set(item.provider, bucket)
      }
      bucket.items.push(item)
    }
    return [...groups.entries()]
  }, [availableModels])

  const efforts = selectedModelMeta?.reasoningEfforts ?? []
  const contextToggleValue = contextSettingToToggleId(binding?.contextWindow)
  const Icon = roleIcons.get(role.roleId) ?? UserRound
  const contextRingProps = contextMetric === undefined
    ? {}
    : { percent: contextMetric.percent, estimated: contextMetric.estimated }

  return (
    <Card data-flow-inspector={role.roleId} className="min-w-0 gap-0 rounded-2xl py-0 shadow-none motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200">
      <CardHeader className="gap-2 p-5">
        <div className="flex items-center justify-between">
          <Icon className="size-5 text-signal" />
          {contextMetric && <ContextRing size={18} {...contextRingProps} />}
        </div>
        <CardTitle className="mt-2 text-lg break-words">{displayRoleName(role, t)}</CardTitle>
        <CardDescription className="text-xs leading-relaxed break-words">{displayRoleDescription(role, t)}</CardDescription>
        {routeLabel !== t('flowUnconfigured') && <p className="text-xs break-words">{routeLabel}</p>}
      </CardHeader>
      <Separator />
      <CardContent className="min-w-0 p-5">
        <div className="flex flex-col gap-3.5">
          {/* 1. AI source & model (shadcn/ui Select, empty when unset) */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-[11px] font-medium text-muted-foreground">
                {t('flowFieldModel')}
              </Label>
              {hasModel ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onPatchBinding({ provider: null, model: null, reasoningEffort: null })
                  }}
                  className="h-5 px-1.5 text-[10.5px] font-normal text-muted-foreground hover:text-foreground"
                >
                  {t('flowClearModel')}
                </Button>
              ) : null}
            </div>

            {availableModels.length === 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={openModelsSettings}
                className="h-auto min-h-8 w-full justify-start text-xs whitespace-normal text-muted-foreground"
              >
                {t('flowNoModelsConfigured')}
              </Button>
            ) : (
              <Select
                value={selectedKey}
                onValueChange={(value) => {
                  const decoded = decodeModelOption(value)
                  const nextMeta = availableModels.find(m => m.provider === decoded.provider && m.id === decoded.model)
                  const nextEfforts = nextMeta?.reasoningEfforts ?? []
                  const secondHighestEffort = nextEfforts.length >= 2
                    ? (nextEfforts[nextEfforts.length - 2]?.id ?? null)
                    : (nextEfforts[0]?.id ?? null)
                  const keepEffort = nextEfforts.some(e => e.id === binding?.reasoningEffort)
                    ? binding?.reasoningEffort ?? null
                    : secondHighestEffort
                  onPatchBinding({
                    provider: decoded.provider,
                    model: decoded.model,
                    reasoningEffort: keepEffort,
                    ...binding?.contextWindow == null ? { contextWindow: 300_000 } : {},
                    ...binding?.thresholdRatio === undefined ? { thresholdRatio: 0.9 } : {},
                  })
                }}
              >
                <SelectTrigger aria-label={t('flowFieldModel')} size="sm" className="w-full">
                  <SelectValue placeholder={t('flowSelectModelPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {groupedModels.map(([groupId, group], groupIndex) => (
                    <Fragment key={groupId}>
                      {groupIndex > 0 ? <SelectSeparator /> : null}
                      <SelectGroup>
                        <SelectLabel>{group.label}</SelectLabel>
                        {group.items.map(item => (
                          <SelectItem
                            key={encodeModelOption(item.provider, item.id)}
                            value={encodeModelOption(item.provider, item.id)}
                          >
                            {item.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </Fragment>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          {/* 2. Context window (shadcn/ui ToggleGroup, unselected when empty, click active to clear) */}
          <div className="flex flex-col gap-1.5">
            <Label className="text-[11px] font-medium text-muted-foreground">
              {t('flowFieldContext')}
            </Label>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              aria-label={t('flowFieldContext')}
              value={contextToggleValue}
              onValueChange={(nextId) => {
                onPatchBinding({ contextWindow: toggleIdToContextSetting(nextId) })
              }}
              className="grid w-full grid-cols-5"
            >
              {CONTEXT_WINDOW_PRESETS.map(preset => (
                <ToggleGroupItem
                  key={preset.id}
                  value={preset.id}
                  className="px-1 tabular-nums"
                >
                  {preset.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <Label className="text-[11px] text-muted-foreground">{t('flowThreshold')}</Label>
          <ToggleGroup type="single" variant="outline" size="sm" aria-label={t('flowThreshold')}
            value={String(binding?.thresholdRatio ?? 0.9)} className="grid w-full grid-cols-4"
            onValueChange={(value) => { if (value) onPatchBinding({ thresholdRatio: Number(value) }) }}>
            {[60, 70, 80, 90].map(percent => <ToggleGroupItem key={percent} value={String(percent / 100)}>{percent}%</ToggleGroupItem>)}
          </ToggleGroup>

          {/* 3. Reasoning effort (shadcn/ui ToggleGroup; rendered ONLY when model supports selectable efforts) */}
          {efforts.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <Label className="text-[11px] font-medium text-muted-foreground">
                {t('flowFieldReasoning')}
              </Label>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                aria-label={t('flowFieldReasoning')}
                value={binding?.reasoningEffort ?? ''}
                onValueChange={(nextEffort) => {
                  onPatchBinding({ reasoningEffort: nextEffort === '' ? null : nextEffort })
                }}
                className="flex w-full"
              >
                {efforts.map(effort => (
                  <ToggleGroupItem
                    key={effort.id}
                    value={effort.id}
                    className="flex-1"
                  >
                    {effort.name}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
          ) : null}

          {errorText !== undefined ? (
            <p className="text-[11px] leading-snug text-destructive">{errorText}</p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}

/**
 * Project-scoped role map and inspector for the Flow workspace.
 * @param props - Active session id, optional workspace root, and locale translator.
 * @returns Rendered Flow panel.
 */
export function CounterFlowPanel({
  sessionId,
  useSessions,
  workspaceRoot,
  t = defaultTranslate,
  onRequest: _onRequest,
}: CounterFlowPanelProps): ReactNode {
  const sessionCwd = useSessions?.(sessions => readSessionCwd(sessions, sessionId))
  const effectiveRoot = typeof sessionCwd === 'string' && sessionCwd !== '' ? sessionCwd : workspaceRoot
  const [data, setData] = useState<FlowApiResponse | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const inspector = useRef<HTMLDivElement>(null)
  const [selectedId, setSelectedId] = useState<string>('')
  const [errorByRole, setErrorByRole] = useState<Readonly<Record<string, string>>>({})

  const loadSequence = useRef(0)
  const loadFlow = useCallback(async (showSpinner = false): Promise<void> => {
    const sequence = ++loadSequence.current
    if (showSpinner) setRefreshing(true)
    try {
      const params = new URLSearchParams()
      if (effectiveRoot !== undefined && effectiveRoot.trim() !== '') {
        params.set('root', effectiveRoot)
      }
      if (sessionId !== undefined && sessionId.trim() !== '') {
        params.set('sessionId', sessionId)
      }
      const query = params.toString()
      const res = await fetch(`/api/counter/flow${query === '' ? '' : `?${query}`}`, {
        method: 'GET',
        credentials: 'same-origin',
      })
      const json = (await res.json()) as FlowApiResponse
      if (sequence === loadSequence.current) setData(json)
    } catch (error) {
      if (sequence === loadSequence.current) setData({ ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (sequence === loadSequence.current) setRefreshing(false)
    }
  }, [effectiveRoot, sessionId])

  useEffect(() => {
    void loadFlow()
    const onUpdated = (): void => { void loadFlow() }
    globalThis.addEventListener(MODEL_HUB_UPDATED_EVENT, onUpdated)

    let source: EventSource | undefined
    if (typeof EventSource !== 'undefined') {
      source = new EventSource('/api/counter/flow/events')
      source.addEventListener('flow-updated', onUpdated)
    }
    return () => {
      globalThis.removeEventListener(MODEL_HUB_UPDATED_EVENT, onUpdated)
      ++loadSequence.current
      source?.close()
    }
  }, [loadFlow])

  const [preview, setPreview] = useState<number>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const action = async (path: string, args: Record<string, unknown>): Promise<void> => {
    if (saving || !data?.flow) return
    setSaving(true)
    setFailure('')
    try {
      const res = await fetch('/api/counter/flow/' + path, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: data.flow.project.id, ...args }) })
      const body = await res.json() as { ok: boolean; cancelled?: boolean; error?: string }
      if (!body.ok || body.cancelled === false) throw new Error(body.error ?? t('flowUnavailable'))
      if (path === 'restore') setPreview(undefined)
    } catch (error) {
      setFailure(String(error))
    } finally {
      await loadFlow()
      setSaving(false)
    }
  }
  const historical = preview === undefined ? undefined : data?.roleHistory?.[preview]
  const patchBinding = useCallback((
    targetId: string,
    patch: {
      readonly provider?: string | null
      readonly model?: string | null
      readonly thresholdRatio?: number
      readonly contextWindow?: ContextWindowSetting
      readonly reasoningEffort?: string | null
    },
  ): void => {
    const projectId = data?.flow?.project.id
    if (projectId === undefined) return

    if (saving || historical) return
    setSaving(true)
    setErrorByRole((prev) => {
      if (!(targetId in prev)) return prev
      const next: Record<string, string> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (k !== targetId) next[k] = v
      }
      return next
    })

    void fetch('/api/counter/flow/configure-ai', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId,
        targetId,
        ...patch,
        expectedRevision: data?.flow?.bindings[targetId]?.revision ?? 0,
        ...sessionId === undefined ? {} : { sessionId },
      }),
    })
      .then(async (res) => {
        const payload = (await res.json()) as { ok?: boolean; binding?: AIBindingDto; error?: string }
        if (payload.ok !== true || payload.binding === undefined) {
          setErrorByRole(prev => ({ ...prev, [targetId]: payload.error ?? 'Save failed' }))
          void loadFlow()
          return
        }
        const committed = payload.binding
        if (targetId === 'main' && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('counter:main-context-window', {
            detail: { contextWindow: committed.contextWindow },
          }))
        }
        await loadFlow()
      })
      .catch((error: unknown) => {
        setErrorByRole(prev => ({
          ...prev,
          [targetId]: error instanceof Error ? error.message : String(error),
        }))
        void loadFlow()
      })
      .finally(() => { setSaving(false) })
  }, [data?.flow, historical, saving, loadFlow, sessionId])

  const orderedRoles = useMemo(() => {
    const roles = historical ?? data?.flow?.roles ?? []
    const main = roles.filter(r => r.kind === 'main')
    const specialists = roles.filter(r => r.kind === 'specialist')
    const atlas = roles.filter(r => r.kind === 'atlas')
    return [...main, ...specialists, ...atlas]
  }, [data?.flow?.roles, historical])

  if (data === null) {
    return (
      <div className="counter-ui-transparent flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        …
      </div>
    )
  }

  if (!data.ok || data.flow === undefined) {
    return (
      <div className="counter-ui-transparent flex flex-col gap-2 p-4 text-xs text-destructive">
        <span>{data.error ?? 'Failed to load Flow'}</span>
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => { void loadFlow(true) }}>
          {t('retry')}
        </Button>
      </div>
    )
  }

  const { flow } = data
  const availableModels = data.availableModels ?? []
  const selected = orderedRoles.find(role => role.roleId === selectedId) ?? orderedRoles[0]
  const routeLabel = (role: FlowRoleDto): string => {
    if (historical) return t('flowUnconfigured')
    const route = data.roleRoutes?.[role.roleId]
    if (!route?.model) return t('flowUnconfigured')
    const meta = availableModels.find(item => item.provider === route.provider && item.id === route.model)
    return [route.inherited ? t('flowInherited') : null, meta?.providerName ?? route.provider, meta?.name ?? route.model]
      .filter(Boolean).join(' · ')
  }
  const roleButton = (role: FlowRoleDto, rail: boolean): ReactNode => {
    const Icon = roleIcons.get(role.roleId) ?? UserRound
    const active = selected?.roleId === role.roleId
    const running = historical ? 0 : data.roleRoutes?.[role.roleId]?.running ?? 0
    const label = routeLabel(role)
    const mainNode = !rail && role.kind === 'main'
    return (
      <Button key={role.roleId} type="button" data-navigate="" data-flow-role={role.roleId} aria-pressed={active}
        variant={rail ? 'ghost' : mainNode ? 'default' : 'outline'} title={label}
        className={cn('h-auto w-full min-w-0 justify-start gap-3 text-left font-normal',
          rail ? 'rounded-lg px-3 py-2.5' : 'rounded-xl px-4 py-3.5 shadow-xs',
          !rail && !mainNode && 'bg-card',
          mainNode && 'shadow-md',
          active && (rail ? 'bg-foreground/[0.065]' : 'border-signal/55 ring-2 ring-signal/10'),
          !rail && role.kind === 'atlas' && 'border-dashed')}
        onClick={() => {
          setSelectedId(role.roleId)
          requestAnimationFrame(() => inspector.current?.scrollIntoView({ block: 'nearest' }))
        }}>
        <Icon className={cn('size-4 shrink-0', active && !mainNode && 'text-signal')} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[13px] font-medium">{displayRoleName(role, t)}</span>
          {((rail && label !== t('flowUnconfigured')) || running > 0) && <span className={cn('truncate text-[11px] text-muted-foreground', running > 0 && 'text-signal')}>
            {running > 0 ? t('flowDelegateStatusRunning') + ' · ' + String(running) : label}
          </span>}
        </span>
        {!rail && role.kind === 'specialist' && (
          <span aria-hidden className="hidden max-w-[45%] truncate font-mono text-[10px] text-muted-foreground @[910px]:block">{role.roleId}</span>
        )}
        {mainNode && <Workflow className="size-4 opacity-60" />}
        {!rail && role.kind === 'atlas' && <Badge variant="secondary">{t('flowPermanentTool')}</Badge>}
      </Button>
    )
  }

  return (
    <div className="counter-ui-transparent flex h-full flex-col gap-0">
      {/* Minimal header */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <WorkspaceRail label={t('timelineRole')}>
            <p className="px-2 py-3 text-xs text-muted-foreground">{t('timelineRole')}</p>
            {orderedRoles.filter(role => role.kind !== 'atlas').map(role => roleButton(role, true))}
            <p className="px-2 pt-5 pb-2 text-xs text-muted-foreground">{t('flowSectionBaseTools')}</p>
            {orderedRoles.filter(role => role.kind === 'atlas').map(role => roleButton(role, true))}
          </WorkspaceRail>
          <Workflow className="size-4 text-foreground/80" />
          <span className="text-[13px] font-semibold tracking-tight text-foreground">
            {t('flowTabTitle')}
          </span>
          <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-[10.5px] font-normal tabular-nums text-muted-foreground hover:text-foreground"
              >
                {t('flowHistoryButton').replace('{version}', String(historical ? preview : flow.currentVersion))}
              </Button>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="start" sideOffset={8} className="w-[268px] p-0">
              <div className="px-3.5 py-2.5">
                <div className="text-[12.5px] font-medium text-popover-foreground">{t('flowHistoryTitle')}</div>
                <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{t('flowHistoryDetail')}</p>
              </div>
              <Separator className="bg-border/60" />
              <div className="flex flex-col divide-y divide-border/50">
                {flow.versions.slice(0, 5).map(ver => (
                  <Button key={ver.version} variant="ghost" className="h-auto items-start justify-between gap-2 px-3.5 py-2 text-left whitespace-normal"
                    onClick={() => {
                      setPreview(ver.version === flow.currentVersion ? undefined : ver.version)
                      setHistoryOpen(false)
                    }}>
                    <div className="min-w-0">
                      <div className="text-[12px] font-medium text-popover-foreground">
                        {`v${String(ver.version)}`}
                      </div>
                      <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                        {ver.summary}
                      </div>
                    </div>
                    {ver.version === flow.currentVersion ? (
                      <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[10px] font-normal">
                        {t('timelineDiffCurrent')}
                      </Badge>
                    ) : null}
                  </Button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t('hubRefresh')}
          onClick={() => { void loadFlow(true) }}
          className="size-7 text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')} />
        </Button>
      </div>

      <Separator className="bg-border/60" />

      {failure && <p role="alert" className="p-3 text-xs text-destructive">{failure}</p>}
      <div className="flex min-h-0 flex-1 flex-col">
        {historical && <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-xs">
          <Badge variant="outline">v{preview} → v{flow.currentVersion}</Badge>
          {historical.map((old) => {
            const current = flow.roles.find(item => item.roleId === old.roleId)
            if (!current) return <span key={old.roleId}>− {old.name}</span>
            const fields = (['name','responsibility','tools','sortOrder'] as const).filter(key => JSON.stringify(current[key]) !== JSON.stringify(old[key]))
            const names = { name: t('flowName'), tools: t('flowToolsLabel'), responsibility: t('flowDuties'), sortOrder: t('flowOrder') }
            return fields.length ? <span key={old.roleId}>Δ {displayRoleName(old, t)} · {fields.map(key => names[key]).join(', ')}</span> : null
          })}
          {flow.roles.filter(item => !historical.some(old => old.roleId === item.roleId))
            .map(item => <span key={item.roleId}>+ {item.name}</span>)}
          <Button size="sm" className="ml-auto" variant="ghost" onClick={() => { setPreview(undefined) }}>{t('timelineDiffCurrent')}</Button>
          <Button size="sm" disabled={saving} onClick={() => { setConfirm(true) }}>{t('flowRestore')}</Button>
          <AlertDialog open={confirm} onOpenChange={setConfirm}>
            <AlertDialogContent className="counter-ui-root">
              <AlertDialogHeader><AlertDialogTitle>{t('flowRestore')} · v{preview}</AlertDialogTitle>
                <AlertDialogDescription>{t('flowRestoreHint')}</AlertDialogDescription></AlertDialogHeader>
              <AlertDialogFooter><AlertDialogCancel>{t('flowDelegateCancel')}</AlertDialogCancel>
                <Button disabled={saving} onClick={() => {
                  setConfirm(false)
                  void action('restore', { restoreVersion: preview, expectedVersion: flow.currentVersion })
                }}>{t('flowRestore')}</Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>}
        <ScrollArea className="min-h-0 flex-1">
          <div className="@container min-w-0">
            <div className="mx-auto grid max-w-[1260px] items-start gap-5 p-4 @[780px]:grid-cols-[minmax(0,1fr)_320px] @[780px]:p-7">
              <section aria-label={t('flowSectionRoles')} className="relative flex min-w-0 flex-col items-center rounded-2xl border border-border/60 bg-[radial-gradient(var(--counter-border)_0.8px,transparent_0.8px)] bg-size-[15px_15px] px-4 py-10 @[780px]:py-16">
                <div className="w-full max-w-52">{orderedRoles.filter(role => role.kind === 'main').map(role => roleButton(role, false))}</div>
                <div className="relative grid w-full max-w-xl grid-cols-2 gap-x-7 gap-y-4 py-8 before:absolute before:inset-y-0 before:left-1/2 before:w-px before:bg-foreground/20">
                  {orderedRoles.filter(role => role.kind === 'specialist').map(role => (
                    <div key={role.roleId} className={cn(
                      'relative min-w-0 after:absolute after:top-1/2 after:h-px after:w-3.5 odd:after:left-full even:after:right-full',
                      role.roleId === selected?.roleId ? 'after:bg-signal' : 'after:bg-foreground/20',
                    )}>
                      {roleButton(role, false)}
                    </div>
                  ))}
                </div>
                <div className="w-full max-w-52">{orderedRoles.filter(role => role.kind === 'atlas').map(role => roleButton(role, false))}</div>
              </section>
              <div ref={inspector} className="min-w-0 scroll-my-4">
                {selected && historical && <Card className="gap-3 p-5">
                  <CardTitle>{selected.name}</CardTitle><CardDescription>{selected.responsibility}</CardDescription>
                </Card>}
                {selected && !historical && <fieldset disabled={saving} className="min-w-0"><RoleInspector key={selected.roleId} role={selected} routeLabel={routeLabel(selected)}
                  binding={flow.bindings[selected.roleId]} contextMetric={data.contextMetrics?.[selected.roleId]}
                  availableModels={availableModels} errorText={errorByRole[selected.roleId]}
                  onPatchBinding={(patch) => { patchBinding(selected.roleId, patch) }} t={t} /></fieldset>}
              </div>
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
