/**
 * Mirror the desktop theme into an opaque sandbox without passing any workspace data.
 * @param frame - Mounted preview frame, or null when detached.
 * @returns React ref cleanup for the load listener and theme observer.
 */
export function bindDesignPreviewTheme(frame: HTMLIFrameElement | null): (() => void) | undefined {
  if (!frame) return undefined
  const body = frame.ownerDocument.body
  const sync = (): void => {
    frame.contentWindow?.postMessage({
      channel: 'counter-design-host',
      type: 'set-theme',
      dark: body.hasAttribute('data-ds-dark-theme'),
    }, '*')
  }
  const observer = new MutationObserver(sync)
  observer.observe(body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  frame.addEventListener('load', sync)
  sync()
  return () => {
    frame.removeEventListener('load', sync)
    observer.disconnect()
  }
}
