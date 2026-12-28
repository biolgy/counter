/** Create API sources and edit individual settings against the opening revision. */
import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { LlmDiscoveredModel, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  Badge, Checkbox,
  Button,
  Input,
  Label,
  Separator, Select, SelectTrigger, SelectValue, SelectContent, SelectItem,
} from '@counter/ui/client'
import { deriveKeyRef, PI_AI_ADAPTER_NS } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import { defaultQuotaConfig, type QuotaQueryConfig } from './counter-model-hub-storage.ts'
import { CounterQuotaConfig } from './CounterQuotaConfig.tsx'
import { apiKeyFailure } from './apiKey.ts'
import { protocolNeedsKey } from './protocol-rules.ts'
import { protocolLabel } from './protocol-label.ts'
import type { en } from './locales.ts'

/** Enriched API model entry preserving per-model reasoning efforts disclosed by `/models`. */
export interface CounterApiModelEntry extends LlmDiscoveredModel {
  readonly reasoningEfforts?: false | Readonly<Record<string, string | null>>
  readonly input?: readonly ('text' | 'image')[]
}

const DEFAULT_MODEL_INPUT: readonly ('text' | 'image')[] = ['text', 'image']

function resolveModelInput(model: CounterApiModelEntry): ('text' | 'image')[] {
  const raw = model.input !== undefined && model.input.length > 0
    ? model.input
    : model.inputModalities !== undefined && model.inputModalities.length > 0
      ? model.inputModalities
      : DEFAULT_MODEL_INPUT
  const normalized = raw.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image')
  return normalized.length > 0 ? normalized : [...DEFAULT_MODEL_INPUT]
}

function sameInput(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** Initial values supplied when editing an existing configured API provider in-place. */
export interface ApiFormInitialValues {
  readonly provider: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly displayName: string
  readonly protocol: string
  readonly baseURL: string
  readonly apiKeyEnv?: string
  readonly hasStoredKey: boolean
  readonly models: readonly CounterApiModelEntry[]
  readonly quota: QuotaQueryConfig
}

/** Props for {@link CounterApiForm}. */
export interface CounterApiFormProps {
  readonly initial?: ApiFormInitialValues
  readonly takenRoutes: readonly string[]
  readonly protocols: readonly string[]
  readonly revision: number | undefined
  readonly operations: ModelsOperations
  readonly readOnly: boolean
  readonly keyReadOnly?: boolean
  readonly t: (key: keyof typeof en) => string
  readonly onCancel?: () => void
  readonly onSaved: (provider: string, displayName: string, quota: QuotaQueryConfig) => void
}

const presets = [
  ['OpenAI', 'openai-completions', 'https://api.openai.com/v1'],
  ['OpenRouter', 'openai-completions', 'https://openrouter.ai/api/v1'],
  ['Groq', 'openai-completions', 'https://api.groq.com/openai/v1'],
  ['Anthropic', 'anthropic-messages', 'https://api.anthropic.com'],
  ['Gemini', 'google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta'],
] as const

function slugifyRoute(name: string, taken: readonly string[]): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .replace(/^[^a-z]+/u, '')
  const seed = base === '' ? 'api-provider' : base
  if (!taken.includes(seed)) return seed
  let suffix = 2
  while (taken.includes(`${seed}-${String(suffix)}`)) suffix += 1
  return `${seed}-${String(suffix)}`
}

/**
 * Unified shadcn/ui API configuration form used for both creating and in-place editing.
 * @param props - Optional initial values for edit mode, protocols, operations, and callbacks.
 * @returns Rendered API form.
 */
