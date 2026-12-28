/** Deterministic desktop layout. Positions are view data and never become task metadata. */
import type { TimelineSnapshot, TimelineTaskNode } from '@counter/project'
import { links, statuses, type TimelineFocus, type TimelineTranslate } from './timeline-model.ts'

/** One selectable or structural object on a project map. */
export interface MapItem {
  id: string
  title: string
  caption: string
  kind: 'phase' | 'task' | 'asset' | 'package' | 'module'
  x: number
  y: number
  active?: boolean
  muted?: boolean
  alert?: boolean
  done?: boolean
  task?: string
}

/** Hierarchy, execution order and asset scope stay distinct even for the same endpoints. */
export interface ProjectMap {
  items: MapItem[]
  paths: Array<{ from: string; to: string; kind: 'branch' | 'requires' | 'rule'; active: boolean }>
}

const col = 276
const row = 96

/**
 * Reserve a separate row for each leaf, centering parents between the outer children.
 * @param data - Workspace snapshot.
 * @param focus - Selected task or immutable asset version.
 * @param t - Workspace labels.
 * @returns Left-to-right branches and independent evidence paths.
 */
export function planMap(data: TimelineSnapshot, focus: TimelineFocus | undefined, t: TimelineTranslate): ProjectMap {
  const map: ProjectMap = { items: [], paths: [] }
  const index = new Map(data.tasks.map(node => [node.task.id, node]))
  const nested = new Map<string, TimelineTaskNode[]>()
  const hit = new Set<string>()
  const branch = new Set<string>()
  for (const node of data.tasks) {
    const { id, parentId } = node.task
    if (parentId) {
      const group = nested.get(parentId) ?? []
      group.push(node)
      nested.set(parentId, group)
    }
    if (!focus || !('task' in focus ? focus.task === id
      : links(node).some(link => link.assetId === focus.asset && link.version === focus.version))) continue
    hit.add(id)
    let cursor: string | null = id
    while (cursor && !branch.has(cursor)) {
      branch.add(cursor)
      cursor = index.get(cursor)?.task.parentId ?? null
    }
  }
  let y = 0
  const visited = new Set<string>()
  const place = (node: TimelineTaskNode, depth: number, parent: string): number => {
    const task = node.task
    const id = 'task:' + task.id
    visited.add(task.id)
    const children = (nested.get(task.id) ?? []).filter(child => !visited.has(child.task.id))
    const center = children.map(child => place(child, depth + 1, id))
    const at = ((center[0] ?? y) + (center.at(-1) ?? y)) / 2
    if (children.length === 0) y += row
    const conflict = links(node).some(link => link.conflicts.length > 0)
    map.items.push({
      id, x: col * depth, y: at, kind: 'task', title: task.title, task: task.id,
      caption: t(conflict ? 'timelineConflict' : task.needsReview ? 'timelineTaskNeedsReview' : statuses[task.status]),
      alert: conflict || task.status === 'blocked' || task.needsReview, done: task.status === 'done',
      active: hit.has(task.id), muted: hit.size > 0 && !branch.has(task.id),
    })
    if (parent) map.paths.push({ from: parent, to: id, kind: 'branch', active: branch.has(task.id) })
    for (const dependency of task.dependsOn) {
      if (index.has(dependency)) map.paths.push({
        from: 'task:' + dependency, to: id, kind: 'requires', active: hit.has(task.id) || hit.has(dependency),
      })
    }
    return at
  }
  for (const phase of data.phases) {
    const roots = phase.tasks.filter(n => !n.task.parentId || !index.has(n.task.parentId))
    const id = 'phase:' + phase.key
    const rows = roots.map(node => place(node, 1, id))
    if (rows.length === 0 && phase.tasks.length) continue
    const at = ((rows[0] ?? y) + (rows.at(-1) ?? y)) / 2
    const active = roots.some(node => branch.has(node.task.id))
    map.items.push({
      id, x: 0, y: at, kind: 'phase', title: phase.label, muted: hit.size > 0 && !active,
      caption: t('timelinePhaseLabel') + '  ' + String(phase.doneCount) + ' / ' + String(phase.totalCount),
    })
    y += rows.length ? 28 : row
  }
  for (const node of data.tasks) if (!visited.has(node.task.id)) place(node, 1, '')
  if (focus && 'asset' in focus) {
    const asset = data.assets.find(a => a.id === focus.asset)
    const positions = map.items.filter(item => item.active).map(item => item.y)
    map.items.push({
      id: 'asset', kind: 'asset', title: asset?.versions.find(v => v.version === focus.version)?.title ?? asset?.title ?? focus.asset,
      caption: t('timelineZoneAssets') + '  ·  v' + String(focus.version), active: true,
      x: 0, y: (positions[0] ?? 0) - row,
    })
    // Keep a clear lane above the first match for the selected asset.
    const start = (positions[0] ?? 0) - row
    for (const item of map.items) if (item.id !== 'asset' && item.y < start + row) item.y -= 2 * row
    for (const task of hit) map.paths.push({ from: 'asset', to: 'task:' + task, kind: 'rule', active: true })
  }
  return map
}

/**
 * Resolve package names only when exactly one local manifest declares the dependency.
 * @param data - Recorded manifests and anchor groups.
 * @param t - Workspace labels.
 * @returns Local topology, retaining disconnected modules and cyclic dependencies.
 */
export function architectureMap(data: TimelineSnapshot, t: TimelineTranslate): ProjectMap {
  const packages = data.manifests ?? []
  const owners = new Map<string, string | null>()
  for (const pkg of packages) if (pkg.name) owners.set(pkg.name, owners.has(pkg.name) ? null : pkg.path)
  const map: ProjectMap = { items: [], paths: [] }
  const targets = new Set<string>()
  for (const pkg of packages) {
    for (const name of pkg.dependencies) {
      const path = owners.get(name)
      if (!path || path === pkg.path) continue
      targets.add(path)
      map.paths.push({ from: pkg.path, to: path, kind: 'requires', active: true })
    }
  }
  const counts = [0, 0]
  const position = (right: boolean): { x: number; y: number } => {
    const side = right ? 1 : 0
    const count = counts[side] ?? 0
    counts[side] = count + 1
    return { x: side * (col + 64), y: count * row }
  }
  packages.forEach((pkg, i) => {
    const isolated = !map.paths.some(path => path.from === pkg.path || path.to === pkg.path)
    map.items.push({
      id: pkg.path, kind: 'package', title: pkg.name ?? pkg.path, caption: pkg.path,
      ...position(isolated || targets.size === packages.length ? i % 2 === 1 : targets.has(pkg.path)),
    })
  })
  for (const group of data.modules) {
    const id = 'module:' + group.module
    const parents = new Set<string>()
    for (const anchor of group.anchors) {
      const path = anchor.path.replaceAll('\\', '/')
      const owner = packages.filter(pkg => path.startsWith(pkg.path.slice(0, -'package.json'.length)))
        .sort((a, b) => b.path.length - a.path.length)[0]
      if (owner) parents.add(owner.path)
    }
    for (const from of parents) map.paths.push({ from, to: id, kind: 'branch', active: false })
    const parent = map.items.find(item => parents.has(item.id))
    map.items.push({
      id, kind: 'module', title: group.module, alert: group.pendingCount > 0,
      caption: group.pendingCount ? t('timelineAnchorPending') + ' · ' + String(group.pendingCount)
        : t('timelineStatAnchors') + ' · ' + String(group.anchorCount),
      ...position(parent ? !parent.x : (counts[0] ?? 0) > (counts[1] ?? 0)),
    })
  }
  return map
}
