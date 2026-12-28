/**
 * Vendor-agnostic API quota configurator built with `@counter/ui` (`shadcn/ui`).
 * - Main panel displays a minimal request-only script box (no extractor or return needed).
 * - Clicking Test runs the request safely on the Host (secrets never leave the Host) and opens
 *   a centered Dialog where users add any number of Balance / Ratio items using free-text
 *   templates & arithmetic formulas (`${data.balance}/1000`), populated by clicking JSON fields.
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterQuotaConfig
 */

import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, ChevronRight, Collapsible, CollapsibleContent, CollapsibleTrigger,
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  Input, Label, Plus, Progress, Search, Switch, Textarea, Trash2, cn,
} from '@counter/ui/client'
import {
  DEFAULT_QUOTA_REQUEST_TEXT,
  defaultQuotaDeclarative,
  type QuotaDeclarativeConfig,
  type QuotaMappingItem,
  type QuotaQueryConfig,
} from './counter-model-hub-storage.ts'
import type { en } from './locales.ts'

/** Props for {@link CounterQuotaConfig}. */
export interface CounterQuotaConfigProps {
  readonly idPrefix: string
  readonly value: QuotaQueryConfig
  readonly baseUrl: string
  readonly apiKey: string
  readonly provider?: string
  readonly apiKeyEnv?: string
  readonly disabled?: boolean
  readonly t: (key: keyof typeof en) => string
  readonly onChange: (next: QuotaQueryConfig) => void
}

function readItemField(item: QuotaMappingItem, field: string): string {
  switch (field) {
    case 'label': return item.label ?? ''
    case 'unit': return item.kind === 'balance' ? (item.unit ?? '') : ''
    case 'remaining': return item.kind === 'balance' ? (item.remaining ?? '') : ''
    case 'total': return item.kind === 'balance' ? (item.total ?? '') : ''
    case 'usedPercent': return item.kind === 'ratio' ? (item.usedPercent ?? '') : ''
    case 'remainingPercent': return item.kind === 'ratio' ? (item.remainingPercent ?? '') : ''
    case 'resetAt': return item.resetAt ?? ''
    default: return ''
  }
}

function splitJsonPath(path: string): string[] {
  const cleaned = path.trim().replace(/^\$\.?/u, '')
  if (cleaned === '') return []
  const parts: string[] = []
  const re = /([^.[\]]+)|\[(\*|\d+)\]/gu
  let match: RegExpExecArray | null
  while ((match = re.exec(cleaned)) !== null) {
    parts.push(match[1] ?? match[2] ?? '')
  }
  return parts
}

function readJsonPath(source: unknown, path: string | undefined): unknown {
  if (!path || path.trim() === '') return undefined
  let current: unknown = source
  for (const segment of splitJsonPath(path)) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      const idx = segment === '*' ? 0 : Number.parseInt(segment, 10)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else {
      current = (current as Record<string, unknown>)[segment]
    }
  }
  return current
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value.trim())
    if (Number.isFinite(num)) return num
  }
  return undefined
}

function evaluateArithmetic(expr: string): number | undefined {
  let pos = 0
  const skipWs = (): void => { while (pos < expr.length && /\s/u.test(expr[pos] ?? '')) pos += 1 }
  const parseExpr = (): number => {
    let left = parseTerm()
    while (true) {
      skipWs()
      const ch = expr[pos]
      if (ch === '+') { pos += 1; left += parseTerm() }
      else if (ch === '-') { pos += 1; left -= parseTerm() }
      else break
    }
    return left
  }
  const parseTerm = (): number => {
    let left = parseFactor()
    while (true) {
      skipWs()
      const ch = expr[pos]
      if (ch === '*') { pos += 1; left *= parseFactor() }
      else if (ch === '/') { pos += 1; left /= parseFactor() }
      else break
    }
    return left
  }
  const parseFactor = (): number => {
    skipWs()
    const ch = expr[pos]
    if (ch === '+') { pos += 1; return parseFactor() }
    if (ch === '-') { pos += 1; return -parseFactor() }
    if (ch === '(') {
      pos += 1
      const val = parseExpr()
      skipWs()
      if (expr[pos] !== ')') return NaN
      pos += 1
      return val
    }
    const start = pos
    while (pos < expr.length && /[0-9.eE]/u.test(expr[pos] ?? '')) pos += 1
    if (pos === start) return NaN
    return Number(expr.slice(start, pos))
  }
  if (expr.trim() === '') return undefined
  const value = parseExpr()
  skipWs()
  if (pos !== expr.length || !Number.isFinite(value)) return undefined
  return value
}

