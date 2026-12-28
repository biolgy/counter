/** Native appearance and language for the Counter workspace. */
import { randomUUID } from 'node:crypto'

interface Preferences {
  readonly localePreference: string | null
  readonly themePreference: 'light' | 'dark' | 'system'
}

/** Appearance preferences read from the active private host. */
export interface DesktopPreferences {
  /** @returns Startup language and theme. */
  read(): Promise<Preferences>
  /** @returns Saved language for a reloaded renderer. */
  readLocalePreference(): Promise<string | null>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Connect the native HTTP client to the Desktop Host; every request sends `cookie` explicitly and uses no cookie jar.
 * @param hostUrl - URL of the running Desktop Host; only its origin is used.
 * @param cookie - Desktop-private authentication header for this owned Host.
 * @param send - HTTP client for Host requests.
 * @returns Authenticated reads of locale and theme settings.
 */
export function connectDesktopPreferences(
  hostUrl: string,
  cookie: string,
  send: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): DesktopPreferences {
  const origin = new URL(hostUrl).origin
  const readNamespaces = async (): Promise<unknown[]> => {
    const rpcId = randomUUID()
    const method = 'settings/describe'
    const response = await send(new URL(`/api/${method}`, origin).href, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: {} } }),
    })
    if (!response.ok) throw new Error('desktop preferences: Web request failed')
    const envelope: unknown = await response.json()
    if (!record(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
      || !record(envelope.result) || envelope.result.ok !== true) {
      throw new Error('desktop preferences: Web RPC failed')
    }
    const settings: unknown = envelope.result.value
    if (!record(settings) || !Array.isArray(settings.namespaces)) throw new Error('desktop preferences: missing settings namespaces')
    return settings.namespaces
  }
  const localePreference = (namespaces: unknown[]): string | null => {
    const locale: unknown = namespaces.find((item: unknown) => record(item) && item.ns === 'locale')
    if (!record(locale) || !record(locale.value)
      || (locale.value.preference !== undefined && typeof locale.value.preference !== 'string')) {
      throw new Error('desktop preferences: invalid locale preference')
    }
    return locale.value.preference ?? null
  }
  const themePreference = (namespaces: unknown[]): Preferences['themePreference'] => {
    const theme = namespaces.find(item => record(item) && item.ns === 'ui-theme')
    if (theme === undefined) return 'system'
    const preference = record(theme) && record(theme.value) ? theme.value.preference : undefined
    if (preference === 'light' || preference === 'dark' || preference === 'system') return preference
    console.warn('desktop appearance: invalid Host theme preference; using system appearance')
    return 'system'
  }
  return {
    async read() {
      const namespaces = await readNamespaces()
      return { localePreference: localePreference(namespaces), themePreference: themePreference(namespaces) }
    },
    async readLocalePreference() {
      return localePreference(await readNamespaces())
    },
  }
}