export function CounterApiForm({
  initial: current,
  takenRoutes,
  protocols,
  revision,
  operations,
  readOnly,
  keyReadOnly = false,
  t,
  onCancel,
  onSaved,
}: CounterApiFormProps): ReactNode {
  const [initial] = useState(current)
  const [openedRevision] = useState(revision)
  const [pending, setPending] = useState<{ route: string; keyRef: string }>()
  const isEdit = initial !== undefined
  const idPrefix = isEdit ? `edit-${initial.provider}` : 'create-api'

  const [name, setName] = useState(initial?.displayName ?? '')
  const [protocol, setProtocol] = useState(() => initial?.protocol || protocols[0] || 'openai-completions')
  const [baseURL, setBaseURL] = useState(initial?.baseURL ?? '')
  const [apiKey, setApiKey] = useState('')
  const [discovered, setDiscovered] = useState<readonly CounterApiModelEntry[]>(initial?.models ?? [])
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set((initial?.models ?? []).map(m => m.id)),
  )
  const [modelFilter, setModelFilter] = useState('')
  const [fetching, setFetching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [quota, setQuota] = useState<QuotaQueryConfig>(() => initial?.quota ?? defaultQuotaConfig())

  const [manual, setManual] = useState('')
  const locked = readOnly || fetching || saving || revision === undefined
  const busy = locked || pending !== undefined
  const invalidKey = apiKeyFailure(apiKey)
  const endpoint = URL.parse(baseURL.trim())
  const invalidUrl = baseURL.trim() !== '' && (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) || !!endpoint.username || !!endpoint.password)
  const blockedKey = invalidKey !== undefined || (keyReadOnly && apiKey !== '')
  const needsKey = protocolNeedsKey(protocol) && !initial?.hasStoredKey && !apiKey.trim()
  const resetModels = (): void => {
    setManual('')
    setDiscovered([])
    setSelectedIds(new Set())
    setModelFilter('')
    setError(undefined)
  }

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase()
    if (q === '') return discovered
    return discovered.filter(item => item.id.toLowerCase().includes(q) || (item.name?.toLowerCase().includes(q) ?? false))
  }, [discovered, modelFilter])

  const toggleModel = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleModelImage = (id: string): void => {
    setDiscovered(prev => prev.map((model) => {
      if (model.id !== id) return model
      const currentInput = resolveModelInput(model)
      const nextInput: ('text' | 'image')[] = currentInput.includes('image') ? ['text'] : ['text', 'image']
      return { ...model, input: nextInput }
    }))
  }

  const handleFetchModels = async (): Promise<void> => {
    const trimmedUrl = baseURL.trim()
    if (trimmedUrl === '') {
      setError(t('customNeedsBaseUrl'))
      return
    }
    setFetching(true)
    setError(undefined)
    try {
      const trimmedKey = apiKey.trim()
      const settingsNs = initial?.settingsNs ?? PI_AI_ADAPTER_NS
      let fetchedModels: readonly CounterApiModelEntry[] | undefined
      let fetchError: string | undefined

      try {
        const res = await fetch('/api/counter/api-models-discover', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...isEdit ? { provider: initial.provider } : {},
            ...initial?.apiKeyEnv === undefined ? {} : { apiKeyEnv: initial.apiKeyEnv },
            api: protocol,
            baseURL: trimmedUrl,
            ...trimmedKey === '' ? {} : { apiKey: trimmedKey },
          }),
        })
        if (res.ok) {
          const payload = (await res.json()) as { ok?: boolean; models?: readonly CounterApiModelEntry[]; error?: string }
          if (payload.ok === true && Array.isArray(payload.models)) {
            fetchedModels = payload.models
          } else if (typeof payload.error === 'string' && payload.error !== '') {
            fetchError = payload.error
          }
        }
      } catch {
        // Fallback to upstream RPC discovery below.
      }

      if (fetchedModels === undefined && fetchError === undefined) {
        const outcome = await operations.discoverModels(settingsNs, {
          ...isEdit ? { provider: initial.provider } : {},
          api: protocol,
          baseURL: trimmedUrl,
          ...trimmedKey === '' ? {} : { apiKey: trimmedKey },
        })
        if (outcome.kind === 'refused') {
          fetchError = outcome.message
        } else {
          fetchedModels = outcome.models
        }
      }

      if (fetchError !== undefined || fetchedModels === undefined) {
        setError(fetchError ?? t('loadFailed'))
        return
      }
      const catalog = new Map(fetchedModels.map(model => [model.id, model]))
      for (const model of discovered) {
        if (selectedIds.has(model.id) && !catalog.has(model.id)) catalog.set(model.id, model)
      }
      setDiscovered([...catalog.values()])
      if (!fetchedModels.length) setError(t('fetchEmpty'))
    } finally {
      setFetching(false)
    }
  }

  const canSave = !locked && !invalidUrl && !blockedKey && !needsKey
    && (pending === undefined || apiKey.trim() !== '')
    && name.trim() !== ''
    && baseURL.trim() !== ''
    && (selectedIds.size > 0 || initial?.models.length === 0)

  const handleSave = async (): Promise<void> => {
    if (!canSave) return
    setSaving(true)
    setError(undefined)
    try {
      const displayName = name.trim()
      const route = pending?.route ?? initial?.provider ?? slugifyRoute(displayName, takenRoutes)
      const settingsNs = initial?.settingsNs ?? PI_AI_ADAPTER_NS
      const settingsPath = initial?.settingsPath ?? ['providers', route]
      const keyRef = pending?.keyRef ?? initial?.apiKeyEnv ?? deriveKeyRef(route)
      const trimmedKey = apiKey.trim()
      const hasKey = trimmedKey !== '' || initial?.apiKeyEnv !== undefined
      const url = baseURL.trim().replace(/\/+$/u, '')
      const ops: SettingsPathOpView[] = []
      if (!pending) {
        if (initial && openedRevision !== revision) {
          setError(t('conflict'))
          return
        }
        const existing = initial?.models ?? []
        const savedIds = new Set(existing.map(model => model.id))
        const currentById = new Map(discovered.map(model => [model.id, model]))
        const models = [
          ...existing.filter(model => selectedIds.has(model.id)).map((model) => {
            const currentModel = currentById.get(model.id) ?? model
            return { ...model, input: resolveModelInput(currentModel) }
          }),
          ...discovered.filter(model => selectedIds.has(model.id) && !savedIds.has(model.id))
            .map(model => ({
              id: model.id,
              ...model.name === undefined ? {} : { name: model.name },
              ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
              ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
              ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts },
              input: resolveModelInput(model),
            })),
        ]
        if (initial) {
          const change = (field: string, value: JsonValue): void => {
            ops.push({ op: 'set', path: [...settingsPath, field], value })
          }
          if (displayName !== initial.displayName) change('displayName', displayName)
          if (protocol !== initial.protocol) change('api', protocol)
          if (baseURL.trim() !== initial.baseURL) change('baseURL', url)
          if (hasKey && !initial.apiKeyEnv) change('apiKeyEnv', keyRef)
          if (
            models.length !== existing.length
            || models.some((model, index) => (
              model.id !== existing[index]?.id || !sameInput(model.input, existing[index]?.input)
            ))
          ) {
            change('models', models)
          }
        } else {
          const profile = { displayName, ...hasKey ? { apiKeyEnv: keyRef } : {}, api: protocol, baseURL: url, models }
          ops.push({ op: 'set', path: [...settingsPath], value: profile })
        }
        if (ops.length) {
          const written = await operations.writeSettings(settingsNs, ops, revision)
          if (written.kind !== 'written') {
            setError(written.kind === 'conflict' ? t('conflict') : written.message)
            return
          }
        }
      }
      if (trimmedKey !== '') {
        const keyErr = await operations.storeCredential(keyRef, trimmedKey)
        if (keyErr !== undefined) {
          if (pending || ops.length) setPending({ route, keyRef })
          setError(keyErr)
          return
        }
      }
      setPending(undefined)
      setApiKey('')
      const savedQuota: QuotaQueryConfig = {
        ...quota,
        displayName,
        baseUrl: url,
        ...hasKey ? { apiKeyEnv: keyRef } : {},
      }
      if (!isEdit) {
        setName('')
        setBaseURL('')
        resetModels()
        setQuota(defaultQuotaConfig())
      }
      onSaved(route, displayName, savedQuota)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {!isEdit && (
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t('hubTemplates')}</span>
          <div className="flex flex-wrap gap-2">
            {presets.map(([title, api, url]) => (
              <Button key={title} type="button" size="sm" variant="secondary"
                className="rounded-full px-3 aria-pressed:bg-foreground aria-pressed:text-background"
                aria-pressed={protocol === api && baseURL === url}
                disabled={busy || (protocols.length > 0 && !protocols.includes(api))}
                onClick={() => {
                  setName(title)
                  setProtocol(api)
                  setBaseURL(url)
                  setApiKey('')
                  resetModels()
                }}>
                {title}
              </Button>
            ))}
          </div>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${idPrefix}-name`}>{t('customDisplayName')}</Label>
          <Input
            id={`${idPrefix}-name`}
            value={name}
            disabled={busy}
            placeholder="OpenAI / Anthropic / Gateway"
            onChange={(event) => { setName(event.target.value); setError(undefined) }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${idPrefix}-protocol`}>{t('hubProtocol')}</Label>
          <Select value={protocol} disabled={busy} onValueChange={(value) => {
            setProtocol(value)
            if (!isEdit) resetModels()
          }}>
            <SelectTrigger id={`${idPrefix}-protocol`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {protocols.map(item => (
                <SelectItem key={item} value={item}>{protocolLabel(t, item)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-baseurl`}>Base URL</Label>
          <Input
            id={`${idPrefix}-baseurl`}
            value={baseURL}
            aria-invalid={invalidUrl}
            disabled={busy}
            placeholder="https://api.openai.com/v1"
            onChange={(event) => { setBaseURL(event.target.value); if (!isEdit && discovered.length && baseURL.trim()) resetModels() }}
          />
          {invalidUrl && <p role="alert" className="text-xs text-destructive">{t('customBaseUrlInvalid')}</p>}
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-key`}>API Key</Label>
          <Input
            id={`${idPrefix}-key`}
            type="password"
            value={apiKey}
            aria-invalid={invalidKey !== undefined}
            disabled={locked || keyReadOnly}
            placeholder={isEdit && initial.hasStoredKey ? t('keyReplacementPlaceholder') : 'sk-...'}
            onChange={(event) => { setApiKey(event.target.value); setError(undefined) }}
          />
          {invalidKey && <p role="alert" className="text-xs text-destructive">{t(invalidKey)}</p>}
          {pending && <p role="status" className="text-xs text-muted-foreground">{t('hubKeyPending')}</p>}
        </div>
      </div>

      <Separator />

      {/* Models: fetch & checkbox select (default unchecked on create) */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Label>{t('models')}</Label>
            {discovered.length > 0 ? (
              <Badge variant="secondary" className="tabular-nums">
                {t('hubSelectedCount').replace('{count}', String(selectedIds.size))}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || invalidUrl || blockedKey || needsKey || baseURL.trim() === ''}
            onClick={() => { void handleFetchModels() }}
          >
            {fetching ? t('fetching') : null}
            {!fetching && discovered.length > 0 ? t('hubRefresh') : null}
            {!fetching && discovered.length === 0 ? t('fetchModels') : null}
          </Button>
        </div>

        {needsKey && <p role="status" className="text-xs text-muted-foreground">{t('keyRequired')}</p>}
        <div className="flex items-center gap-2">
          <Input aria-label={t('modelId')} placeholder={t('modelId')} value={manual}
            disabled={busy || !baseURL.trim()} onChange={(event) => { setManual(event.target.value) }} />
          <Button type="button" size="sm" variant="outline" disabled={busy || !manual.trim() || !baseURL.trim()}
            onClick={() => {
              const id = manual.trim()
              if (!discovered.some(model => model.id === id)) setDiscovered([...discovered, { id }])
              setSelectedIds(new Set(selectedIds).add(id))
              setManual('')
              setModelFilter('')
              setError(undefined)
            }}>
            {t('addModel')}
          </Button>
        </div>
        {discovered.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-2.5">
            <Input
              aria-label={t('hubFilterModels')}
              value={modelFilter}
              placeholder={t('hubFilterModels')}
              className="h-8 text-xs"
              onChange={(event) => { setModelFilter(event.target.value) }}
            />
            <div className="flex flex-wrap gap-2">
              {[true, false].map(select => (
                <Button key={String(select)} type="button" size="sm" variant="outline"
                  disabled={busy || filteredModels.every(model => selectedIds.has(model.id) === select)}
                  onClick={() => {
                    const next = new Set(selectedIds)
                    for (const { id } of filteredModels) {
                      if (select) next.add(id)
                      else next.delete(id)
                    }
                    setSelectedIds(next)
                  }}>
                  {select ? t('fetchSelectAll') : t('fetchDeselectAll')}
                </Button>
              ))}
            </div>
            {!filteredModels.length && <span className="text-xs">{t('fetchNoMatches')}</span>}
            <div className="max-h-52 overflow-y-auto flex flex-col gap-1">
              {filteredModels.map((model) => {
                const checked = selectedIds.has(model.id)
                const supportsImage = resolveModelInput(model).includes('image')
                return (
                  <div
                    key={model.id}
                    className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs hover:bg-accent/60 select-none"
                  >
                    <Label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                      <Checkbox
                        disabled={busy}
                        checked={checked}
                        onCheckedChange={() => { toggleModel(model.id) }}
                      />
                      <span className="font-mono text-foreground truncate">{model.id}</span>
                    </Label>
                    <span className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={supportsImage}
                        onClick={() => { toggleModelImage(model.id) }}
                        className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Badge variant={supportsImage ? 'outline' : 'secondary'}>
                          {supportsImage ? t('hubImageInput') : t('hubTextOnly')}
                        </Badge>
                      </button>
                      {model.reasoningEfforts === false && <Badge variant="secondary">{t('hubNoThinking')}</Badge>}
                      {typeof model.reasoningEfforts === 'object' ? (
                        <span className="text-[10.5px] text-muted-foreground/80">
                          {Object.keys(model.reasoningEfforts).filter(k => k !== 'off').join('·') || 'thinking'}
                        </span>
                      ) : null}
                      {model.contextWindow !== undefined ? (
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          {Math.round(model.contextWindow / 1000)}k
                        </span>
                      ) : null}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>

      <Separator />

      {/* Generic custom quota query above action buttons */}
      <CounterQuotaConfig
        idPrefix={idPrefix}
        value={quota}
        baseUrl={baseURL}
        apiKey={apiKey}
        {...isEdit ? { provider: initial.provider } : {}}
        {...initial?.apiKeyEnv === undefined ? {} : { apiKeyEnv: initial.apiKeyEnv }}
        disabled={busy || invalidUrl || blockedKey}
        t={t}
        onChange={setQuota}
      />

      {error === undefined ? null : (
        <p className="text-xs text-destructive" role="alert">{error}</p>
      )}

      <div className="flex items-center justify-end gap-2">
        {pending && !isEdit && (
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => {
            setPending(undefined)
            setName('')
            setBaseURL('')
            setApiKey('')
            resetModels()
            setQuota(defaultQuotaConfig())
          }}>{t('cancel')}</Button>
        )}
        {onCancel !== undefined ? (
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onCancel}>
            {t('cancel')}
          </Button>
        ) : null}
        <Button type="button" size="sm" disabled={!canSave} onClick={() => { void handleSave() }}>
          {saving ? t('creating') : null}
          {!saving && pending ? t('retry') : null}
          {!saving && !pending ? t('hubSave') : null}
        </Button>
      </div>
    </div>
  )
}