function interpolateText(template: string | undefined, raw: unknown): string {
  if (!template) return ''
  return template.replace(/\$\{([^}]+)\}/gu, (_m, expr: string) => {
    const val = readJsonPath(raw, expr.trim())
    return val === undefined || val === null ? '' : String(val)
  }).trim()
}

function evaluateFormula(template: string | undefined, raw: unknown): number | undefined {
  if (!template || template.trim() === '') return undefined
  let missing = false
  const substituted = template.replace(/\$\{([^}]+)\}/gu, (_m, expr: string) => {
    const val = toFiniteNumber(readJsonPath(raw, expr.trim()))
    if (val === undefined) {
      missing = true
      return 'NaN'
    }
    return `(${String(val)})`
  })
  if (missing) return undefined
  return evaluateArithmetic(substituted)
}

function formatNum(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
}

function previewItem(item: QuotaMappingItem, raw: unknown, index: number): { label: string; valueText: string; percent?: number } {
  const fallback = item.kind === 'balance' ? `Balance ${String(index + 1)}` : `Ratio ${String(index + 1)}`
  const label = interpolateText(item.label, raw) || fallback
  if (item.kind === 'ratio') {
    const remPct = evaluateFormula(item.remainingPercent, raw)
    if (remPct !== undefined) {
      const pct = Math.max(0, Math.min(100, Math.round(remPct)))
      return { label, valueText: `${String(pct)}%`, percent: pct }
    }
    const usedPct = evaluateFormula(item.usedPercent, raw)
    if (usedPct !== undefined) {
      const pct = Math.max(0, Math.min(100, Math.round(100 - usedPct)))
      return { label, valueText: `${String(pct)}%`, percent: pct }
    }
    return { label, valueText: '—' }
  }
  const rem = evaluateFormula(item.remaining, raw)
  const total = evaluateFormula(item.total, raw)
  const unit = interpolateText(item.unit, raw)
  if (rem !== undefined && total !== undefined && total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
    return { label, valueText: `${formatNum(rem)} / ${formatNum(total)} ${unit}`.trim(), percent: pct }
  }
  if (rem !== undefined) {
    return { label, valueText: `${formatNum(rem)} ${unit}`.trim() }
  }
  return { label, valueText: '—' }
}

function valueHint(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (value > 0 && value <= 1) return '0–1'
    if (value > 1e12) return 'ms'
    if (value > 1e9) return 'sec'
    return 'num'
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value)) return 'ISO'
  if (Array.isArray(value)) return `[${String(value.length)}]`
  return undefined
}

