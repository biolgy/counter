import { verify } from 'node:crypto'
import { gt, prerelease, valid } from 'semver'
import { releaseKey } from './key.ts'

export const repository = 'biolgy/counter'
export const endpoint = `https://api.github.com/repos/${repository}/releases?per_page=100`
export const publicRelease = `https://github.com/${repository}/releases`
export type Channel = 'stable' | 'beta'
export interface Candidate {
  version: string
  name: string
  notes: string
  size: number
}

/** Derive all URLs locally. Release descriptions and asset URLs are untrusted input. */
export function selectRelease(rows: unknown, current: string, channel: Channel, platform: string, arch: string): Candidate | undefined {
  if (!Array.isArray(rows)) throw new Error('Invalid GitHub release list')
  const target = platform === 'darwin' && (arch === 'arm64' || arch === 'x64')
    ? `mac-${arch}-unsigned.zip` : platform === 'win32' && arch === 'x64' ? 'win-x64-unsigned.exe' : undefined
  if (!target) return undefined
  let best: Candidate | undefined
  for (const row of rows) {
    if (row?.draft !== false || typeof row.tag_name !== 'string' || !Array.isArray(row.assets)) continue
    const version = row.tag_name.slice(1)
    if (!/^v\d+\.\d+\.\d+(-beta\.\d+)?$/u.test(row.tag_name) || valid(version) !== version
      || (channel === 'stable' && (row.prerelease || prerelease(version))) || !gt(version, best?.version ?? current)) continue
    const name = `counter-${version}-${target}`
    const assets = row.assets.filter((a: { state?: string }) => a?.state === 'uploaded')
    const find = (file: string) => assets.find((a: { name: string }) => a.name === file)
    const size = find(name)?.size
    if (!find('SHA256SUMS.txt') || !find('SHA256SUMS.txt.sig') || !Number.isSafeInteger(size) || size <= 0 || size > 2 ** 30) continue
    best = { version, name, size, notes: typeof row.body === 'string' ? row.body.slice(0, 5000) : '' }
  }
  return best
}

export function signedHash(manifest: Buffer, signature: Buffer, name: string, key: string = releaseKey): string {
  if (signature.length !== 64 || !verify(null, manifest, key, signature)) throw new Error('Invalid release signature')
  const rows = manifest.toString('utf8').split('\n').filter(line => line.slice(64) === '  ' + name)
  const hash = rows[0]?.slice(0, 64)
  if (rows.length !== 1 || !hash || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error('Missing signed checksum')
  return hash
}
