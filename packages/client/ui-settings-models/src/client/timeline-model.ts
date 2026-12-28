/** Read-only navigation and history projections for the desktop Timeline. */
import type { TaskStatus, TimelineSnapshot, TimelineTaskNode } from '@counter/project'
import type { ModelsKey } from './locales.ts'

/** Labels are resolved by the owning workspace. */
export type TimelineTranslate = (key: ModelsKey) => string
/** Detail routes always include a version when a historical link is followed. */
export type TimelineFocus = { task: string } | { asset: string; version: number }
/** Plan and evidence actions operate on the current project only. */
export interface TimelineView {
  data: TimelineSnapshot
  t: TimelineTranslate
  locate: (target: TimelineFocus) => void
  request: (text: string) => void
}

/** Task lifecycle labels, independent from acceptance evidence. */
export const statuses: Record<TaskStatus, ModelsKey> = {
  planned: 'timelineTaskStatusPlanned', running: 'timelineTaskStatusRunning', done: 'timelineTaskStatusDone',
  pending_review: 'timelineTaskStatusPendingReview', ready: 'timelineTaskStatusReady',
  blocked: 'timelineTaskStatusBlocked', cancelled: 'timelineTaskStatusCancelled',
}

/** Read the Host's effective constraints, retaining explicit bindings from older offline snapshots.
 * @param node - Project task.
 * @returns Versioned links and binding sources.
 */
export function links(node: TimelineTaskNode): NonNullable<TimelineTaskNode['links']> {
  return node.links ?? node.bindings.map(binding => ({
    assetId: binding.assetId, version: binding.assetVersion, origin: 'direct', source: node.task.id, conflicts: [],
  }))
}

/** One filterable record, with immutable references where present. */
export interface TimelineEntry {
  id: string
  at: string
  title: string
  summary: string
  kind: ModelsKey | 'Git'
  task?: string | undefined
  role?: string | undefined
  git?: string | undefined
  status?: string | undefined
  evidence?: string | undefined
  refs?: readonly string[] | undefined
  target?: TimelineFocus | undefined
  modules: string[]
  isAudit?: boolean
}

/** Group ISO instants by local calendar day, leaving unparseable imported dates visible.
 * @param instant - Timestamp supplied by the Host.
 * @returns Local date for display and filtering.
 */
export function day(instant: string): string {
  const date = new Date(instant)
  if (!Number.isFinite(date.getTime())) return instant
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}

/** Merge event, asset, task and checkout records without inventing acceptance or attribution.
 * @param data - Project snapshot.
 * @returns Most recent evidence first.
 */
