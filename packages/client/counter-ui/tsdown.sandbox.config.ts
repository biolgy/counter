import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { UserConfig } from 'tsdown'

const sandbox: UserConfig = {
  entry: { 'sandbox-runtime': 'src/sandbox-runtime.ts' },
  format: ['iife'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'lib',
  minify: true,
  sourcemap: false,
  dts: false,
  clean: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  plugins: [{
    name: 'counter-sandbox-theme',
    resolveId(id) {
      return id === './client/styles/counter-ui.css?inline' ? '\0counter-sandbox-theme' : null
    },
    async load(id) {
      if (id !== '\0counter-sandbox-theme') return null
      const file = resolve(import.meta.dirname, 'src/client/styles/counter-ui.css')
      this.addWatchFile(file)
      const [{ default: postcss }, { default: tailwindcss }] = await Promise.all([
        import('postcss'),
        import('@tailwindcss/postcss'),
      ])
      const result = await postcss([tailwindcss({ base: import.meta.dirname })])
        .process(await readFile(file, 'utf8'), { from: file })
      for (const message of result.messages) {
        if (message.type === 'dependency' && typeof message.file === 'string') this.addWatchFile(message.file)
      }
      return 'export default ' + JSON.stringify(result.css)
    },
  }],
  deps: {
    alwaysBundle: [/^react($|\/)/, /^react-dom($|\/)/, /^scheduler($|\/)/, /^lucide-react($|\/)/, /^(radix-ui|clsx|class-variance-authority|tailwind-merge)$/],
    onlyBundle: false,
  },
}

export default sandbox
