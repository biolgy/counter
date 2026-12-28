/**
 * Client-side bridge for Host-persisted Counter Model Hub extras (`cliSources`, `apiQuotaByProvider`)
 * and Host-owned normalized quota snapshots (`/api/counter/quotas`).
 * Legacy browser data is imported only by an explicit user action.
 * @module @deepseek-ai/dsh-client-ui-settings-models/counter-model-hub-storage
 */

/** Declarative HTTP request spec for visual quota queries (no script required). */
export interface QuotaRequestSpec {
  readonly url: string
  readonly method: 'GET' | 'POST'
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string
}

/** Declarative JSON path mapping from HTTP response to normalized quota display. */
export interface QuotaFieldMapping {
  readonly mode: 'windows' | 'balance' | 'ratio'
  readonly itemsPath?: string
  readonly label?: string
  readonly remainingPercent?: string
  readonly usedPercent?: string
  readonly remaining?: string
  readonly total?: string
  readonly unit?: string
  readonly resetAt?: string
  readonly planName?: string
}

/** One user-added balance display item with free-text templates and numeric formulas. */
export interface QuotaBalanceItem {
  readonly id: string
  readonly kind: 'balance'
  readonly label: string
  readonly remaining: string
  readonly total?: string
  readonly unit?: string
  readonly resetAt?: string
}

/** One user-added ratio/percentage display item with free-text templates and numeric formulas. */
export interface QuotaRatioItem {
  readonly id: string
  readonly kind: 'ratio'
  readonly label: string
  readonly remainingPercent: string
  readonly usedPercent?: string
  readonly resetAt?: string
}

/** Discriminated union of user-added quota display items. */
export type QuotaMappingItem = QuotaBalanceItem | QuotaRatioItem

/** Declarative quota query configuration combining request script text and dynamic items. */
export interface QuotaDeclarativeConfig {
  readonly requestText?: string
  readonly request: QuotaRequestSpec
  readonly mapping?: QuotaFieldMapping
  readonly items?: readonly QuotaMappingItem[]
}

/** Default request-only template (no extractor or return required). */
export const DEFAULT_QUOTA_REQUEST_TEXT = `{
  url: "{{baseUrl}}/usage",
  method: "GET",
  headers: {
    "Authorization": "Bearer {{apiKey}}"
  }
}`

/** Declarative or legacy `{ request, extractor }` quota-query configuration attached to an API source. */
export interface QuotaQueryConfig {
  readonly enabled: boolean
  readonly script: string
  readonly accessToken: string
  readonly userId: string
  readonly autoIntervalMin: number
  readonly declarative?: QuotaDeclarativeConfig
  readonly displayName?: string
  readonly baseUrl?: string
  readonly apiKeyEnv?: string
}

/** Structured `fork` capability configuration for local CLI sources. */
export interface CliForkSpec {
  readonly mode: 'acp-native' | 'cli-flag' | 'rpc-method' | 'transcript-replay'
  readonly rpcMethod?: string
  readonly argsTemplate?: readonly string[]
}

/** Structured `compact` capability configuration for local CLI sources. */
export interface CliCompactSpec {
  readonly mode: 'rpc-method' | 'slash-command' | 'prompt-handoff'
  readonly rpcMethod?: string
  readonly command?: string
}

/** One user-configured local CLI model source (builtin whitelist or AI-bridged custom CLI). */
export interface CliModelSourceConfig {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly executablePath: string
  readonly version: string | null
  readonly modelQuery: string
  readonly usageQuery: string
  readonly models: readonly string[]
  readonly origin?: 'builtin' | 'custom'
  readonly driver?: 'acp-http-mcp' | 'claude-agent-sdk' | 'codex-app-server' | 'custom'
  readonly transport?: string
  readonly notes?: string
  readonly forkSpec?: CliForkSpec
  readonly compactSpec?: CliCompactSpec
}

/** Persisted Model Hub extras state. */
export interface ModelHubExtrasState {
  readonly cliSources: readonly CliModelSourceConfig[]
  readonly apiQuotaByProvider: Readonly<Record<string, QuotaQueryConfig>>
}

/** One normalized quota window returned by the Host Quota Service. */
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

/** Normalized quota snapshot for one API or CLI source returned by `GET /api/counter/quotas`. */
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

/** Generic starter script demonstrating `{ request, extractor }` without vendor lock-in. */
export const DEFAULT_QUOTA_SCRIPT = `{
  request: {
    url: "{{baseUrl}}/usage",
    method: "GET",
    headers: {
      "Authorization": "Bearer {{apiKey}}"
    }
  },
  extractor: function (res) {
    // Return { remaining, total, unit } or { remaining, unit } or { windows: [{ label, remainingPercent }] }
    return {
      remaining: Number(res.remaining ?? res.balance ?? 0),
      total: res.total !== undefined ? Number(res.total) : undefined,
      unit: res.unit || "USD"
    };
  }
}`

/**
 * Build the initial quota request template with `{{apiKey}}` substitution.
 * @returns A new editable quota configuration for the model hub.
 */
export function defaultQuotaDeclarative(): QuotaDeclarativeConfig {
  return {
    requestText: DEFAULT_QUOTA_REQUEST_TEXT,
    request: {
      url: '{{baseUrl}}/usage',
      method: 'GET',
      headers: {
        Authorization: 'Bearer {{apiKey}}',
      },
    },
    items: [],
  }
}

/**
 * Start with quota queries disabled.
 * @returns A new configuration containing the starter script and declarative request defaults.
 */
