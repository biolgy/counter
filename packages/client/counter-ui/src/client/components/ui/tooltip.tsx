/**
 * shadcn/ui Tooltip (`new-york-v4`) backed by `radix-ui` TooltipPrimitive,
 * plus {@link TooltipHint} for concise single-child hints with optional shortcut keycaps.
 */
import {
  useCallback, useEffect, useRef, useState,
  type ComponentProps, type JSX, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode,
} from 'react'
import { Tooltip as TooltipPrimitive } from 'radix-ui'
import { cn } from '../../lib/utils.ts'

/** Provider configuring tooltip delay across a subtree. */
export function TooltipProvider({
  delayDuration = 0,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>): JSX.Element {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  )
}

/** Root tooltip state container. */
export function Tooltip({
  ...props
}: ComponentProps<typeof TooltipPrimitive.Root>): JSX.Element {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

/** Element that opens the tooltip on hover or focus. */
export function TooltipTrigger({
  ...props
}: ComponentProps<typeof TooltipPrimitive.Trigger>): JSX.Element {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

/** Portaled tooltip bubble styled with Counter tokens and z-index layer. */
export function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>): JSX.Element {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          'z-[var(--counter-z-tooltip)] flex w-fit origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-foreground px-2.5 py-1.5 text-xs text-balance text-background shadow-md animate-in fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 motion-reduce:animate-none',
          className,
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

/** Props for {@link TooltipHint}. */
export interface TooltipHintProps {
  readonly label: string | (() => string)
  readonly shortcutKeys?: readonly string[] | undefined
  readonly side?: 'top' | 'bottom' | 'left' | 'right'
  readonly align?: 'start' | 'center' | 'end'
  readonly delayMs?: number
  readonly focusDelayMs?: number
  readonly gap?: number
  readonly disabled?: boolean
  readonly portal?: boolean
  readonly maxWidth?: number
  readonly openOnClick?: boolean
  readonly onlyWhenClipped?: boolean
  readonly children: ReactElement
}

function isClipped(el: HTMLElement | null): boolean {
  if (el === null) return false
  return [el, ...el.querySelectorAll<HTMLElement>('*')]
    .some(node => node.scrollWidth > node.clientWidth)
}

let lastFocusSuppressAt = 0
let focusModalityInstalled = false

function ensureFocusModalityTracking(): void {
  if (focusModalityInstalled || typeof document === 'undefined') return
  focusModalityInstalled = true
  document.addEventListener('pointerdown', () => { lastFocusSuppressAt = Date.now() }, true)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') lastFocusSuppressAt = Date.now()
  }, true)
}

/**
 * Concise single-child tooltip wrapper built on shadcn/ui {@link Tooltip}.
 * Supports dynamic labels, shortcut keycaps, `openOnClick` pinning, and clip-only display.
 */
export function TooltipHint({
  label,
  shortcutKeys,
  side = 'right',
  align = 'center',
  delayMs = 0,
  focusDelayMs = 0,
  gap = 8,
  disabled = false,
  maxWidth,
  openOnClick = false,
  onlyWhenClipped = false,
  children,
}: TooltipHintProps): ReactNode {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLElement | null>(null)
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pinnedRef = useRef(false)
  const effectiveOpen = !disabled && open

  const clearShowTimer = useCallback((): void => {
    if (showTimerRef.current !== null) {
      clearTimeout(showTimerRef.current)
      showTimerRef.current = null
    }
  }, [])

  const closeNow = useCallback((): void => {
    clearShowTimer()
    pinnedRef.current = false
    setOpen(false)
  }, [clearShowTimer])

  const scheduleShow = useCallback((ms: number): void => {
    clearShowTimer()
    if (disabled) return
    const reveal = (): void => {
      showTimerRef.current = null
      if (onlyWhenClipped && !isClipped(triggerRef.current)) return
      setOpen(true)
    }
    if (ms <= 0) reveal()
    else showTimerRef.current = setTimeout(reveal, ms)
  }, [clearShowTimer, disabled, onlyWhenClipped])

  useEffect(() => {
    if (disabled) closeNow()
  }, [disabled, closeNow])

  useEffect(() => {
    ensureFocusModalityTracking()
    return clearShowTimer
  }, [clearShowTimer])

  useEffect(() => {
    if (!effectiveOpen || !openOnClick) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeNow()
    }
    const onOutsidePointer = (event: Event): void => {
      const target = event.target as Node | null
      if (target !== null && triggerRef.current?.contains(target)) return
      closeNow()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onOutsidePointer)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onOutsidePointer)
    }
  }, [effectiveOpen, openOnClick, closeNow])

  const handlePointerEnter = useCallback((event: PointerEvent<HTMLElement>): void => {
    if (event.pointerType === 'touch') return
    scheduleShow(delayMs)
  }, [scheduleShow, delayMs])

  const handlePointerLeave = useCallback((): void => {
    clearShowTimer()
    if (!pinnedRef.current) setOpen(false)
  }, [clearShowTimer])

  const handleFocus = useCallback((): void => {
    if (Date.now() - lastFocusSuppressAt < 50) return
    scheduleShow(focusDelayMs)
  }, [scheduleShow, focusDelayMs])

  const handleBlur = useCallback((): void => {
    closeNow()
  }, [closeNow])

  const handlePointerDown = useCallback((): void => {
    clearShowTimer()
    if (!openOnClick) setOpen(false)
  }, [clearShowTimer, openOnClick])

  const handleClick = useCallback((_event: MouseEvent<HTMLElement>): void => {
    clearShowTimer()
    if (!openOnClick || disabled) {
      closeNow()
      return
    }
    if (pinnedRef.current) {
      closeNow()
      return
    }
    if (onlyWhenClipped && !isClipped(triggerRef.current)) return
    pinnedRef.current = true
    setOpen(true)
  }, [clearShowTimer, closeNow, disabled, onlyWhenClipped, openOnClick])

  const resolvedLabel = typeof label === 'function' ? (effectiveOpen ? label() : '') : label
  const hasShortcut = shortcutKeys !== undefined && shortcutKeys.length > 0
  const ariaLabel = hasShortcut
    ? [resolvedLabel, ...shortcutKeys].filter(Boolean).join(' ')
    : undefined

  return (
    <TooltipProvider delayDuration={delayMs} skipDelayDuration={0}>
      <Tooltip open={effectiveOpen}>
        <TooltipTrigger
          asChild
          ref={(node) => { triggerRef.current = node }}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onPointerDown={handlePointerDown}
          onClick={handleClick}
        >
          {children}
        </TooltipTrigger>
        {effectiveOpen && (resolvedLabel !== '' || hasShortcut) && (
          <TooltipContent
            side={side}
            align={align}
            sideOffset={gap}
            aria-label={ariaLabel}
            style={maxWidth === undefined ? undefined : { maxWidth: `${String(maxWidth)}px` }}
          >
            {resolvedLabel !== '' && <span>{resolvedLabel}</span>}
            {hasShortcut && (
              <span className="inline-flex items-center gap-0.5" aria-hidden>
                {shortcutKeys.map((key, index) => (
                  <kbd
                    key={`${key}-${String(index)}`}
                    className={key === '+'
                      ? 'text-[10px] opacity-70'
                      : 'rounded border border-background/25 bg-background/15 px-1 py-0.5 font-mono text-[10px] leading-none'}
                  >
                    {key}
                  </kbd>
                ))}
              </span>
            )}
          </TooltipContent>
        )}
      </Tooltip>
    </TooltipProvider>
  )
}
