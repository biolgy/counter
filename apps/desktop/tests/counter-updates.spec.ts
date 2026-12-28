import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { selectRelease, signedHash } from '../src/updater/releases.ts'
import { resolveDesktopBuildVersion } from '../scripts/desktop-build-version.mjs'

function release(version: string) {
  return { tag_name: 'v' + version, draft: false, prerelease: version.includes('-'), assets: [
    'SHA256SUMS.txt', 'SHA256SUMS.txt.sig', `counter-${version}-mac-arm64-unsigned.zip`, `counter-${version}-win-x64-unsigned.exe`,
  ].map(name => ({ name, size: 999, state: 'uploaded' })) }
}

describe('Counter updates', () => {
  const list = [release('1.0.0'), release('1.1.0-beta.10'), release('1.1.0-beta.2'), { ...release('2.0.0'), draft: true },
    { ...release('3.0.0'), assets: [] }]
  it('uses SemVer, platform and channel, skips incomplete and draft releases', () => {
    expect(selectRelease(list, '0.9.0', 'stable', 'win32', 'x64')?.name).toBe('counter-1.0.0-win-x64-unsigned.exe')
    expect(selectRelease(list, '1.0.0', 'beta', 'darwin', 'arm64')?.version).toBe('1.1.0-beta.10')
    expect(selectRelease(list, '1.0.0', 'stable', 'darwin', 'arm64')).toBeUndefined()
    expect(selectRelease(list, '0.9.0', 'beta', 'darwin', 'x64')).toBeUndefined()
    expect(selectRelease(list, '4.0.0', 'beta', 'win32', 'x64')).toBeUndefined()
  })
  it('requires a signed checksum for the exact target', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const hash = 'a'.repeat(64)
    const manifest = Buffer.from(hash + '  foo.zip\n')
    const sig = sign(null, manifest, privateKey)
    expect(signedHash(manifest, sig, 'foo.zip', key)).toBe(hash)
    expect(() => signedHash(manifest, sig, 'bar.zip', key)).toThrow()
    expect(() => signedHash(Buffer.from(hash + '  bar.zip\n'), sig, 'bar.zip', key)).toThrow()
  })
  it('keeps release tag and desktop version aligned', () => {
    expect(resolveDesktopBuildVersion({ COUNTER_RELEASE_TAG: 'v1.0.0', DSH_DESKTOP_BUILD_VERSION: '1.0.0' }, '0.3.0-rc.1')).toBe('1.0.0')
  })
})
