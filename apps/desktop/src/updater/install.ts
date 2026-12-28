import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { COUNTER_APP_IDENTITY } from '../counter-paths.ts'

const run = promisify(execFile)

// Fixed commands only. Never interpolate paths or release metadata into shell source.
// Keep both bundles on the same volume. Restore on launch failure or early process exit.
export const swap = `
set -eu
old=$1
app=$2
dir=$3
ack=$4
for i in $(seq 1 120); do
  if ! kill -0 "$old" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$old" 2>/dev/null; then exit 1; fi
mv "$app" "$dir/previous.app" || exit 1
restore() {
  if [ -d "$app" ]; then mv "$app" "$dir/failed.app"; fi
  mv "$dir/previous.app" "$app"
  /usr/bin/open "$app"
}
if ! mv "$dir/Counter.app" "$app"; then restore; exit 1; fi
/usr/bin/open -W "$app" &
launcher=$!
for i in $(seq 1 120); do
  if [ -f "$ack" ]; then
    rm -rf "$dir/previous.app"
    rmdir "$dir" || true
    exit 0
  fi
  sleep 1
  if ! kill -0 "$launcher" 2>/dev/null && [ ! -f "$ack" ]; then restore; exit 1; fi
done
`

/** Stage before quitting so read-only locations or invalid packages leave the current app running. */
export async function stageMac(file: string, version: string, ack: string): Promise<{ launch(): void; discard(): Promise<void> }> {
  const app = resolve(dirname(process.execPath), '../..') // executable is in Counter.app/Contents/MacOS
  if (!app.endsWith('.app') || app.startsWith('/Volumes/') || app.includes('/AppTranslocation/')) throw new Error('Move Counter into Applications first')
  const dir = await mkdtemp(join(dirname(app), '.counter-update-'))
  const discard = () => rm(dir, { recursive: true, force: true })
  try {
    await run('/usr/bin/ditto', ['-x', '-k', file, dir])
    const next = join(dir, 'Counter.app')
    const field = async (key: string) => (await run('/usr/libexec/PlistBuddy',
      ['-c', 'Print :' + key, join(next, 'Contents/Info.plist')])).stdout.trim()
    if (await field('CFBundleIdentifier') !== COUNTER_APP_IDENTITY.appId || await field('CFBundleShortVersionString') !== version
      || await field('CFBundleExecutable') !== basename(process.execPath)) throw new Error('Wrong app or version')
    const bin = join(next, 'Contents/MacOS', basename(process.execPath))
    if (!(await stat(bin)).isFile()) throw new Error('Missing executable')
    await run('/usr/bin/lipo', ['-verify_arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', bin])
    await run('/usr/bin/codesign', ['--verify', next])
    await rm(ack, { force: true })
    return { discard, launch() {
      spawn('/bin/sh', ['-c', swap, 'counter-update', String(process.pid), app, dir, ack],
        { detached: true, stdio: 'ignore', cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }).unref()
    } }
  } catch (error) {
    await discard()
    throw error
  }
}
