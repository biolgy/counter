/**
 * Host-side Counter Model Hub persistence & unified Quota Service.
 * - Persists CLI model sources and API quota configurations atomically under `<COUNTER_RUNTIME_HOME>/counter-model-hub.json` (`0o600`),
 *   keeping secrets exclusively in Host `credentials` (`dsh-credentials-local`).
 * - Enriches API sources directly from Host `settings` (`llm-pi-ai` live `displayName`, `baseURL`, `apiKeyEnv`)
 *   so internal route slugs (e.g. `opencode-2`) never leak into the UI.
 * - Owns the shared cache, fixed 5-minute background polling, in-flight deduplication, HTTP 429 backoff,
 *   stale retention across transient failures, and monotonic generation guards against out-of-order responses.
 * @module @deepseek-ai/dsh-web-app/counter-quota-service
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveCounterDataFilePath } from '@counter/project'
import {
  deriveHostKeyRef,
  executeDeclarativeQuota,
  executeQuotaScript,
  getCliRegistryEntry,
  readJsonBody,
  runRegisteredCliQuery,
  type CliDriverKind,
  type CliSourceOrigin,
  type QuotaDeclarativeSpec,
  type QuotaMappingItem,
  type QuotaRequestSpec,
} from './counter-cli-detect.ts'

/** Fixed 5-minute background quota refresh cadence for both API and CLI sources. */
export const COUNTER_QUOTA_POLL_INTERVAL_MS = 5 * 60 * 1000

/** Generic `{ declarative }` or legacy `{ request, extractor }` quota configuration stored per API provider. */
export interface HostQuotaQueryConfig {
  readonly enabled: boolean
  readonly script: string
  readonly accessToken: string
  readonly userId: string
  readonly declarative?: QuotaDeclarativeSpec
  readonly displayName?: string
  readonly baseUrl?: string
  readonly apiKeyEnv?: string
}

/** Persisted local CLI model source configuration. */
export interface HostCliModelSourceConfig {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly executablePath: string
  readonly version: string | null
  readonly modelQuery: string
  readonly usageQuery: string
  readonly models: readonly string[]
  readonly origin?: CliSourceOrigin
  readonly driver?: CliDriverKind
  readonly transport?: string
  readonly notes?: string
  readonly contextWindow?: number
  readonly forkSpec?: import('./counter-cli-detect.ts').CliForkSpec
  readonly compactSpec?: import('./counter-cli-detect.ts').CliCompactSpec
}

/** Host-persisted Model Hub extras document. */
export interface HostModelHubExtras {
  readonly cliSources: readonly HostCliModelSourceConfig[]
  readonly apiQuotaByProvider: Readonly<Record<string, HostQuotaQueryConfig>>
}

/** One normalized quota window/metric returned by either an API script or a CLI usage command. */
export interface NormalizedQuotaWindow {
  readonly group?: string
  readonly label: string
  readonly shortTag?: string
  readonly remainingPercent?: number
  readonly valueText: string
  readonly resetAtMs?: number
  readonly resetText?: string
  readonly isEstimate?: boolean
}

/** Normalized quota snapshot served to the Counter client sidebar and popovers. */
export interface QuotaSnapshot {
  readonly id: string
  readonly kind: 'api' | 'cli'
  readonly providerKey: string
  readonly displayName: string
  readonly primary: NormalizedQuotaWindow
  readonly windows: readonly NormalizedQuotaWindow[]
  readonly status: 'ok' | 'loading' | 'stale' | 'unavailable' | 'unsupported'
  readonly updatedAt: number | null
  readonly error?: string
}

interface HostProviderMeta {
  readonly displayName?: string
  readonly baseURL?: string
  readonly apiKeyEnv?: string
}

interface HostCredentialsLike {
  resolve(ref: string): Promise<{ readonly value: string } | undefined>
}

interface HostSettingsLike {
  describe(options?: { redactSecrets?: boolean }): readonly {
    readonly ns: string
    readonly value?: unknown
  }[]
}

const EMPTY_EXTRAS: HostModelHubExtras = {
  cliSources: [],
  apiQuotaByProvider: {},
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return Number(value.toFixed(2)).toString()
}

function formatAmount(value: number, unit: string): string {
  const num = formatNumber(value)
  const trimmedUnit = unit.trim()
  if (trimmedUnit === '') return num
  if (/^[$¥€£]$/u.test(trimmedUnit)) return `${trimmedUnit}${num}`
  return `${num} ${trimmedUnit}`
}

function deriveShortWindowTag(label: string): string | undefined {
  const lower = label.toLowerCase()
  if (/\b(5\s*h|5-?hour|five\s+hour|rolling)\b|5\s*小时/iu.test(lower)) return '5h'
  if (/\b(week|weekly|7d)\b|周/iu.test(lower)) return '周'
  if (/\b(month|monthly|30d)\b|月/iu.test(lower)) return '月'
  if (/\b(day|daily|24h)\b|日|天/iu.test(lower)) return '日'
  if (/\b(hour|hourly|1h)\b|小时/iu.test(lower)) return '1h'
  return undefined
}

