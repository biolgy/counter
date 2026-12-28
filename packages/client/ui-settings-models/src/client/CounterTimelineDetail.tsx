/** Shared resizable, animated detail drawer and safe Markdown/Mermaid renderer for Timeline. */
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { TimelineContentBlock } from '@counter/project'
import {
  Button, MermaidBlock, ResizableHandle, ResizablePanel, ResizablePanelGroup,
  Sheet, SheetContent, SheetHeader, SheetTitle, X, cn,
} from '@counter/ui/client'

const DETAIL_WIDTH_STORAGE_KEY = 'counter.timeline.detail-width'
const DEFAULT_DETAIL_SIZE = 38
const MIN_DETAIL_SIZE = 24
const MAX_DETAIL_SIZE = 65

function readSavedDetailSize(): number {
  if (typeof window === 'undefined') return DEFAULT_DETAIL_SIZE
  try {
    const raw = window.localStorage.getItem(DETAIL_WIDTH_STORAGE_KEY)
    const parsed = raw === null ? NaN : Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_DETAIL_SIZE && parsed <= MAX_DETAIL_SIZE) {
      return parsed
    }
  } catch { /* Storage unavailable; fall back to default width. */ }
  return DEFAULT_DETAIL_SIZE
}

function saveDetailSize(size: number): void {
  if (typeof window === 'undefined') return
  try {
    if (Number.isFinite(size) && size >= MIN_DETAIL_SIZE && size <= MAX_DETAIL_SIZE) {
      window.localStorage.setItem(DETAIL_WIDTH_STORAGE_KEY, String(Math.round(size * 10) / 10))
    }
  } catch { /* Ignore quota or private-mode errors. */ }
}

function useWideLayout(query = '(min-width: 760px)'): boolean {
  const [wide, setWide] = useState(() => (
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia(query).matches
  ))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(query)
    // Mounting a new modal Sheet during a resize would steal focus from the design dialog.
    const sync = (): void => {
      if (!document.querySelector('[data-design-studio]')) setWide(media.matches)
    }
    sync()
    media.addEventListener('change', sync)
    window.addEventListener('counter:design-closed', sync)
    return () => {
      media.removeEventListener('change', sync)
      window.removeEventListener('counter:design-closed', sync)
    }
  }, [query])
  return wide
}

function safeHref(url: string): string | undefined {
  const trimmed = url.trim()
  if (/^https?:\/\//iu.test(trimmed)) return trimmed
  return undefined
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/gu
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(<Fragment key={key++}>{text.slice(lastIndex, match.index)}</Fragment>)
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key++} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.88em] text-foreground">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++} className="font-semibold text-foreground">{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith('[')) {
      const sep = token.indexOf('](')
      const label = token.slice(1, sep)
      const href = safeHref(token.slice(sep + 2, -1))
      if (href !== undefined) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer"
            className="text-signal underline decoration-signal/50 underline-offset-2 hover:decoration-signal">
            {label}
          </a>,
        )
      } else {
        nodes.push(<Fragment key={key++}>{label}</Fragment>)
      }
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < text.length) {
    nodes.push(<Fragment key={key++}>{text.slice(lastIndex)}</Fragment>)
  }
  return nodes
}

/**
 * Pure-JSX Markdown renderer with strict link validation and lazy Mermaid fenced blocks.
 * @param props - Raw markdown text and localized Mermaid error message.
 * @returns Styled markdown content matching Counter typography.
 */
