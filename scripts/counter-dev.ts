/** Run the desktop development entry with Counter-owned host and Electron data. */
import { prepareCounterHome } from './counter-paths.ts'

prepareCounterHome('dev')
process.env.DSH_DESKTOP_OPEN_DEVTOOLS ??= '0'

// Resolve the data directories before any desktop code reads the environment.
await import('../apps/desktop/scripts/dev.ts')
