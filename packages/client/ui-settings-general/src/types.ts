/**
 * Electron bridge declarations shared by the Settings row and the Desktop shell.
 * The Renderer never receives Electron objects or arbitrary IPC, only these
 * semantic operations, and only on the trusted application frame.
 */

/** Device-local power preference; it belongs to this Desktop installation, not to the shared Host. */
export interface DesktopPowerPreference {
  /** Keep the machine awake while at least one Session is running. */
  readonly preventSleep: boolean
}

/** Preference as the Desktop shell currently holds it. */
export interface DesktopPowerSnapshot {
  /** The stored preference, already validated by the shell. */
  readonly preference: DesktopPowerPreference
}

/** Desktop-owned power operations exposed only to the trusted application frame. */
export interface DesktopPowerApi {
  /** @returns the stored preference; reading never starts a blocker. */
  get(): Promise<DesktopPowerSnapshot>
  /**
   * Persist a preference change for this installation.
   * @param preference - complete next preference.
   * @returns the accepted preference; a rejection means nothing was stored.
   */
  set(preference: DesktopPowerPreference): Promise<DesktopPowerSnapshot>
  /**
   * Declare whether this window currently needs the machine awake. The shell holds one blocker while any window asks
   * for one and the preference allows it, and drops this window's claim when the document navigates away or its
   * renderer goes away.
   * @param active - whether work is running in the calling window.
   * @returns whether the shell now holds the system-sleep blocker.
   */
  setBusy(active: boolean): Promise<boolean>
}

export type UpdateAction = 'status' | 'check' | 'download' | 'install' | 'enable' | 'disable' | 'stable' | 'beta' | 'manual'
export interface UpdateSnapshot {
  current: string
  channel: 'stable' | 'beta'
  automatic: boolean
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
  checked: number
  progress: number
  next?: { version: string; size: number; notes: string } | undefined
  message?: string | undefined
}
export type DesktopUpdater = (action: UpdateAction) => Promise<UpdateSnapshot>
