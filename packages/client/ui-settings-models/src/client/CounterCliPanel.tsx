/**
 * Counter CLI settings panel & in-place editor:
 * 1. Discover installed built-in and user templates.
 * 2. Instant SWR rendering from Host-cached models & usage, with single-flight background refresh.
 * 3. Guided AI bridge CTA opening Main chat (reusing Counter's plugin creation flow) for any other CLI.
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterCliPanel
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  MessageSquare,
  Separator,
  Wrench,
} from '@counter/ui/client'
import type { CliModelSourceConfig } from './counter-model-hub-storage.ts'
import type { en } from './locales.ts'

/** Whitelist metadata entry returned by `GET /api/counter/cli-detect`. */
export interface WhitelistCliSummary {
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly driver: 'acp-http-mcp' | 'claude-agent-sdk' | 'codex-app-server'
  readonly verified: boolean
}

/** One detected registered CLI returned by `GET /api/counter/cli-detect`. */
export interface DetectedCliTool {
  readonly origin?: 'builtin' | 'custom'
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly executablePath: string
  readonly version: string | null
  readonly driver: 'acp-http-mcp' | 'claude-agent-sdk' | 'codex-app-server'
  readonly verified: boolean
  readonly usageSupported: boolean
  readonly defaultModelQuery: string
  readonly defaultUsageQuery: string
  readonly cachedModels?: readonly CliParsedModel[]
  readonly modelsFetchedAt: number | null
  readonly cachedUsage?: string
  readonly usageFetchedAt: number | null
}

/** One real model entry returned by `POST /api/counter/cli-query`. */
export interface CliParsedModel {
  readonly id: string
  readonly label: string
}

/** Host query result shape from `POST /api/counter/cli-query`. */
export type CliHostQueryResult =
  | {
    readonly ok: true
    readonly executablePath: string
    readonly models: readonly CliParsedModel[]
    readonly raw: string
    readonly cached?: boolean
    readonly stale?: boolean
    readonly fetchedAt?: number
  }
  | { readonly ok: false; readonly error: string }

/** Query models or usage strictly by `cliId` (builtin whitelist or saved custom CLI). */
export async function queryCliHost(
  cliId: string,
  kind: 'models' | 'usage',
  options?: { readonly force?: boolean; readonly allowStale?: boolean },
): Promise<CliHostQueryResult> {
  try {
    const response = await fetch('/api/counter/cli-query', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cliId,
        kind,
        ...options?.force === undefined ? {} : { force: options.force },
        ...options?.allowStale === undefined ? {} : { allowStale: options.allowStale },
      }),
    })
    return (await response.json()) as CliHostQueryResult
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function formatAgeLabel(fetchedAt: number | null | undefined, t: (key: keyof typeof en) => string): string | null {
  if (fetchedAt === null || fetchedAt === undefined) return null
  const diffMins = Math.max(0, Math.floor((Date.now() - fetchedAt) / 60_000))
  if (diffMins < 1) return t('quotaUpdatedJustNow')
  if (diffMins < 60) return t('quotaUpdatedMinsAgo').replace('{mins}', String(diffMins))
  const hours = Math.floor(diffMins / 60)
  return t('quotaUpdatedHoursAgo').replace('{hours}', String(hours))
}

interface ModelChecklistProps {
  readonly models: readonly CliParsedModel[]
  readonly selected: ReadonlySet<string>
  readonly filter: string
  readonly t: (key: keyof typeof en) => string
  readonly onFilterChange: (value: string) => void
  readonly onToggle: (id: string) => void
  readonly onSelectAll: (ids: readonly string[]) => void
  readonly onClear: () => void
}

