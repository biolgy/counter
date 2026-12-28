/**
 * Native `ctx.web` {@link WebSearchProvider} backed by Counter Desktop's built-in
 * Electron Chromium browser via the Host↔Main IPC channel (`counter-browser-search`).
 *
 * Zero external Chrome/Edge dependency, zero extra MCP server, zero Settings UI,
 * and zero extra tool schemas.
 * @module @deepseek-ai/dsh-web-app/counter-browser-search
 */

import type { Context } from '@deepseek-ai/cordis'

/** Stable registry ID for Counter's built-in Desktop browser search provider. */
export const LOCAL_BROWSER_SEARCH_PROVIDER_ID = 'desktop-browser'

/** IPC message discriminator matching `apps/desktop/src/browser-search-channel.ts`. */
export const BROWSER_SEARCH_IPC_TYPE = 'counter-browser-search' as const

const DEFAULT_SEARCH_TIMEOUT_MS = 25_000

/** Structural slice of `WebSearchRequest` so `dsh-web-app` needs no hard dep on `dsh-web`. */
export interface BrowserWebSearchRequest {
  readonly query: string
  readonly maxResults?: number
  readonly llmProvider?: string
}

/** Structural slice of `WebSearchSource`. */
export interface BrowserWebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
}

/** Structural slice of `WebSearchResult`. */
export interface BrowserWebSearchResult {
  readonly content?: string
  readonly sources: readonly BrowserWebSearchSource[]
  readonly truncated: boolean
}

/** Structural slice of `WebSearchProvider`. */
export interface BrowserWebSearchProviderLike {
  readonly id: string
  readonly title?: string
  readonly description?: Readonly<Record<string, string>>
  available(): boolean
  search(request: BrowserWebSearchRequest, signal?: AbortSignal): Promise<BrowserWebSearchResult>
}

interface WebRegistryLike {
  registerSearchProvider(provider: BrowserWebSearchProviderLike): () => void
}

interface PendingSearch {
  readonly resolve: (value: BrowserWebSearchResult) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
  readonly cleanupAbort: () => void
}

export interface DesktopIpcTransport {
  readonly isConnected: () => boolean
  readonly send: (message: Record<string, unknown>, callback?: (error: Error | null) => void) => void
  readonly onMessage: (listener: (message: unknown) => void) => () => void
}

function defaultProcessTransport(): DesktopIpcTransport {
  return {
    isConnected: () => typeof process.send === 'function' && process.connected,
    send: (message, callback) => {
      if (typeof process.send !== 'function') {
        callback?.(new Error('Desktop IPC channel is unavailable'))
        return
      }
      if (callback === undefined) {
        process.send(message)
      } else {
        process.send(message, callback)
      }
    },
    onMessage: (listener) => {
      process.on('message', listener)
      return () => { process.off('message', listener) }
    },
  }
}

/**
 * Unwrap Bing click-tracking redirect URLs (`bing.com/ck/a?...&u=a1<base64url>`)
 * into clean destination HTTP(S) URLs when present.
 */
export function normalizeSearchResultUrl(rawUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname.endsWith('bing.com') && parsed.pathname === '/ck/a') {
    const encoded = parsed.searchParams.get('u')
    if (encoded !== null && encoded.startsWith('a1')) {
      try {
        const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8')
        const inner = new URL(decoded)
        if (inner.protocol === 'http:' || inner.protocol === 'https:') return inner.toString()
      } catch {
        // Keep original URL if decoding fails.
      }
    }
  }
  return parsed.toString()
}

/**
 * Native `WebSearchProvider` delegating `web_search` queries over IPC to
 * Counter Desktop's built-in Electron Chromium browser.
 */
export class DesktopBrowserWebSearchProvider implements BrowserWebSearchProviderLike {
  readonly id = LOCAL_BROWSER_SEARCH_PROVIDER_ID
  readonly title = 'Built-in Browser Search'
  readonly description = {
    en: 'Runs web_search natively via Counter Desktop’s built-in Chromium browser.',
    zh: '通过 Counter 桌面端内置 Chromium 浏览器原生执行 web_search。',
  }

