/** Data-only CLI discovery contracts. No provider ids, executable scripts or shell interpolation. */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CliParsedModel } from './counter-cli-detect.ts'

export interface CliModelMapping {
  readonly itemsPath?: string
  readonly id?: string
  readonly alternateId?: string
  readonly label?: string
  readonly contextWindow?: string
  readonly efforts?: string
  readonly effortId?: string
  readonly values?: readonly string[]
  readonly keysPath?: string
  readonly fallbackAliases?: readonly string[]
  readonly environmentModel?: string
}

export interface CliUsageMapping {
  readonly mode?: 'windows' | 'balance' | 'ratio'
  readonly itemsPath?: string
  readonly groupsPath?: string
  readonly group?: string
  readonly label?: string
  readonly durationMinutes?: string
  readonly usedPercent?: string
  readonly remainingPercent?: string
  readonly percentScale?: 'fraction' | 'percent'
  readonly remaining?: string
  readonly total?: string
  readonly unit?: string
  readonly resetAt?: string
}

export interface CliProbeSpec {
  readonly mode: 'subcommand' | 'rpc' | 'json-file' | 'pty-slash' | 'print-command'
  readonly query: string
  readonly args?: readonly string[]
  readonly rpcMethod?: string
  readonly params?: Record<string, unknown>
  readonly initialize?: boolean
  readonly cacheFile?: string
  readonly format?: 'json' | 'jsonl' | 'text' | 'tsv' | 'rate-limits'
}
export type ModelProbe = CliProbeSpec & { mapping?: CliModelMapping; cacheMapping?: CliModelMapping }
export type UsageProbe = CliProbeSpec & { mapping?: CliUsageMapping }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function num(value: unknown): number | undefined {
  if (typeof value !== 'number' && str(value) === undefined) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

const modelFields = ['itemsPath', 'id', 'alternateId', 'label', 'contextWindow', 'efforts', 'effortId',
  'values', 'keysPath', 'fallbackAliases', 'environmentModel']
const usageFields = ['mode', 'itemsPath', 'groupsPath', 'group', 'label', 'durationMinutes', 'usedPercent',
  'remainingPercent', 'percentScale', 'remaining', 'total', 'unit', 'resetAt']

function validateMapping(value: unknown, kind: 'models' | 'usage'): void {
  if (!record(value)) throw new Error(`Invalid ${kind} mapping`)
  for (const [key, field] of Object.entries(value)) {
    if (!(kind === 'models' ? modelFields : usageFields).includes(key)) throw new Error(`Unknown ${kind} mapping field: ${key}`)
    if (key === 'values' || key === 'fallbackAliases') {
      if (!Array.isArray(field) || field.some(v => !str(v))) throw new Error(`Invalid mapping array: ${key}`)
    } else if (!str(field)) throw new Error(`Invalid mapping field: ${key}`)
  }
  if (value['mode'] !== undefined && !['windows', 'balance', 'ratio'].includes(value['mode'] as string)) throw new Error('Invalid quota mapping mode')
  if (value['percentScale'] !== undefined && !['percent', 'fraction'].includes(value['percentScale'] as string)) throw new Error('Invalid percentScale')
  if (value['environmentModel'] !== undefined && !/^[A-Z0-9_]+_MODEL$/u.test(value['environmentModel'] as string)) throw new Error('Only model environment variables are supported')
}

export function parseCliProbe(raw: Record<string, unknown>, kind: 'models'): ModelProbe
export function parseCliProbe(raw: Record<string, unknown>, kind: 'usage'): UsageProbe
export function parseCliProbe(raw: Record<string, unknown>, kind: 'models' | 'usage'): ModelProbe | UsageProbe {
  const mode = raw['mode'] ?? 'subcommand'
  if (mode !== 'rpc' && mode !== 'json-file' && mode !== 'print-command' && mode !== 'subcommand' && mode !== 'pty-slash') {
    throw new Error(`Unsupported ${kind} discovery mode: ${JSON.stringify(mode)}`)
  }
  const args = raw['args']
  if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== 'string'))) throw new Error(`Invalid ${kind} args`)
  const format = raw['format']
  if (format !== undefined && format !== 'text' && format !== 'jsonl' && format !== 'json' && format !== 'tsv' && format !== 'rate-limits') throw new Error(`Invalid ${kind} format`)
  const rpcMethod = str(raw['rpcMethod']) ?? str(raw['query'])?.match(/^rpc:(.+)$/u)?.[1]
  const cacheFile = str(raw['cacheFile'])
  const params = raw['params']
  if (params !== undefined && !record(params)) throw new Error('RPC params must be an object')
  if (mode === 'rpc' && !rpcMethod) throw new Error(`Missing ${kind} rpcMethod`)
  if (mode === 'json-file' && !cacheFile) throw new Error(`Missing ${kind} cacheFile`)
  if (mode === 'pty-slash' && !str(raw['query'])?.startsWith('/')) throw new Error('Expected slash command')
  if (mode === 'print-command' && !args?.length && !str(raw['query'])) throw new Error('print-command requires args')
  if (raw['initialize'] !== undefined && typeof raw['initialize'] !== 'boolean') throw new Error('initialize must be boolean')
  const query = str(raw['query']) ?? (mode === 'rpc' ? `rpc:${rpcMethod}` : mode === 'json-file' ? 'json-file'
    : args?.length ? args.join(' ') : kind === 'models' ? 'models' : '')
  const probe: CliProbeSpec = {
    mode, query,
    ...args === undefined ? {} : { args: args as string[] },
    ...rpcMethod === undefined ? {} : { rpcMethod },
    ...params === undefined ? {} : { params },
    ...raw['initialize'] === undefined ? {} : { initialize: raw['initialize'] },
    ...cacheFile === undefined ? {} : { cacheFile },
    ...format === undefined ? {} : { format },
  }
  const mapping = raw['mapping']
  if (mapping !== undefined) validateMapping(mapping, kind)
  if (kind === 'usage') return mapping === undefined ? probe : { ...probe, mapping: mapping as CliUsageMapping }
  const cacheMapping = raw['cacheMapping']
  if (cacheMapping !== undefined) validateMapping(cacheMapping, 'models')
  return {
    ...probe,
    ...mapping === undefined ? {} : { mapping: mapping as CliModelMapping },
    ...cacheMapping === undefined ? {} : { cacheMapping: cacheMapping as CliModelMapping },
  }
}

