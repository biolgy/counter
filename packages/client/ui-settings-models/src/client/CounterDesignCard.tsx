/**
 * Pure `@counter/ui` (`shadcn/ui`) chat card for Counter `design_publish` tool calls.
 * Registered into `tool.call.toolview` (`key: 'design_publish'`).
 * Displays design title, mode badge, version, status, scaled read-only live sandbox preview,
 * and opens the full interactive project Design panel on click.
 * @module @deepseek-ai/dsh-client-ui-settings-models/CounterDesignCard
 */

import { bindDesignPreviewTheme } from './design-preview-theme.ts'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Badge,
  Button,
  Card,
  Check,
  cn,
  ExternalLink,
  Layers,
  Play,
  Separator,
  SlidersHorizontal,
} from '@counter/ui/client'
import { en } from './locales.ts'

/** Wire tool name owned by this keyed `tool.call.toolview` card. */
export const COUNTER_DESIGN_PUBLISH_TOOL_NAME = 'design_publish'

/** Custom browser event emitted to focus a specific designId/version in the project Design tab. */
export const COUNTER_OPEN_DESIGN_EVENT = 'counter:open-design'

/** Custom browser event emitted to confirm a specific design version directly from the chat card. */
export const COUNTER_CONFIRM_DESIGN_EVENT = 'counter:confirm-design'

let pendingDesign: { designId: string; version: number | undefined; projectRoot: string | undefined } | undefined

/** Consume a card or Timeline selection once, including when the tab mounts after dispatch. */
export function takePendingDesign(): typeof pendingDesign {
  const request = pendingDesign
  pendingDesign = undefined
  return request
}

/** Open a version in place without unmounting the originating chat or Timeline. */
export function openCounterDesignDetail(designId: string, version?: number, projectRoot?: string): void {
  if (typeof window !== 'undefined') {
    pendingDesign = { designId, version, projectRoot }
    window.dispatchEvent(new CustomEvent(COUNTER_OPEN_DESIGN_EVENT, { detail: pendingDesign }))
  }
}

interface DesignPublishArgs {
  readonly designId?: string
  readonly title?: string
  readonly mode?: 'style' | 'page' | 'motion'
  readonly summary?: string
  readonly states?: readonly string[]
  readonly constraints?: readonly string[]
}

interface DesignPublishMeta {
  readonly kind?: string
  readonly designId?: string
  readonly title?: string
  readonly mode?: 'style' | 'page' | 'motion'
  readonly version?: number
  readonly summary?: string
  readonly states?: readonly string[]
  readonly constraints?: readonly string[]
  readonly hash?: string
  readonly buildStatus?: 'ready' | 'error'
  readonly buildError?: string
  readonly fallbackReadyVersion?: number
  readonly confirmed?: boolean
  readonly projectRoot?: string
}

