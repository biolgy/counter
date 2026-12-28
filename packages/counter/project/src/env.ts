/** Counter runtime-home environment aliases shared by Host services. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Environment variable names shared by Counter launch scripts and Host services. */
export const COUNTER_ENV = {
  home: 'COUNTER_HOME',
  runtimeHome: 'COUNTER_RUNTIME_HOME',
  legacyRuntimeHome: 'DSH_HOME',
  workspaceRoot: 'COUNTER_WORKSPACE_ROOT',
  desktopUserData: 'COUNTER_DESKTOP_USER_DATA_DIR',
  legacyDesktopUserData: 'DSH_DESKTOP_USER_DATA_DIR',
} as const

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve the Counter runtime home from the environment.
 * Prefers canonical `COUNTER_RUNTIME_HOME`, then legacy `DSH_HOME`, ignoring blank overrides.
 * @param env - Environment variables snapshot.
 * @returns Normalized absolute runtime home, or undefined when neither variable is set.
 */
export function resolveCounterRuntimeHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const name of [COUNTER_ENV.runtimeHome, COUNTER_ENV.legacyRuntimeHome]) {
    const value = env[name]?.trim()
    if (value !== undefined && value !== '') return resolve(expandHome(value))
  }
  return undefined
}

/**
 * Resolve a Host data file under the Counter runtime home, or `~/.counter` when no runtime home is configured.
 * @param fileName - Direct child file name within the runtime home.
 * @param env - Environment variables snapshot.
 * @returns Absolute path of the data file.
 */
export function resolveCounterDataFilePath(fileName: string, env: NodeJS.ProcessEnv = process.env): string {
  if (fileName === '' || fileName === '.' || fileName === '..' || fileName.includes('/') || fileName.includes('\\')) {
    throw /* plain-error: invalid caller-supplied data file name is a configuration error */ new Error(`Invalid Counter data file name: ${fileName}`)
  }
  return join(resolveCounterRuntimeHome(env) ?? join(homedir(), '.counter'), fileName)
}