export function readProbeFile(file: string): unknown {
  const path = file.startsWith('~/') ? join(homedir(), file.slice(2)) : file
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

export function field(source: unknown, path: string | undefined): unknown {
  if (!path) return undefined
  let value = source
  for (const key of path.replace(/^\$\.?/u, '').split(/[.[\]]+/u).filter(Boolean)) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

function rows(value: unknown): [string, unknown][] {
  return Array.isArray(value) || record(value) ? Object.entries(value) : []
}

export function mapCliModels(data: unknown, mapping: CliModelMapping): CliParsedModel[] {
  const models = new Map<string, CliParsedModel>()
  const add = (id: string | undefined, row?: unknown): void => {
    if (!id || models.has(id)) return
    const label = str(field(row, mapping.label ?? 'name')) ?? id
    const size = num(field(row, mapping.contextWindow ?? 'contextWindow'))
    const rawEfforts = field(row, mapping.efforts ?? 'efforts')
    const efforts = Array.isArray(rawEfforts)
      ? [...new Set(rawEfforts.map(v => str(v) ?? str(field(v, mapping.effortId))).filter((v): v is string => !!v))] : []
    models.set(id, {
      id, label,
      ...size !== undefined && Number.isSafeInteger(size) && size > 0 ? { contextWindow: size } : {},
      ...efforts.length ? { efforts } : {},
    })
  }
  for (const path of mapping.values ?? []) add(str(field(data, path)))
  for (const [key] of rows(field(data, mapping.keysPath))) add(key)
  const list = mapping.itemsPath ? field(data, mapping.itemsPath) : Array.isArray(data) ? data : field(data, 'models') ?? field(data, 'data')
  for (const [key, row] of rows(list)) {
    add(mapping.id === '$key' ? key : str(row) ?? str(field(row, mapping.id ?? 'id')) ?? str(field(row, mapping.alternateId)), row)
  }
  if (mapping.environmentModel) add(str(process.env[mapping.environmentModel]))
  if (models.size === 0) for (const alias of mapping.fallbackAliases ?? []) add(alias)
  return [...models.values()]
}

export interface CliUsageWindow {
  label: string
  group?: string
  remainingPercent?: number
  remaining?: number
  total?: number
  unit?: string
  resetAt?: number | string
}

export function mapCliUsage(data: unknown, mapping: CliUsageMapping): CliUsageWindow[] {
  const windows: CliUsageWindow[] = []
  function append(row: unknown, key: string, groupName?: string): void {
    const scale = mapping.percentScale === 'fraction' ? 100 : 1
    const explicit = mapping.remainingPercent || mapping.usedPercent || mapping.remaining
    const percent = (path: string | undefined): number | undefined => {
      const value = field(row, path)
      return num(typeof value === 'string' ? value.trim().replace(/%$/u, '') : value)
    }
    const left = percent(explicit ? mapping.remainingPercent : 'remainingPercent')
    const used = percent(explicit ? mapping.usedPercent : 'usedPercent')
    const remaining = num(field(row, explicit ? mapping.remaining : 'remaining'))
    const total = num(field(row, mapping.total ?? 'total'))
    const unit = str(field(row, mapping.unit ?? 'unit'))
    const reset = field(row, mapping.resetAt ?? 'resetAt')
    const resetAt = num(reset) ?? str(reset)
    const group = str(field(row, mapping.group ?? 'group')) ?? groupName
    const minutes = num(field(row, mapping.durationMinutes))
    const duration = minutes && minutes > 0
      ? (minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`) : undefined
    const label = str(field(row, mapping.label ?? 'label')) ?? (duration ? `${duration} limit` : key)
    const win: CliUsageWindow = { label, ...group ? { group } : {}, ...resetAt === undefined ? {} : { resetAt } }
    if (mapping.mode !== 'balance' && (left !== undefined || used !== undefined)) {
      const pct = left === undefined ? 100 - (used ?? 0) * scale : left * scale
      if (pct < 0 || pct > 100) return
      win.remainingPercent = Math.round(pct * 100) / 100
    } else if (mapping.mode !== 'ratio' && remaining !== undefined) {
      win.remaining = remaining
      if (total !== undefined) win.total = total
      if (unit) win.unit = unit
    } else return
    windows.push(win)
  }
  for (const [group, limits] of rows(field(data, mapping.groupsPath))) {
    for (const [key, item] of rows(limits)) append(item, key, group)
  }
  if (windows.length === 0) {
    const items = mapping.itemsPath ? field(data, mapping.itemsPath) : field(data, 'windows') ?? data
    if (mapping.mode === 'windows' || Array.isArray(items)) {
      for (const [key, item] of rows(items)) append(item, Array.isArray(items) ? `Window ${Number(key) + 1}` : key)
    } else append(items, 'Quota')
  }
  if (!windows.length) throw new Error('CLI usage mapping matched no valid quota windows')
  return windows
}

export function usagePreview(windows: readonly CliUsageWindow[]): string {
  return windows.map((w) => {
    const value = w.remainingPercent !== undefined ? `${w.remainingPercent}% remaining`
      : [w.remaining, w.total].filter(v => v !== undefined).join(' / ') + (w.unit ? ' ' + w.unit : '')
    const reset = typeof w.resetAt === 'number' && w.resetAt > 1e9
      ? new Date(w.resetAt > 1e12 ? w.resetAt : w.resetAt * 1000).toISOString() : w.resetAt
    return [w.group, w.label, value, reset].filter(v => v !== undefined).join('\t')
  }).join('\n')
}

/** Validate plain-text CLI usage output using the same quota signal rules as the sidebar normalizer. */
export function hasRecognizedCliQuotaText(raw: string): boolean {
  const lines = raw
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*fetching/iu.test(line) && !/^quota:?$/iu.test(line))
  for (const line of lines) {
    const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/u.exec(line)
    if (pctMatch?.[1] !== undefined && Number.isFinite(Number(pctMatch[1]))) return true
  }
  const moneyMatch = /([$¥€£])\s*(\d+(?:\.\d+)?)/u.exec(lines.join('\n'))
  return moneyMatch?.[2] !== undefined && Number.isFinite(Number(moneyMatch[2]))
}
