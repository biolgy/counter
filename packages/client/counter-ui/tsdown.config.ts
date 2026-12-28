import { copyFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'
import sandbox from './tsdown.sandbox.config.ts'

const require = createRequire(import.meta.url)

const config = clientBundle(
  import.meta.dirname,
  ['src/index.js'],
  { companions: [sandbox] },
) as (inlineConfig: Pick<UserConfig, 'env'>) => UserConfig[]

export default (inlineConfig: Pick<UserConfig, 'env'>): UserConfig[] => {
  const configs = config(inlineConfig)
  const target = configs.at(-1)
  if (target !== undefined) {
    target.plugins = [
      ...(Array.isArray(target.plugins) ? target.plugins : target.plugins ? [target.plugins] : []),
      {
        name: 'counter-copy-mermaid-runtime',
        async closeBundle() {
          const source = require.resolve('mermaid/dist/mermaid.min.js')
          const dest = join(import.meta.dirname, 'lib/assets/mermaid.min.js')
          await mkdir(dirname(dest), { recursive: true })
          await copyFile(source, dest)
        },
      },
    ]
  }
  return configs
}
