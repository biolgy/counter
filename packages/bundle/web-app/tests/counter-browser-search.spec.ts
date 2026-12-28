/**
 * Tests for Counter's native `ctx.web` built-in Desktop browser search provider
 * (`DesktopBrowserWebSearchProvider` over the Host↔Main IPC channel).
 */

import { describe, expect, it } from 'vitest'
import {
  BROWSER_SEARCH_IPC_TYPE,
  LOCAL_BROWSER_SEARCH_PROVIDER_ID,
  DesktopBrowserWebSearchProvider,
  normalizeSearchResultUrl,
  registerCounterBrowserWebSearchProvider,
  type BrowserWebSearchProviderLike,
  type DesktopIpcTransport,
} from '../src/counter-browser-search.ts'

function createMockTransport(connected = true) {
  const listeners = new Set<(message: unknown) => void>()
  const sent: Array<Record<string, unknown>> = []
  const transport: DesktopIpcTransport = {
    isConnected: () => connected,
    send: (message, callback) => {
      sent.push(message)
      callback?.(null)
    },
    onMessage: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const emit = (message: unknown): void => {
    for (const listener of listeners) listener(message)
  }
  return { transport, sent, emit }
}

describe('DesktopBrowserWebSearchProvider (built-in Electron Chromium IPC)', () => {
  it('unwraps Bing click-tracking redirects and rejects unsafe URL schemes', () => {
    expect(normalizeSearchResultUrl('https://www.typescriptlang.org/')).toBe('https://www.typescriptlang.org/')
    expect(normalizeSearchResultUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeSearchResultUrl('invalid')).toBeNull()

    const dest = 'https://arxiv.org/abs/2501.12948'
    const encoded = `a1${Buffer.from(dest, 'utf8').toString('base64url')}`
    expect(normalizeSearchResultUrl(`https://www.bing.com/ck/a?!&&p=x&u=${encoded}&ntb=1`)).toBe(dest)
  })

  it('correlates IPC search requests/replies, normalizes URLs, and handles abort & error', async () => {
    const mock = createMockTransport(true)
    const provider = new DesktopBrowserWebSearchProvider({ transport: mock.transport, timeoutMs: 2_000 })
    try {
      expect(provider.id).toBe(LOCAL_BROWSER_SEARCH_PROVIDER_ID)
      expect(provider.available()).toBe(true)

      const pending = provider.search({ query: 'DeepSeek R1', maxResults: 3 })
      expect(mock.sent).toHaveLength(1)
      const reqId = mock.sent[0]?.['requestId']
      expect(mock.sent[0]?.['type']).toBe(BROWSER_SEARCH_IPC_TYPE)
      expect(mock.sent[0]?.['query']).toBe('DeepSeek R1')
      expect(mock.sent[0]?.['maxResults']).toBe(3)

      const encoded = `a1${Buffer.from('https://www.deepseek.com/news/deepseek-r1/', 'utf8').toString('base64url')}`
      mock.emit({
        type: BROWSER_SEARCH_IPC_TYPE,
        requestId: reqId,
        sources: [
          { title: 'DeepSeek-R1 Release', url: `https://www.bing.com/ck/a?u=${encoded}`, snippet: 'Open-source reasoning model.' },
          { title: 'Bad Scheme', url: 'javascript:void(0)', snippet: 'ignored' },
        ],
        truncated: true,
      })
      const result = await pending
      expect(result.truncated).toBe(true)
      expect(result.sources).toEqual([
        {
          title: 'DeepSeek-R1 Release',
          url: 'https://www.deepseek.com/news/deepseek-r1/',
          snippet: 'Open-source reasoning model.',
        },
      ])

      // Error forwarding
      const failing = provider.search({ query: 'captcha' })
      mock.emit({
        type: BROWSER_SEARCH_IPC_TYPE,
        requestId: mock.sent[1]?.['requestId'],
        error: 'Search engine requested human verification (CAPTCHA); not bypassing.',
      })
      await expect(failing).rejects.toThrow(/CAPTCHA/)

      // AbortSignal cancellation
      const ac = new AbortController()
      const cancelled = provider.search({ query: 'abort me' }, ac.signal)
      ac.abort(new Error('cancelled-by-test'))
      await expect(cancelled).rejects.toThrow('cancelled-by-test')
    } finally {
      provider.dispose()
    }
  })

  it('reports unavailable when not running inside Desktop Electron IPC', () => {
    const mock = createMockTransport(false)
    const provider = new DesktopBrowserWebSearchProvider({ transport: mock.transport })
    expect(provider.available()).toBe(false)
    provider.dispose()
  })

  it('registers desktop-browser directly onto ctx.web and disposes cleanly', () => {
    let registered: BrowserWebSearchProviderLike | undefined
    let unregistered = false
    let cleanup: (() => void) | undefined
    const fakeCtx = {
      inject: (deps: string[], fn: (subCtx: unknown) => void) => {
        if (!deps.includes('web')) return
        fn({
          web: {
            registerSearchProvider: (provider: BrowserWebSearchProviderLike) => {
              registered = provider
              return () => { unregistered = true }
            },
          },
          effect: (factory: () => () => void) => {
            cleanup = factory()
          },
        })
      },
    }
    registerCounterBrowserWebSearchProvider(fakeCtx as never)
    expect(registered?.id).toBe(LOCAL_BROWSER_SEARCH_PROVIDER_ID)
    cleanup?.()
    expect(unregistered).toBe(true)
  })
})
