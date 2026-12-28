import { readFile, writeFile } from 'node:fs/promises'
import sharp from 'sharp'

const resource = name => new URL('../resources/' + name, import.meta.url)
const svg = await readFile(resource('icon.svg'))
const raster = size => sharp(svg).resize(size).png().toBuffer()
const png = await raster(1024)
await writeFile(resource('icon.png'), png)
for (const target of ['macos', 'windows']) {
  await writeFile(resource('icon-' + target + '.svg'), svg)
  await writeFile(resource('icon-' + target + '.png'), png)
}

// ICNS uses big-endian lengths including each chunk's eight-byte header.
function chunk(type, payload) {
  const header = Buffer.alloc(8)
  header.write(type)
  header.writeUInt32BE(8 + payload.length, 4)
  return Buffer.concat([header, payload])
}
const sizes = { icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512 }
const entries = await Promise.all(Object.entries(sizes).map(async ([type, size]) => chunk(type, await raster(size))))
await writeFile(resource('counter.icns'), chunk('icns', Buffer.concat(entries)))
