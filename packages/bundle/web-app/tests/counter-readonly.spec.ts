import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { guardMounts } from '../src/counter-mount-guard.ts'

it('blocks child-process writes through a symlink while allowing writes to a sibling workspace', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'counter-guard-')))
  try {
    const locked = mkdtempSync(join(root, '只读 folder '))
    const file = join(locked, 'data')
    writeFileSync(file, 'original')
    if (process.platform !== 'darwin' && !(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))) {
      expect(() => guardMounts(process.execPath, [], [locked])).toThrow(/sandbox/u)
      return
    }
    symlinkSync(locked, join(root, 'link'), 'dir')
    const script = 'printf ok > allowed && (cat link/data && ! (printf changed > link/data) && ! (printf new > link/new))'
    const [cmd, args] = guardMounts('/bin/sh', ['-c', script], [locked])
    expect(execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toBe('original')
    expect(readFileSync(file, 'utf8')).toBe('original')
    expect(existsSync(join(locked, 'new'))).toBe(false)
    expect(readFileSync(join(root, 'allowed'), 'utf8')).toBe('ok')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