export function defaultQuotaConfig(): QuotaQueryConfig {
  return {
    enabled: false,
    script: DEFAULT_QUOTA_SCRIPT,
    accessToken: '',
    userId: '',
    autoIntervalMin: 5,
    declarative: defaultQuotaDeclarative(),
  }
}

const LEGACY_STORAGE_KEY = 'counter.model-hub.extras.v3'

const EMPTY_STATE: ModelHubExtrasState = {
  cliSources: [],
  apiQuotaByProvider: {},
}

/** Event name dispatched whenever Counter Model Hub extras change. */
export const MODEL_HUB_UPDATED_EVENT = 'counter:model-hub-updated'

/** Event name dispatched to open Settings directly to a named section (e.g. `'models'`). */
export const OPEN_SETTINGS_EVENT = 'counter:open-settings'

/**
 * Open Counter's Settings modal directly on the Model Hub (`models`) section.
 */
export function openModelsSettings(): void {
  globalThis.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { sectionId: 'models' } }))
}

function normalizeClientExtras(parsed: Partial<ModelHubExtrasState> | null | undefined): ModelHubExtrasState {
  if (parsed === null || parsed === undefined || typeof parsed !== 'object') return EMPTY_STATE
  const cliSources = Array.isArray(parsed.cliSources)
    ? parsed.cliSources.filter((item: Partial<CliModelSourceConfig> | null): item is CliModelSourceConfig => (
      typeof item === 'object' && item !== null
      && typeof item.id === 'string'
      && typeof item.name === 'string'
      && typeof item.command === 'string'
      && Array.isArray(item.models)
    ))
    : []
  const apiQuotaByProvider = parsed.apiQuotaByProvider && typeof parsed.apiQuotaByProvider === 'object'
    ? parsed.apiQuotaByProvider
    : {}
  return { cliSources, apiQuotaByProvider }
}

/**
 * Read synchronous cached Model Hub extras (legacy fallback before async Host hydration completes).
 * @returns Cached extras state.
 */
export function loadModelHubExtras(): ModelHubExtrasState {
  try {
    const raw = globalThis.localStorage.getItem(LEGACY_STORAGE_KEY)
    if (raw === null || raw === '') return EMPTY_STATE
    return normalizeClientExtras(JSON.parse(raw) as Partial<ModelHubExtrasState>)
  } catch {
    return EMPTY_STATE
  }
}

/** Check if an existing browser configuration can be imported into an empty host.
 * @param state - Host snapshot or browser cache.
 * @returns Whether the snapshot contains CLI or quota settings.
 */
export function hasAnyExtras(state: ModelHubExtrasState): boolean {
  return state.cliSources.length > 0 || Object.keys(state.apiQuotaByProvider).length > 0
}

/** Read host settings without uploading cached commands.
 * @returns Host snapshot, or undefined if a reliable snapshot is unavailable.
 */
export async function fetchModelHubExtrasFromHost(): Promise<ModelHubExtrasState | undefined> {
  return requestExtras({ method: 'GET' })
}

async function requestExtras(init: RequestInit): Promise<ModelHubExtrasState | undefined> {
  try {
    const response = await fetch('/api/counter/model-hub/extras', { credentials: 'same-origin', ...init })
    if (!response.ok) return undefined
    const data = await response.json() as Partial<ModelHubExtrasState> | null
    if (!Array.isArray(data?.cliSources) || !data.apiQuotaByProvider || typeof data.apiQuotaByProvider !== 'object'
      || Array.isArray(data.apiQuotaByProvider)) return undefined
    return normalizeClientExtras(data)
  } catch {
    // Network and decoding failures both leave the host state unconfirmed.
    return undefined
  }
}

/**
 * Publish the confirmed host snapshot to quota listeners.
 * @param state - Next CLI and API quota configuration.
 * @returns The host's normalized snapshot or undefined on an unconfirmed write.
 */
export async function persistModelHubExtrasToHost(state: ModelHubExtrasState): Promise<ModelHubExtrasState | undefined> {
  const saved = await requestExtras({
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(state),
  })
  if (saved) globalThis.dispatchEvent(new CustomEvent(MODEL_HUB_UPDATED_EVENT))
  return saved
}

/**
 * Fetch normalized quota snapshots from the Host Quota Service (`GET /api/counter/quotas`).
 * @returns Array of normalized quota snapshots, or undefined on transport failure.
 */
export async function fetchQuotaSnapshots(): Promise<readonly QuotaSnapshot[] | undefined> {
  try {
    const response = await fetch('/api/counter/quotas', {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (!response.ok) return undefined
    const payload = (await response.json()) as { snapshots?: readonly QuotaSnapshot[] }
    return Array.isArray(payload.snapshots) ? payload.snapshots : undefined
  } catch {
    return undefined
  }
}

/**
 * Request an immediate Host refresh of one quota source or all configured sources.
 * @param sourceId - Optional specific source ID (`api:<provider>` or `cli:<id>`).
 * @returns Fresh normalized quota snapshots, or undefined on transport failure.
 */
export async function refreshQuotaSnapshots(sourceId?: string): Promise<readonly QuotaSnapshot[] | undefined> {
  try {
    const response = await fetch('/api/counter/quotas/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sourceId === undefined ? {} : { sourceId }),
    })
    if (!response.ok) return undefined
    const payload = (await response.json()) as { snapshots?: readonly QuotaSnapshot[] }
    return Array.isArray(payload.snapshots) ? payload.snapshots : undefined
  } catch {
    return undefined
  }
}
