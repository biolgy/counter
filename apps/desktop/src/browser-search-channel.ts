/**
 * Main-process endpoint for Counter's native `web_search` provider over the
 * Desktop Host child-process IPC channel. Reuses Electron's built-in Chromium
 * inside a single lazily-created hidden `BrowserWindow` with its own persistent
 * session partition — zero external Chrome/Edge requirement, zero extra MCP
 * server, real browser cookies/UA/system proxy.
 */
import { BrowserWindow, session } from 'electron'
import { z } from 'zod'
import type { DesktopHostChannel, DesktopHostChild } from './host-process.ts'

export const BROWSER_SEARCH_MESSAGE = 'counter-browser-search' as const
const SEARCH_PARTITION = 'persist:counter-web-search'
const IDLE_CLOSE_MS = 120_000
const DEFAULT_SEARCH_TIMEOUT_MS = 20_000

const hostSearchRequestSchema = z.object({
  type: z.literal(BROWSER_SEARCH_MESSAGE),
  requestId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  query: z.string().min(1).max(1000),
  maxResults: z.number().int().min(1).max(20).optional(),
})

export interface DesktopBrowserSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
}

export interface DesktopBrowserSearchReply {
  readonly type: typeof BROWSER_SEARCH_MESSAGE
  readonly requestId: number
  readonly sources?: readonly DesktopBrowserSearchSource[]
  readonly truncated?: boolean
  readonly error?: string
}

interface RawExtractedResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

interface RawExtractionPayload {
  readonly items: readonly RawExtractedResult[]
  readonly bodyHead: string
}

const BING_EXTRACT_EXPRESSION = `(() => {
  const nodes = Array.from(document.querySelectorAll('li.b_algo'));
  const items = nodes.slice(0, 20).map((el) => {
    const link = el.querySelector('h2 a');
    const snippetEl = el.querySelector('.b_caption p, .b_algoSlug, p');
    return {
      title: (link?.textContent || '').replace(/\\s+/g, ' ').trim(),
      url: link?.href || '',
      snippet: (snippetEl?.textContent || '').replace(/\\s+/g, ' ').trim(),
    };
  }).filter((item) => item.url && item.title);
  return {
    items,
    bodyHead: (document.body?.innerText || '').slice(0, 400),
  };
})()`

function looksLikeBotChallenge(bodyHead: string): boolean {
  return /verify you are human|complete the following challenge|captcha|unusual traffic|are you a robot/iu.test(bodyHead)
}

/**
 * Unwrap Bing click-tracking URLs (`bing.com/ck/a?...&u=a1<base64url>`) into
 * clean destination HTTP(S) URLs.
 */