function formatResetHint(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim()
    // Format ISO-8601 UTC timestamps (e.g. `2026-12-14T22:11:17.567Z`) into compact local time.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(trimmed)) {
      const parsed = new Date(trimmed)
      if (!Number.isNaN(parsed.getTime())) {
        const pad = (n: number): string => String(n).padStart(2, '0')
        const nowYear = new Date().getFullYear()
        const datePart = parsed.getFullYear() === nowYear
          ? `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`
          : `${String(parsed.getFullYear())}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`
        return `${datePart} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
      }
    }
    return trimmed
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const mins = Math.ceil(raw / 60)
    if (mins < 60) return `${String(mins)}m`
    const hours = Math.floor(mins / 60)
    const remMins = mins % 60
    if (hours < 24) return remMins > 0 ? `${String(hours)}h ${String(remMins)}m` : `${String(hours)}h`
    const days = Math.floor(hours / 24)
    const remHours = hours % 24
    return remHours > 0 ? `${String(days)}d ${String(remHours)}h` : `${String(days)}d`
  }
  return undefined
}

function parseResetEpochMs(raw: unknown, nowMs: number): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Values > 1e12 are epoch ms, > 1e9 are epoch seconds, smaller values are relative seconds.
    if (raw > 1e12) return Math.round(raw)
    if (raw > 1e9) return Math.round(raw * 1000)
    return nowMs + Math.round(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim()
    // Parse CLI local timestamps like `2026-12-21 01:46 CST` before `Date.parse`,
    // because V8 interprets `CST` as US Central (-06:00) instead of China (+08:00).
    const tzMatch = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?\s*(CST|UTC|GMT|PST|PDT|EST|EDT)?$/iu.exec(trimmed)
    if (tzMatch?.[1] !== undefined && tzMatch[2] !== undefined) {
      const tz = (tzMatch[4] ?? '').toUpperCase()
      let offset = ''
      if (tz === 'CST') offset = '+08:00'
      else if (tz === 'UTC' || tz === 'GMT') offset = 'Z'
      const iso = `${tzMatch[1]}T${tzMatch[2]}:${tzMatch[3] ?? '00'}${offset}`
      const parsed = Date.parse(iso)
      if (!Number.isNaN(parsed)) return parsed
    }
    const direct = Date.parse(trimmed)
    if (!Number.isNaN(direct)) return direct
  }
  return undefined
}

function selectPrimaryWindow(windows: readonly NormalizedQuotaWindow[]): NormalizedQuotaWindow {
  return windows[0] ?? { label: '', valueText: '—' }
}

function normalizeWindowEntry(entry: Record<string, unknown>, fallbackLabel = '', nowMs = Date.now()): NormalizedQuotaWindow | null {
  const label = typeof entry['label'] === 'string' && entry['label'].trim() !== ''
    ? entry['label'].trim()
    : fallbackLabel
  const group = typeof entry['group'] === 'string' && entry['group'].trim() !== ''
    ? entry['group'].trim()
    : undefined
  const shortTag = typeof entry['shortTag'] === 'string' && entry['shortTag'].trim() !== ''
    ? entry['shortTag'].trim()
    : deriveShortWindowTag(label)
  const rawReset = entry['resetAtMs'] ?? entry['resetsAt'] ?? entry['resetAt'] ?? entry['resetInSec'] ?? entry['resetText']
  const resetAtMs = parseResetEpochMs(rawReset, nowMs)
  const resetText = resetAtMs === undefined ? formatResetHint(rawReset) : undefined

  const rawRemainingPct = entry['remainingPercent']
  const rawUsedPct = entry['usedPercent'] ?? entry['usagePercent'] ?? entry['percent']
  if (typeof rawRemainingPct === 'number' && Number.isFinite(rawRemainingPct)) {
    const pct = clampPercent(rawRemainingPct)
    return {
      ...group === undefined ? {} : { group },
      label,
      ...shortTag === undefined ? {} : { shortTag },
      remainingPercent: pct,
      valueText: `${String(pct)}%`,
      ...resetAtMs === undefined ? {} : { resetAtMs },
      ...resetText === undefined ? {} : { resetText },
    }
  }
  if (typeof rawUsedPct === 'number' && Number.isFinite(rawUsedPct)) {
    const pct = clampPercent(100 - rawUsedPct)
    return {
      ...group === undefined ? {} : { group },
      label,
      ...shortTag === undefined ? {} : { shortTag },
      remainingPercent: pct,
      valueText: `${String(pct)}%`,
      ...resetAtMs === undefined ? {} : { resetAtMs },
      ...resetText === undefined ? {} : { resetText },
    }
  }

  const remaining = entry['remaining']
  const total = entry['total']
  const unit = typeof entry['unit'] === 'string' ? entry['unit'] : ''
  if (typeof remaining === 'number' && Number.isFinite(remaining)) {
    if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
      const pct = clampPercent((remaining / total) * 100)
      const valueText = unit.trim() === ''
        ? `${formatNumber(remaining)} / ${formatNumber(total)}`
        : `${formatNumber(remaining)} / ${formatNumber(total)} ${unit.trim()}`
      return {
        ...group === undefined ? {} : { group },
        label,
        ...shortTag === undefined ? {} : { shortTag },
        remainingPercent: pct,
        valueText,
        ...resetAtMs === undefined ? {} : { resetAtMs },
        ...resetText === undefined ? {} : { resetText },
      }
    }
    return {
      ...group === undefined ? {} : { group },
      label,
      ...shortTag === undefined ? {} : { shortTag },
      // Per §8.3: real zero balance renders empty progress (0%) to distinguish from failure;
      // positive balance without total hides the progress bar instead of fabricating a ratio.
      ...remaining <= 0 ? { remainingPercent: 0 } : {},
      valueText: formatAmount(remaining, unit),
      ...resetAtMs === undefined ? {} : { resetAtMs },
      ...resetText === undefined ? {} : { resetText },
    }
  }

  return null
}

/**
 * Normalize an arbitrary extracted API quota payload into {@link NormalizedQuotaWindow} entries
 * covering all §8.3 modes (percentage, used-percentage, remaining/total, balance-only, estimate, zero).
 * @param data - Object returned by a user's `extractor(response)` function.
 * @param depth - Nesting depth when normalizing a child window.
 * @returns Primary summary window and full list of windows for the detail popover.
 */
export function normalizeApiQuotaPayload(
  data: Record<string, unknown>,
  depth = 0,
): { readonly primary: NormalizedQuotaWindow; readonly windows: readonly NormalizedQuotaWindow[] } {
  // 1. Explicit `windows` array
  const rawWindows = data['windows']
  if (Array.isArray(rawWindows) && rawWindows.length > 0) {
    const windows: NormalizedQuotaWindow[] = []
    for (const item of rawWindows) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const parsed = normalizeWindowEntry(item as Record<string, unknown>)
        if (parsed !== null) windows.push(parsed)
      }
    }
    if (windows.length > 0) {
      return { primary: selectPrimaryWindow(windows), windows }
    }
  }

  // 2. Named period blocks (`rolling` / `hourly` / `daily` / `weekly` / `monthly`)
  const periodKeys = [
    ['rolling', '5h'],
    ['hourly', '1h'],
    ['daily', '日'],
    ['weekly', '周'],
    ['monthly', '月'],
  ] as const
  const periodWindows: NormalizedQuotaWindow[] = []
  for (const [key, label] of periodKeys) {
    const block = data[key]
    if (typeof block === 'object' && block !== null && !Array.isArray(block)) {
      const parsed = normalizeWindowEntry(block as Record<string, unknown>, label)
      if (parsed !== null) periodWindows.push(parsed)
    }
  }
  if (periodWindows.length > 0) {
    return { primary: selectPrimaryWindow(periodWindows), windows: periodWindows }
  }

  // 3. Single balance / ratio / percentage object
  const single = normalizeWindowEntry(data, typeof data['label'] === 'string' ? data['label'] : '')
  if (single !== null) {
    return { primary: single, windows: [single] }
  }

  // 4. Generic nested envelope unwrap (`usage` / `data` / `quota`) for vendor-agnostic raw payloads
  if (depth < 2) {
    for (const wrapperKey of ['usage', 'data', 'quota'] as const) {
      const nested = data[wrapperKey]
      if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
        const unwrapped = normalizeApiQuotaPayload(nested as Record<string, unknown>, depth + 1)
        if (unwrapped.primary.valueText !== '—') return unwrapped
      }
    }
  }

  // 4. Estimated cost / unit price mode (§8.3: clearly labeled estimate, no progress bar)
  const estimatedCost = data['estimatedCost']
  const unitPrice = data['unitPrice']
  const unit = typeof data['unit'] === 'string' ? data['unit'] : '$'
  if (typeof estimatedCost === 'number' && Number.isFinite(estimatedCost)) {
    const win: NormalizedQuotaWindow = {
      label: typeof data['label'] === 'string' && data['label'].trim() !== '' ? data['label'].trim() : 'Est.',
      valueText: `~${formatAmount(estimatedCost, unit)}`,
      isEstimate: true,
    }
    return { primary: win, windows: [win] }
  }
  if (typeof unitPrice === 'number' && Number.isFinite(unitPrice)) {
    const win: NormalizedQuotaWindow = {
      label: typeof data['label'] === 'string' && data['label'].trim() !== '' ? data['label'].trim() : 'Rate',
      valueText: formatAmount(unitPrice, unit),
      isEstimate: true,
    }
    return { primary: win, windows: [win] }
  }

  const fallback: NormalizedQuotaWindow = { label: '', valueText: '—' }
  return { primary: fallback, windows: [fallback] }
}

/**
 * Parse generic CLI usage output (multi-space tables, TSV tables, plain percent lines, or currency balances)
 * into structured {@link NormalizedQuotaWindow} entries.
 * @param raw - ANSI-stripped raw output from a CLI usage command.
 * @returns Primary summary window and all parsed windows for the detail popover.
 */
export function normalizeCliUsageOutput(
  raw: string,
): { readonly primary: NormalizedQuotaWindow; readonly windows: readonly NormalizedQuotaWindow[] } {
  const lines = raw
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*fetching/iu.test(line) && !/^quota:?$/iu.test(line))

  const windows: NormalizedQuotaWindow[] = []
  for (const line of lines) {
    const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/u.exec(line)
    if (pctMatch?.[1] === undefined) continue
    const rawNum = Number(pctMatch[1])
    if (!Number.isFinite(rawNum)) continue
    const isUsed = /\bused\b|已用/iu.test(line) && !/\b(remaining|left)\b|剩余/iu.test(line)
    const pct = clampPercent(isUsed ? 100 - rawNum : rawNum)

    // Split multi-column CLI tables separated by tabs or 2+ consecutive spaces.
    const cols = line.split(/\t+|\s{2,}/u).map(c => c.trim()).filter(Boolean)
    const pctColIdx = cols.findIndex(c => /\d{1,3}(?:\.\d+)?\s*%/u.test(c))
    let group: string | undefined
    let label = ''
    let resetAtMs: number | undefined
    let resetText: string | undefined

    if (pctColIdx >= 1) {
      const cleanWindowPart = (part: string): string => part
        .replace(/\bRemaining\b/giu, '')
        .replace(/\bUsed\b/giu, '')
        .replace(/\bFive\s+Hour\b/giu, '5h')
        .replace(/\b5-?Hour\b/giu, '5h')
        .replace(/\bLimit\b/gu, 'limit')
        .replace(/\s+/gu, ' ')
        .trim()

      const labelCols = cols.slice(0, pctColIdx)
      if (labelCols.length >= 2) {
        group = labelCols[0]
        label = labelCols.slice(1).map(cleanWindowPart).filter(Boolean).join(' · ')
      } else {
        label = labelCols.map(cleanWindowPart).filter(Boolean).join(' · ')
      }

      const afterCols = cols.slice(pctColIdx + 1).filter(Boolean)
      if (afterCols.length > 0) {
        const rawReset = afterCols.join(' ')
        resetAtMs = parseResetEpochMs(rawReset, Date.now())
        if (resetAtMs === undefined) resetText = formatResetHint(rawReset)
      }
    } else {
      const resetMatch = /[·|]\s*(?:resets?|重置于?)\s*(.+)$/iu.exec(line)
      if (resetMatch?.[1] !== undefined) {
        const rawReset = resetMatch[1].trim()
        resetAtMs = parseResetEpochMs(rawReset, Date.now())
        if (resetAtMs === undefined) resetText = formatResetHint(rawReset)
      }
      label = (resetMatch !== null ? line.slice(0, resetMatch.index) : line)
        .replace(/(\d{1,3}(?:\.\d+)?)\s*%/gu, '')
        .replace(/\b(remaining|left|used)\b|剩余|已用/giu, '')
        .replace(/[:：\-—–·\s]+$/u, '')
        .trim()
    }

    const shortTag = deriveShortWindowTag(line)
    windows.push({
      ...group === undefined ? {} : { group },
      label: label || shortTag || 'Quota',
      ...shortTag === undefined ? {} : { shortTag },
      remainingPercent: pct,
      valueText: `${String(pct)}%`,
      ...resetAtMs === undefined ? {} : { resetAtMs },
      ...resetText === undefined ? {} : { resetText },
    })
  }

  if (windows.length > 0) {
    return { primary: selectPrimaryWindow(windows), windows }
  }

  // Fallback: currency balance without percentage (hides progress bar per §8.3)
  const moneyMatch = /([$¥€£])\s*(\d+(?:\.\d+)?)/u.exec(raw)
  if (moneyMatch?.[1] !== undefined && moneyMatch[2] !== undefined) {
    const amount = Number(moneyMatch[2])
    const win: NormalizedQuotaWindow = {
      label: 'Balance',
      ...amount <= 0 ? { remainingPercent: 0 } : {},
      valueText: `${moneyMatch[1]}${moneyMatch[2]}`,
    }
    return { primary: win, windows: [win] }
  }

  const fallback: NormalizedQuotaWindow = { label: '', valueText: '—' }
  return { primary: fallback, windows: [fallback] }
}

function resolveExtrasFilePath(overridePath?: string): string {
  if (overridePath !== undefined && overridePath.trim() !== '') return overridePath
  return resolveCounterDataFilePath('counter-model-hub.json')
}

function sanitizeExtras(raw: unknown): HostModelHubExtras {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return EMPTY_EXTRAS
  const rec = raw as Record<string, unknown>

  const cliSources: HostCliModelSourceConfig[] = []
  if (Array.isArray(rec['cliSources'])) {
    for (const item of rec['cliSources']) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const c = item as Record<string, unknown>
      if (typeof c['id'] !== 'string' || typeof c['name'] !== 'string' || typeof c['command'] !== 'string') continue
      const models = Array.isArray(c['models'])
        ? c['models'].filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        : []
      const id = c['id'].trim()
      const builtin = getCliRegistryEntry(id) ?? getCliRegistryEntry(c['command'].trim())
      const origin: CliSourceOrigin = builtin !== undefined
        ? builtin.origin
        : (c['origin'] === 'builtin' ? 'builtin' : 'custom')
      const driver: CliDriverKind = builtin !== undefined
        ? builtin.driver
        : (c['driver'] === 'acp-http-mcp' || c['driver'] === 'claude-agent-sdk' || c['driver'] === 'codex-app-server'
          ? c['driver']
          : 'custom')
      cliSources.push({
        id,
        name: c['name'].trim(),
        command: c['command'].trim(),
        executablePath: typeof c['executablePath'] === 'string' ? c['executablePath'] : c['command'].trim(),
        version: typeof c['version'] === 'string' ? c['version'] : null,
        modelQuery: builtin !== undefined
          ? builtin.defaultModelQuery
          : (typeof c['modelQuery'] === 'string' ? c['modelQuery'] : ''),
        usageQuery: builtin !== undefined
          ? builtin.defaultUsageQuery
          : (typeof c['usageQuery'] === 'string' ? c['usageQuery'] : ''),
        models,
        origin,
        driver,
        ...typeof c['transport'] === 'string' && c['transport'].trim() !== '' ? { transport: c['transport'].trim() } : {},
        ...typeof c['notes'] === 'string' && c['notes'].trim() !== '' ? { notes: c['notes'].trim() } : {},
        ...typeof c['contextWindow'] === 'number' && Number.isSafeInteger(c['contextWindow']) && c['contextWindow'] >= 1000
          ? { contextWindow: c['contextWindow'] }
          : {},
        ...((): { forkSpec?: import('./counter-cli-detect.ts').CliForkSpec; compactSpec?: import('./counter-cli-detect.ts').CliCompactSpec } => {
          const rf = c['forkSpec']
          const rc = c['compactSpec']
          const forkSpec = builtin?.forkSpec ?? (typeof rf === 'object' && rf !== null && !Array.isArray(rf)
            ? rf as import('./counter-cli-detect.ts').CliForkSpec
            : undefined)
          const compactSpec = builtin?.compactSpec ?? (typeof rc === 'object' && rc !== null && !Array.isArray(rc)
            ? rc as import('./counter-cli-detect.ts').CliCompactSpec
            : undefined)
          return {
            ...forkSpec === undefined ? {} : { forkSpec },
            ...compactSpec === undefined ? {} : { compactSpec },
          }
        })(),
      })
    }
  }

  const apiQuotaByProvider: Record<string, HostQuotaQueryConfig> = {}
  const rawQuotas = rec['apiQuotaByProvider']
  if (typeof rawQuotas === 'object' && rawQuotas !== null && !Array.isArray(rawQuotas)) {
    for (const [provider, val] of Object.entries(rawQuotas as Record<string, unknown>)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue
      const q = val as Record<string, unknown>
      const rawDecl = q['declarative']
      let declarative: QuotaDeclarativeSpec | undefined
      if (typeof rawDecl === 'object' && rawDecl !== null && !Array.isArray(rawDecl)) {
        const declObj = rawDecl as Record<string, unknown>
        const rawReq = declObj['request']
        const request: QuotaRequestSpec = typeof rawReq === 'object' && rawReq !== null && !Array.isArray(rawReq)
          ? {
            url: typeof (rawReq as Record<string, unknown>)['url'] === 'string' ? String((rawReq as Record<string, unknown>)['url']) : '',
            method: typeof (rawReq as Record<string, unknown>)['method'] === 'string' ? String((rawReq as Record<string, unknown>)['method']) : 'GET',
            headers: typeof (rawReq as Record<string, unknown>)['headers'] === 'object' && (rawReq as Record<string, unknown>)['headers'] !== null
              ? (rawReq as Record<string, unknown>)['headers'] as Record<string, string>
              : {},
            ...typeof (rawReq as Record<string, unknown>)['body'] === 'string' ? { body: String((rawReq as Record<string, unknown>)['body']) } : {},
          }
          : { url: '', method: 'GET', headers: {} }
        const requestText = typeof declObj['requestText'] === 'string' ? declObj['requestText'] : undefined
        const items: QuotaMappingItem[] = []
        if (Array.isArray(declObj['items'])) {
          for (const entry of declObj['items']) {
            if (typeof entry !== 'object' || entry === null) continue
            const recItem = entry as Record<string, unknown>
            const id = typeof recItem['id'] === 'string' ? recItem['id'] : String(items.length)
            const label = typeof recItem['label'] === 'string' ? recItem['label'] : ''
            const resetAt = typeof recItem['resetAt'] === 'string' ? recItem['resetAt'] : undefined
            if (recItem['kind'] === 'ratio') {
              items.push({
                id,
                kind: 'ratio',
                label,
                remainingPercent: typeof recItem['remainingPercent'] === 'string' ? recItem['remainingPercent'] : '',
                ...typeof recItem['usedPercent'] === 'string' ? { usedPercent: recItem['usedPercent'] } : {},
                ...resetAt === undefined ? {} : { resetAt },
              })
            } else if (recItem['kind'] === 'balance') {
              items.push({
                id,
                kind: 'balance',
                label,
                remaining: typeof recItem['remaining'] === 'string' ? recItem['remaining'] : '',
                ...typeof recItem['total'] === 'string' ? { total: recItem['total'] } : {},
                ...typeof recItem['unit'] === 'string' ? { unit: recItem['unit'] } : {},
                ...resetAt === undefined ? {} : { resetAt },
              })
            }
          }
        }
        const rawMapping = declObj['mapping']
        const hasMapping = typeof rawMapping === 'object' && rawMapping !== null && !Array.isArray(rawMapping)
        if ((requestText !== undefined && requestText.trim() !== '') || request.url.trim() !== '') {
          declarative = {
            ...requestText === undefined ? {} : { requestText },
            request,
            ...items.length > 0 ? { items } : {},
            ...hasMapping ? { mapping: rawMapping as NonNullable<QuotaDeclarativeSpec['mapping']> } : {},
          }
        }
      }
      apiQuotaByProvider[provider] = {
        enabled: q['enabled'] === true,
        script: typeof q['script'] === 'string' ? q['script'] : '',
        accessToken: typeof q['accessToken'] === 'string' ? q['accessToken'] : '',
        userId: typeof q['userId'] === 'string' ? q['userId'] : '',
        ...declarative === undefined ? {} : { declarative },
        ...typeof q['displayName'] === 'string' && q['displayName'].trim() !== '' ? { displayName: q['displayName'].trim() } : {},
        ...typeof q['baseUrl'] === 'string' && q['baseUrl'].trim() !== '' ? { baseUrl: q['baseUrl'].trim() } : {},
        ...typeof q['apiKeyEnv'] === 'string' && q['apiKeyEnv'].trim() !== '' ? { apiKeyEnv: q['apiKeyEnv'].trim() } : {},
      }
    }
  }

  return { cliSources, apiQuotaByProvider }
}

type CliUsageRunner = (
  command: string,
  query: string,
  cli: HostCliModelSourceConfig,
) => Promise<{ readonly windows?: readonly import('./counter-cli-discovery.ts').CliUsageWindow[]; readonly ok: boolean; readonly raw?: string; readonly error?: string }>

/** Injectable dependencies for testing {@link CounterQuotaService} without real network or CLI processes. */
export interface CounterQuotaServiceDeps {
  readonly extrasFilePath?: string
  readonly cacheFilePath?: string
  readonly now?: () => number
  readonly getProviderMetadata?: () => Readonly<Record<string, HostProviderMeta>>
  readonly resolveCredential?: (ref: string) => Promise<string | undefined>
  readonly runApiScript?: (script: string, variables: Readonly<Record<string, string>>) => Promise<Record<string, unknown>>
  readonly runCliUsage?: CliUsageRunner
}

/**
 * Host-owned Counter Model Hub storage & shared quota polling service.
 * Enforces §8.3 invariants: shared cache, disk snapshot warm-start, stale retention on transient error,
 * zero-vs-error separation, rate-limit backoff, and generation guards against out-of-order responses.
 */
export class CounterQuotaService {
  private readonly filePath: string
  private readonly cacheFilePath: string
  private readonly now: () => number
  private readonly getProviderMetadata: () => Readonly<Record<string, HostProviderMeta>>
  private readonly resolveCredential: (ref: string) => Promise<string | undefined>
  private readonly runApiScript: (script: string, variables: Readonly<Record<string, string>>) => Promise<Record<string, unknown>>
  private readonly runCliUsage: CliUsageRunner

  private extras: HostModelHubExtras
  private readonly cache = new Map<string, QuotaSnapshot>()
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<QuotaSnapshot>>()
  private readonly backoffUntil = new Map<string, number>()
  private readonly extrasListeners = new Set<() => void>()
  private initialized = false

  constructor(deps: CounterQuotaServiceDeps = {}) {
    this.filePath = resolveExtrasFilePath(deps.extrasFilePath)
    this.cacheFilePath = deps.cacheFilePath ?? join(dirname(this.filePath), 'counter-quota-cache.json')
    this.now = deps.now ?? (() => Date.now())
    this.getProviderMetadata = deps.getProviderMetadata ?? (() => ({}))
    this.resolveCredential = deps.resolveCredential ?? (() => Promise.resolve(undefined))
    this.runApiScript = deps.runApiScript ?? executeQuotaScript
    this.runCliUsage = deps.runCliUsage ?? ((_command, _query, cli) =>
      runRegisteredCliQuery({ cliId: cli.id, kind: 'usage', force: true, customSources: [cli] }))
    this.extras = this.loadFromDisk()
    this.loadCacheFromDisk()
  }

  private loadFromDisk(): HostModelHubExtras {
    try {
      if (!existsSync(this.filePath)) return EMPTY_EXTRAS
      const raw = readFileSync(this.filePath, 'utf8')
      return sanitizeExtras(JSON.parse(raw))
    } catch {
      return EMPTY_EXTRAS
    }
  }

  private loadCacheFromDisk(): void {
    try {
      if (!existsSync(this.cacheFilePath)) return
      const parsed = JSON.parse(readFileSync(this.cacheFilePath, 'utf8')) as { snapshots?: unknown }
      if (!Array.isArray(parsed.snapshots)) return
      for (const item of parsed.snapshots) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
        const snap = item as Partial<QuotaSnapshot>
        if (
          typeof snap.id === 'string'
          && (snap.kind === 'api' || snap.kind === 'cli')
          && typeof snap.providerKey === 'string'
          && typeof snap.displayName === 'string'
          && typeof snap.primary === 'object'
          && Array.isArray(snap.windows)
          && (snap.status === 'ok' || snap.status === 'stale')
        ) {
          this.cache.set(snap.id, snap as QuotaSnapshot)
        }
      }
    } catch {
      // Ignore corrupt cache files; next refresh rebuilds cache.
    }
  }

  private saveCacheToDisk(): void {
    try {
      const persistable = [...this.cache.values()].filter(s => s.status === 'ok' || s.status === 'stale')
      const dir = dirname(this.cacheFilePath)
      mkdirSync(dir, { recursive: true })
      const tmp = `${this.cacheFilePath}.${String(process.pid)}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, snapshots: persistable }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(tmp, 0o600) } catch { /* ignore on platforms without POSIX chmod */ }
      renameSync(tmp, this.cacheFilePath)
    } catch {
      // Disk cache write failures are non-fatal.
    }
  }

  private saveToDisk(next: HostModelHubExtras): void {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.filePath}.${String(process.pid)}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* ignore on platforms without POSIX chmod */ }
    renameSync(tmp, this.filePath)
  }

  /**
   * Read the latest committed model hub settings.
   * @returns CLI sources and API quota configurations.
   */
  getExtras(): HostModelHubExtras {
    return this.extras
  }

  /**
   * Subscribe to Model Hub extras changes (used by {@link CounterCliLlmAdapter} to hot-swap CLI routes).
   * @param listener - Callback fired after `setExtras` commits.
   * @returns Unsubscribe disposer.
   */
  subscribeExtras(listener: () => void): () => void {
    this.extrasListeners.add(listener)
    return () => { this.extrasListeners.delete(listener) }
  }

  /**
   * Persist updated Model Hub extras atomically to `<COUNTER_RUNTIME_HOME>/counter-model-hub.json`,
   * prune removed sources from the quota cache, and refresh active sources in the background.
   * @param raw - Untrusted extras payload.
   * @returns Sanitized extras snapshot.
   */
  setExtras(raw: unknown): HostModelHubExtras {
    const next = sanitizeExtras(raw)
    this.saveToDisk(next)
    this.extras = next

    const activeIds = new Set(this.activeSourceSpecs().map(s => s.id))
    let pruned = false
    for (const id of [...this.cache.keys()]) {
      if (!activeIds.has(id)) {
        this.cache.delete(id)
        this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
        this.backoffUntil.delete(id)
        pruned = true
      }
    }
    if (pruned) this.saveCacheToDisk()
    for (const listener of this.extrasListeners) listener()
    return next
  }

  private activeSourceSpecs(): Array<
    | { readonly id: string; readonly kind: 'api'; readonly provider: string; readonly displayName: string; readonly cfg: HostQuotaQueryConfig; readonly meta?: HostProviderMeta }
    | { readonly id: string; readonly kind: 'cli'; readonly cli: HostCliModelSourceConfig }
  > {
    const providerMeta = this.getProviderMetadata()
    const hasLiveProviderCatalog = Object.keys(providerMeta).length > 0
    const specs: Array<
      | { readonly id: string; readonly kind: 'api'; readonly provider: string; readonly displayName: string; readonly cfg: HostQuotaQueryConfig; readonly meta?: HostProviderMeta }
      | { readonly id: string; readonly kind: 'cli'; readonly cli: HostCliModelSourceConfig }
    > = []

    for (const [provider, cfg] of Object.entries(this.extras.apiQuotaByProvider)) {
      if (!cfg.enabled || cfg.script.trim() === '') continue
      const meta = providerMeta[provider]
      // Skip orphaned quota configs whose API provider was deleted from Host settings.
      if (hasLiveProviderCatalog && meta === undefined) continue
      const displayName = meta?.displayName?.trim()
        || cfg.displayName?.trim()
        || provider.replace(/-\d+$/u, '')
      specs.push({
        id: `api:${provider}`,
        kind: 'api',
        provider,
        displayName,
        cfg,
        ...meta === undefined ? {} : { meta },
      })
    }

    for (const cli of this.extras.cliSources) {
      const registry = getCliRegistryEntry(cli.id) ?? getCliRegistryEntry(cli.command)
      if ((registry?.defaultUsageQuery ?? cli.usageQuery).trim() === '') continue
      specs.push({ id: `cli:${cli.id}`, kind: 'cli', cli })
    }

    return specs
  }

  /**
   * Return current cached snapshots in deterministic configured order,
   * refreshing cold sources once on first read.
   * @param options - When `awaitInitial` is `false`, starts initial refresh asynchronously so callers never block.
   * @returns Ordered quota snapshots for all enabled API and CLI sources.
   */
  async getSnapshots(options?: { readonly awaitInitial?: boolean }): Promise<readonly QuotaSnapshot[]> {
    const specs = this.activeSourceSpecs()
    if (!this.initialized && specs.length > 0) {
      this.initialized = true
      if (options?.awaitInitial === false) {
        void this.refreshAll(false)
      } else {
        await this.refreshAll(false)
      }
    }
    return specs.map((spec) => {
      const cached = this.cache.get(spec.id)
      if (cached !== undefined) {
        // Always reflect the latest live displayName even if settings renamed it.
        const liveName = spec.kind === 'api' ? spec.displayName : spec.cli.name
        return cached.displayName === liveName ? cached : { ...cached, displayName: liveName }
      }
      return {
        id: spec.id,
        kind: spec.kind,
        providerKey: spec.kind === 'api' ? spec.provider : spec.cli.id,
        displayName: spec.kind === 'api' ? spec.displayName : spec.cli.name,
        primary: { label: '', valueText: '…' },
        windows: [],
        status: 'loading' as const,
        updatedAt: null,
      }
    })
  }

  /**
   * Refresh one source or all active quota sources.
   * @param force - When `true`, bypasses rate-limit backoff (used for explicit user clicks).
   * @param sourceId - Optional specific source ID (`api:<provider>` or `cli:<id>`) to refresh.
   * @returns Updated ordered snapshots across all active sources.
   */
  async refreshAll(force = true, sourceId?: string): Promise<readonly QuotaSnapshot[]> {
    this.initialized = true
    const specs = this.activeSourceSpecs()
    const targets = sourceId === undefined ? specs : specs.filter(s => s.id === sourceId)
    await Promise.all(targets.map(spec => this.refreshSpec(spec, force)))
    return this.getSnapshots()
  }

  private async refreshSpec(
    spec: ReturnType<CounterQuotaService['activeSourceSpecs']>[number],
    force: boolean,
  ): Promise<QuotaSnapshot> {
    const currentNow = this.now()
    const backoff = this.backoffUntil.get(spec.id)
    if (!force && backoff !== undefined && currentNow < backoff) {
      const existing = this.cache.get(spec.id)
      if (existing !== undefined) return existing
    }

    const existingFlight = this.inFlight.get(spec.id)
    if (existingFlight !== undefined && !force) {
      return existingFlight
    }

    const generation = (this.generations.get(spec.id) ?? 0) + 1
    this.generations.set(spec.id, generation)

    const displayName = spec.kind === 'api' ? spec.displayName : spec.cli.name
    const providerKey = spec.kind === 'api' ? spec.provider : spec.cli.id

    const task = (async (): Promise<QuotaSnapshot> => {
      try {
        let supported = true
        let normalized: { readonly primary: NormalizedQuotaWindow; readonly windows: readonly NormalizedQuotaWindow[] }
        if (spec.kind === 'api') {
          const baseUrl = spec.meta?.baseURL?.trim() || spec.cfg.baseUrl?.trim() || ''
          const apiKeyEnv = spec.meta?.apiKeyEnv?.trim() || spec.cfg.apiKeyEnv?.trim() || deriveHostKeyRef(spec.provider)
          const apiKey = (await this.resolveCredential(apiKeyEnv)) ?? ''
          const vars: Record<string, string> = {
            baseUrl,
            apiKey,
            accessToken: spec.cfg.accessToken.trim() !== '' ? spec.cfg.accessToken : apiKey,
            userId: spec.cfg.userId,
          }
          const extracted = spec.cfg.declarative !== undefined && (
            (spec.cfg.declarative.requestText?.trim() ?? '') !== ''
            || spec.cfg.declarative.request.url.trim() !== ''
          )
            ? await executeDeclarativeQuota(spec.cfg.declarative, vars)
            : await this.runApiScript(spec.cfg.script, vars)
          supported = extracted['supported'] !== false
          normalized = supported ? normalizeApiQuotaPayload(extracted) : { primary: { label: '', valueText: '—' }, windows: [] }
        } else {
          const res = await this.runCliUsage(spec.cli.command, spec.cli.usageQuery, spec.cli)
          if (!res.ok || typeof res.raw !== 'string' || res.raw.trim() === '') {
            throw new Error(res.error || 'Empty CLI usage output')
          }
          normalized = res.windows ? normalizeApiQuotaPayload({ windows: res.windows }) : normalizeCliUsageOutput(res.raw)
          if (normalized.primary.valueText === '—') throw new Error('Unrecognized CLI quota output')
        }

        const snapshot: QuotaSnapshot = {
          id: spec.id,
          kind: spec.kind,
          providerKey,
          displayName,
          primary: normalized.primary,
          windows: normalized.windows,
          status: supported ? 'ok' : 'unsupported',
          updatedAt: this.now(),
        }

        // Guard against out-of-order late responses (R13): never overwrite a newer generation.
        if (this.generations.get(spec.id) === generation) {
          this.backoffUntil.delete(spec.id)
          this.cache.set(spec.id, snapshot)
          this.saveCacheToDisk()
        }
        return this.cache.get(spec.id) ?? snapshot
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/\b429\b|rate.?limit/iu.test(message)) {
          this.backoffUntil.set(spec.id, this.now() + 60_000)
        }

        const previous = this.cache.get(spec.id)
        const failedSnapshot: QuotaSnapshot = previous !== undefined && (previous.status === 'ok' || previous.status === 'stale')
          ? {
            ...previous,
            displayName,
            status: 'stale',
            error: message,
          }
          : {
            id: spec.id,
            kind: spec.kind,
            providerKey,
            displayName,
            primary: { label: '', valueText: '—' },
            windows: [],
            status: 'unavailable',
            updatedAt: null,
            error: message,
          }

        if (this.generations.get(spec.id) === generation) {
          this.cache.set(spec.id, failedSnapshot)
        }
        return this.cache.get(spec.id) ?? failedSnapshot
      } finally {
        if (this.generations.get(spec.id) === generation) {
          this.inFlight.delete(spec.id)
        }
      }
    })()

    this.inFlight.set(spec.id, task)
    return task
  }
}

