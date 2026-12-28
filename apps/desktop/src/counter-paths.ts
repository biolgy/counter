/**
 * Counter application identity and isolated user-data path resolution (P2.1).
 * Never reads or migrates the default Harness home (`~/.dsh`).
 * @module counter-paths
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Stable Counter application identity constants. */
export const COUNTER_APP_IDENTITY = {
  appId: 'app.counter.desktop',
  productName: 'Counter',
  protocol: 'counter',
  homeEnvVar: 'COUNTER_HOME',
  workspaceRootEnvVar: 'COUNTER_WORKSPACE_ROOT',
  runtimeHomeEnvVar: 'COUNTER_RUNTIME_HOME',
  desktopUserDataEnvVar: 'COUNTER_DESKTOP_USER_DATA_DIR',
  legacyRuntimeHomeEnvVar: 'DSH_HOME',
  legacyDesktopUserDataEnvVar: 'DSH_DESKTOP_USER_DATA_DIR',
} as const

/** Complete set of Counter-owned directories for one installation mode. */
export interface CounterPaths {
  readonly home: string
  readonly database: string
  readonly runtimeHome: string
  readonly desktopUserData: string
  readonly projectsDir: string
  readonly cacheDir: string
  readonly logsDir: string
}

/**
 * Resolve default Counter user-data root for the given environment mode.
 * @param mode - Runtime mode (`dev`, `test`, or `prod`).
 * @param env - Environment variables snapshot.
 * @returns Absolute root directory owned exclusively by Counter.
 */
export function resolveCounterHome(
  mode: 'dev' | 'test' | 'prod' = 'dev',
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[COUNTER_APP_IDENTITY.homeEnvVar]?.trim()
  if (override !== undefined && override !== '') {
    return isAbsolute(override) ? override : resolve(override)
  }
  let base = env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share')
  if (process.platform === 'darwin') base = join(homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') base = env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  const folder = { prod: 'Counter', test: 'Counter-Test', dev: 'Counter-Dev' }[mode]
  return join(base, folder)
}

/**
 * Resolve all Counter data subdirectories from a root home directory.
 * @param home - Root Counter user-data directory.
 * @returns Counter path layout for the selected installation.
 */
export function resolveCounterPaths(home: string = resolveCounterHome()): CounterPaths {
  const root = resolve(home)
  return {
    home: root,
    database: join(root, 'runtime', 'counter.db'),
    runtimeHome: join(root, 'runtime'),
    desktopUserData: join(root, 'desktop-data'),
    projectsDir: join(root, 'projects'),
    cacheDir: join(root, 'cache'),
    logsDir: join(root, 'logs'),
  }
}

/**
 * Resolve per-project storage directories outside the user's working repository.
 * @param paths - Resolved Counter paths.
 * @param projectId - Stable opaque project identifier.
 * @returns Project-scoped asset, design, artifact, and index directories.
 */
export function resolveCounterProjectPaths(paths: CounterPaths, projectId: string): {
  readonly root: string
  readonly assets: string
  readonly designs: string
  readonly artifacts: string
  readonly indexes: string
} {
  if (projectId === '' || projectId.includes('/') || projectId.includes('\\') || projectId.includes('..')) {
    throw new Error(`Invalid Counter projectId: ${projectId}`)
  }
  const root = join(paths.projectsDir, projectId)
  return {
    root,
    assets: join(root, 'assets'),
    designs: join(root, 'designs'),
    artifacts: join(root, 'artifacts'),
    indexes: join(root, 'indexes'),
  }
}

/**
 * Prepare isolated storage before Electron locks its profile or the Host starts.
 * @param mode - Development or installed app.
 * @param env - Environment inherited by the private Host process.
 * @returns Prepared Counter directories.
 */
export function prepareCounterHome(mode: 'dev' | 'prod', env: NodeJS.ProcessEnv = process.env): CounterPaths {
  const paths = resolveCounterPaths(resolveCounterHome(mode, env))
  for (const dir of [paths.home, paths.runtimeHome, paths.desktopUserData, paths.projectsDir, paths.cacheDir, paths.logsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  env[COUNTER_APP_IDENTITY.homeEnvVar] = paths.home
  env[COUNTER_APP_IDENTITY.workspaceRootEnvVar] = join(paths.home, 'workspaces')
  env[COUNTER_APP_IDENTITY.runtimeHomeEnvVar] = paths.runtimeHome
  env[COUNTER_APP_IDENTITY.desktopUserDataEnvVar] = paths.desktopUserData
  env[COUNTER_APP_IDENTITY.legacyRuntimeHomeEnvVar] = paths.runtimeHome
  env[COUNTER_APP_IDENTITY.legacyDesktopUserDataEnvVar] = paths.desktopUserData
  return paths
}