function normalizeSearchResultUrl(rawUrl: string): string | null {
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

export interface DesktopBrowserSearchController {
  readonly channel: DesktopHostChannel
  dispose(): void
}

/**
 * Create the Desktop Main browser-search IPC channel backed by a single lazy,
 * idle-reaped hidden Electron `BrowserWindow`.
 */
export function createDesktopBrowserSearchChannel(): DesktopBrowserSearchController {
  let searchWindow: BrowserWindow | null = null
  let sessionConfigured = false
  let idleTimer: NodeJS.Timeout | undefined
  let queue: Promise<void> = Promise.resolve()
  let disposed = false

  const closeWindow = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const win = searchWindow
    searchWindow = null
    if (win !== null && !win.isDestroyed()) {
      win.destroy()
    }
  }

  const scheduleIdleClose = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(closeWindow, IDLE_CLOSE_MS)
    idleTimer.unref()
  }

  const ensureWindow = (): BrowserWindow => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (searchWindow !== null && !searchWindow.isDestroyed()) {
      return searchWindow
    }
    if (!sessionConfigured) {
      const searchSession = session.fromPartition(SEARCH_PARTITION)
      searchSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
      searchSession.setPermissionCheckHandler(() => false)
      searchSession.setDevicePermissionHandler(() => false)
      searchSession.on('will-download', (event) => { event.preventDefault() })
      sessionConfigured = true
    }
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: {
        partition: SEARCH_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        plugins: false,
        devTools: false,
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    win.once('closed', () => {
      if (searchWindow === win) searchWindow = null
    })
    searchWindow = win
    return win
  }

  const runSearch = async (query: string, maxResults: number): Promise<{ sources: DesktopBrowserSearchSource[]; truncated: boolean }> => {
    if (disposed) throw new Error('Built-in browser search is shutting down')
    const win = ensureWindow()
    const targetUrl = `https://www.bing.com/search?q=${encodeURIComponent(query.trim())}`
    const deadline = Date.now() + DEFAULT_SEARCH_TIMEOUT_MS

    try {
      await Promise.race([
        win.loadURL(targetUrl),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => { reject(new Error('Built-in browser search timed out')) }, DEFAULT_SEARCH_TIMEOUT_MS)
          timer.unref()
        }),
      ])

      let lastError: string | undefined
      while (Date.now() < deadline && !win.isDestroyed() && !disposed) {
        const payload = await win.webContents.executeJavaScript(BING_EXTRACT_EXPRESSION, true) as RawExtractionPayload
        if (looksLikeBotChallenge(payload.bodyHead)) {
          lastError = 'Search engine requested human verification (CAPTCHA); not bypassing.'
          break
        }
        if (payload.items.length > 0) {
          const seen = new Set<string>()
          const sources: DesktopBrowserSearchSource[] = []
          for (const item of payload.items) {
            const normalized = normalizeSearchResultUrl(item.url)
            if (normalized === null || seen.has(normalized)) continue
            seen.add(normalized)
            sources.push({
              url: normalized,
              ...item.title === '' ? {} : { title: item.title },
              ...item.snippet === '' ? {} : { snippet: item.snippet },
            })
            if (sources.length >= maxResults) break
          }
          if (sources.length > 0) {
            return {
              sources,
              truncated: payload.items.length > sources.length,
            }
          }
        }
        await new Promise<void>(resolve => setTimeout(resolve, 250))
      }
      throw new Error(lastError ?? `Built-in browser search returned no results for query: ${query}`)
    } finally {
      scheduleIdleClose()
    }
  }

  const enqueueSearch = (query: string, maxResults: number): Promise<{ sources: DesktopBrowserSearchSource[]; truncated: boolean }> => {
    const task = queue.then(() => runSearch(query, maxResults), () => runSearch(query, maxResults))
    queue = task.then(() => undefined, () => undefined)
    return task
  }

  const channel: DesktopHostChannel = {
    attach(child: DesktopHostChild, host) {
      return (message) => {
        if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== BROWSER_SEARCH_MESSAGE) {
          return false
        }
        const parsed = hostSearchRequestSchema.safeParse(message)
        if (!parsed.success) {
          const rawId = (message as { requestId?: unknown }).requestId
          if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 1 && child.connected) {
            const reply: DesktopBrowserSearchReply = {
              type: BROWSER_SEARCH_MESSAGE,
              requestId: rawId,
              error: 'Invalid built-in browser search request',
            }
            child.send(reply)
          }
          return true
        }
        const { requestId, query, maxResults = 10 } = parsed.data
        void (async () => {
          let reply: DesktopBrowserSearchReply
          try {
            if (disposed || host.stopping()) {
              throw new Error('Built-in browser search is unavailable')
            }
            const result = await enqueueSearch(query, maxResults)
            reply = {
              type: BROWSER_SEARCH_MESSAGE,
              requestId,
              sources: result.sources,
              truncated: result.truncated,
            }
          } catch (error) {
            reply = {
              type: BROWSER_SEARCH_MESSAGE,
              requestId,
              error: error instanceof Error ? error.message : String(error),
            }
          }
          if (child.connected) {
            child.send(reply, (error) => { if (error !== null) host.fail(error) })
          }
        })()
        return true
      }
    },
  }

  return {
    channel,
    dispose() {
      disposed = true
      closeWindow()
    },
  }
}