function ModelChecklist({
  models,
  selected,
  filter,
  t,
  onFilterChange,
  onToggle,
  onSelectAll,
  onClear,
}: ModelChecklistProps): ReactNode {
  const normalizedFilter = filter.trim().toLowerCase()
  const filtered = useMemo(() => (
    normalizedFilter === ''
      ? models
      : models.filter(m => m.id.toLowerCase().includes(normalizedFilter) || m.label.toLowerCase().includes(normalizedFilter))
  ), [models, normalizedFilter])

  if (models.length === 0) return null

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={filter}
          className="h-8 flex-1 min-w-[160px] text-xs"
          placeholder={t('hubCliModelFilterPlaceholder')}
          onChange={(event) => { onFilterChange(event.target.value) }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 px-2 text-xs"
          onClick={() => { onSelectAll(filtered.map(m => m.id)) }}
        >
          {t('hubCliSelectAll')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 px-2 text-xs"
          onClick={onClear}
        >
          {t('hubCliClearSelection')}
        </Button>
      </div>
      <div className="max-h-52 overflow-y-auto flex flex-col gap-1 rounded-md border border-border bg-muted/20 p-2">
        {filtered.map(model => (
          <Label
            key={model.id}
            className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs hover:bg-accent/60 cursor-pointer select-none"
          >
            <span className="flex items-center gap-2 min-w-0">
              <Checkbox
                checked={selected.has(model.id)}
                onCheckedChange={() => { onToggle(model.id) }}
              />
              <span className="font-mono text-foreground truncate">{model.id}</span>
            </span>
            {model.label !== model.id ? (
              <span className="text-[11px] text-muted-foreground truncate">{model.label}</span>
            ) : null}
          </Label>
        ))}
      </div>
    </div>
  )
}

/** Props for {@link CounterCliEditor}. */
export interface CounterCliEditorProps {
  readonly initial: CliModelSourceConfig
  readonly t: (key: keyof typeof en) => string
  readonly onCancel: () => void
  readonly onSave: (next: CliModelSourceConfig) => void
  readonly onOpenCliBridge?: (commandHint?: string) => void
}

/**
 * In-place editor for any saved CLI source (builtin whitelist or AI-bridged custom CLI).
 * Never exposes manual query command inputs; uses SWR cache + explicit refresh.
 */
export function CounterCliEditor({ initial, t, onCancel, onSave, onOpenCliBridge }: CounterCliEditorProps): ReactNode {
  const [models, setModels] = useState<readonly CliParsedModel[]>(
    () => initial.models.map(id => ({ id, label: id })),
  )
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(initial.models))
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [usageOutput, setUsageOutput] = useState<string | undefined>(undefined)
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)
  const hasUsageSupport = initial.usageQuery.trim() !== ''

  const fetchModels = useCallback(async (force: boolean): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const result = await queryCliHost(initial.id, 'models', { force, allowStale: !force })
      if (!result.ok) {
        if (force) setError(result.error)
        return
      }
      if (result.fetchedAt !== undefined) setFetchedAt(result.fetchedAt)
      const merged = new Map<string, CliParsedModel>()
      for (const item of result.models) merged.set(item.id, item)
      for (const savedId of initial.models) {
        if (!merged.has(savedId)) merged.set(savedId, { id: savedId, label: savedId })
      }
      setModels([...merged.values()])
    } finally {
      setBusy(false)
    }
  }, [initial.id, initial.models])

  useEffect(() => {
    void fetchModels(false)
  }, [fetchModels])

  const checkUsage = async (): Promise<void> => {
    if (!hasUsageSupport) return
    setBusy(true)
    setUsageOutput(undefined)
    try {
      const result = await queryCliHost(initial.id, 'usage', { force: true })
      setUsageOutput(result.ok ? (result.raw || 'OK') : result.error)
    } finally {
      setBusy(false)
    }
  }

  const toggleModel = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const ageLabel = formatAgeLabel(fetchedAt, t)

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {initial.version !== null ? <span className="font-mono">{initial.version}</span> : null}
          {ageLabel !== null ? <span>{ageLabel}</span> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-2.5 text-xs"
            disabled={busy}
            onClick={() => { void fetchModels(true) }}
          >
            {busy ? t('fetching') : t('hubRefresh')}
          </Button>
          {hasUsageSupport ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              disabled={busy}
              onClick={() => { void checkUsage() }}
            >
              {t('hubCliUsageCheck')}
            </Button>
          ) : null}
          {initial.origin === 'custom' && onOpenCliBridge !== undefined ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => { onOpenCliBridge(initial.command) }}
            >
              <Wrench className="size-3.5" />
              {t('hubCliBridgeReconfigure')}
            </Button>
          ) : null}
        </div>
      </div>

      {initial.origin === 'custom' && initial.notes !== undefined && initial.notes.trim() !== '' ? (
        <p className="text-xs text-muted-foreground rounded-md border border-border bg-muted/30 px-2.5 py-2">
          {`${t('hubCliCustomNotePrefix')} ${initial.notes}`}
        </p>
      ) : null}

      <ModelChecklist
        models={models}
        selected={selected}
        filter={filter}
        t={t}
        onFilterChange={setFilter}
        onToggle={toggleModel}
        onSelectAll={(ids) => {
          setSelected((prev) => {
            const next = new Set(prev)
            for (const id of ids) next.add(id)
            return next
          })
        }}
        onClear={() => { setSelected(new Set()) }}
      />

      {error !== undefined ? <p className="text-xs font-mono text-destructive break-all">{error}</p> : null}
      {usageOutput !== undefined ? (
        <pre className="max-h-28 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 text-[11px] font-mono text-foreground whitespace-pre-wrap">
          {usageOutput}
        </pre>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={selected.size === 0}
          onClick={() => {
            onSave({
              ...initial,
              models: [...selected],
            })
          }}
        >
          {t('hubSave')}
        </Button>
      </div>
    </div>
  )
}