export function TimelineMarkdown({
  text,
  mermaidErrorLabel,
  className,
}: {
  readonly text: string
  readonly mermaidErrorLabel?: string
  readonly className?: string
}): ReactNode {
  const lines = text.replace(/\r\n/gu, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.trim() === '') {
      i += 1
      continue
    }
    const fence = /^```([a-zA-Z0-9_-]*)\s*$/u.exec(line.trim())
    if (fence) {
      const lang = (fence[1] ?? '').toLowerCase()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1
      const code = codeLines.join('\n')
      if (lang === 'mermaid') {
        blocks.push(<MermaidBlock key={key++} chart={code} {...mermaidErrorLabel ? { errorLabel: mermaidErrorLabel } : {}} />)
      } else {
        blocks.push(
          <pre key={key++} className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-5">
            <code>{code}</code>
          </pre>,
        )
      }
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/u.exec(line)
    if (heading) {
      const level = (heading[1] ?? '#').length
      const content = renderInline(heading[2] ?? '')
      if (level === 1) blocks.push(<h2 key={key++} className="pt-2 text-base font-semibold tracking-tight">{content}</h2>)
      else if (level === 2) blocks.push(<h3 key={key++} className="pt-2 text-sm font-semibold tracking-tight">{content}</h3>)
      else blocks.push(<h4 key={key++} className="pt-1 text-[13px] font-semibold">{content}</h4>)
      i += 1
      continue
    }
    if (line.trimStart().startsWith('> ')) {
      const quoteLines: string[] = []
      while (i < lines.length && (lines[i] ?? '').trimStart().startsWith('> ')) {
        quoteLines.push((lines[i] ?? '').trimStart().slice(2))
        i += 1
      }
      blocks.push(
        <blockquote key={key++} className="border-l-2 border-signal/50 pl-3 text-muted-foreground">
          {renderInline(quoteLines.join(' '))}
        </blockquote>,
      )
      continue
    }
    if (/^\s*[-*]\s+/u.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/u.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*[-*]\s+/u, ''))
        i += 1
      }
      blocks.push(
        <ul key={key++} className="list-disc space-y-1 pl-5">
          {items.map((item, idx) => <li key={idx}>{renderInline(item)}</li>)}
        </ul>,
      )
      continue
    }
    if (/^\s*\d+\.\s+/u.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/u.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*\d+\.\s+/u, ''))
        i += 1
      }
      blocks.push(
        <ol key={key++} className="list-decimal space-y-1 pl-5">
          {items.map((item, idx) => <li key={idx}>{renderInline(item)}</li>)}
        </ol>,
      )
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/u.test(lines[i + 1] ?? '')) {
      const splitRow = (raw: string): string[] => raw.trim().replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(cell => cell.trim())
      const headers = splitRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim() !== '') {
        rows.push(splitRow(lines[i] ?? ''))
        i += 1
      }
      blocks.push(
        <div key={key++} className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/40">
              <tr>{headers.map((cell, idx) => <th key={idx} className="px-2.5 py-2 font-medium">{renderInline(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-t border-border">
                  {row.map((cell, cIdx) => <td key={cIdx} className="px-2.5 py-1.5">{renderInline(cell)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }
    const paragraph: string[] = []
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s|>\s)/u.test(lines[i] ?? '')) {
      paragraph.push(lines[i] ?? '')
      i += 1
    }
    blocks.push(
      <p key={key++} className="whitespace-pre-wrap leading-6">{renderInline(paragraph.join('\n'))}</p>,
    )
  }

  return <div className={cn('space-y-2.5 text-[13px] leading-6', className)}>{blocks}</div>
}

/**
 * Render structured Timeline asset blocks with full Markdown and Mermaid support.
 * @param props - Content blocks from the project store.
 * @returns Styled content block nodes.
 */
export function TimelineContentBlocks({
  blocks,
  mermaidErrorLabel,
}: {
  readonly blocks: readonly TimelineContentBlock[]
  readonly mermaidErrorLabel?: string
}): ReactNode {
  return (
    <div className="space-y-3 text-[13px] leading-6">
      {blocks.map((block, index) => {
        if (block.kind === 'heading') {
          return <h4 key={index} className="pt-1 text-sm font-semibold tracking-tight">{renderInline(block.text)}</h4>
        }
        if (block.kind === 'list') {
          const ListTag = block.ordered ? 'ol' : 'ul'
          return (
            <ListTag key={index} className={cn('space-y-1 pl-5', block.ordered ? 'list-decimal' : 'list-disc')}>
              {block.items.map((text, i) => <li key={i}>{renderInline(text)}</li>)}
            </ListTag>
          )
        }
        if (block.kind === 'table') {
          return (
            <div key={index} className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/40">
                  <tr>{block.headers.map((cell, i) => <th className="px-2.5 py-2 font-medium" key={i}>{renderInline(cell)}</th>)}</tr>
                </thead>
                <tbody>
                  {block.rows.map((row, i) => (
                    <tr key={i} className="border-t border-border">
                      {row.map((cell, j) => <td key={j} className="px-2.5 py-1.5">{renderInline(cell)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (block.kind === 'code') {
          if (block.language.toLowerCase() === 'mermaid') {
            return <MermaidBlock key={index} chart={block.text} {...mermaidErrorLabel ? { errorLabel: mermaidErrorLabel } : {}} />
          }
          return (
            <pre key={index} className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-5">
              <code>{block.text}</code>
            </pre>
          )
        }
        return <TimelineMarkdown key={index} text={block.text} {...mermaidErrorLabel ? { mermaidErrorLabel } : {}} />
      })}
    </div>
  )
}

/**
 * Responsive master/detail layout: draggable shadcn ResizablePanel on desktop, animated Sheet on narrow screens.
 * @param props - Main content, optional detail header/body, close callback, and labels.
 * @returns The responsive split layout.
 */
export function TimelineDetailShell({
  open,
  title,
  headerActions,
  closeLabel,
  resizeLabel,
  onClose,
  detailRef,
  detail,
  children,
}: {
  readonly open: boolean
  readonly title: string
  readonly headerActions?: ReactNode
  readonly closeLabel: string
  readonly resizeLabel: string
  readonly onClose: () => void
  readonly detailRef?: React.RefObject<HTMLElement | null>
  readonly detail: ReactNode
  readonly children: ReactNode
}): ReactNode {
  const wide = useWideLayout()
  const [detailSize, setDetailSize] = useState<number>(readSavedDetailSize)
  const [mounted, setMounted] = useState<boolean>(open)
  const [closing, setClosing] = useState<boolean>(false)
  const [cachedDetail, setCachedDetail] = useState<ReactNode>(detail)
  const [cachedTitle, setCachedTitle] = useState<string>(title)

  if (open && detail !== null && detail !== cachedDetail) {
    setCachedDetail(detail)
  }
  if (open && title !== cachedTitle) {
    setCachedTitle(title)
  }
  if (open && (!mounted || closing)) {
    setMounted(true)
    setClosing(false)
  }

  useEffect(() => {
    if (!wide || open || !mounted) return
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      setMounted(false)
      setClosing(false)
      setCachedDetail(null)
      return
    }
    setClosing(true)
    const timer = window.setTimeout(() => {
      setMounted(false)
      setClosing(false)
      setCachedDetail(null)
    }, 160)
    return () => { window.clearTimeout(timer) }
  }, [wide, open, mounted])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.defaultPrevented && event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [open, onClose])

  if (!wide) {
    return (
      <div className="relative h-full min-h-0 min-w-0 flex-1 overflow-y-auto">
        {children}
        <Sheet open={open} onOpenChange={(next) => { if (!next) onClose() }}>
          <SheetContent side="right" closeLabel={closeLabel} className="w-[min(94vw,520px)] gap-0 p-0">
            <SheetHeader className="flex-row items-center justify-between border-b border-border px-4 py-3 pr-12">
              <SheetTitle className="truncate text-sm">{title}</SheetTitle>
              {headerActions}
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px] leading-5">
              {detail}
            </div>
          </SheetContent>
        </Sheet>
      </div>
    )
  }

  return (
    <ResizablePanelGroup
      orientation="horizontal"
      className="h-full min-h-0 min-w-0 flex-1"
      onLayoutChanged={(layout) => {
        const next = layout['timeline-detail']
        if (typeof next === 'number') {
          setDetailSize(next)
          saveDetailSize(next)
        }
      }}
    >
      <ResizablePanel id="timeline-main" defaultSize={mounted ? `${String(100 - detailSize)}%` : '100%'} minSize="30%" className="min-h-0 overflow-y-auto">
        {children}
      </ResizablePanel>
      {mounted && (
        <>
          <ResizableHandle withHandle aria-label={resizeLabel} />
          <ResizablePanel
            id="timeline-detail"
            defaultSize={`${String(detailSize)}%`}
            minSize={`${String(MIN_DETAIL_SIZE)}%`}
            maxSize={`${String(MAX_DETAIL_SIZE)}%`}
            className={cn(
              'flex min-h-0 flex-col bg-card',
              closing
                ? 'pointer-events-none animate-out fade-out-0 slide-out-to-right-4 duration-160 fill-mode-forwards'
                : 'animate-in fade-in-0 slide-in-from-right-4 duration-200',
            )}
          >
            <aside
              ref={detailRef}
              tabIndex={-1}
              aria-label={open ? title : cachedTitle}
              className="flex h-full min-h-0 flex-col outline-none"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  {headerActions}
                  <span className="truncate text-xs font-medium text-muted-foreground">{open ? title : cachedTitle}</span>
                </div>
                <Button size="icon" variant="ghost" className="size-7 shrink-0 rounded-md" onClick={onClose} aria-label={closeLabel}>
                  <X className="size-3.5" />
                </Button>
              </div>
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px] leading-5">
                {open ? detail : cachedDetail}
              </div>
            </aside>
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  )
}
