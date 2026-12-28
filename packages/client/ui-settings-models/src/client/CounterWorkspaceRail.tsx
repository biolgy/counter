/** Keep workspace navigation in the desktop sidebar while the main panel owns its selection. */
import { useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, PanelLeft, Popover, PopoverContent, PopoverTrigger } from '@counter/ui/client'

/**
 * Place a workspace's contextual actions in the wide rail, or in a keyboard-accessible popover.
 * @param props - Accessible trigger label and the contextual navigation.
 * @returns Portal or local trigger when the sidebar is collapsed.
 */
export function WorkspaceRail({ label, children }: { label: string; children: ReactNode }): ReactNode {
  const [host, setHost] = useState<Element | null>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const update = (): void => { setHost(document.querySelector('[data-counter-context]')) }
    update()
    const region = document.querySelector('[data-counter-rail]')
    if (!region) return
    const observer = new MutationObserver(update)
    observer.observe(region, { childList: true })
    return () => { observer.disconnect() }
  }, [])
  const content = (
    <div className="counter-ui-transparent min-w-0 p-2" onClick={(event) => {
      if (event.target instanceof Element && event.target.closest('[data-navigate]')) setOpen(false)
    }}>
      {children}
    </div>
  )
  return host ? createPortal(content, host) : (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="icon" variant="ghost" className="size-8" title={label} aria-label={label}><PanelLeft /></Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-[70vh] w-72 overflow-y-auto p-1">{content}</PopoverContent>
    </Popover>
  )
}