  private readonly transport: DesktopIpcTransport
  private readonly timeoutMs: number
  private readonly pending = new Map<number, PendingSearch>()
  private readonly unsubscribe: () => void
  private nextId = 1
  private disposed = false

  constructor(options: { readonly transport?: DesktopIpcTransport; readonly timeoutMs?: number } = {}) {
    this.transport = options.transport ?? defaultProcessTransport()
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
    this.unsubscribe = this.transport.onMessage((message) => {
      this.handleMessage(message)
    })
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const rec = message as Record<string, unknown>
    if (rec['type'] !== BROWSER_SEARCH_IPC_TYPE) return
    const requestId = rec['requestId']
    if (typeof requestId !== 'number') return
    const entry = this.pending.get(requestId)
    if (entry === undefined) return
    this.pending.delete(requestId)
    clearTimeout(entry.timer)
    entry.cleanupAbort()

    if (typeof rec['error'] === 'string') {
      entry.reject(new Error(rec['error']))
      return
    }
    const rawSources = Array.isArray(rec['sources']) ? rec['sources'] : []
    const sources: BrowserWebSearchSource[] = []
    for (const item of rawSources) {
      if (typeof item !== 'object' || item === null) continue
      const s = item as Record<string, unknown>
      if (typeof s['url'] !== 'string') continue
      const normalized = normalizeSearchResultUrl(s['url'])
      if (normalized === null) continue
      sources.push({
        url: normalized,
        ...typeof s['title'] === 'string' && s['title'] !== '' ? { title: s['title'] } : {},
        ...typeof s['snippet'] === 'string' && s['snippet'] !== '' ? { snippet: s['snippet'] } : {},
      })
    }
    entry.resolve({
      sources,
      truncated: rec['truncated'] === true,
    })
  }

  available(): boolean {
    return !this.disposed && this.transport.isConnected()
  }

  search(request: BrowserWebSearchRequest, signal?: AbortSignal): Promise<BrowserWebSearchResult> {
    const query = request.query.trim()
    if (query === '') return Promise.resolve({ sources: [], truncated: false })
    if (this.disposed || !this.transport.isConnected()) {
      return Promise.reject(new Error('Counter Desktop built-in browser search is unavailable'))
    }
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Browser search aborted'))
    }

    const requestId = this.nextId++
    const maxResults = request.maxResults !== undefined && request.maxResults > 0
      ? Math.min(20, Math.floor(request.maxResults))
      : 10

    return new Promise<BrowserWebSearchResult>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(requestId)
        if (entry === undefined) return
        this.pending.delete(requestId)
        clearTimeout(entry.timer)
        entry.cleanupAbort()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Browser search aborted'))
      }
      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId)
        if (entry === undefined) return
        this.pending.delete(requestId)
        entry.cleanupAbort()
        reject(new Error(`Built-in browser search timed out after ${String(this.timeoutMs)}ms`))
      }, this.timeoutMs)
      timer.unref()

      this.pending.set(requestId, { resolve, reject, timer, cleanupAbort })
      signal?.addEventListener('abort', onAbort, { once: true })

      this.transport.send({
        type: BROWSER_SEARCH_IPC_TYPE,
        requestId,
        query,
        maxResults,
      }, (error) => {
        if (error !== null) {
          const entry = this.pending.get(requestId)
          if (entry === undefined) return
          this.pending.delete(requestId)
          clearTimeout(entry.timer)
          entry.cleanupAbort()
          reject(error)
        }
      })
    })
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.cleanupAbort()
      entry.reject(new Error('Built-in browser search provider disposed'))
    }
    this.pending.clear()
  }
}

/**
 * Register Counter's built-in Desktop browser search provider onto `ctx.web`.
 * @param ctx - Cordis host context.
 */
export function registerCounterBrowserWebSearchProvider(ctx: Context): void {
  const provider = new DesktopBrowserWebSearchProvider()
  ctx.inject(['web'], (webCtx) => {
    const web = (webCtx as unknown as { readonly web: WebRegistryLike }).web
    const unregister = web.registerSearchProvider(provider)
    webCtx.effect(() => () => {
      unregister()
      provider.dispose()
    }, 'counter: built-in desktop browser web search provider')
  })
}