export function history(data: TimelineSnapshot): TimelineEntry[] {
  const byTask = new Map<string, Set<string>>()
  for (const group of data.modules) {
    for (const anchor of group.anchors) {
      const names = byTask.get(anchor.taskId) ?? new Set<string>()
      names.add(group.module)
      byTask.set(anchor.taskId, names)
    }
  }
  const modules = (id?: string): string[] => id ? [...(byTask.get(id) ?? [])] : []
  const planTaskIds = new Set(data.tasks.map(node => node.task.id))
  const acceptedGitPrefixes = new Set(
    data.implementationTimeline
      .filter(event => event.kind === 'acceptance' && event.gitRev !== null && event.gitRev.length >= 7)
      .map(event => (event.gitRev ?? '').slice(0, 7)),
  )
  const records: TimelineEntry[] = data.implementationTimeline.map((event) => {
    const task = event.taskId ?? undefined
    const status = event.status ?? undefined
    let kind: ModelsKey = 'timelineEventHistory'
    if (event.kind === 'execution') kind = 'timelineEventExecution'
    if (event.kind === 'acceptance') kind = event.review ? 'timelineEventAcceptance' : 'timelineUnverified'
    if (status === 'unverified') kind = 'timelineUnverified'
    if (status === 'failed') kind = 'timelineFailure'
    if (status === 'rollback' || status === 'reverted') kind = 'timelineRollback'
    if (status === 'auto_verified') kind = 'timelineAutomatic'
    if (status === 'user_confirmed') kind = 'timelineConfirmation'
    const isEphemeral = task !== undefined && !planTaskIds.has(task)
    const isMilestoneEvent = !isEphemeral && (
      (event.kind === 'acceptance' && event.review !== undefined)
      || status === 'rollback'
      || status === 'reverted'
      || status === 'failed'
      || status === 'blocked'
      || status === 'user_confirmed'
      || (event.kind === 'history' && event.assetId !== null)
    )
    const isAudit = !isMilestoneEvent
    return {
      id: event.id, at: event.occurredAt, title: event.title, summary: event.summary, kind,
      task: isEphemeral ? undefined : task, status, role: event.roleId ?? undefined, git: event.gitRev ?? undefined, modules: modules(task),
      refs: event.review?.assetRefs, isAudit,
      evidence: event.review ? ['r' + String(event.review.revision), event.review.runId, event.review.key].filter(Boolean).join(' · ')
        : event.assetId ?? undefined,
    }
  })
  for (const asset of data.assets) {
    for (const version of asset.versions) {
      const kind = asset.type === 'decision' ? 'timelineKindDecision' : asset.type === 'design' ? 'timelineKindDesign'
        : asset.type === 'spec' ? 'timelineRequest' : asset.type === 'rule' ? 'timelineKindRule' : 'timelineZoneAssets'
      const isMilestoneAsset = version.state === 'confirmed'
        || version.state === 'superseded'
      records.push({
        id: 'asset:' + asset.id + '@' + String(version.version), kind, at: version.createdAt,
        title: (version.title || asset.title) + ' · v' + String(version.version), summary: version.summary,
        target: { asset: asset.id, version: version.version }, evidence: version.source, status: version.state,
        modules: [...new Set(asset.linkedTaskIds.flatMap(modules))], isAudit: !isMilestoneAsset,
      })
    }
  }
  for (const change of data.revisions ?? []) {
    if (['asset', 'constraint_change', 'timeline_event', 'run'].includes(change.entityType)) continue
    const design = change.entityType === 'design_version' || change.entityType === 'design_confirm'
      ? /^(design:.+)@(\d+)$/u.exec(change.entityId) : null
    const target = design?.[1] ? { asset: design[1], version: Number(design[2]) } : undefined
    if (target && change.entityType === 'design_version'
      && data.assets.some(asset => asset.id === target.asset && asset.versions.some(ver => ver.version === target.version))) continue
    const task = change.entityType === 'task' && planTaskIds.has(change.entityId) ? change.entityId : undefined
    const isNarrative = change.entityType === 'design_confirm' || change.entityType === 'timeline_reset'
    records.push({
      id: 'change:' + String(change.seq), at: change.createdAt, task, modules: modules(task),
      title: change.summary, summary: change.entityId + ' · r' + String(change.revision), role: change.actor,
      kind: change.entityType === 'design_confirm' ? 'timelineConfirmation'
        : target ? 'timelineKindDesign' : change.entityType === 'timeline_reset' ? 'timelineRollback' : task ? 'timelineTask' : 'timelineRevision',
      evidence: change.entityType, target, isAudit: !isNarrative,
    })
  }
  for (const commit of data.commits ?? []) {
    const owners = data.tasks.filter((node) => {
      const rev = node.task.gitCheckpoint
      return rev && rev.length >= 7 && commit.hash.startsWith(rev)
    })
    const task = owners.length === 1 ? owners[0]?.task.id : undefined
    const coveredByAcceptance = acceptedGitPrefixes.has(commit.hash.slice(0, 7))
    const isMilestoneCommit = task !== undefined && !coveredByAcceptance
    records.push({
      id: 'git:' + commit.hash, title: commit.subject, summary: commit.hash, git: commit.hash, at: commit.at,
      kind: 'Git', task, modules: modules(task), isAudit: !isMilestoneCommit,
    })
  }
  return records.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}