function JsonParamTree({
  value,
  path,
  name,
  search,
  depth,
  onPick,
}: {
  readonly value: unknown
  readonly path: string
  readonly name: string
  readonly search: string
  readonly depth: number
  readonly onPick: (pickedPath: string) => void
}): ReactNode {
  const [open, setOpen] = useState(depth < 2)
  const query = search.trim().toLowerCase()
  const isArray = Array.isArray(value)
  const isObj = typeof value === 'object' && value !== null && !isArray

  const entries = useMemo(() => {
    if (isArray) {
      return value.slice(0, 8).map((item, idx) => ({
        key: `[${String(idx)}]`,
        childPath: path ? `${path}[${String(idx)}]` : `[${String(idx)}]`,
        val: item,
      }))
    }
    if (isObj) {
      return Object.entries(value as Record<string, unknown>).map(([k, v]) => ({
        key: k,
        childPath: path ? `${path}.${k}` : k,
        val: v,
      }))
    }
    return []
  }, [isArray, isObj, path, value])

  if (!isArray && !isObj) {
    const matches = query === ''
      || name.toLowerCase().includes(query)
      || path.toLowerCase().includes(query)
      || String(value).toLowerCase().includes(query)
    if (!matches) return null
    const hint = valueHint(value)
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => { onPick(path) }}
        className="h-auto w-full justify-start gap-2 rounded-md px-2 py-1 text-left font-mono text-xs font-normal hover:bg-signal/10"
      >
        <span className="shrink-0 font-medium text-foreground">{name}</span>
        <span className="text-muted-foreground">:</span>
        <span className="min-w-0 flex-1 truncate text-signal">{JSON.stringify(value)}</span>
        {hint && <Badge variant="secondary" className="h-4 rounded-sm px-1 text-[10px] font-normal">{hint}</Badge>}
      </Button>
    )
  }

  return (
    <Collapsible open={open || query !== ''} onOpenChange={setOpen}>
      <div className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-muted/60">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 rounded-sm [&[data-state=open]>svg]:rotate-90">
            <ChevronRight className="size-3 transition-transform duration-140" />
          </Button>
        </CollapsibleTrigger>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => { onPick(path) }}
          className="h-auto min-w-0 flex-1 justify-start gap-2 rounded-sm px-1 py-0.5 text-left font-mono text-xs font-normal hover:bg-transparent hover:text-signal"
        >
          <span className="truncate font-medium">{name || '$'}</span>
          <span className="text-[11px] text-muted-foreground">
            {isArray ? `[${String(value.length)}]` : `{${String(entries.length)}}`}
          </span>
        </Button>
      </div>
      <CollapsibleContent data-counter-disclosure="">
        <div className="ml-3.5 border-l border-border/70 pl-2">
          {entries.map(entry => (
            <JsonParamTree
              key={entry.childPath}
              value={entry.val}
              path={entry.childPath}
              name={entry.key}
              search={search}
              depth={depth + 1}
              onPick={onPick}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function createItem(kind: 'balance' | 'ratio', index: number): QuotaMappingItem {
  const id = `${kind}-${String(Date.now())}-${String(index)}`
  if (kind === 'ratio') {
    return { id, kind: 'ratio', label: `Ratio ${String(index + 1)}`, remainingPercent: '', usedPercent: '', resetAt: '' }
  }
  return { id, kind: 'balance', label: `Balance ${String(index + 1)}`, remaining: '', total: '', unit: 'USD', resetAt: '' }
}

function initialRequestText(declarative: QuotaDeclarativeConfig): string {
  if (declarative.requestText !== undefined && declarative.requestText.trim() !== '') {
    return declarative.requestText
  }
  if (declarative.request.url.trim() !== '') {
    return JSON.stringify(declarative.request, null, 2)
  }
  return DEFAULT_QUOTA_REQUEST_TEXT
}

/**
 * Minimal request-only quota configurator with dynamic Balance/Ratio formula builder Dialog.
 * @param props - Current quota config, provider context, and change handler.
 * @returns Rendered quota query block.
 */
export function CounterQuotaConfig({
  idPrefix,
  value,
  baseUrl,
  apiKey,
  provider,
  apiKeyEnv,
  disabled = false,
  t,
  onChange,
}: CounterQuotaConfigProps): ReactNode {
  const declarative: QuotaDeclarativeConfig = value.declarative ?? defaultQuotaDeclarative()
  const requestText = initialRequestText(declarative)
  const [testing, setTesting] = useState(false)
  const [testError, setTestError] = useState<string>()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [rawResponse, setRawResponse] = useState<unknown>()
  const [draftItems, setDraftItems] = useState<QuotaMappingItem[]>(() => [...(declarative.items ?? [])])
  const [activeTarget, setActiveTarget] = useState<{ itemId: string; field: string } | undefined>()
  const [paramSearch, setParamSearch] = useState('')
  const inputRefs = useRef(new Map<string, HTMLInputElement>())

  const updateDeclarative = (next: QuotaDeclarativeConfig): void => {
    onChange({ ...value, declarative: next })
  }

  const handleTestRequest = async (): Promise<void> => {
    setTesting(true)
    setTestError(undefined)
    try {
      const normalizedBase = baseUrl.trim().replace(/\/+$/u, '')
      const response = await fetch('/api/counter/quota-test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestText,
          ...provider === undefined ? {} : { provider },
          ...apiKeyEnv === undefined ? {} : { apiKeyEnv },
          variables: {
            baseUrl: normalizedBase,
            apiKey: apiKey.trim(),
            accessToken: value.accessToken.trim(),
            userId: value.userId.trim(),
          },
        }),
      })
      const payload = (await response.json()) as { ok?: boolean; raw?: unknown; error?: string }
      if (payload.ok === true) {
        setRawResponse(payload.raw)
        const existing = declarative.items ?? []
        const seed = existing.length > 0 ? [...existing] : [createItem('balance', 0)]
        setDraftItems(seed)
        const first = seed[0]
        if (first !== undefined) {
          setActiveTarget({ itemId: first.id, field: first.kind === 'balance' ? 'remaining' : 'remainingPercent' })
        }
        setParamSearch('')
        setDialogOpen(true)
      } else {
        setTestError(payload.error ?? 'Query failed')
      }
    } catch (error) {
      setTestError(error instanceof Error ? error.message : String(error))
    } finally {
      setTesting(false)
    }
  }

  const updateItemField = (itemId: string, field: string, nextValue: string): void => {
    setDraftItems(previous => previous.map((item) => {
      if (item.id !== itemId) return item
      return { ...item, [field]: nextValue } as QuotaMappingItem
    }))
  }

  const handleInsertParam = (pickedPath: string): void => {
    if (!activeTarget || !pickedPath) return
    const token = `\${${pickedPath}}`
    const mapKey = `${activeTarget.itemId}:${activeTarget.field}`
    const el = inputRefs.current.get(mapKey)
    const item = draftItems.find(entry => entry.id === activeTarget.itemId)
    if (!item) return
    const current = readItemField(item, activeTarget.field)
    const start = el?.selectionStart ?? current.length
    const end = el?.selectionEnd ?? current.length
    const nextValue = current.slice(0, start) + token + current.slice(end)
    updateItemField(activeTarget.itemId, activeTarget.field, nextValue)
    requestAnimationFrame(() => {
      const targetEl = inputRefs.current.get(mapKey)
      if (targetEl) {
        targetEl.focus()
        const caret = start + token.length
        targetEl.setSelectionRange(caret, caret)
      }
    })
  }

  const addItem = (kind: 'balance' | 'ratio'): void => {
    const nextItem = createItem(kind, draftItems.length)
    setDraftItems(previous => [...previous, nextItem])
    setActiveTarget({ itemId: nextItem.id, field: kind === 'balance' ? 'remaining' : 'remainingPercent' })
  }

  const removeItem = (itemId: string): void => {
    setDraftItems(previous => previous.filter(entry => entry.id !== itemId))
    if (activeTarget?.itemId === itemId) setActiveTarget(undefined)
  }

  const bindField = (item: QuotaMappingItem, field: string, label: string, placeholder: string, colSpan?: boolean): ReactNode => {
    const mapKey = `${item.id}:${field}`
    const active = activeTarget?.itemId === item.id && activeTarget.field === field
    const fieldValue = readItemField(item, field)
    return (
      <div key={field} className={cn('space-y-1', colSpan && 'sm:col-span-2')}>
        <Label className={cn('text-[11px] font-normal text-muted-foreground', active && 'text-signal')}>{label}</Label>
        <Input
          ref={(node) => {
            if (node) inputRefs.current.set(mapKey, node)
            else inputRefs.current.delete(mapKey)
          }}
          value={fieldValue}
          placeholder={placeholder}
          onFocus={() => { setActiveTarget({ itemId: item.id, field }) }}
          onChange={(event) => { updateItemField(item.id, field, event.target.value) }}
          className={cn(
            'h-8 bg-background font-mono text-xs',
            active && 'border-signal ring-1 ring-signal/30',
          )}
        />
      </div>
    )
  }

  const savedItems = declarative.items ?? []

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={`${idPrefix}-quota-switch`}>{t('hubQuotaToggle')}</Label>
        <Switch
          id={`${idPrefix}-quota-switch`}
          checked={value.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => { onChange({ ...value, enabled }) }}
        />
      </div>

      {value.enabled && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Label htmlFor={`${idPrefix}-quota-request`} className="text-xs text-muted-foreground">
                request
              </Label>
              {savedItems.length > 0 && (
                <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                  {savedItems.length}
                </Badge>
              )}
            </div>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={disabled || testing || requestText.trim() === ''}
              onClick={() => { void handleTestRequest() }}
            >
              {testing ? t('hubTesting') : t('hubQuotaTest')}
            </Button>
          </div>

          <Textarea
            id={`${idPrefix}-quota-request`}
            value={requestText}
            disabled={disabled}
            rows={7}
            spellCheck={false}
            onChange={(event) => {
              updateDeclarative({
                ...declarative,
                requestText: event.target.value,
              })
            }}
            className="resize-y bg-background font-mono text-xs leading-relaxed md:text-xs"
          />

          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">{'{{baseUrl}}'} · {'{{apiKey}}'}</span>
          </div>

          {testError !== undefined && (
            <p className="font-mono text-xs break-all text-destructive">{testError}</p>
          )}
        </div>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="flex max-h-[86vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
          <DialogHeader className="shrink-0 border-b border-border px-6 py-4 pr-12">
            <DialogTitle>{t('hubQuotaDialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('hubQuotaDialogDesc')}
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,0.9fr)] overflow-hidden">
            {/* Top half: dynamic Balance / Ratio item builders + live preview */}
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto border-b border-border bg-muted/15 px-6 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" className="h-7 gap-1 text-xs"
                  onClick={() => { addItem('balance') }}>
                  <Plus className="size-3" />{t('hubQuotaModeBalance')}
                </Button>
                <Button type="button" variant="outline" size="sm" className="h-7 gap-1 text-xs"
                  onClick={() => { addItem('ratio') }}>
                  <Plus className="size-3" />{t('hubQuotaModeRatio')}
                </Button>
                <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                  {'${key} / 1000 · 100 - ${used}'}
                </span>
              </div>

              {draftItems.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {draftItems.map((item, idx) => {
                    const prev = previewItem(item, rawResponse, idx)
                    return (
                      <div key={`prev-${item.id}`} className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="truncate text-muted-foreground">{prev.label}</span>
                          <span className="shrink-0 font-mono font-medium tabular-nums">{prev.valueText}</span>
                        </div>
                        {prev.percent !== undefined && <Progress value={prev.percent} className="h-1.5" />}
                      </div>
                    )
                  })}
                </div>
              )}

              <div className="space-y-2.5">
                {draftItems.map((item, idx) => (
                  <div key={item.id} className="rounded-xl border border-border bg-card p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <Badge variant="secondary" className="text-[10px]">
                        {item.kind === 'balance' ? t('hubQuotaModeBalance') : t('hubQuotaModeRatio')} #{String(idx + 1)}
                      </Badge>
                      <Button type="button" variant="ghost" size="icon"
                        aria-label={t('timelineFilterClear')}
                        className="size-6 text-muted-foreground hover:text-destructive"
                        onClick={() => { removeItem(item.id) }}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                    {item.kind === 'balance' ? (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {bindField(item, 'label', t('hubQuotaFieldLabel'), 'Monthly balance')}
                        {bindField(item, 'unit', t('hubQuotaFieldUnit'), 'USD')}
                        {bindField(item, 'remaining', t('hubQuotaFieldRemaining'), '${data.balance}/1000')}
                        {bindField(item, 'total', t('hubQuotaFieldTotal'), '${data.limit}/1000')}
                        {bindField(item, 'resetAt', t('hubQuotaFieldResetAt'), '${data.resetAt}', true)}
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {bindField(item, 'label', t('hubQuotaFieldLabel'), '5h window')}
                        {bindField(item, 'resetAt', t('hubQuotaFieldResetAt'), '${data.resetAt}')}
                        {bindField(item, 'remainingPercent', t('hubQuotaFieldRemainingPct'), '${data.left}*100')}
                        {bindField(item, 'usedPercent', t('hubQuotaFieldUsedPct'), '${data.used}')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Bottom half: clickable JSON response tree inserting `${path}` at cursor */}
            <div className="flex min-h-0 flex-col overflow-hidden px-6 py-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('hubQuotaResponseTitle')}</span>
                <div className="relative w-56">
                  <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted-foreground" />
                  <Input
                    value={paramSearch}
                    onChange={(event) => { setParamSearch(event.target.value) }}
                    placeholder={t('hubQuotaSelectFieldHint')}
                    className="h-7 rounded-md pl-7 text-xs"
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-background p-2">
                <JsonParamTree
                  value={rawResponse}
                  path=""
                  name="response"
                  search={paramSearch}
                  depth={0}
                  onPick={handleInsertParam}
                />
              </div>
            </div>
          </div>

          <DialogFooter className="shrink-0 border-t border-border px-6 py-3">
            <Button type="button" variant="outline" size="sm" onClick={() => { setDialogOpen(false) }}>
              {t('cancel')}
            </Button>
            <Button type="button" variant="default" size="sm" onClick={() => {
              updateDeclarative({
                ...declarative,
                requestText,
                items: draftItems,
              })
              setDialogOpen(false)
            }}>
              {t('hubQuotaSaveMapping')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
