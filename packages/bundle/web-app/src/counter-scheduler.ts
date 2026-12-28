/**
 * Pure, deterministic, zero-LLM advisory scheduler for Counter (§06).
 * Generates a small ranked list of execution candidates (never mutates state or calls a model)
 * so Main can weigh direct execution, Atlas lookup, parallel fork, specialist delegation,
 * and stage-end role switching cleanly.
 * @module @deepseek-ai/dsh-web-app/counter-scheduler
 */

import { randomUUID } from 'node:crypto'

/** Advisory action emitted by {@link evaluateScheduleCandidates}. */
export type ScheduleAction =
  | 'respect-user-role'
  | 'direct-main'
  | 'atlas-locate'
  | 'fork-parallel'
  | 'serial-main'
  | 'subagent-specialist'
  | 'switch-role'

/** Route metadata retained for existing scheduler clients. */
export type SwitchCostTier = 'same' | 'zero' | 'low' | 'phase'

/** Task snapshot consumed by the deterministic scheduler. */
export interface ScheduleTaskCandidate {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly dependsOn: readonly string[]
  readonly writeScope: readonly string[]
  readonly needsReview?: boolean
  readonly phase?: string
  readonly kind?: 'implementation' | 'review' | 'verification' | 'research'
}

/** Configured Flow role option visible to the scheduler. */
export interface ScheduleRoleOption {
  readonly roleId: string
  readonly kind: 'main' | 'specialist' | 'atlas'
  readonly name: string
  readonly responsibility: string
  readonly switchCostTier: SwitchCostTier
  readonly available?: boolean
}

/** Input parameters for one advisory schedule evaluation. */
export interface ScheduleDecisionInput {
  readonly projectId: string
  readonly sessionId?: string
  readonly phase: 'turn-start' | 'stage-end'
  readonly userExplicitRoleId?: string
  readonly currentRoleId: string
  readonly tasks: readonly ScheduleTaskCandidate[]
  readonly roles: readonly ScheduleRoleOption[]
  readonly availableConcurrencySlots: number
  readonly worktreeIsolationAvailable: boolean
  readonly contextUsagePercent?: number
  readonly hasUnfamiliarScope?: boolean
  readonly priorAtlasEscalations?: number
  readonly recentSwitchCountInPhase?: number
}

/** One ranked advisory candidate returned by the scheduler. */
export interface ScheduleCandidate {
  readonly action: ScheduleAction
  readonly priority: number
  readonly reason: string
  readonly estimatedCostTier: SwitchCostTier
  readonly taskIds?: readonly string[]
  readonly targetRoleId?: string
  readonly blockedReasons?: readonly string[]
}

/** Complete output of one advisory schedule evaluation. */
export interface ScheduleEvaluationResult {
  readonly mode: 'advisory'
  readonly phase: 'turn-start' | 'stage-end'
  readonly evaluatedAt: number
  readonly candidates: readonly ScheduleCandidate[]
}

/** Bounded diagnostic record saved by {@link ScheduleDecisionRecorder}. */
export interface RecordedScheduleDecision {
  readonly id: string
  readonly projectId: string
  readonly sessionId?: string
  readonly result: ScheduleEvaluationResult
}

const MAX_CANDIDATES = 3
const MAX_RECORDED_DECISIONS = 50
const MAX_SWITCHES_PER_PHASE = 2

function normalizeScopePath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\/+/u, '').replace(/\/+$/u, '').toLowerCase()
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === '' || b === '' || a === '.' || b === '*') return true
  if (a === '*' || b === '.') return true
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * Check whether two or more task write scopes potentially overlap.
 * Empty/unspecified write scopes on any branch are treated conservatively as overlapping.
 */
export function hasOverlappingWriteScope(scopes: readonly (readonly string[])[]): boolean {
  if (scopes.length < 2) return false
  for (let i = 0; i < scopes.length; i += 1) {
    const scopeA = scopes[i] ?? []
    for (let j = i + 1; j < scopes.length; j += 1) {
      const scopeB = scopes[j] ?? []
      if (scopeA.length === 0 || scopeB.length === 0) return true
      for (const rawA of scopeA) {
        const normA = normalizeScopePath(rawA)
        for (const rawB of scopeB) {
          if (pathsOverlap(normA, normalizeScopePath(rawB))) return true
        }
      }
    }
  }
  return false
}

function roleMatchesTaskKind(role: ScheduleRoleOption, kind: NonNullable<ScheduleTaskCandidate['kind']>): boolean {
  if (role.kind !== 'specialist' || role.available === false) return false
  const haystack = `${role.roleId} ${role.name} ${role.responsibility}`.toLowerCase()
  if (kind === 'implementation') return /developer|coder|implement|开发|编码|实现/u.test(haystack)
  if (kind === 'review') return /review|audit|审查|评审/u.test(haystack)
  if (kind === 'verification') return /verif|test|qa|验证|测试/u.test(haystack)
  return /research|investigat|doc|调研|研究/u.test(haystack)
}

/**
 * Compute up to 3 deterministic advisory scheduling candidates for the current turn or stage.
 */
