/**
 * Device-local power preference and the system-sleep blocker it drives.
 *
 * The Renderer states whether it needs the machine awake; it never names a
 * blocker type, never sees a blocker id, and cannot keep the machine awake
 * after its document navigates away or its renderer dies.
 */
import { ipcMain, powerSaveBlocker } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { DesktopPowerPreference, DesktopPowerSnapshot } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'

/** Stored preference; only a complete, valid record is accepted from disk or IPC. */
const DEFAULT_PREFERENCE: DesktopPowerPreference = { preventSleep: false }

/**
 * Validate one untrusted preference value.
 * @param value - Renderer input or parsed file content.
 * @returns the accepted preference.
 * @throws {Error} when the value is not a preference record.
 */
function readPreference(value: unknown): DesktopPowerPreference {
  if (typeof value !== 'object' || value === null || !('preventSleep' in value)
    || typeof value.preventSleep !== 'boolean') throw new Error('desktop power: invalid preference')
  return { preventSleep: value.preventSleep }
}

/** Blocker and window-owned claims held by this application. */
export interface DesktopPower {
  /** Release every blocker and stop observing windows; safe to call twice. */
  dispose(): void
}

/**
 * Install the power preference file and its system-sleep blocker for this window.
 * @param getWindow - current local application window; shell pages and subframes cannot set the preference.
 * @param userData - Electron-owned userData directory, never a Renderer-supplied path.
 * @returns the installed blocker owner.
 */
export function installDesktopPower(getWindow: () => BrowserWindow | undefined, userData: string): DesktopPower {
  const path = join(userData, 'power.json')
  const claims = new Map<number, { webContents: WebContents; dispose: () => void }>()
  let preference: DesktopPowerPreference = DEFAULT_PREFERENCE
  let blocker: number | undefined
  let disposed = false

  const release = (): void => {
    if (blocker === undefined) return
    if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker)
    blocker = undefined
  }

  /** Hold one blocker while the preference allows it and any window still claims it. */
  const sync = (): void => {
    const wanted = preference.preventSleep && claims.size > 0
    if (!wanted) { release(); return }
    if (blocker !== undefined && powerSaveBlocker.isStarted(blocker)) return
    blocker = powerSaveBlocker.start('prevent-app-suspension')
  }

  const load = async (): Promise<void> => {
    try {
      preference = readPreference(JSON.parse(await readFile(path, 'utf8')))
    } catch (error) {
      // Absent on first run, and an unreadable or invalid file must not block startup.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('desktop power: ignoring an unreadable power preference', error)
      }
    }
    sync()
  }
  // Claims can arrive before the first read finishes; sync() re-reads the preference when it lands.
  const loaded = load()

  /**
   * Reject anything that is not the application's own top frame.
   * @param event - IPC caller.
   * @returns the calling window.
   */
  const assertOwner = (event: IpcMainInvokeEvent): BrowserWindow => {
    const window = getWindow()
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('desktop power: rejected IPC from an unowned renderer')
    }
    assertDesktopSender(event, ['app'])
    return window
  }

  const snapshot = (): DesktopPowerSnapshot => ({ preference })

  ipcMain.handle(DESKTOP_IPC.powerGet, async (event) => {
    assertOwner(event)
    await loaded
    return snapshot()
  })

  ipcMain.handle(DESKTOP_IPC.powerSet, async (event, value: unknown) => {
    assertOwner(event)
    const next = readPreference(value)
    await loaded
    // Persist before publishing: a failed write must not leave a preference this application acts on but loses on restart.
    await writeFileAtomic(path, `${JSON.stringify(next)}\n`, { mode: 0o600, dirMode: 0o700 })
    preference = next
    sync()
    return snapshot()
  })

  ipcMain.handle(DESKTOP_IPC.powerBusy, async (event, active: unknown) => {
    assertOwner(event)
    if (typeof active !== 'boolean') throw new Error('desktop power: activity must be a boolean')
    await loaded
    if (disposed) return false
    const id = event.sender.id
    const held = claims.get(id)
    if (active && held === undefined) {
      const webContents = event.sender
      // Navigation and renderer loss revoke the claim: a reloaded or crashed page has stated nothing yet.
      const drop = (): void => {
        claims.delete(id)
        sync()
      }
      webContents.once('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) drop()
      })
      webContents.once('render-process-gone', drop)
      webContents.once('destroyed', drop)
      claims.set(id, { webContents, dispose: () => {
        webContents.off('did-start-navigation', drop)
        webContents.off('render-process-gone', drop)
        webContents.off('destroyed', drop)
      } })
    } else if (!active && held !== undefined) {
      held.dispose()
      claims.delete(id)
    }
    sync()
    return blocker !== undefined
  })

  return {
    dispose() {
      disposed = true
      for (const claim of claims.values()) claim.dispose()
      claims.clear()
      // The blocker must not outlive the application that started it.
      release()
      for (const channel of [DESKTOP_IPC.powerGet, DESKTOP_IPC.powerSet, DESKTOP_IPC.powerBusy]) {
        ipcMain.removeHandler(channel)
      }
    },
  }
}
