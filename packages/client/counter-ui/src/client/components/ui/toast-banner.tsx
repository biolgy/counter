/** Transient top-center alert banner rendered through a body portal with Counter theme tokens. */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleCheck } from 'lucide-react'
import { cn } from '../../lib/utils.ts'

const HOLD_MS = 3000
const FADE_MS = 1000

/** Inline action continuing the toast sentence. */
export interface ToastBannerAction {
  readonly label: string
  readonly prefix?: string
  readonly onClick: () => void
}

/** Props for {@link ToastBanner}. */
export interface ToastBannerProps {
  readonly text: string
  readonly icon?: ReactNode
  readonly tone?: 'success'
  readonly anchor?: HTMLElement | null
  readonly holdMs?: number
  readonly actions?: readonly ToastBannerAction[]
  readonly className?: string
  readonly onDone: () => void
}

/**
 * Display a transient alert banner centered on the viewport or an anchor element.
 * Calls `onDone` after `holdMs + FADE_MS` so owners unmount cleanly without mid-fade clipping.
 */
export function ToastBanner({
  text,
  icon,
  tone,
  anchor,
  holdMs = HOLD_MS,
  actions,
  className,
  onDone,
}: ToastBannerProps): ReactNode {
  const latestOnDone = useRef(onDone)
  useLayoutEffect(() => { latestOnDone.current = onDone }, [onDone])
  const [fading, setFading] = useState(false)

  useEffect(() => {
    const fadeTimer = setTimeout(() => { setFading(true) }, holdMs)
    const doneTimer = setTimeout(() => { latestOnDone.current() }, holdMs + FADE_MS)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(doneTimer)
    }
  }, [holdMs])

  const [left, setLeft] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (anchor == null) return
    const measure = (): void => {
      const rect = anchor.getBoundingClientRect()
      setLeft(rect.left + rect.width / 2)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => { window.removeEventListener('resize', measure) }
  }, [anchor])

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      role="alert"
      style={{
        left: left === null ? '50%' : `${String(left)}px`,
        transitionDuration: `${String(FADE_MS)}ms`,
        '--dsh-toast-hold': `${String(holdMs)}ms`,
      } as CSSProperties}
      className={cn(
        'pointer-events-none fixed top-12 z-[var(--counter-z-tooltip)] flex max-w-[min(92vw,520px)] -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-popover/95 px-3.5 py-2.5 text-[13px] leading-5 text-popover-foreground shadow-lg backdrop-blur-md transition-opacity ease-out motion-reduce:transition-none',
        fading ? 'opacity-0' : 'opacity-100',
        className,
      )}
    >
      {tone === 'success'
        ? <span className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden><CircleCheck className="size-4" /></span>
        : icon !== undefined && <span className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden>{icon}</span>}
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {text}
        {actions?.map(action => (
          <Fragment key={action.label}>
            {action.prefix}
            <button
              type="button"
              onClick={action.onClick}
              className="pointer-events-auto ml-1 cursor-pointer font-medium text-signal underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {action.label}
            </button>
          </Fragment>
        ))}
      </span>
    </div>,
    document.body,
  )
}
