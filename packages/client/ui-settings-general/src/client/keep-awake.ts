/** Desktop keep-awake controller: one persisted preference mirrored onto one native system-sleep blocker. */
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { DesktopPowerApi } from '../types.ts'

/**
 * Whether any Session this Host reports is still working.
 * @param status - the Session status table.
 * @returns true while at least one Session runs.
 */
function anyRunning(status: SessionStatusSnapshot): boolean {
  for (const entry of status.values()) {
    if (entry.running === true) return true
  }
  return false
}

/** The state the Settings row renders. */
export interface KeepAwakeSnapshot {
  /** Persisted preference: keep the machine awake while work runs. */
  readonly preventSleep: boolean
  /** Whether a Session is running right now. */
  readonly busy: boolean
  /** Whether the Desktop shell currently holds the system-sleep blocker for this window. */
  readonly holding: boolean
}

/** Preference writer plus the observable the Settings row reads. */
export interface KeepAwake extends ObservableSnapshot<KeepAwakeSnapshot> {
  /**
   * Persist and apply a preference change.
   * @param preventSleep - next preference.
   * @returns after the shell accepted the write; a rejection leaves the stored preference in place.
   */
  setPreventSleep(preventSleep: boolean): Promise<void>
  /** Drop every subscription and release this window's claim on the blocker. */
  dispose(): void
}

/**
 * Follow the Host Session status table and mirror it onto the native power blocker, so the blocker tracks running work
 * rather than the Settings panel being open.
 * @param status - the `uiSession.sessionStatus` table.
 * @param bridge - Desktop power operations; absent outside the packaged application.
 * @returns the observable and its preference writer.
 */
export function createKeepAwake(status: ObservableSnapshot<SessionStatusSnapshot>, bridge: DesktopPowerApi): KeepAwake {
  const listeners = new Set<() => void>()
  let snapshot: KeepAwakeSnapshot = { preventSleep: false, busy: anyRunning(status.getSnapshot()), holding: false }
  // The last value handed to the shell; `undefined` also marks "retry after a rejection".
  let requested: boolean | undefined
  // Writes run in issue order, so the last one always describes the newest state.
  let queue: Promise<void> = Promise.resolve()
  let written = false

  const publish = (next: KeepAwakeSnapshot): void => {
    if (next.preventSleep === snapshot.preventSleep && next.busy === snapshot.busy
      && next.holding === snapshot.holding) return
    snapshot = next
    notifySubscribers(listeners, '[keep-awake] state')
  }

  const reconcile = (): void => {
    const wanted = snapshot.preventSleep && snapshot.busy
    if (wanted === requested) return
    requested = wanted
    queue = queue.then(async () => {
      try {
        publish({ ...snapshot, holding: await bridge.setBusy(wanted) })
      } catch (error) {
        // A closing window is the normal cause; a later change retries from scratch.
        requested = undefined
        console.warn('[keep-awake] could not change the system-sleep blocker', error)
      }
    })
  }

  void bridge.get().then(({ preference }) => {
    // A toggle that already reached the shell is newer than this read.
    if (!written) publish({ ...snapshot, preventSleep: preference.preventSleep })
    reconcile()
  }, (error: unknown) => {
    // Stay off; the row keeps offering the toggle, and a write can still succeed.
    console.warn('[keep-awake] could not read the stored power preference', error)
  })

  const unsubscribe = status.subscribe(() => {
    publish({ ...snapshot, busy: anyRunning(status.getSnapshot()) })
    reconcile()
  })

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async setPreventSleep(preventSleep) {
      const accepted = await bridge.set({ preventSleep })
      written = true
      publish({ ...snapshot, preventSleep: accepted.preference.preventSleep })
      reconcile()
    },
    dispose() {
      unsubscribe()
      listeners.clear()
      if (!snapshot.holding) return
      snapshot = { ...snapshot, holding: false }
      // The shell also drops this window's claim when the document navigates or its renderer goes away.
      queue = queue.then(async () => {
        try {
          await bridge.setBusy(false)
        } catch (error) {
          console.warn('[keep-awake] could not release the system-sleep blocker', error)
        }
      })
    },
  }
}