/** Props for {@link CounterCliPanel}. */
export interface CounterCliPanelProps {
  readonly savedSources: readonly CliModelSourceConfig[]
  readonly t: (key: keyof typeof en) => string
  readonly onSave: (source: CliModelSourceConfig) => void
  readonly onOpenCliBridge?: (commandHint?: string) => void
}

/**
 * Whitelist-only native CLI panel (`agy`, `claude`, `codex`) with instant SWR caching
 * and a guided Main-chat CTA to adapt any other CLI into Model Hub.
 */
export function CounterCliPanel({ savedSources, t, onSave, onOpenCliBridge }: CounterCliPanelProps): ReactNode {
  const [tools, setTools] = useState<readonly DetectedCliTool[]>([])
  const [whitelist, setWhitelist] = useState<readonly WhitelistCliSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [modelsByTool, setModelsByTool] = useState<Readonly<Record<string, readonly CliParsedModel[]>>>({})
  const [modelsAtByTool, setModelsAtByTool] = useState<Readonly<Record<string, number | null>>>({})
  const [selectedByTool, setSelectedByTool] = useState<Readonly<Record<string, ReadonlySet<string>>>>({})
  const [filterByTool, setFilterByTool] = useState<Readonly<Record<string, string>>>({})
  const [fetchingTools, setFetchingTools] = useState<ReadonlySet<string>>(() => new Set())
  const [errorByTool, setErrorByTool] = useState<Readonly<Record<string, string>>>({})
  const [usageByTool, setUsageByTool] = useState<Readonly<Record<string, string>>>({})
  const [bridgeHint, setBridgeHint] = useState('')

  const fetchDetectedModels = useCallback(async (tool: DetectedCliTool, force: boolean): Promise<void> => {
    setFetchingTools(curr => new Set([...curr, tool.id]))
    setErrorByTool(curr => ({ ...curr, [tool.id]: '' }))
    try {
      const result = await queryCliHost(tool.id, 'models', { force, allowStale: !force })
      if (!result.ok) {
        if (force || (modelsByTool[tool.id]?.length ?? 0) === 0) {
          setErrorByTool(curr => ({ ...curr, [tool.id]: result.error }))
        }
        return
      }
      setModelsByTool(curr => ({ ...curr, [tool.id]: result.models }))
      if (result.fetchedAt !== undefined) {
        setModelsAtByTool(curr => ({ ...curr, [tool.id]: result.fetchedAt ?? null }))
      }
      if (result.models.length === 0) {
        setErrorByTool(curr => ({ ...curr, [tool.id]: result.raw.slice(0, 200) || t('hubCliNoModels') }))
      }
    } finally {
      setFetchingTools((curr) => {
        const next = new Set(curr)
        next.delete(tool.id)
        return next
      })
    }
  }, [modelsByTool, t])

  const detect = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const response = await fetch('/api/counter/cli-detect', { credentials: 'same-origin' })
      if (!response.ok) return
      const payload = (await response.json()) as {
        tools?: DetectedCliTool[]
        whitelist?: WhitelistCliSummary[]
      }
      if (Array.isArray(payload.whitelist)) {
        setWhitelist(payload.whitelist)
      }
      if (Array.isArray(payload.tools)) {
        const detected = payload.tools
        setTools(detected)
        const nextModels: Record<string, readonly CliParsedModel[]> = {}
        const nextAges: Record<string, number | null> = {}
        const nextUsage: Record<string, string> = {}
        for (const tool of detected) {
          if (tool.cachedModels !== undefined && tool.cachedModels.length > 0) {
            nextModels[tool.id] = tool.cachedModels
          }
          nextAges[tool.id] = tool.modelsFetchedAt
          if (tool.cachedUsage !== undefined && tool.cachedUsage.trim() !== '') {
            nextUsage[tool.id] = tool.cachedUsage
          }
        }
        if (Object.keys(nextModels).length > 0) {
          setModelsByTool(curr => ({ ...nextModels, ...curr }))
        }
        setModelsAtByTool(curr => ({ ...curr, ...nextAges }))
        if (Object.keys(nextUsage).length > 0) {
          setUsageByTool(curr => ({ ...nextUsage, ...curr }))
        }
        // Background SWR refresh: shows cached models in 0ms while keeping stale entries fresh.
        for (const tool of detected) {
          const isCold = tool.cachedModels === undefined || tool.cachedModels.length === 0
          const isStale = tool.modelsFetchedAt === null || (Date.now() - tool.modelsFetchedAt) > (6 * 60 * 60 * 1000)
          if (isCold || isStale) {
            void fetchDetectedModels(tool, false)
          }
        }
      }
    } catch {
      // Offline or test environment without route.
    } finally {
      setLoading(false)
    }
  }, [fetchDetectedModels])

  useEffect(() => {
    void detect()
  }, [])

  const checkDetectedUsage = async (tool: DetectedCliTool): Promise<void> => {
    setFetchingTools(curr => new Set([...curr, tool.id]))
    try {
      const result = await queryCliHost(tool.id, 'usage', { force: true })
      setUsageByTool(curr => ({ ...curr, [tool.id]: result.ok ? (result.raw || 'OK') : result.error }))
    } finally {
      setFetchingTools((curr) => {
        const next = new Set(curr)
        next.delete(tool.id)
        return next
      })
    }
  }

  const toggleExpand = (tool: DetectedCliTool): void => {
    setExpandedId((prev) => {
      const next = prev === tool.id ? null : tool.id
      if (next !== null && selectedByTool[tool.id] === undefined) {
        const existing = savedSources.find(item => item.id === tool.id)
        setSelectedByTool(curr => ({ ...curr, [tool.id]: new Set(existing?.models ?? []) }))
      }
      return next
    })
  }

  const toggleDetectedModel = (toolId: string, modelId: string): void => {
    setSelectedByTool((prev) => {
      const current = new Set(prev[toolId] ?? [])
      if (current.has(modelId)) current.delete(modelId)
      else current.add(modelId)
      return { ...prev, [toolId]: current }
    })
  }

  const handleSaveDetected = (tool: DetectedCliTool): void => {
    const selected = [...(selectedByTool[tool.id] ?? [])]
    if (selected.length === 0) return
    onSave({
      ...savedSources.find(source => source.id === tool.id),
      id: tool.id,
      name: tool.name,
      command: tool.binary,
      executablePath: tool.executablePath,
      version: tool.version,
      modelQuery: tool.defaultModelQuery,
      usageQuery: tool.defaultUsageQuery,
      models: selected,
      origin: tool.origin ?? 'builtin',
      driver: tool.driver,
    })
    setExpandedId(null)
  }

  const installedIds = new Set(tools.map(item => item.id))
  const missingNames = whitelist.filter(item => !installedIds.has(item.id)).map(item => item.name)

  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5 min-w-0">
            <Label>{t('hubCliWhitelistTitle')}</Label>
            <p className="text-xs text-muted-foreground">{t('hubCliWhitelistHint')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={loading}
            onClick={() => { void detect() }}
          >
            {loading ? t('hubDetecting') : t('hubRefresh')}
          </Button>
        </div>

        {tools.length === 0 && !loading ? (
          <p className="text-xs text-muted-foreground py-1">{t('hubCliNoneDetected')}</p>
        ) : null}

        <div className="flex flex-col gap-2">
          {tools.map((tool) => {
            const expanded = expandedId === tool.id
            const models = modelsByTool[tool.id] ?? []
            const selected = selectedByTool[tool.id] ?? new Set<string>()
            const busy = fetchingTools.has(tool.id)
            const err = errorByTool[tool.id] ?? ''
            const usageOut = usageByTool[tool.id] ?? ''
            const ageLabel = formatAgeLabel(modelsAtByTool[tool.id], t)

            return (
              <div key={tool.id} className="rounded-lg border border-border bg-muted/20 overflow-hidden">
                <button
                  type="button"
                  onClick={() => { toggleExpand(tool) }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-accent/50"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="text-sm font-medium text-foreground">{tool.name}</span>
                    {tool.version !== null ? (
                      <span className="text-[11px] font-mono text-muted-foreground tabular-nums truncate">{tool.version}</span>
                    ) : null}
                    {busy ? <Badge variant="secondary">{t('fetching')}</Badge> : null}
                    {!busy && models.length > 0 ? (
                      <Badge variant="secondary" className="tabular-nums">
                        {`${String(models.length)} ${t('models')}`}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="text-xs text-muted-foreground shrink-0">{expanded ? '−' : '+'}</span>
                </button>

                {expanded ? (
                  <div className="flex flex-col gap-3 border-t border-border bg-background/60 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">
                        {ageLabel !== null ? `${t('hubCliCachedLabel')} · ${ageLabel}` : ''}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 px-2.5 text-xs"
                          disabled={busy}
                          onClick={() => { void fetchDetectedModels(tool, true) }}
                        >
                          {busy ? t('fetching') : t('hubRefresh')}
                        </Button>
                        {tool.usageSupported ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 px-2.5 text-xs"
                            disabled={busy}
                            onClick={() => { void checkDetectedUsage(tool) }}
                          >
                            {t('hubCliUsageCheck')}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <ModelChecklist
                      models={models}
                      selected={selected}
                      filter={filterByTool[tool.id] ?? ''}
                      t={t}
                      onFilterChange={(value) => { setFilterByTool(curr => ({ ...curr, [tool.id]: value })) }}
                      onToggle={(modelId) => { toggleDetectedModel(tool.id, modelId) }}
                      onSelectAll={(ids) => {
                        setSelectedByTool((prev) => {
                          const next = new Set(prev[tool.id] ?? [])
                          for (const id of ids) next.add(id)
                          return { ...prev, [tool.id]: next }
                        })
                      }}
                      onClear={() => {
                        setSelectedByTool(prev => ({ ...prev, [tool.id]: new Set() }))
                      }}
                    />

                    {err !== '' ? <p className="text-xs font-mono text-destructive break-all">{err}</p> : null}
                    {usageOut !== '' ? (
                      <pre className="max-h-28 overflow-y-auto rounded-md border border-border bg-muted/30 p-2 text-[11px] font-mono text-foreground whitespace-pre-wrap">
                        {usageOut}
                      </pre>
                    ) : null}

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        disabled={selected.size === 0}
                        onClick={() => { handleSaveDetected(tool) }}
                      >
                        {t('hubSave')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>

        {missingNames.length > 0 ? (
          <p className="text-[11px] text-muted-foreground pt-0.5">
            {t('hubCliNotInstalledSummary').replace('{list}', missingNames.join(', '))}
          </p>
        ) : null}
      </div>

      <Separator />

      <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3.5">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5">
            <Wrench className="size-4 text-signal" />
            <Label>{t('hubCliBridgeTitle')}</Label>
          </div>
          <p className="text-xs text-muted-foreground">{t('hubCliBridgeDesc')}</p>
        </div>

        <div className="flex items-center gap-2">
          <Input
            value={bridgeHint}
            className="h-9 flex-1 min-w-[160px] font-mono text-xs"
            placeholder={t('hubCliBridgeHintPlaceholder')}
            onChange={(event) => { setBridgeHint(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && bridgeHint.trim() !== '' && onOpenCliBridge !== undefined) {
                event.preventDefault()
                onOpenCliBridge(bridgeHint.trim())
              }
            }}
          />
          {bridgeHint.trim() !== '' && onOpenCliBridge !== undefined ? (
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              onClick={() => { onOpenCliBridge(bridgeHint.trim()) }}
            >
              <MessageSquare className="size-3.5" />
              {t('hubCliBridgeAction')}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