function readLivePiAiProviders(ctx: Context): Readonly<Record<string, HostProviderMeta>> {
  const settings = (ctx as { get(name: string): unknown }).get('settings') as HostSettingsLike | undefined
  if (settings === undefined) return {}
  try {
    const descriptors = settings.describe({ redactSecrets: true })
    const piAi = descriptors.find(d => d.ns === 'llm-pi-ai')
    if (piAi === undefined || typeof piAi.value !== 'object' || piAi.value === null) return {}
    const providers = (piAi.value as Record<string, unknown>)['providers']
    if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return {}
    const result: Record<string, HostProviderMeta> = {}
    for (const [key, val] of Object.entries(providers as Record<string, unknown>)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue
      const p = val as Record<string, unknown>
      result[key] = {
        ...typeof p['displayName'] === 'string' ? { displayName: p['displayName'] } : {},
        ...typeof p['baseURL'] === 'string' ? { baseURL: p['baseURL'] } : {},
        ...typeof p['apiKeyEnv'] === 'string' ? { apiKeyEnv: p['apiKeyEnv'] } : {},
      }
    }
    return result
  } catch {
    return {}
  }
}

/**
 * Mount Counter Model Hub Host persistence (`/api/counter/model-hub/extras`) and unified
 * 5-minute Quota Service (`/api/counter/quotas`, `/api/counter/quotas/refresh`) on `ctx.webServer`.
 * @param ctx - Cordis context providing `webServer`.
 * @returns The live {@link CounterQuotaService} instance so sibling Counter services share one source of truth.
 */
