// Adapted from shadcn/ui new-york-v4. See THIRD_PARTY_NOTICES.md.
import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ComponentProps, type TransitionEvent,
} from 'react'
import { Collapsible as CollapsiblePrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

const CollapsibleStateContext = createContext<{ readonly open: boolean } | null>(null)
const SAFETY_SLACK_MS = 80

/** Event name dispatched when a disclosure begins an animated open/close transition. */
export const DISCLOSURE_START_EVENT = 'counter-disclosure-start'
/** Event name dispatched when a disclosure transition settles or unmounts. */
export const DISCLOSURE_END_EVENT = 'counter-disclosure-end'

function reducedMotion(element: HTMLElement): boolean {
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return true
  return element.closest('.counter-reduced-motion') !== null
}

function maxTransitionMs(element: HTMLElement): number {
  const style = getComputedStyle(element)
  const durations = style.transitionDuration.split(',')
  const delays = style.transitionDelay.split(',')
  let max = 0
  const count = Math.max(durations.length, delays.length)
  for (let i = 0; i < count; i++) {
    const durationRaw = (durations[i] ?? durations[0] ?? '0').trim()
    const delayRaw = (delays[i] ?? delays[0] ?? '0').trim()
    const duration = durationRaw.endsWith('ms')
      ? Number.parseFloat(durationRaw)
      : (Number.parseFloat(durationRaw) || 0) * 1000
    const delay = delayRaw.endsWith('ms')
      ? Number.parseFloat(delayRaw)
      : (Number.parseFloat(delayRaw) || 0) * 1000
    if (duration + delay > max) max = duration + delay
  }
  return max
}

/**
 * Radix Collapsible with the shadcn/ui slot name and shared open state for interruptible disclosures.
 * @param props - Forwarded Radix properties.
 * @returns The Collapsible element.
 */
function Collapsible({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Root>) {
  const controlled = openProp !== undefined
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const open = controlled ? openProp : uncontrolledOpen
  const handleOpenChange = useCallback((next: boolean) => {
    if (!controlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [controlled, onOpenChange])
  const context = useMemo(() => ({ open }), [open])
  return (
    <CollapsibleStateContext.Provider value={context}>
      <CollapsiblePrimitive.Root
        data-slot="collapsible"
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </CollapsibleStateContext.Provider>
  )
}

/**
 * Radix CollapsibleTrigger with the shadcn/ui slot name.
 * @param props - Forwarded Radix properties.
 * @returns The CollapsibleTrigger element.
 */
function CollapsibleTrigger({
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.CollapsibleTrigger>) {
  return (
    <CollapsiblePrimitive.CollapsibleTrigger
      data-slot="collapsible-trigger"
      {...props}
    />
  )
}

function AnimatedCollapsibleContent({
  children,
  className,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent>) {
  const context = useContext(CollapsibleStateContext)
  const open = context?.open ?? true
  const [mounted, setMounted] = useState(open)
  const [phase, setPhase] = useState<'open' | 'closed'>(open ? 'open' : 'closed')
  const [settled, setSettled] = useState(open)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const openRef = useRef(open)
  const phaseRef = useRef(phase)
  const prevOpenRef = useRef<boolean | null>(open ? true : null)
  const openFrameRef = useRef<number | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeHostRef = useRef<HTMLElement | null>(null)

  openRef.current = open
  phaseRef.current = phase

  // Mount synchronously on open so callers and tests immediately see the subtree.
  if (open && !mounted) setMounted(true)

  const clearTimers = useCallback(() => {
    if (openFrameRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(openFrameRef.current)
    }
    openFrameRef.current = null
    if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const emitStart = useCallback((element: HTMLElement, nextPhase: 'open' | 'close') => {
    const host = element.parentElement ?? element
    if (activeHostRef.current === null) activeHostRef.current = host
    element.dispatchEvent(new CustomEvent(DISCLOSURE_START_EVENT, {
      bubbles: true,
      detail: { phase: nextPhase },
    }))
  }, [])

  const emitEnd = useCallback((element?: HTMLElement | null) => {
    const host = activeHostRef.current
    activeHostRef.current = null
    const target = element?.isConnected === true ? element : host
    if (target !== null && target.isConnected) {
      target.dispatchEvent(new CustomEvent(DISCLOSURE_END_EVENT, { bubbles: true }))
    }
  }, [])

  const finishTransition = useCallback((element?: HTMLElement | null) => {
    clearTimers()
    emitEnd(element)
    if (openRef.current) {
      setSettled(true)
    } else {
      prevOpenRef.current = null
      setPhase('closed')
      setSettled(false)
      setMounted(false)
    }
  }, [clearTimers, emitEnd])

  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!mounted) {
      prevOpenRef.current = null
      return
    }
    if (grid === null || prevOpenRef.current === open) return
    const wasMounted = prevOpenRef.current !== null
    prevOpenRef.current = open
    clearTimers()

    if (open) {
      const duration = reducedMotion(grid) ? 0 : maxTransitionMs(grid)
      if (duration <= 0 || typeof requestAnimationFrame !== 'function') {
        setPhase('open')
        setSettled(true)
        return
      }
      emitStart(grid, 'open')
      setSettled(false)
      if (wasMounted) {
        // Interrupting an active close: flip immediately so the grid track reverses from its current position.
        setPhase('open')
        closeTimerRef.current = setTimeout(() => {
          finishTransition(grid)
        }, duration + SAFETY_SLACK_MS)
        return
      }
      // Fresh mount: commit the initial 0fr track before flipping to 1fr so the browser interpolates cleanly.
      void grid.getBoundingClientRect()
      openFrameRef.current = requestAnimationFrame(() => {
        openFrameRef.current = null
        if (!openRef.current) return
        setPhase('open')
        closeTimerRef.current = setTimeout(() => {
          finishTransition(grid)
        }, duration + SAFETY_SLACK_MS)
      })
      return
    }

    if (phaseRef.current === 'closed') {
      emitEnd(grid)
      prevOpenRef.current = null
      setSettled(false)
      setMounted(false)
      return
    }
    const duration = reducedMotion(grid) ? 0 : maxTransitionMs(grid)
    if (duration <= 0) {
      emitEnd(grid)
      prevOpenRef.current = null
      setPhase('closed')
      setSettled(false)
      setMounted(false)
      return
    }
    emitStart(grid, 'close')
    setSettled(false)
    setPhase('closed')
    closeTimerRef.current = setTimeout(() => {
      finishTransition(grid)
    }, duration + SAFETY_SLACK_MS)
  }, [mounted, open, clearTimers, emitStart, emitEnd, finishTransition])

  useEffect(() => () => {
    clearTimers()
    emitEnd()
  }, [clearTimers, emitEnd])

  const handleTransitionEnd = useCallback((event: TransitionEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.propertyName !== 'grid-template-rows') return
    finishTransition(event.currentTarget)
  }, [finishTransition])

  if (!mounted && !open) return null

  return (
    <CollapsiblePrimitive.CollapsibleContent
      data-slot="collapsible-content"
      forceMount
      hidden={false}
      className={cn('min-w-0', className)}
      {...props}
    >
      <div
        ref={gridRef}
        data-counter-disclosure-grid=""
        data-disclosure-phase={phase}
        data-disclosure-settled={settled ? '' : undefined}
        inert={phase === 'closed' ? true : undefined}
        onTransitionEnd={handleTransitionEnd}
      >
        <div className="counter-disclosure-inner">
          {children}
        </div>
      </div>
    </CollapsiblePrimitive.CollapsibleContent>
  )
}

/**
 * Radix CollapsibleContent with the shadcn/ui slot name. When `data-counter-disclosure` is set,
 * uses a lazy-mounted, interruptible grid-row height transition.
 * @param props - Forwarded Radix properties.
 * @returns The CollapsibleContent element.
 */
function CollapsibleContent(
  props: ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent>,
) {
  if ('data-counter-disclosure' in props) {
    return <AnimatedCollapsibleContent {...props} />
  }
  return (
    <CollapsiblePrimitive.CollapsibleContent
      data-slot="collapsible-content"
      {...props}
    />
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