export function evaluateScheduleCandidates(input: ScheduleDecisionInput): ScheduleEvaluationResult {
  const candidates: ScheduleCandidate[] = []
  const roleById = new Map(input.roles.map(r => [r.roleId, r]))
  const doneIds = new Set(input.tasks.filter(t => t.status === 'done').map(t => t.id))

  // 1. User-explicit role choice always takes highest priority (except non-delegable Atlas).
  if (input.userExplicitRoleId !== undefined && input.userExplicitRoleId.trim() !== '') {
    const explicit = roleById.get(input.userExplicitRoleId.trim())
    if (explicit !== undefined && explicit.kind !== 'atlas' && explicit.available !== false) {
      candidates.push({
        action: 'respect-user-role',
        priority: 1,
        reason: `Honor explicit user selection for role "${explicit.name}" (${explicit.roleId}).`,
        estimatedCostTier: explicit.switchCostTier,
        targetRoleId: explicit.roleId,
      })
    }
  }

  // 2. One bounded Atlas escalation for unfamiliar or cross-package scope.
  if (input.hasUnfamiliarScope === true && (input.priorAtlasEscalations ?? 0) < 1) {
    const atlas = input.roles.find(r => r.kind === 'atlas' && r.available !== false)
    if (atlas !== undefined) {
      candidates.push({
        action: 'atlas-locate',
        priority: 2,
        reason: 'Unfamiliar or cross-module scope detected; run one read-only Atlas locate pass before editing.',
        estimatedCostTier: atlas.switchCostTier,
        targetRoleId: atlas.roleId,
      })
    }
  }

  // 3. Ready task analysis (parallel fork vs conservative serial fallback).
  const readyTasks = input.tasks.filter(t => (
    (t.status === 'ready' || t.status === 'planned')
    && t.dependsOn.every(depId => doneIds.has(depId))
  ))
  if (readyTasks.length >= 2) {
    const blockedReasons: string[] = []
    if (!input.worktreeIsolationAvailable) blockedReasons.push('worktree_isolation_unavailable')
    if (input.availableConcurrencySlots < 2) blockedReasons.push('insufficient_concurrency_slots')
    if (hasOverlappingWriteScope(readyTasks.map(t => t.writeScope))) blockedReasons.push('overlapping_write_scope')

    if (blockedReasons.length === 0) {
      candidates.push({
        action: 'fork-parallel',
        priority: 3,
        reason: `${String(readyTasks.length)} ready tasks have disjoint write scopes and isolated worktrees available.`,
        estimatedCostTier: 'same',
        taskIds: readyTasks.map(t => t.id),
      })
    } else {
      candidates.push({
        action: 'serial-main',
        priority: 3,
        reason: `${String(readyTasks.length)} tasks are ready but cannot safely run in parallel (${blockedReasons.join(', ')}).`,
        estimatedCostTier: 'same',
        taskIds: readyTasks.map(t => t.id),
        blockedReasons,
      })
    }
  }

  // 4. Independent review/verification/research tasks matched to available specialists.
  const specialistTask = readyTasks.find((task) => {
    if (task.kind === undefined || task.kind === 'implementation') return false
    return input.roles.some(role => roleMatchesTaskKind(role, task.kind as NonNullable<ScheduleTaskCandidate['kind']>))
  })
  if (specialistTask !== undefined && specialistTask.kind !== undefined) {
    const matchedRole = input.roles.find(role => roleMatchesTaskKind(role, specialistTask.kind as NonNullable<ScheduleTaskCandidate['kind']>))
    if (matchedRole !== undefined) {
      candidates.push({
        action: 'subagent-specialist',
        priority: 4,
        reason: `Delegate independent ${specialistTask.kind} task "${specialistTask.title}" to specialist "${matchedRole.name}".`,
        estimatedCostTier: matchedRole.switchCostTier,
        taskIds: [specialistTask.id],
        targetRoleId: matchedRole.roleId,
      })
    }
  }

  // 5. Recommend a new owner only if their specialty matches the next stage.
  if (input.phase === 'stage-end' && (input.recentSwitchCountInPhase ?? 0) < MAX_SWITCHES_PER_PHASE) {
    const nextKind = readyTasks[0]?.kind
    const owner = roleById.get(input.currentRoleId)
    const nextRole = nextKind && !(owner && roleMatchesTaskKind(owner, nextKind))
      ? input.roles.find(role => roleMatchesTaskKind(role, nextKind)) : undefined
    if (nextRole !== undefined) {
      candidates.push({
        action: 'switch-role',
        priority: 5,
        reason: `The next stage matches ${nextRole.name} (${nextRole.responsibility}).`,
        estimatedCostTier: nextRole.switchCostTier,
        targetRoleId: nextRole.roleId,
        taskIds: readyTasks.filter(t => t.kind === nextKind).map(t => t.id),
      })
    }
  }

  // 6. Default safe path for small or sequential work.
  if (candidates.length === 0) {
    candidates.push({
      action: 'direct-main',
      priority: 6,
      reason: 'Small or sequential task: execute directly on Main without extra Flow overhead.',
      estimatedCostTier: 'same',
      ...readyTasks.length > 0 ? { taskIds: [readyTasks[0]?.id ?? ''].filter(Boolean) } : {},
    })
  }

  return {
    mode: 'advisory',
    phase: input.phase,
    evaluatedAt: Date.now(),
    candidates: candidates.slice(0, MAX_CANDIDATES),
  }
}

/** Bounded in-memory recorder storing recent advisory schedule evaluations (zero prompts/secrets). */
export class ScheduleDecisionRecorder {
  private readonly records: RecordedScheduleDecision[] = []

  record(projectId: string, result: ScheduleEvaluationResult, sessionId?: string): RecordedScheduleDecision {
    const entry: RecordedScheduleDecision = {
      id: `sched-${randomUUID().slice(0, 8)}`,
      projectId,
      ...sessionId === undefined || sessionId === '' ? {} : { sessionId },
      result,
    }
    this.records.push(entry)
    while (this.records.length > MAX_RECORDED_DECISIONS) {
      this.records.shift()
    }
    return entry
  }

  list(projectId?: string): readonly RecordedScheduleDecision[] {
    if (projectId === undefined || projectId.trim() === '') return [...this.records]
    const needle = projectId.trim()
    return this.records.filter(r => r.projectId === needle)
  }
}
