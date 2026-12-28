/** Report Counter's declared workspace dependencies and composed plugin rows without starting Electron. */
import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bundlePatchPaths, composeEntries, loadOverlayPatches } from '../packages/boot/app-boot/src/index.ts'
import { CONNECTOR_BUNDLES, ON_DEMAND_BUNDLES, OPTIONAL_BUNDLES, PROFILE_TEMPLATES } from '../packages/util/official-bundles/src/bundles.ts'
import { readWorkspaceManifests, type WorkspaceManifest } from './check-workspace-constraints.ts'
import { collectRuntimeSourcePackageUses } from './source-parse-uses.ts'

const root = resolve(import.meta.dirname, '..')
const packages = new Map<string, WorkspaceManifest>()
for (const pkg of readWorkspaceManifests(root)) {
  if (pkg.manifest.name !== undefined) packages.set(pkg.manifest.name, pkg)
}

function workspace(name: string): WorkspaceManifest {
  const pkg = packages.get(name)
  if (!pkg) throw new Error(`Unknown Counter workspace: ${name}`)
  return pkg
}

function bundle(name: string) {
  const pkg = workspace(name)
  const definition = pkg.manifest.dsh?.bundle
  if (!definition) throw new Error(`Missing bundle definition: ${name}`)
  return bundlePatchPaths(resolve(root, pkg.dir), definition).map(path => loadOverlayPatches('counter', path))
}

function productionInputs({ manifest }: WorkspaceManifest): string[] {
  return Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })
    .filter(child => packages.has(child))
}

function dependencies(roots: readonly string[]): Set<string> {
  const seen = new Set(roots)
  for (const name of seen) {
    for (const child of productionInputs(workspace(name))) seen.add(child)
  }
  return seen
}

// Desktop profile composition mirrors apps/desktop/src/project-manager.ts.
const renderer = PROFILE_TEMPLATES.web
if (!renderer) throw new Error('Missing desktop renderer bundles')
const shared = renderer.bundles.flatMap(bundle)
const host = '@deepseek-ai/dsh-desktop-host'
const desktopEntries = composeEntries([...shared, ...bundle(host)])
/** Workspace packages reachable through production dependencies of the desktop and its renderer. */
export const desktopDeps: ReadonlySet<string> = dependencies([...renderer.bundles, host, '@deepseek-ai/dsh-desktop', '@deepseek-ai/dsh'])

function inventory(entries: typeof desktopEntries) {
  const plugins = entries.map(({ id, name }) => ({ id, name }))
  const disabled: string[] = []
  const conditional: string[] = []
  const clients = new Set<string>()
  for (const row of entries) {
    if (row.disabled === true) {
      disabled.push(row.id)
      continue
    }
    if (row.disabled !== undefined && row.disabled !== false) conditional.push(row.id)
    if (row.name === '@counter/ui' || row.name.startsWith('@deepseek-ai/dsh-client-')) clients.add(row.name)
  }
  return { plugins, disabled, conditional, clients: [...clients].sort() }
}

/** Default Counter profile rows before evaluating conditional plugins or user overrides. */
export const profiles = { desktop: inventory(desktopEntries) }

// Source imports can pull a development dependency into a desktop renderer or main process.
function sourceConsumers() {
  const consumers = new Map<string, string[]>()
  for (const name of desktopDeps) {
    const { dir, manifest } = workspace(name)
    const candidates = Object.keys(manifest.devDependencies ?? {})
      .filter(child => packages.has(child) && !desktopDeps.has(child))
    if (!candidates.length) continue
    for (const file of globSync('src/**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}', { cwd: resolve(root, dir) })) {
      if (file.endsWith('.d.ts')) continue
      const path = dir + '/' + file.replaceAll('\\', '/')
      const imports = collectRuntimeSourcePackageUses(path, readFileSync(resolve(root, path), 'utf8'))
      for (const child of candidates) {
        if (!imports.has(child)) continue
        const files = consumers.get(child) ?? []
        files.push(path)
        consumers.set(child, files)
      }
    }
  }
  return consumers
}

function report() {
  const consumers = sourceConsumers()
  const extensionDeps = dependencies([...CONNECTOR_BUNDLES, ...ON_DEMAND_BUNDLES, ...OPTIONAL_BUNDLES])
  const desktopHost = dependencies(['@deepseek-ai/dsh', host])
  const workspaces = [...packages].map(([name, { dir, manifest }]) => {
    const source = globSync('src/**/*.{tsx,css}', { cwd: resolve(root, dir) })
    return {
      buildInputs: Object.keys(manifest.devDependencies ?? {}).filter(child => packages.has(child)),
      dependencies: productionInputs({ dir, manifest }),
      desktopHost: desktopHost.has(name),
      extension: extensionDeps.has(name),
      outsideClosureImports: consumers.get(name)?.sort() ?? [],
      name, dir, desktop: desktopDeps.has(name),
      tsx: source.filter(path => path.endsWith('.tsx')).length,
      css: source.filter(path => path.endsWith('.css')).length,
    }
  })
  console.log(JSON.stringify({ profiles, workspaces }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) report()
