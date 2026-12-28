/**
 * Host-side API model discovery route (`POST /api/counter/api-models-discover`) that preserves
 * exact per-model reasoning effort metadata disclosed by `/models` endpoints (e.g. OpenCode
 * `capabilities.reasoning` and OpenRouter `supported_parameters`) without guessing fake levels.
 * @module @deepseek-ai/dsh-web-app/counter-api-model-discover
 */

import type { Context } from '@deepseek-ai/cordis'
import { deriveHostKeyRef, readJsonBody } from './counter-cli-detect.ts'

/** Canonical pi-ai thinking levels supported by `dsh-llm-pi-ai`'s `reasoningEfforts` schema. */
export type CounterThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Per-model reasoning wire mapping compatible with `llm-pi-ai` (`false` = explicitly non-reasoning). */
export type DiscoveredReasoningEfforts = false | Readonly<Partial<Record<CounterThinkingLevel, string | null>>>

/** Enriched API model metadata returned by `POST /api/counter/api-models-discover`. */
export interface CounterDiscoveredApiModel {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly reasoningEfforts?: DiscoveredReasoningEfforts
}

interface HostCredentialsLike {
  resolve(ref: string): Promise<{ readonly value: string } | undefined>
}

interface DiscoverRequestBody {
  readonly provider?: string
  readonly api?: string
  readonly baseURL?: string
  readonly apiKey?: string
  readonly apiKeyEnv?: string
}

const CANONICAL_EFFORTS = new Set<string>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function positiveInt(...candidates: readonly unknown[]): number | undefined {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val
  }
  return undefined
}

function nonEmptyString(...candidates: readonly unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

/**
 * Extract exact per-model reasoning effort mappings from a raw `/models` entry.
 * Returns `false` when the endpoint explicitly marks reasoning unsupported,
 * a non-empty `llm-pi-ai` effort map when disclosed, or `undefined` when unknown.
 * @param raw - Single model object from a `/models` JSON listing.
 * @returns Normalized reasoning efforts, `false`, or `undefined`.
 */
export function extractDiscoveredReasoningEfforts(raw: Record<string, unknown>): DiscoveredReasoningEfforts | undefined {
  const capabilities = typeof raw['capabilities'] === 'object' && raw['capabilities'] !== null && !Array.isArray(raw['capabilities'])
    ? raw['capabilities'] as Record<string, unknown>
    : undefined

  const reasoningBlock = capabilities?.['reasoning'] ?? raw['reasoning']
  if (reasoningBlock === false) return false

  if (typeof reasoningBlock === 'object' && reasoningBlock !== null && !Array.isArray(reasoningBlock)) {
    const rec = reasoningBlock as Record<string, unknown>
    if (rec['supported'] === false) return false
    if (rec['supported'] === true || Array.isArray(rec['effort']) || Array.isArray(rec['efforts'])) {
      const map: Partial<Record<CounterThinkingLevel, string | null>> = {}
      let rawEfforts: unknown[] = []
      if (Array.isArray(rec['effort'])) rawEfforts = rec['effort']
      else if (Array.isArray(rec['efforts'])) rawEfforts = rec['efforts']

      for (const item of rawEfforts) {
        if (typeof item !== 'string') continue
        const lower = item.trim().toLowerCase()
        if (lower === 'none' || lower === 'off') {
          map.off = item.trim()
        } else if (CANONICAL_EFFORTS.has(lower)) {
          map[lower as CounterThinkingLevel] = item.trim()
        }
      }

      if (rec['toggle'] === true && map.off === undefined) {
        map.off = null
      }

      if (Object.keys(map).length > 0) return map
      if (rec['toggle'] === true) return { off: null, high: 'high' }
      // `supported: true` without explicit effort list: allow standard levels plus off.
      return { off: null, low: 'low', medium: 'medium', high: 'high' }
    }
  }

  // OpenRouter-style `supported_parameters: ["reasoning", "include_reasoning", ...]`
  const supportedParams = raw['supported_parameters']
  if (Array.isArray(supportedParams)) {
    const names = supportedParams.filter((v): v is string => typeof v === 'string').map(s => s.toLowerCase())
    if (names.includes('reasoning') || names.includes('reasoning_effort')) {
      return { off: null, low: 'low', medium: 'medium', high: 'high' }
    }
  }

  return undefined
}

/**
 * Parse a standard OpenAI, Anthropic, or Gemini `/models` JSON payload into enriched models.
 * @param body - Decoded JSON body returned by the provider's model listing endpoint.
 * @param api - Configured wire protocol (`openai-completions`, `anthropic-messages`, `google-generative-ai`, etc.).
 * @returns Parsed model list preserving disclosed capacities and reasoning efforts.
 */
export function parseDiscoveredApiModels(body: unknown, api: string): CounterDiscoveredApiModel[] {
  if (typeof body !== 'object' || body === null) return []
  const rec = body as Record<string, unknown>

  if (api === 'google-generative-ai' && Array.isArray(rec['models'])) {
    const out: CounterDiscoveredApiModel[] = []
    for (const item of rec['models']) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const methods = entry['supportedGenerationMethods']
      if (Array.isArray(methods) && !methods.includes('generateContent')) continue
      const rawName = nonEmptyString(entry['name'])
      const id = rawName?.replace(/^models\//u, '')
      if (id === undefined || id === '') continue
      const contextWindow = positiveInt(entry['inputTokenLimit'])
      const maxTokens = positiveInt(entry['outputTokenLimit'])
      const thinking = entry['thinking'] === true ? { off: null, low: 'low', medium: 'medium', high: 'high' } : undefined
      out.push({
        id,
        name: nonEmptyString(entry['displayName']) ?? id,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...maxTokens === undefined ? {} : { maxTokens },
        ...thinking === undefined ? {} : { reasoningEfforts: thinking },
      })
    }
    return out
  }

  let rows: Array<{ readonly key?: string; readonly entry: Record<string, unknown> }> = []
  if (Array.isArray(rec['data'])) {
    rows = rec['data']
      .filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v))
      .map(entry => ({ entry }))
  } else if (typeof rec['models'] === 'object' && rec['models'] !== null && !Array.isArray(rec['models'])) {
    rows = Object.entries(rec['models'] as Record<string, unknown>)
      .filter((entry): entry is [string, Record<string, unknown>] => (
        typeof entry[1] === 'object' && entry[1] !== null && !Array.isArray(entry[1])
      ))
      .map(([key, entry]) => ({ key, entry }))
  }

  const models: CounterDiscoveredApiModel[] = []
  for (const { key, entry } of rows) {
    const id = nonEmptyString(key, entry['id'])
    if (id === undefined) continue
    const name = nonEmptyString(entry['name'], entry['display_name'], entry['displayName']) ?? id
    const limit = typeof entry['limit'] === 'object' && entry['limit'] !== null
      ? entry['limit'] as Record<string, unknown>
      : undefined
    const topProvider = typeof entry['top_provider'] === 'object' && entry['top_provider'] !== null
      ? entry['top_provider'] as Record<string, unknown>
      : undefined
    const contextWindow = positiveInt(
      entry['contextWindow'],
      entry['context_window'],
      entry['context_length'],
      entry['max_input_tokens'],
      limit?.['context'],
    )
    const maxTokens = positiveInt(
      entry['maxOutputTokens'],
      entry['max_output_tokens'],
      entry['maxTokens'],
      entry['max_tokens'],
      limit?.['output'],
      topProvider?.['max_completion_tokens'],
    )
    const reasoningEfforts = extractDiscoveredReasoningEfforts(entry)
    models.push({
      id,
      name,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
    })
  }
  return models
}

