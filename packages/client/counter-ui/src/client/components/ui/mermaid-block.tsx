/** Lazy-loaded Mermaid diagram renderer synced with Counter's light/dark theme tokens. */
import { useEffect, useId, useState, type JSX } from 'react'
import { cn } from '../../lib/utils.ts'

interface MermaidApi {
  initialize(config: Record<string, unknown>): void
  render(id: string, definition: string): Promise<{ readonly svg: string }>
}

const MERMAID_RUNTIME_URL = '/api/counter/assets/mermaid.min.js'
let mermaidLoader: Promise<MermaidApi> | undefined

function loadMermaid(): Promise<MermaidApi> {
  const existing = (globalThis as { mermaid?: MermaidApi }).mermaid
  if (existing !== undefined && typeof existing.render === 'function') {
    return Promise.resolve(existing)
  }
  if (mermaidLoader !== undefined) return mermaidLoader
  mermaidLoader = new Promise<MermaidApi>((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Mermaid requires a browser environment'))
      return
    }
    const script = document.createElement('script')
    script.src = MERMAID_RUNTIME_URL
    script.async = true
    script.addEventListener('load', () => {
      const api = (globalThis as { mermaid?: MermaidApi }).mermaid
      if (api !== undefined && typeof api.render === 'function') resolve(api)
      else reject(new Error('Mermaid runtime did not register'))
    }, { once: true })
    script.addEventListener('error', () => {
      mermaidLoader = undefined
      reject(new Error('Failed to load Mermaid runtime'))
    }, { once: true })
    document.head.append(script)
  })
  return mermaidLoader
}

export interface MermaidBlockProps {
  /** Raw Mermaid diagram source code. */
  readonly chart: string
  /** Localized fallback message shown if syntax or loading fails. */
  readonly errorLabel?: string
  /** Optional class override on the outer container. */
  readonly className?: string
}

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return false
  return (
    document.body.hasAttribute('data-ds-dark-theme')
    || document.documentElement.classList.contains('dark')
    || document.documentElement.dataset.counterTheme === 'dark'
  )
}

/**
 * Render a Mermaid diagram asynchronously with strict security and theme sync.
 * Falls back cleanly to the raw source code if rendering fails.
 * @param props - Mermaid chart source and optional labels.
 * @returns The rendered SVG diagram or source fallback.
 */
export function MermaidBlock({
  chart,
  errorLabel = 'Diagram preview unavailable',
  className,
}: MermaidBlockProps): JSX.Element {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/gu, '')
  const [svg, setSvg] = useState<string>()
  const [error, setError] = useState<string>()
  const [dark, setDark] = useState<boolean>(isDarkTheme)

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const sync = (): void => { setDark(isDarkTheme()) }
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-counter-theme'] })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => { observer.disconnect() }
  }, [])

  useEffect(() => {
    let active = true
    setError(undefined)
    void loadMermaid().then(async (mermaid) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'neutral',
        fontFamily: 'var(--counter-font)',
      })
      const renderId = `counter-mmd-${reactId}-${dark ? 'd' : 'l'}`
      const result = await mermaid.render(renderId, chart)
      if (!active) return
      setSvg(result.svg)
      setError(undefined)
    }).catch((err: unknown) => {
      if (!active) return
      setSvg(undefined)
      setError(err instanceof Error ? err.message : String(err))
    })
    return () => { active = false }
  }, [chart, dark, reactId])

  if (error !== undefined) {
    return (
      <div className={cn('space-y-1.5 rounded-lg border border-border bg-muted/40 p-3', className)}>
        <p className="text-[11px] font-medium text-signal">{errorLabel}</p>
        <pre className="overflow-x-auto font-mono text-xs leading-5 text-muted-foreground"><code>{chart}</code></pre>
      </div>
    )
  }

  if (svg === undefined) {
    return (
      <pre className={cn('overflow-x-auto rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs leading-5 text-muted-foreground', className)}>
        <code>{chart}</code>
      </pre>
    )
  }

  return (
    <div
      data-slot="mermaid-block"
      className={cn('overflow-x-auto rounded-lg border border-border bg-background p-3 [&_svg]:mx-auto [&_svg]:max-w-full', className)}
      // Rendered with Mermaid `securityLevel: 'strict'`.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
