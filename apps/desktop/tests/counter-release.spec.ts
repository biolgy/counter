import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import sharp from 'sharp'
import { resolveCounterHome } from '../src/counter-paths.ts'
import { TRAY_ICON_SIZES, unpackIco } from '../scripts/render-tray-icon.ts'

it('isolates a fresh installation from the development profile and honors an explicit home', () => {
  expect(resolveCounterHome('prod', {})).not.toBe(resolveCounterHome('dev', {}))
  const root = join(import.meta.dirname, '全新 Counter')
  expect(resolveCounterHome('prod', { COUNTER_HOME: root })).toBe(root)
})

it('ships the same vector and native icon across packaged and development builds', async () => {
  const read = (name: string) => readFileSync(join(import.meta.dirname, '../resources', name))
  const svg = read('icon.svg')
  const png = read('icon.png')
  expect(await sharp(png).metadata()).toMatchObject({ width: 1024, height: 1024, hasAlpha: true })
  for (const platform of ['macos', 'windows']) {
    expect(read('icon-' + platform + '.svg').equals(svg)).toBe(true)
    expect(read('icon-' + platform + '.png').equals(png)).toBe(true)
  }
  const icns = read('counter.icns')
  expect(icns.toString('ascii', 0, 4)).toBe('icns')
  expect(icns.readUInt32BE(4)).toBe(icns.length)
  expect(icns.includes(png)).toBe(true)
  expect(unpackIco(read('tray-windows.ico')).map(icon => icon.size)).toEqual(TRAY_ICON_SIZES)
})