/** Minimal slice of `ToolCallViewProps` consumed by {@link CounterDesignCard}. */
export interface CounterDesignCardProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly callId: string
  readonly block: {
    readonly argsRaw?: string
    readonly result?: {
      readonly ok: boolean
      readonly content?: string
    }
    readonly meta?: Record<string, unknown>
  }
  readonly t?: (key: keyof typeof en) => string
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function parseArgs(raw: string | undefined): DesignPublishArgs {
  if (raw === undefined || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

function readMeta(raw: Record<string, unknown> | undefined): DesignPublishMeta | undefined {
  if (raw === undefined || raw['kind'] !== 'counter-design') return undefined
  return raw
}

function modeLabel(mode: 'style' | 'page' | 'motion' | undefined, t: (key: keyof typeof en) => string): string {
  if (mode === 'style') return t('designModeStyle')
  if (mode === 'motion') return t('designModeMotion')
  return t('designModePage')
}

/** Restrained `shadcn/ui` card rendering a live sandboxed UI Design prototype inside chat. */
export function CounterDesignCard({
  phase,
  block,
  t = defaultTranslate,
}: CounterDesignCardProps): ReactNode {
  const args = useMemo(() => parseArgs(block.argsRaw), [block.argsRaw])
  const meta = useMemo(() => readMeta(block.meta), [block.meta])

  const designId = meta?.designId ?? args.designId ?? ''
  const title = meta?.title ?? args.title ?? t('designTabTitle')
  const mode = meta?.mode ?? args.mode ?? 'page'
  const version = meta?.version
  const summary = meta?.summary ?? args.summary ?? ''
  const states = meta?.states ?? args.states ?? []
  const constraints = meta?.constraints ?? args.constraints ?? []
  const hash = meta?.hash
  const buildStatus = meta?.buildStatus ?? (phase === 'result' && block.result?.ok === false ? 'error' : 'ready')
  const buildError = meta?.buildError
  const confirmed = meta?.confirmed === true
  const projectRoot = meta?.projectRoot
  const isStyle = mode === 'style'
  const ModeIcon = isStyle ? SlidersHorizontal : mode === 'motion' ? Play : Layers

  const [previewHtml, setPreviewHtml] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)

  useEffect(() => {
    setPreviewHtml(null)
    setPreviewError(null)
    if (phase !== 'result' || designId === '' || buildStatus !== 'ready') return
    let cancelled = false
    const params = new URLSearchParams({ designId })
    if (version !== undefined) params.set('version', String(version))
    if (projectRoot !== undefined && projectRoot !== '') params.set('root', projectRoot)
    void fetch(`/api/counter/design/preview?${params.toString()}`, { cache: 'no-store', credentials: 'same-origin' })
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(`HTTP ${String(r.status)}`)
        }
        return (await r.json()) as { ok?: boolean; html?: string | null; error?: string }
      })
      .then((payload) => {
        if (cancelled) return
        if (payload.ok === true && typeof payload.html === 'string') {
          setPreviewHtml(payload.html)
        } else {
          setPreviewError(payload.error ?? 'Preview unavailable')
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setPreviewError(error instanceof Error ? error.message : 'Preview unavailable')
        }
      })
    return () => { cancelled = true }
  }, [phase, designId, version, buildStatus, projectRoot])

  const handleOpen = (): void => {
    if (designId === '') return
    openCounterDesignDetail(designId, version, projectRoot)
  }

  const handleQuickConfirm = (): void => {
    if (designId === '' || version === undefined || typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent(COUNTER_CONFIRM_DESIGN_EVENT, {
      detail: { designId, version, hash, projectRoot },
    }))
  }

  let statusDotClass = 'bg-foreground/45'
  if (phase !== 'result') statusDotClass = 'bg-signal motion-safe:animate-pulse'
  else if (buildStatus === 'error') statusDotClass = 'bg-destructive'
  else if (confirmed) statusDotClass = 'bg-signal'

  return (
    <div className="counter-ui-transparent my-2">
      <Card
        className={cn(
          'group/design gap-0 overflow-hidden rounded-xl border bg-card py-0 shadow-none transition-colors duration-150',
          isStyle || confirmed ? 'border-signal/40' : 'border-border',
          designId !== '' && 'cursor-pointer hover:border-signal/60',
        )}
        onClick={handleOpen}
      >
        {/* Studio artifact header */}
        <div className={cn(
          'flex items-center justify-between gap-2 px-3.5 py-2.5',
          isStyle ? 'bg-signal/[0.045]' : 'bg-muted/20',
        )}>
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                'flex size-6 shrink-0 items-center justify-center rounded-lg border',
                isStyle
                  ? 'border-signal/30 bg-signal/10 text-signal'
                  : 'border-border/70 bg-background text-foreground/80',
              )}
              aria-hidden="true"
            >
              <ModeIcon className="size-3.5" />
            </span>
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">{title}</span>
                {version !== undefined && (
                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {`v${String(version)}`}
                  </span>
                )}
              </div>
              <span className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass)} aria-hidden="true" />
                <span>{t('designStudioLabel')}</span>
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Badge
              variant={isStyle ? 'outline' : 'secondary'}
              className={cn(
                'h-5 shrink-0 px-2 text-[10.5px] font-medium',
                isStyle && 'border-signal/40 bg-signal/10 text-signal',
              )}
            >
              {modeLabel(mode, t)}
            </Badge>
            {phase === 'result' && confirmed && (
              <Badge variant="outline" className="h-5 shrink-0 gap-1 border-signal/40 bg-signal/10 px-2 text-[10.5px] font-medium text-signal">
                <Check className="size-3" />
                {t('designStatusConfirmed')}
              </Badge>
            )}
          </div>
        </div>

        <Separator className="bg-border/50" />

        {/* Scaled sandbox preview surface */}
        <div className="relative bg-muted/25">
          {phase !== 'result' ? (
            <div className="flex h-44 items-center justify-center text-[12px] text-muted-foreground">
              {t('designGenerating')}
            </div>
          ) : null}
          {phase === 'result' && buildStatus === 'error' ? (
            <div className="flex flex-col gap-2 px-3.5 py-3 text-[12px] text-destructive">
              <div className="font-medium">{t('designStatusError')}</div>
              <p className="m-0 leading-relaxed opacity-90">{buildError ?? 'Build failed'}</p>
            </div>
          ) : null}
          {phase === 'result' && buildStatus !== 'error' && previewHtml !== null ? (
            <div className="relative h-60 w-full overflow-hidden bg-white">
              <iframe
                ref={bindDesignPreviewTheme}
                title={title}
                sandbox="allow-scripts"
                srcDoc={previewHtml}
                tabIndex={-1}
                className="pointer-events-none h-[480px] w-[200%] origin-top-left scale-50 border-0"
              />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/[0.06] to-transparent opacity-0 transition-opacity duration-150 group-hover/design:opacity-100" />
            </div>
          ) : null}
          {phase === 'result' && buildStatus !== 'error' && previewHtml === null ? (
            <div className="flex h-44 items-center justify-center px-4 text-center text-[12px] text-muted-foreground">
              {previewError !== null ? previewError : '…'}
            </div>
          ) : null}
        </div>

        {/* Design tokens / states strip */}
        {(isStyle ? constraints.length > 0 : states.length > 0) && (
          <>
            <Separator className="bg-border/50" />
            <div className="flex flex-wrap items-center gap-1.5 bg-muted/10 px-3.5 py-2">
              {(isStyle ? constraints : states).slice(0, 4).map(pill => (
                <span
                  key={pill}
                  className="max-w-[200px] truncate rounded-md border border-border/70 bg-background px-2 py-0.5 text-[10.5px] text-muted-foreground"
                >
                  {pill}
                </span>
              ))}
              {(isStyle ? constraints : states).length > 4 && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  +{String((isStyle ? constraints : states).length - 4)}
                </span>
              )}
            </div>
          </>
        )}

        {/* Footer summary + studio actions */}
        <Separator className="bg-border/50" />
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-[11.5px] text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{summary || title}</span>
          {designId !== '' && phase === 'result' && buildStatus === 'ready' && (
            <div className="flex shrink-0 items-center gap-1.5">
              {!confirmed && version !== undefined && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    'h-7 gap-1 px-2.5 text-[11.5px]',
                    isStyle && 'border-signal/45 text-signal hover:bg-signal/10 hover:text-signal',
                  )}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleQuickConfirm()
                  }}
                >
                  <Check className="size-3" />
                  {t(isStyle ? 'designConfirmStyleAction' : 'designConfirmAction')}
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-7 gap-1 px-2.5 text-[11.5px]"
                onClick={(e) => {
                  e.stopPropagation()
                  handleOpen()
                }}
              >
                <ExternalLink className="size-3" />
                {t('designOpenStudio')}
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}
