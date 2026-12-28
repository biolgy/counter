/** Enforce attached directory read-only settings on local processes and their descendants. */
import { execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'

/** Build argv without interpolating file names into shell commands or sandbox source. */
export function guardMounts(
  executable: string, args: readonly string[], roots: readonly string[] = [],
): [string, string[]] {
  if (!roots.length) return [executable, [...args]]
  const paths = [...new Set(roots.map((root) => {
    if (!isAbsolute(root) || realpathSync(root) !== root) throw new Error('Read-only folder changed. Refresh the workspace.')
    return root
  }))]
  if (process.platform === 'darwin') {
    const params = paths.flatMap((path, i) => ['-D', 'FOLDER_' + String(i) + '=' + path])
    const filters = paths.map((_, i) => '(subpath (param "FOLDER_' + String(i) + '"))').join(' ')
    return ['/usr/bin/sandbox-exec', [...params, '-p', '(version 1)(allow default)(deny file-write* ' + filters + ')', executable, ...args]]
  }
  if (process.platform === 'linux' && existsSync('/usr/bin/bwrap')) {
    return ['/usr/bin/bwrap', ['--bind', '/', '/', ...paths.flatMap(path => ['--ro-bind', path, path]), '--', executable, ...args]]
  }
  throw new Error('Cannot enforce read-only workspace folders for this process. A compatible sandbox is required.')
}

/** Commands run in their own POSIX process group so a shell cannot orphan its running test or build on cancellation. */
export function stopCommandGroup(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try {
      const tool = win32.join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32', 'taskkill.exe')
      execFileSync(tool, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 })
      return
    } catch { /* The parent may have already exited. */ }
    child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/** Keep revocation active across bootstrap, turns and idle pool leases. */
export function bindProcessGrant(child: ChildProcess, grant?: AbortSignal): void {
  if (!grant) return
  const revoke = () => { stopCommandGroup(child) }
  if (grant.aborted) {
    revoke()
    return
  }
  grant.addEventListener('abort', revoke, { once: true })
  child.once('exit', () => { grant.removeEventListener('abort', revoke) })
}