function buildListingUrl(baseURL: string, api: string): string {
  const base = baseURL.trim().replace(/\/+$/u, '')
  if (api === 'google-generative-ai') return `${base}/models?pageSize=1000`
  if (api === 'anthropic-messages') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base
    return `${root}/v1/models?limit=1000`
  }
  return `${base}/models`
}

function buildListingHeaders(api: string, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (apiKey === '') return headers
  if (api === 'anthropic-messages') {
    headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (api === 'google-generative-ai') {
    headers['x-goog-api-key'] = apiKey
  } else {
    headers['authorization'] = `Bearer ${apiKey}`
  }
  return headers
}

/**
 * Mount `POST /api/counter/api-models-discover` on `ctx.webServer`.
 * @param ctx - Cordis context providing `webServer` (and optionally `credentials`).
 */
export function registerCounterApiModelDiscoverRoute(ctx: Context): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/api-models-discover',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as DiscoverRequestBody | null
        const baseURL = body?.baseURL?.trim() ?? ''
        const api = body?.api?.trim() || 'openai-completions'
        if (!/^https?:\/\//u.test(baseURL)) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Valid HTTP(S) Base URL is required' }))
          return
        }

        let apiKey = body?.apiKey?.trim() ?? ''
        if (apiKey === '') {
          const creds = (ctx as { get(name: string): unknown }).get('credentials') as HostCredentialsLike | undefined
          const ref = body?.apiKeyEnv?.trim() || (body?.provider ? deriveHostKeyRef(body.provider) : '')
          if (creds !== undefined && ref !== '') {
            const resolved = await creds.resolve(ref).catch(() => undefined)
            if (resolved?.value !== undefined) apiKey = resolved.value.trim()
          }
        }

        const url = buildListingUrl(baseURL, api)
        const res = await fetch(url, {
          method: 'GET',
          headers: buildListingHeaders(api, apiKey),
          signal: AbortSignal.timeout(12_000),
        })
        const text = await res.text()
        if (!res.ok) {
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, error: `HTTP ${String(res.status)}: ${text.slice(0, 200)}` }))
          return
        }
        const parsed: unknown = JSON.parse(text)
        const models = parseDiscoveredApiModels(parsed, api)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, models }))
      } catch (error) {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: api-models-discover route')
}