export function registerCounterQuotaRoutes(ctx: Context): CounterQuotaService {
  const service = new CounterQuotaService({
    getProviderMetadata: () => readLivePiAiProviders(ctx),
    resolveCredential: async (ref) => {
      const creds = (ctx as { get(name: string): unknown }).get('credentials') as HostCredentialsLike | undefined
      if (creds === undefined) return undefined
      const resolved = await creds.resolve(ref).catch(() => undefined)
      return resolved?.value
    },
  })

  // Warm cache shortly after Host startup so quotas are ready in parallel with renderer boot,
  // then maintain a fixed 5-minute background refresh cadence.
  ctx.effect(() => {
    const warmup = setTimeout(() => {
      void service.refreshAll(false)
    }, 300)
    warmup.unref()
    const timer = setInterval(() => {
      void service.refreshAll(false)
    }, COUNTER_QUOTA_POLL_INTERVAL_MS)
    timer.unref()
    return () => {
      clearTimeout(warmup)
      clearInterval(timer)
    }
  }, 'counter: quota 5m background scheduler')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/model-hub/extras',
    handler: async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify(service.getExtras()))
        return
      }
      if (request.method === 'PUT') {
        try {
          const body = await readJsonBody(request)
          const saved = service.setExtras(body)
          // Kick off background refresh immediately so newly saved quotas appear right away.
          void service.refreshAll(true)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify(saved))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'Method not allowed' }))
    },
  }), 'counter: model-hub extras route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/quotas',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      const snapshots = await service.getSnapshots({ awaitInitial: false })
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ snapshots, pollIntervalMs: COUNTER_QUOTA_POLL_INTERVAL_MS }))
    },
  }), 'counter: quotas snapshot route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/quotas/refresh',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      let sourceId: string | undefined
      try {
        const body = (await readJsonBody(request)) as { sourceId?: unknown } | null
        if (typeof body?.sourceId === 'string' && body.sourceId.trim() !== '') {
          sourceId = body.sourceId.trim()
        }
      } catch {
        // Empty body is valid for refreshing all sources.
      }
      const snapshots = await service.refreshAll(true, sourceId)
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ snapshots, pollIntervalMs: COUNTER_QUOTA_POLL_INTERVAL_MS }))
    },
  }), 'counter: quotas refresh route')

  return service
}
