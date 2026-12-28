/**
 * Counter parallel DAG scheduler (`flow_parallel`), single-branch retry with R08 stale-result
 * protection, parent cancellation propagation, worktree isolation integration (R09), and HTTP/SSE
 * control routes (`develop.md` §4.2, P4B.2–P4B.4).
 * @module @deepseek-ai/dsh-web-app/counter-flow-parallel
 */

import type { ResolveExecution } from './counter-workspace-runtime.ts'
import { collectDelivery, deliveryBaseline, observeChecks, type Delivery } from './counter-delivery.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  TimelineValidationError,
  type AIBindingRecord,
  type ContextPackRecord,
  type CounterProjectStore,
  type FlowRoleRecord,
} from '@counter/project'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import {
  ActiveDelegationTracker,
  chooseSubagentProvider,
  DelegationGuardError,
  FlowBudgetExceededError,
  MAX_DELEGATION_DEPTH,
  resolveDesignAssetRefs,
  resolveFlowRoleBinding,
  resolveRoleEffectiveWindow,
  validateHardConstraintBudget,
  validateSpecialistDelegation,
  type DelegationChainInfo,
  type ResolvedDesignAssetBinding,
  type SubagentRuntimeCapable,
} from './counter-flow-delegation.ts'
import {
  applySessionContextPolicyOverride,
  computeSessionContextMetric,
  type FlowContextMetric,
} from './counter-flow-service.ts'
import {
  applyCounterRoleToolRestriction,
  requireCounterCapability,
  resolveCounterDelegationChain,
  resolveCounterRole,
  rolePresetId,
  type CounterRoleBinding,
} from './counter-role-policy.ts'
import { readJsonBody } from './counter-cli-detect.ts'
import {
  createIsolatedWorktree,
  extractWorktreePatch,
  integratePatchesSafely,
  planWriteIsolation,
  type ExtractedBranchPatch,
  type IsolatedWorktreeHandle,
  type PatchIntegrationResult,
  type WriteIsolationPlan,
  type WriteIsolationStrategy,
} from './counter-worktree-isolation.ts'

/** Tool name for Main-only parallel DAG task delegation. */
export const COUNTER_FLOW_PARALLEL_TOOL = 'flow_parallel'

/**
 * Resolve the default `flow_parallel` branch concurrency from the Subagent runtime's live
 * parallelism setting, clamped to the tool's supported range.
 * @param ctx - Host context providing optional `subagents`.
 * @returns Default concurrent branches in 1..8.
 */
export function resolveParallelDefaultConcurrency(ctx: Context): number {
  const subagents = (ctx as { get(name: string): unknown }).get('subagents') as { readonly maxActiveSubagents?: number } | undefined
  const configured = subagents?.maxActiveSubagents ?? DEFAULT_MAX_CONCURRENCY
  return Math.max(1, Math.min(MAX_ALLOWED_CONCURRENCY, Math.floor(configured)))
}

const DEFAULT_MAX_CONCURRENCY = 8
const MAX_ALLOWED_CONCURRENCY = 8
const MAX_SUMMARY_CHARS = 1_200

/** Input specification for one branch node inside a parallel DAG group. */
export interface ParallelBranchInput {
  readonly id: string
  readonly roleId: string
  readonly title: string
  readonly objective: string
  readonly deliverable?: string
  readonly acceptance: readonly string[]
  readonly constraints?: readonly string[]
  readonly writeScope?: readonly string[]
  readonly dependsOn?: readonly string[]
  readonly l2Refs?: readonly string[]
  readonly assetRefs?: readonly string[]
}

/** Lifecycle status of one branch node in a parallel group. */
export type ParallelBranchStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked'

/** Aggregate lifecycle status of a parallel DAG group. */
export type ParallelGroupStatus = 'running' | 'succeeded' | 'partial_failed' | 'cancelled'

/** Snapshot of one branch inside a {@link ParallelGroupSnapshot}. */
export interface ParallelBranchSnapshot {
  readonly id: string
  readonly taskId: string
  readonly roleId: string
  readonly roleName: string
  readonly title: string
  readonly dependsOn: readonly string[]
  readonly writeScope: readonly string[]
  readonly status: ParallelBranchStatus
  readonly attempt: number
  readonly activeAttemptId: string | null
  readonly acceptedAttemptId: string | null
  readonly staleAttemptsIgnored: number
  readonly runId?: string
  readonly packId?: string
  readonly provider?: string
  readonly model?: string
  readonly childSessionId?: string
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly durationMs: number
  readonly summary: string
  readonly error?: string
  readonly changedFiles: readonly string[]
  readonly contextPercent?: number
  readonly contextEstimated?: boolean
}

/** Complete read snapshot of a parallel DAG group (used by tool meta, HTTP, and UI card). */
export interface ParallelGroupSnapshot {
  readonly groupId: string
  readonly callId?: string
  readonly projectId: string
  readonly title: string
  readonly status: ParallelGroupStatus
  readonly maxConcurrency: number
  readonly isolationStrategy: WriteIsolationStrategy
  readonly isolationReasons: readonly string[]
  readonly dirtyOverlaps: readonly string[]
  readonly retainedWorktrees?: readonly string[]
  readonly integration?: PatchIntegrationResult
  readonly startedAt: number
  readonly finishedAt?: number
  readonly counts: {
    readonly total: number
    readonly succeeded: number
    readonly failed: number
    readonly running: number
    readonly queued: number
    readonly blocked: number
    readonly cancelled: number
  }
  readonly branches: readonly ParallelBranchSnapshot[]
}

/** Result returned by a branch execution adapter for one specific `attemptId`. */
export interface ParallelBranchExecutionOutcome {
  readonly delivery?: Delivery
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly summary: string
  readonly error?: string
  readonly changedFiles?: readonly string[]
  readonly childSessionId?: string
  readonly contextMetric?: FlowContextMetric
  readonly patch?: ExtractedBranchPatch
}

/** Execution context supplied to a {@link ParallelBranchRunner}. */
export interface ParallelBranchExecutionContext {
  readonly groupId: string
  readonly branch: ParallelBranchInput
  readonly role: FlowRoleRecord
  readonly binding: AIBindingRecord | undefined
  readonly taskId: string
  readonly pack: ContextPackRecord
  readonly runId: string
  readonly attempt: number
  readonly attemptId: string
  readonly previousDelivery?: Delivery
  readonly workspacePath: string
  readonly upstreamSummaries: Readonly<Record<string, string>>
  readonly signal: AbortSignal
  readonly onChildSession?: (childSessionId: string) => void
}

/** Pluggable executor for one parallel branch attempt (subagent in production, fake in tests). */
export type ParallelBranchRunner = (
  execCtx: ParallelBranchExecutionContext,
) => Promise<ParallelBranchExecutionOutcome>

/**
 * Validate branch IDs, dependencies, and DAG acyclicity before launching.
 * @param branches - Requested branches and their prerequisites.
 * @returns Branches ordered with prerequisites first.
 * @throws If the graph is empty, IDs or dependencies are invalid, or a cycle exists.
 */
export function validateParallelDag(branches: readonly ParallelBranchInput[]): readonly ParallelBranchInput[] {
  if (branches.length === 0) {
    throw new Error('flow_parallel requires at least one branch.')
  }
  const byId = new Map<string, ParallelBranchInput>()
  for (const branch of branches) {
    const id = branch.id.trim()
    if (id === '') throw new Error('Parallel branch id must be non-empty.')
    if (byId.has(id)) throw new Error(`Duplicate parallel branch id "${id}".`)
    if (branch.title.trim() === '' || branch.objective.trim() === '') {
      throw new Error(`Parallel branch "${id}" requires non-empty title and objective.`)
    }
    byId.set(id, branch)
  }

  for (const branch of branches) {
    for (const dep of branch.dependsOn ?? []) {
      if (dep === branch.id) throw new Error(`Parallel branch "${branch.id}" cannot depend on itself.`)
      if (!byId.has(dep)) throw new Error(`Parallel branch "${branch.id}" depends on unknown branch "${dep}".`)
    }
  }

  // Topological sort + 3-color cycle detection.
  const color = new Map<string, 0 | 1 | 2>()
  const ordered: ParallelBranchInput[] = []
  const visit = (id: string): void => {
    const c = color.get(id) ?? 0
    if (c === 1) throw new Error(`Cycle detected in flow_parallel DAG involving branch "${id}".`)
    if (c === 2) return
    color.set(id, 1)
    const spec = byId.get(id)
    if (spec !== undefined) {
      for (const dep of spec.dependsOn ?? []) visit(dep)
      ordered.push(spec)
    }
    color.set(id, 2)
  }
  for (const branch of branches) visit(branch.id)
  return ordered
}

interface MutableBranchState {
  readonly spec: ParallelBranchInput
  readonly role: FlowRoleRecord
  readonly binding: AIBindingRecord | undefined
  readonly taskId: string
  taskRevision: number
  readonly budgetTokens: number
  readonly provider?: string
  readonly model?: string
  status: ParallelBranchStatus
  attempt: number
  activeAttemptId: string | null
  acceptedAttemptId: string | null
  staleAttemptsIgnored: number
  runId?: string
  packId?: string
  childSessionId?: string
  startedAt?: number
  finishedAt?: number
  durationMs: number
  summary: string
  error?: string
  changedFiles: string[]
  contextMetric?: FlowContextMetric
  patch?: ExtractedBranchPatch
  abortController?: AbortController
}

/**
 * Stateful coordinator for one parallel DAG group implementing:
 * - Bounded concurrency with explicit ready-queue wakeup
 * - Serial write-lock fallback when `isolationPlan.strategy === 'serial_downgrade'`
 * - Detached Git worktree lifecycle & safe patch integration when `'worktree_parallel'`
 * - Strict R08 `attemptId` fencing so late/stale completions never overwrite or double-merge
 * - Single-branch retry that preserves all succeeded siblings and wakes downstream dependents once
 * - Immediate parent cancellation propagation to all active child attempts.
 */
export class ParallelDagCoordinator {
  /** Identifier shared by all branches in this run. */
  readonly groupId: string
  /** Originating tool call ID when supplied. */
  readonly callId?: string
  /** Display title for the group. */
  readonly title: string
  /** Maximum number of concurrently running branches. */
  readonly maxConcurrency: number
  /** Workspace directory used for branch isolation and integration. */
  readonly workspaceRoot: string
  /** Project owning the branch tasks. */
  readonly projectId: string
  /** Write isolation assigned to each branch. */
  readonly isolationPlan: WriteIsolationPlan
  /** Group start time in milliseconds since the Unix epoch. */
  readonly startedAt: number
  /** Completion time in milliseconds since the Unix epoch, absent while active. */
  finishedAt?: number
  /** Patch integration outcome when integration has run. */
  integration?: PatchIntegrationResult

  private readonly store: CounterProjectStore
  private readonly runner: ParallelBranchRunner
  private readonly onUpdate?: (snapshot: ParallelGroupSnapshot, reason: string) => void
  private readonly preservePatchDir?: string
  private readonly orderedIds: readonly string[]
  private readonly branches = new Map<string, MutableBranchState>()
  private readonly runningIds = new Set<string>()
  private readonly activeWorktrees = new Map<string, IsolatedWorktreeHandle>()
  private readonly inFlightPromises = new Set<Promise<void>>()
  private serialWriterHeldBy: string | null = null
  private cancelled = false
  private mergeController = new AbortController()
  readonly grantSignal: AbortSignal | undefined
  private integratedApplied = false
  private settleResolvers: Array<(snapshot: ParallelGroupSnapshot) => void> = []

  constructor(params: {
    readonly groupId?: string
    readonly callId?: string
    readonly title: string
    readonly projectId: string
    readonly workspaceRoot: string
    readonly maxConcurrency?: number
    readonly store: CounterProjectStore
    readonly isolationPlan: WriteIsolationPlan
    readonly orderedSpecs: readonly ParallelBranchInput[]
    readonly roleByBranchId: ReadonlyMap<string, {
      readonly role: FlowRoleRecord
      readonly binding: AIBindingRecord | undefined
      readonly budgetTokens: number
      readonly provider?: string
      readonly model?: string
    }>
    readonly assetBindingsByBranchId?: ReadonlyMap<string, readonly ResolvedDesignAssetBinding[]>
    readonly actor: string
    readonly sourceRef: string
    readonly runner: ParallelBranchRunner
    readonly onUpdate?: (snapshot: ParallelGroupSnapshot, reason: string) => void
    readonly grantSignal?: AbortSignal | undefined
    readonly preservePatchDir?: string
  }) {
    this.groupId = params.groupId ?? `pg-${randomUUID().slice(0, 8)}`
    if (params.callId !== undefined) this.callId = params.callId
    this.title = params.title
    this.projectId = params.projectId
    this.workspaceRoot = params.workspaceRoot
    this.maxConcurrency = Math.max(1, Math.min(MAX_ALLOWED_CONCURRENCY, params.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY))
    this.store = params.store
    this.isolationPlan = params.isolationPlan
    this.runner = params.runner
    if (params.onUpdate !== undefined) this.onUpdate = params.onUpdate
    this.grantSignal = params.grantSignal
    if (params.preservePatchDir !== undefined) this.preservePatchDir = params.preservePatchDir
    this.startedAt = Date.now()
    this.orderedIds = params.orderedSpecs.map(s => s.id)

    // Create durable project tasks in topological order so `dependsOn` edges exist in `counter.db`.
    const taskIdByBranchId = new Map<string, string>()
    for (const spec of params.orderedSpecs) {
      const meta = params.roleByBranchId.get(spec.id)
      if (meta === undefined) {
        throw new Error(`Missing resolved role metadata for branch "${spec.id}"`)
      }
      const depTaskIds = (spec.dependsOn ?? [])
        .map(depId => taskIdByBranchId.get(depId))
        .filter((id): id is string => id !== undefined)
      const assetBindings = params.assetBindingsByBranchId?.get(spec.id) ?? []
      const task = this.store.createTask({
        projectId: this.projectId,
        title: spec.title,
        goal: spec.objective,
        acceptance: spec.acceptance,
        writeScope: spec.writeScope ?? [],
        dependsOn: depTaskIds,
        ...assetBindings.length === 0 ? {} : { assetBindings: [...assetBindings] },
        requestId: `parallel-task:${this.groupId}:${spec.id}`,
        actor: params.actor,
        sourceRef: params.sourceRef,
      })
      taskIdByBranchId.set(spec.id, task.id)
      this.branches.set(spec.id, {
        spec,
        role: meta.role,
        binding: meta.binding,
        taskId: task.id,
        taskRevision: task.revision,
        budgetTokens: meta.budgetTokens,
        ...meta.provider === undefined ? {} : { provider: meta.provider },
        ...meta.model === undefined ? {} : { model: meta.model },
        status: 'queued',
        attempt: 0,
        activeAttemptId: null,
        acceptedAttemptId: null,
        staleAttemptsIgnored: 0,
        durationMs: 0,
        summary: '',
        changedFiles: [],
      })
    }
  }

  /**
   * Aggregate current branch states and progress counts.
   * @returns Group status, branch snapshots and integration outcome if available.
   */
  snapshot(): ParallelGroupSnapshot {
    const branchList: ParallelBranchSnapshot[] = []
    let succeeded = 0
    let failed = 0
    let running = 0
    let queued = 0
    let blocked = 0
    let cancelledCount = 0

    for (const id of this.orderedIds) {
      const b = this.branches.get(id)
      if (b === undefined) continue
      if (b.status === 'succeeded') succeeded += 1
      else if (b.status === 'failed') failed += 1
      else if (b.status === 'running') running += 1
      else if (b.status === 'queued') queued += 1
      else if (b.status === 'blocked') blocked += 1
      else cancelledCount += 1

      branchList.push({
        id: b.spec.id,
        taskId: b.taskId,
        roleId: b.role.roleId,
        roleName: b.role.name,
        title: b.spec.title,
        dependsOn: [...(b.spec.dependsOn ?? [])],
        writeScope: [...(b.spec.writeScope ?? [])],
        status: b.status,
        attempt: b.attempt,
        activeAttemptId: b.activeAttemptId,
        acceptedAttemptId: b.acceptedAttemptId,
        staleAttemptsIgnored: b.staleAttemptsIgnored,
        ...b.runId === undefined ? {} : { runId: b.runId },
        ...b.packId === undefined ? {} : { packId: b.packId },
        ...b.provider === undefined ? {} : { provider: b.provider },
        ...b.model === undefined ? {} : { model: b.model },
        ...b.childSessionId === undefined ? {} : { childSessionId: b.childSessionId },
        ...b.startedAt === undefined ? {} : { startedAt: b.startedAt },
        ...b.finishedAt === undefined ? {} : { finishedAt: b.finishedAt },
        durationMs: b.status === 'running' && b.startedAt !== undefined
          ? Math.max(0, Date.now() - b.startedAt)
          : b.durationMs,
        summary: b.summary,
        ...b.error === undefined ? {} : { error: b.error },
        changedFiles: [...b.changedFiles],
        ...b.contextMetric === undefined ? {} : {
          contextPercent: b.contextMetric.percent,
          contextEstimated: b.contextMetric.estimated,
        },
      })
    }

    let status: ParallelGroupStatus
    if (this.cancelled || (branchList.length > 0 && cancelledCount === branchList.length)) {
      status = 'cancelled'
    } else if (running > 0 || (queued > 0 && failed === 0)) {
      status = 'running'
    } else if (failed > 0 || blocked > 0 || cancelledCount > 0 || (this.integration !== undefined && !this.integration.ok)) {
      status = 'partial_failed'
    } else if (succeeded === branchList.length) {
      status = 'succeeded'
    } else {
      status = 'running'
    }

    return {
      groupId: this.groupId,
      ...this.callId === undefined ? {} : { callId: this.callId },
      projectId: this.projectId,
      title: this.title,
      status,
      maxConcurrency: this.maxConcurrency,
      isolationStrategy: this.isolationPlan.strategy,
      isolationReasons: [...this.isolationPlan.reasons],
      dirtyOverlaps: [...this.isolationPlan.dirtyOverlaps],
      ...this.grantSignal?.aborted && this.activeWorktrees.size
        ? { retainedWorktrees: [...this.activeWorktrees.values()].map(wt => wt.worktreePath) } : {},
      ...this.integration === undefined ? {} : { integration: this.integration },
      startedAt: this.startedAt,
      ...this.finishedAt === undefined ? {} : { finishedAt: this.finishedAt },
      counts: {
        total: branchList.length,
        succeeded,
        failed,
        running,
        queued,
        blocked,
        cancelled: cancelledCount,
      },
      branches: branchList,
    }
  }

  /**
   * Start scheduling ready branches and resolve when no more runnable work remains.
   * @param signal - Optional request to cancel all branches.
   * @returns Group snapshot when scheduling stops.
   */
  async run(signal?: AbortSignal): Promise<ParallelGroupSnapshot> {
    if (this.grantSignal) signal = signal ? AbortSignal.any([signal, this.grantSignal]) : this.grantSignal
    const onAbort = (): void => { void this.cancel() }
    if (signal?.aborted === true) {
      await this.cancel()
      return this.snapshot()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      this.scheduleReady()
      return await this.waitForQuiescence()
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Commit one attempt's outcome through the strict R08 `attemptId` fence.
   * Exposed publicly so tests and runtime callbacks share the exact same stale-result guard.
   * @param branchId - Branch identifier.
   * @param attemptId - Unique attempt identifier issued when launching the attempt.
   * @param outcome - Settled execution outcome.
   * @returns Whether the outcome was accepted (`false` when stale/superseded/cancelled).
   */
  commitAttemptOutcome(
    branchId: string,
    attemptId: string,
    outcome: ParallelBranchExecutionOutcome,
  ): boolean {
    const branch = this.branches.get(branchId)
    if (branch === undefined) return false

    // R08 strict fence: late results from superseded or cancelled attempts MUST NEVER overwrite state.
    if (this.cancelled || branch.activeAttemptId !== attemptId) {
      branch.staleAttemptsIgnored += 1
      return false
    }

    branch.activeAttemptId = null
    this.runningIds.delete(branchId)
    if (this.serialWriterHeldBy === branchId) {
      this.serialWriterHeldBy = null
    }

    const finishedAt = Date.now()
    branch.finishedAt = finishedAt
    branch.durationMs = branch.startedAt !== undefined ? Math.max(0, finishedAt - branch.startedAt) : 0
    branch.summary = outcome.summary.slice(0, MAX_SUMMARY_CHARS)
    if (outcome.error !== undefined) {
      branch.error = outcome.error
    } else {
      delete branch.error
    }
    branch.changedFiles = [...(outcome.changedFiles ?? [])]
    if (outcome.childSessionId !== undefined) branch.childSessionId = outcome.childSessionId
    if (outcome.contextMetric !== undefined) branch.contextMetric = outcome.contextMetric
    if (outcome.status === 'succeeded' && outcome.patch !== undefined) branch.patch = outcome.patch

    if (outcome.status === 'succeeded') {
      branch.status = 'succeeded'
      branch.acceptedAttemptId = attemptId
    } else if (outcome.status === 'cancelled') {
      branch.status = 'cancelled'
    } else {
      branch.status = 'failed'
    }

    // Persist attempt outcome & task state in `counter.db`.
    if (branch.runId !== undefined) {
      this.store.reportRunResult({
        projectId: this.projectId,
        runId: branch.runId,
        status: outcome.status,
        summary: branch.summary,
        result: {
          attemptId, groupId: this.groupId, role: branch.role, binding: branch.binding, version: branch.role.flowVersion,
          delivery: outcome.delivery, reworkReason: outcome.delivery?.issues, isolation: this.isolationPlan.strategy,
          integrationPending: outcome.patch !== undefined && this.isolationPlan.strategy === 'worktree_parallel',
          changedFiles: branch.changedFiles,
          ...branch.error === undefined ? {} : { error: branch.error },
          ...branch.childSessionId === undefined ? {} : { childSessionId: branch.childSessionId },
          ...branch.contextMetric === undefined ? {} : { contextMetric: branch.contextMetric },
        },
        requestId: `parallel-run-done:${this.groupId}:${attemptId}`,
        actor: branch.role.roleId,
        sourceRef: branch.childSessionId === undefined ? `parallel:${this.groupId}` : `session:${branch.childSessionId}`,
      })
    }

    let nextTaskStatus: 'done' | 'cancelled' | 'blocked'
    if (outcome.status === 'succeeded') nextTaskStatus = 'done'
    else if (outcome.status === 'cancelled') nextTaskStatus = 'cancelled'
    else nextTaskStatus = 'blocked'
    const updatedTask = this.store.updateTaskStatus({
      projectId: this.projectId,
      taskId: branch.taskId,
      expectedRevision: branch.taskRevision,
      status: nextTaskStatus,
      needsReview: false,
      summary: `${branch.role.name} ${outcome.status}: ${branch.summary.slice(0, 120)}`,
      requestId: `parallel-task-done:${this.groupId}:${attemptId}`,
      actor: branch.role.roleId,
      sourceRef: `parallel:${this.groupId}`,
    })
    branch.taskRevision = updatedTask.revision

    this.recomputeBlockedDependents()
    this.emitUpdate(`branch_${outcome.status}:${branchId}`)
    void this.maybeIntegrateAndSchedule()
    return true
  }

  /**
   * Retry a single failed (or cancelled) branch with a brand-new `attemptId`.
   * Succeeded sibling branches are NEVER re-run; downstream dependents unblock once this retry succeeds.
   * @param branchId - Failed branch ID to retry.
   * @returns Settled snapshot after the retried branch and any newly unblocked downstream nodes finish.
   */
  async retryBranch(branchId: string): Promise<ParallelGroupSnapshot> {
    const branch = this.branches.get(branchId)
    if (branch === undefined) {
      throw new Error(`Unknown branch "${branchId}" in parallel group ${this.groupId}.`)
    }
    if (branch.status !== 'failed' && branch.status !== 'cancelled') {
      throw new Error(`Branch "${branchId}" is in status "${branch.status}" and does not need retry.`)
    }

    this.grantSignal?.throwIfAborted()
    if (this.mergeController.signal.aborted) this.mergeController = new AbortController()
    this.cancelled = false
    delete this.finishedAt
    // Clear previous error and return only this branch to `queued`.
    branch.status = 'queued'
    branch.activeAttemptId = null
    delete branch.error
    branch.summary = ''

    // Unblock downstream nodes that were waiting solely on this branch.
    for (const id of this.orderedIds) {
      const candidate = this.branches.get(id)
      if (candidate !== undefined && candidate.status === 'blocked') {
        candidate.status = 'queued'
      }
    }

    this.emitUpdate(`branch_retry:${branchId}`)
    return this.run()
  }

  /**
   * Cancel the entire parallel group immediately: stop queueing, abort every active child attempt,
   * and release all temporary worktrees.
   * @returns Group snapshot after the cancellation request.
   */
  async cancel(): Promise<ParallelGroupSnapshot> {
    if (this.cancelled) return this.snapshot()
    this.cancelled = true
    this.mergeController.abort()

    const controllers: AbortController[] = []
    for (const id of this.orderedIds) {
      const branch = this.branches.get(id)
      if (branch === undefined) continue
      if (branch.status === 'running') {
        branch.activeAttemptId = null
        branch.status = 'cancelled'
        branch.finishedAt = Date.now()
        branch.durationMs = branch.startedAt !== undefined ? Math.max(0, branch.finishedAt - branch.startedAt) : 0
        branch.summary = branch.summary || 'Cancelled by parent request.'
        if (branch.abortController !== undefined) {
          controllers.push(branch.abortController)
        }
        /* v8 ignore next -- launchBranch assigns runId before a running branch can be cancelled. */
        if (branch.runId !== undefined) {
          this.store.reportRunResult({
            projectId: this.projectId,
            runId: branch.runId,
            status: 'cancelled',
            summary: branch.summary,
            requestId: `parallel-run-cancel:${this.groupId}:${branch.spec.id}:${String(branch.attempt)}`,
            actor: branch.role.roleId,
            sourceRef: `parallel:${this.groupId}`,
          })
        }
        const cancelledTask = this.store.updateTaskStatus({
          projectId: this.projectId,
          taskId: branch.taskId,
          expectedRevision: branch.taskRevision,
          status: 'cancelled',
          summary: `Cancelled parallel branch ${branch.spec.id}: ${branch.summary.slice(0, 120)}`,
          requestId: `parallel-task-cancel:${this.groupId}:${branch.spec.id}:${String(branch.attempt)}`,
          actor: branch.role.roleId,
          sourceRef: `parallel:${this.groupId}`,
        })
        branch.taskRevision = cancelledTask.revision
      } else if (branch.status === 'queued' || branch.status === 'blocked') {
        branch.status = 'cancelled'
        branch.summary = 'Cancelled before start.'
        const cancelledTask = this.store.updateTaskStatus({
          projectId: this.projectId,
          taskId: branch.taskId,
          expectedRevision: branch.taskRevision,
          status: 'cancelled',
          summary: `Cancelled parallel branch ${branch.spec.id} before start.`,
          requestId: `parallel-task-cancel:${this.groupId}:${branch.spec.id}:${String(branch.attempt)}`,
          actor: branch.role.roleId,
          sourceRef: `parallel:${this.groupId}`,
        })
        branch.taskRevision = cancelledTask.revision
      }
    }
    this.runningIds.clear()
    this.serialWriterHeldBy = null

    for (const ctrl of controllers) {
      ctrl.abort(new Error('Parallel group cancelled'))
    }

    await this.cleanupAllWorktrees()
    this.finishedAt = Date.now()
    this.emitUpdate('group_cancelled')
    this.resolveQuiescenceWaiters()
    return this.snapshot()
  }

  private recomputeBlockedDependents(): void {
    let changed = true
    while (changed) {
      changed = false
      for (const id of this.orderedIds) {
        const b = this.branches.get(id)
        if (b === undefined || b.status !== 'queued') continue
        const deps = b.spec.dependsOn ?? []
        const hasBlockingDep = deps.some((depId) => {
          const dep = this.branches.get(depId)
          return dep !== undefined && (dep.status === 'failed' || dep.status === 'blocked' || dep.status === 'cancelled')
        })
        if (hasBlockingDep) {
          b.status = 'blocked'
          changed = true
        }
      }
    }
  }

  private isWriteBranch(branch: MutableBranchState): boolean {
    return (branch.spec.writeScope?.length ?? 0) > 0
  }

  private async maybeIntegrateAndSchedule(): Promise<void> {
    if (this.cancelled) return

    // If running in `worktree_parallel` mode, once ALL write branches have succeeded
    // and before any downstream integrator or group settlement finishes, integrate patches safely.
    if (this.isolationPlan.strategy === 'worktree_parallel' && !this.integratedApplied) {
      const writeBranches = this.isolationPlan.writeBranchIds
        .map(id => this.branches.get(id))
        .filter((b): b is MutableBranchState => b !== undefined)
      const allWritesSucceeded = writeBranches.length > 0 && writeBranches.every(b => b.status === 'succeeded')
      if (allWritesSucceeded) {
        this.integratedApplied = true
        const patches = writeBranches
          .map(b => b.patch)
          .filter((p): p is ExtractedBranchPatch => p !== undefined)
        this.integration = await integratePatchesSafely(this.workspaceRoot, patches, this.preservePatchDir, this.mergeController.signal)
        for (const branch of writeBranches) {
          const last = this.store.listRuns(this.projectId, branch.taskId).at(-1)
          if (!last || last.id !== branch.runId || !last.resultJson) continue
          this.store.reportRunResult({
            projectId: this.projectId, runId: last.id, status: this.integration.ok ? 'succeeded' : 'failed',
            summary: this.integration.ok ? last.summary : this.integration.message,
            result: { ...JSON.parse(last.resultJson) as Record<string, unknown>, integrationPending: false,
              integrated: this.integration.ok },
            requestId: 'integration:' + last.id, actor: 'main', sourceRef: 'parallel:' + this.groupId,
          })
          if (!this.integration.ok) {
            branch.taskRevision = this.store.updateTaskStatus({
              projectId: this.projectId, taskId: branch.taskId, expectedRevision: branch.taskRevision,
              status: 'blocked', summary: this.integration.message, requestId: 'integration-task:' + last.id,
              actor: 'main', sourceRef: 'parallel:' + this.groupId,
            }).revision
          }
        }
        await this.cleanupAllWorktrees()
        if (!this.integration.ok) {
          // Hold downstream queued nodes on integration conflict so conflicts stay visible (R09).
          for (const id of this.orderedIds) {
            const b = this.branches.get(id)
            if (b !== undefined && b.status === 'queued') {
              b.status = 'blocked'
              b.error = this.integration.message
            }
          }
        }
        this.emitUpdate(this.integration.ok ? 'patches_integrated' : 'patches_conflict')
      }
    }

    this.scheduleReady()
    this.checkQuiescence()
  }

  private scheduleReady(): void {
    if (this.cancelled) return

    for (const id of this.orderedIds) {
      if (this.runningIds.size >= this.maxConcurrency) break
      const branch = this.branches.get(id)
      if (branch === undefined || branch.status !== 'queued') continue

      const deps = branch.spec.dependsOn ?? []
      const allDepsSucceeded = deps.every(depId => this.branches.get(depId)?.status === 'succeeded')
      if (!allDepsSucceeded) continue

      const isWriter = this.isWriteBranch(branch)
      if (isWriter && this.isolationPlan.strategy === 'serial_downgrade' && this.serialWriterHeldBy !== null) {
        continue
      }

      // If this branch depends on isolated write branches, wait until patch integration completes.
      if (
        this.isolationPlan.strategy === 'worktree_parallel'
        && !this.integratedApplied
        && deps.some(depId => this.isolationPlan.writeBranchIds.includes(depId))
      ) {
        continue
      }

      this.launchBranch(branch, isWriter)
    }

    this.checkQuiescence()
  }

  private launchBranch(branch: MutableBranchState, isWriter: boolean): void {
    branch.attempt += 1
    const attemptId = `att-${branch.spec.id}-${String(branch.attempt)}-${randomUUID().slice(0, 6)}`
    branch.activeAttemptId = attemptId
    branch.status = 'running'
    branch.startedAt = Date.now()
    delete branch.finishedAt
    delete branch.error

    this.runningIds.add(branch.spec.id)
    if (isWriter && this.isolationPlan.strategy === 'serial_downgrade') {
      this.serialWriterHeldBy = branch.spec.id
    }

    const abortController = new AbortController()
    branch.abortController = abortController

    // Collect upstream summaries & run L2 refs from all completed dependencies.
    const upstreamSummaries: Record<string, string> = {}
    const l2Refs = [...(branch.spec.l2Refs ?? [])]
    const constraints = [...(branch.spec.constraints ?? [])]
    for (const depId of branch.spec.dependsOn ?? []) {
      const dep = this.branches.get(depId)
      if (dep !== undefined && dep.status === 'succeeded') {
        upstreamSummaries[depId] = dep.summary
        if (dep.runId !== undefined && !l2Refs.includes(`run:${dep.runId}`)) {
          l2Refs.push(`run:${dep.runId}`)
        }
        constraints.push(`[Upstream ${depId} · ${dep.spec.title}]: ${dep.summary.slice(0, 260)}`)
      }
    }

    const previous = this.store.listRuns(this.projectId, branch.taskId).at(-1)
    const result = JSON.parse(previous?.resultJson ?? '{}') as { delivery?: Delivery }
    if (previous) {
      l2Refs.push('run:' + previous.id)
      constraints.push('[feedback:' + previous.id + '] ' + JSON.stringify({
        summary: previous.summary.slice(0, 500), issues: result.delivery?.issues, outside: result.delivery?.outOfScopeFiles,
      }))
    }

    // A retry can see newer rules or additional upstream summaries. Never reuse the previous run on failure.
    delete branch.runId
    delete branch.packId
    delete branch.patch
    let run: { readonly id: string }
    let basePack: ContextPackRecord
    try {
      const runningTask = this.store.updateTaskStatus({
        projectId: this.projectId,
        taskId: branch.taskId,
        expectedRevision: branch.taskRevision,
        status: 'running',
        summary: `Parallel attempt #${String(branch.attempt)} (${branch.role.name})`,
        requestId: `parallel-task-start:${this.groupId}:${attemptId}`,
        actor: 'main',
        sourceRef: `parallel:${this.groupId}`,
      })
      branch.taskRevision = runningTask.revision

      basePack = this.store.buildContextPack({
        projectId: this.projectId,
        taskId: branch.taskId,
        assigneeRoleId: branch.role.roleId,
        budgetTokens: branch.budgetTokens,
        constraints,
        l2Refs,
        requestId: `parallel-pack:${this.groupId}:${attemptId}`,
        actor: 'main',
        sourceRef: `parallel:${this.groupId}`,
      })

      run = this.store.createRunAttempt({
        projectId: this.projectId,
        taskId: branch.taskId,
        roleId: branch.role.roleId,
        packId: basePack.id,
        requestId: `parallel-run:${this.groupId}:${attemptId}`,
        actor: 'main',
        sourceRef: `parallel:${this.groupId}`,
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      this.commitAttemptOutcome(branch.spec.id, attemptId, { status: 'failed', summary: message, error: message })
      return
    }

    branch.runId = run.id
    branch.packId = basePack.id

    this.store.reportRunResult({
      projectId: this.projectId,
      runId: run.id,
      status: 'running',
      result: { groupId: this.groupId, role: branch.role, binding: branch.binding, version: branch.role.flowVersion,
        isolation: this.isolationPlan.strategy },
      summary: `Running parallel branch "${branch.spec.id}" (attempt #${String(branch.attempt)})`,
      requestId: `parallel-run-start:${this.groupId}:${attemptId}`,
      actor: branch.role.roleId,
      sourceRef: `parallel:${this.groupId}`,
    })

    this.emitUpdate(`branch_started:${branch.spec.id}`)

    const taskPromise = (async (): Promise<void> => {
      let worktreeHandle: IsolatedWorktreeHandle | undefined
      try {
        let execWorkspace = this.workspaceRoot
        if (
          isWriter
          && this.isolationPlan.strategy === 'worktree_parallel'
          && this.isolationPlan.git.headCommit !== null
        ) {
          worktreeHandle = await createIsolatedWorktree(
            this.workspaceRoot,
            branch.spec.id,
            this.isolationPlan.git.headCommit,
          )
          this.activeWorktrees.set(attemptId, worktreeHandle)
          execWorkspace = worktreeHandle.worktreePath
        }

        const outcome = await this.runner({
          groupId: this.groupId,
          branch: branch.spec,
          role: branch.role,
          binding: branch.binding,
          taskId: branch.taskId,
          pack: basePack,
          runId: run.id,
          attempt: branch.attempt,
          attemptId,
          workspacePath: execWorkspace,
          ...result.delivery ? { previousDelivery: result.delivery } : {},
          upstreamSummaries,
          signal: abortController.signal,
          onChildSession: (childSessionId: string) => {
            if (branch.activeAttemptId === attemptId) {
              branch.childSessionId = childSessionId
            }
          },
        })

        let extractedPatch = outcome.patch
        if (worktreeHandle !== undefined && outcome.status === 'succeeded' && extractedPatch === undefined) {
          extractedPatch = await extractWorktreePatch(
            worktreeHandle.worktreePath,
            worktreeHandle.baseCommit,
            branch.spec.id,
            branch.spec.writeScope ?? [],
          )
        }

        const finalOutcome: ParallelBranchExecutionOutcome = {
          ...outcome,
          ...extractedPatch === undefined ? {} : { patch: extractedPatch },
          ...extractedPatch !== undefined && extractedPatch.touchedFiles.length > 0
            ? { changedFiles: [...extractedPatch.touchedFiles] }
            : {},
        }

        const conflict = outcome.status === 'succeeded' ? this.store.contextConstraintConflict(basePack) : undefined
        this.commitAttemptOutcome(branch.spec.id, attemptId, conflict === undefined
          ? finalOutcome
          : { ...outcome, status: 'failed', summary: conflict, error: conflict })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        const isCancelled = abortController.signal.aborted || this.cancelled
        this.commitAttemptOutcome(branch.spec.id, attemptId, {
          status: isCancelled ? 'cancelled' : 'failed',
          summary: isCancelled ? 'Cancelled.' : msg,
          ...isCancelled ? {} : { error: msg },
        })
      } finally {
        if (worktreeHandle !== undefined && this.cancelled && !this.grantSignal?.aborted) {
          await worktreeHandle.cleanup().catch(() => {})
          this.activeWorktrees.delete(attemptId)
        }
      }
    })()

    this.inFlightPromises.add(taskPromise)
    void taskPromise.finally(() => {
      this.inFlightPromises.delete(taskPromise)
    })
  }

  private async cleanupAllWorktrees(): Promise<void> {
    if (this.grantSignal?.aborted) return
    const handles = [...this.activeWorktrees.values()]
    this.activeWorktrees.clear()
    await Promise.all(handles.map(h => h.cleanup().catch(() => {})))
  }

  private checkQuiescence(): void {
    if (this.runningIds.size > 0) return
    const hasRunnableQueued = this.orderedIds.some((id) => {
      const b = this.branches.get(id)
      if (b === undefined || b.status !== 'queued') return false
      return (b.spec.dependsOn ?? []).every(depId => this.branches.get(depId)?.status === 'succeeded')
    })
    if (hasRunnableQueued) return

    this.finishedAt = Date.now()
    void this.cleanupAllWorktrees()
    this.resolveQuiescenceWaiters()
  }

  private waitForQuiescence(): Promise<ParallelGroupSnapshot> {
    const snap = this.snapshot()
    if (this.runningIds.size === 0 && snap.status !== 'running') {
      return Promise.resolve(snap)
    }
    return new Promise<ParallelGroupSnapshot>((resolve) => {
      this.settleResolvers.push(resolve)
      this.checkQuiescence()
    })
  }

  private resolveQuiescenceWaiters(): void {
    if (this.settleResolvers.length === 0) return
    const snap = this.snapshot()
    const waiters = this.settleResolvers.splice(0, this.settleResolvers.length)
    for (const resolve of waiters) resolve(snap)
  }

  private emitUpdate(reason: string): void {
    this.onUpdate?.(this.snapshot(), reason)
  }
}

/** In-memory registry of active and recent parallel DAG groups for HTTP/UI queries, retry, and cancel. */
export class ParallelGroupRegistry {
  private readonly groups = new Map<string, ParallelDagCoordinator>()
  private readonly maxRetained = 24

  /**
   * Retain the coordinator and evict the oldest group above the retention limit.
   * @param coordinator - Group to index by its ID.
   */
  register(coordinator: ParallelDagCoordinator): void {
    this.groups.set(coordinator.groupId, coordinator)
    if (this.groups.size > this.maxRetained) {
      const oldest = this.groups.keys().next().value
      if (oldest !== undefined) this.groups.delete(oldest)
    }
  }

  /**
   * Look up a retained group.
   * @param groupId - Group identifier.
   * @returns Coordinator if retained, otherwise undefined.
   */
  get(groupId: string): ParallelDagCoordinator | undefined {
    return this.groups.get(groupId)
  }

  /**
   * Resolve a parallel tool call.
   * @param callId - Originating tool call identifier.
   * @returns First matching retained group, or undefined.
   */
  findByCallId(callId: string): ParallelDagCoordinator | undefined {
    for (const group of this.groups.values()) {
      if (group.callId === callId) return group
    }
    return undefined
  }

  /**
   * Read the current state of every retained group.
   * @returns Snapshots of all retained groups in insertion order.
   */
  listSnapshots(): ParallelGroupSnapshot[] {
    return [...this.groups.values()].map(g => g.snapshot())
  }
}

function buildParallelBranchPrompt(execCtx: ParallelBranchExecutionContext): string {
  const { role, pack, branch, workspacePath, upstreamSummaries } = execCtx
  const lines: string[] = [
    `You are executing parallel branch "${branch.id}" in the "${role.name}" (${role.roleId}) role.`,
    `Role responsibility: ${role.responsibility}`,
    `Working directory for this branch: ${workspacePath}`,
    '',
    '## L0 · Task',
    ...pack.l1.phase ? [`Phase: ${pack.l1.phase}`] : [],
    ...pack.l1.checkout ? [`Git checkout: ${pack.l1.checkout}`] : [],
    `${pack.l0Title} (taskId: ${pack.taskId}, packId: ${pack.id}, attempt: #${String(execCtx.attempt)})`,
    '',
    '## L1 · Objective & Hard Constraints',
    `Objective: ${pack.l1.objective}`,
  ]
  if (pack.l1.acceptance.length > 0) {
    lines.push('Acceptance criteria:')
    for (const item of pack.l1.acceptance) lines.push(`- ${item}`)
  }
  if (pack.l1.constraints.length > 0) {
    lines.push('Hard constraints:')
    for (const item of pack.l1.constraints) lines.push(`- ${item}`)
  }
  if (pack.l1.writeScope.length > 0) {
    lines.push(`Allowed write scope (stay strictly inside): ${pack.l1.writeScope.join(', ')}`)
  }
  const upstreamKeys = Object.keys(upstreamSummaries)
  if (upstreamKeys.length > 0) {
    lines.push('', '## Upstream Branch Results')
    for (const key of upstreamKeys) {
      lines.push(`- [${key}]: ${upstreamSummaries[key] ?? ''}`)
    }
  }
  if (pack.l2Refs.length > 0) {
    lines.push('', '## L2 · On-Demand References (use `pack_resolve`)')
    for (const ref of pack.l2Refs) lines.push(`- ${ref}`)
  }
  lines.push(
    '',
    '## Output Contract',
    '- Use `atlas_query` for read-only codebase inspection.',
    '- Keep your response concise, structured, and proportional to the task.',
    'Evidence required: ' + (branch.deliverable ?? (pack.l1.writeScope.length ? 'code' : 'answer')),
    '- End with Files: and Risks: on separate lines, comma separated. Run verification as a separate foreground command.',
    '- End with a clear summary of outcome, changed files (if any), verification evidence, and open risks.',
  )
  return lines.join('\n')
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

async function resolveDisplayRoute(
  ctx: Context,
  binding: AIBindingRecord | undefined,
): Promise<{ readonly provider?: string; readonly model?: string }> {
  if (binding === undefined || binding.provider === null || binding.model === null) return {}
  const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
  const providerInfo = llm?.listProviders().find(p => p.id === binding.provider)
  const modelInfo = await llm?.resolveModelInfo(binding.provider, binding.model).catch(() => undefined)
  return {
    provider: providerInfo?.name ?? binding.provider,
    model: modelInfo?.name ?? binding.model,
  }
}

/**
 * Create a subagent-backed {@link ParallelBranchRunner} bound to `ctx`, `parentAgent`, and `tracker`.
 * @param params - Cordis context, owning Main agent, tracker, and cached metrics lookup.
 * @returns Runner suitable for {@link ParallelDagCoordinator}.
 */
export function createSubagentBranchRunner(params: {
  readonly ctx: Context
  readonly parentAgent: Agent
  readonly tracker: ActiveDelegationTracker
  readonly projectId: string
  readonly workspaceRoot: string
  readonly callerChain?: DelegationChainInfo
  readonly parentBinding?: AIBindingRecord | undefined
  readonly onFlowChanged: (reason: string) => void
  readonly getCachedMetric?: (sessionId: string) => FlowContextMetric | undefined
}): ParallelBranchRunner {
  const { ctx, parentAgent, tracker, projectId, workspaceRoot, parentBinding, onFlowChanged, getCachedMetric } = params
  const callerIsSubagent = parentAgent.session.header.origin === 'subagent'
  const baseCallerChain: DelegationChainInfo = params.callerChain
    ?? tracker.resolveCallerChain(parentAgent.session.id, callerIsSubagent)
  return async (execCtx): Promise<ParallelBranchExecutionOutcome> => {
    const subagents = (ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
    if (subagents === undefined || subagents.getProvider('spawn') === undefined) {
      throw new Error('Independent subagent runtime (`spawn` provider) is unavailable.')
    }

    const { role, binding, branch, runId, attempt, taskId, pack, signal } = execCtx
    const childChain: DelegationChainInfo = {
      depth: baseCallerChain.depth + 1,
      chain: [...baseCallerChain.chain, role.roleId],
      allowedWriteScope: [...(branch.writeScope ?? [])],
    }
    const displayRoute = await resolveDisplayRoute(ctx, binding)
    let agentOptions: AgentOptions | undefined
    if (binding?.provider !== null && binding?.provider !== undefined && binding.model !== null) {
      const baseOptions = { provider: binding.provider, model: binding.model }
      agentOptions = binding.reasoningEffort === null
        ? baseOptions
        : { ...baseOptions, reasoningEffort: brandString<ReasoningEffortId>(binding.reasoningEffort) }
    }

    const childRoleBinding: CounterRoleBinding = {
      executionRoot: execCtx.workspacePath,
      recordCheck: (item) => { checks.record(item) },
      snapshot: role,
      roleId: role.roleId,
      kind: role.kind,
      projectId,
      projectRoot: workspaceRoot,
      packId: pack.id,
      taskId,
      runId,
      depth: childChain.depth,
      chain: [...childChain.chain],
      allowedWriteScope: childChain.allowedWriteScope === null ? null : [...childChain.allowedWriteScope],
    }
    let createdChildId: string | undefined
    let activation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
    let activationDisposed = false
    const disposeActivationOnce = async (): Promise<void> => {
      if (activation === undefined || activationDisposed) return
      activationDisposed = true
      const current = activation
      await current.dispose().catch(() => {})
    }
    const cancelController = new AbortController()
    const onParentSignalAbort = (): void => { cancelController.abort(signal.reason) }
    if (signal.aborted) {
      cancelController.abort(signal.reason)
    } else {
      signal.addEventListener('abort', onParentSignalAbort, { once: true })
    }
    const cancelChild = async (): Promise<void> => {
      cancelController.abort(/* plain-error: Cancellation reason is carried by the AbortSignal. */ new Error('Cancelled by user'))
      await disposeActivationOnce()
    }
    const bindChildSession = (childSessionId: string, createdAgent?: Agent): void => {
      createdChildId = childSessionId
      tracker.bindRoleSession(childSessionId, childRoleBinding)
      if (createdAgent !== undefined) applyCounterRoleToolRestriction(createdAgent, role)
    }
    const checks = observeChecks(ctx, () => createdChildId)
    const startChildActivation = (): Promise<Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>>> =>
      tracker.runExclusiveChildStart(parentAgent.session.id, async () => {
        let unwatchCreated: (() => void) | undefined
        if (typeof (ctx as { on?: unknown }).on === 'function') {
          unwatchCreated = (ctx as {
            on(event: 'agent/created', listener: (payload: { agent: Agent }) => void): () => void
          }).on('agent/created', ({ agent: created }) => {
            if (created.session.header.origin === 'subagent' && created.session.header.parentSession === parentAgent.session.id) {
              bindChildSession(created.session.id, created)
              if (binding !== undefined) {
                applySessionContextPolicyOverride(ctx, created.session.id, binding)
              }
              tracker.register({
                runId,
                projectId,
                taskId,
                packId: pack.id,
                roleId: role.roleId,
                roleName: role.name,
                title: branch.title,
                provider: displayRoute.provider ?? null,
                model: displayRoute.model ?? null,
                childSessionId: created.session.id,
                parentSessionId: parentAgent.session.id,
                depth: childChain.depth,
                chain: childChain.chain,
                allowedWriteScope: childChain.allowedWriteScope ?? [],
                status: 'running',
                startedAt: Date.now(),
                cancel: cancelChild,
              })
            }
          })
        }
        const slugBase = `${role.roleId}-${branch.id}`.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').slice(0, 20) || 'branch'
        try {
          const parentMetric = await computeSessionContextMetric(ctx, parentAgent.session.id, parentBinding)
          const chosenProvider = chooseSubagentProvider({
            subagents,
            parentBinding,
            childBinding: binding,
            parentContextRatio: parentMetric === undefined ? undefined : parentMetric.percent / 100,
            // Parallel branches run in isolated worktrees with full specialist presets (`fs`/`shell`).
            parentProvidesChildTools: false,
            isParallelFanOut: true,
          })
          return await subagents.startActivation({
            provider: chosenProvider,
            cwd: execCtx.workspacePath,
            label: `${role.name} · ${branch.title}`,
            name: `${slugBase}-${String(attempt)}-${randomUUID().slice(0, 4)}`,
            prompt: [{
              type: 'text',
              text: `${buildParallelBranchPrompt(execCtx)}\nDelegation chain: ${childChain.chain.join(' -> ')} `
                + `(depth ${String(childChain.depth)}/${String(MAX_DELEGATION_DEPTH)}).`,
            }],
            parent: parentAgent,
            ...chosenProvider === 'fork' ? {} : { agentPreset: rolePresetId(role) },
            ...agentOptions === undefined ? {} : { agentOptions },
            signal: cancelController.signal,
            delivery: 'caller',
          })
        } finally {
          unwatchCreated?.()
        }
      })

    try {
      return await tracker.runWithConcurrencySlot(
        parentAgent.session.id,
        callerIsSubagent,
        cancelController.signal,
        async () => {
          const before = await deliveryBaseline(execCtx.workspacePath)
          cancelController.signal.throwIfAborted()
          activation = await startChildActivation()
          bindChildSession(activation.childId)

          if (binding !== undefined) {
            applySessionContextPolicyOverride(ctx, activation.childId, binding)
          }
          execCtx.onChildSession?.(activation.childId)

          const liveActivation = activation
          tracker.register({
            runId,
            projectId,
            taskId,
            packId: pack.id,
            roleId: role.roleId,
            roleName: role.name,
            title: branch.title,
            provider: displayRoute.provider ?? null,
            model: displayRoute.model ?? null,
            childSessionId: liveActivation.childId,
            parentSessionId: parentAgent.session.id,
            depth: childChain.depth,
            chain: childChain.chain,
            allowedWriteScope: childChain.allowedWriteScope ?? [],
            status: 'running',
            startedAt: Date.now(),
            cancel: cancelChild,
          })
          onFlowChanged('parallel_branch_started')
          if (cancelController.signal.aborted) {
            await disposeActivationOnce()
          }

          const settled = await liveActivation.result
          const childMetric = (await computeSessionContextMetric(ctx, liveActivation.childId, binding))
            ?? getCachedMetric?.(liveActivation.childId)
          const rawOutput = extractTextFromBlocks(settled.output)
          let status: 'succeeded' | 'failed' | 'cancelled'
          if (settled.stopReason === 'completed' && !cancelController.signal.aborted) {
            status = 'succeeded'
          } else if (settled.stopReason === 'aborted' || cancelController.signal.aborted || signal.aborted) {
            status = 'cancelled'
          } else {
            status = 'failed'
          }
          const summary = (rawOutput !== '' ? rawOutput : (settled.diagnostic ?? `Finished with status: ${settled.stopReason}`))
            .slice(0, MAX_SUMMARY_CHARS)

          const delivery = await collectDelivery({
            prior: execCtx.previousDelivery,
            root: execCtx.workspacePath, before, scope: pack.l1.writeScope, report: rawOutput,
            kind: execCtx.branch.deliverable, acceptance: pack.l1.acceptance,
            expectsChanges: pack.l1.writeScope.length > 0 || execCtx.branch.deliverable === 'code', checks: checks.checks,
          })
          if (status === 'succeeded' && delivery.issues.length) status = 'failed'
          return {
            status, delivery, changedFiles: delivery.actualChangedFiles,
            summary: delivery.issues.length ? '[' + delivery.issues.join(', ') + '] ' + summary : summary,
            ...status === 'failed' ? { error: summary } : {},
            childSessionId: liveActivation.childId,
            ...childMetric === undefined ? {} : { contextMetric: childMetric },
          }
        },
      )
    } finally {
      checks.release()
      signal.removeEventListener('abort', onParentSignalAbort)
      if (createdChildId !== undefined) tracker.unbindRoleSession(createdChildId)
      tracker.remove(runId)
      if (activation !== undefined) {
        await disposeActivationOnce()
      }
      onFlowChanged('parallel_branch_settled')
    }
  }
}

/**
 * Register the `flow_parallel` Main-only tool and HTTP control routes
 * (`/api/counter/flow/parallel`, `/retry`, `/cancel`) on `ctx`.
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param tracker - Shared active delegation tracker.
 * @param onFlowChanged - SSE notifier.
 * @param getCachedMetric - Optional cached session context metric getter.
 * @returns The live {@link ParallelGroupRegistry}.
 */
export function registerCounterParallelFlow(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  onFlowChanged: (reason: string) => void,
  resolveWorkspace: ResolveExecution,
  getCachedMetric?: (sessionId: string) => FlowContextMetric | undefined,
): ParallelGroupRegistry {
  const registry = new ParallelGroupRegistry()

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_FLOW_PARALLEL_TOOL,
      host: 'independent',
      description:
        'Execute a DAG of scoped specialist tasks in parallel (default concurrency follows the Subagent parallelism setting, up to 8) with automatic write-scope '
        + 'isolation (Git worktrees or safe single-writer downgrade), R07 budget validation, R08 stale-result protection, '
        + 'and single-branch retry without re-running succeeded siblings. Available to Main and delegated specialist roles '
        + '(up to 3 levels deep, acyclic chain, writeScope cannot exceed caller scope).',
      parameters: {
        title: {
          type: 'string',
          required: true,
          description: 'Concise group title shown on the collapsed parallel card (e.g. "Implement reader modules").',
        },
        maxConcurrency: {
          type: 'integer',
          description: 'Maximum concurrent branches (1-8, default follows the Subagent parallelism setting).',
        },
        branches: {
          type: 'array',
          required: true,
          description: 'DAG of specialist branches. Use `dependsOn` for integration nodes that wait on upstream branches.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: 'Unique short branch ID inside this group (e.g. "B1", "C").' },
              roleId: { type: 'string', required: true, description: 'Specialist Flow roleId (developer, ui-designer, plugin, git, research).' },
              title: { type: 'string', required: true, description: 'Short task title for this branch.' },
              objective: { type: 'string', required: true, description: 'L1 objective for this branch.' },
              deliverable: { type: 'string', enum: ['code', 'test', 'investigation', 'git', 'answer'] },
              acceptance: { type: 'array', required: true, items: { type: 'string' }, description: 'Verifiable acceptance criteria.' },
              constraints: { type: 'array', items: { type: 'string' }, description: 'Hard constraints checked against R07 budget.' },
              writeScope: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths this branch may write (omit for read-only).' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Upstream branch IDs that must succeed before this branch starts.' },
              l2Refs: { type: 'array', items: { type: 'string' }, description: 'Optional on-demand L2 references.' },
              assetRefs: { type: 'array', items: { type: 'string' }, description: 'Optional confirmed asset references (e.g. "design:<id>@<ver>").' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            groupId: { type: 'string', required: true },
            title: { type: 'string', required: true },
            status: { type: 'string', required: true, enum: ['running', 'succeeded', 'partial_failed', 'cancelled'] },
            isolationStrategy: { type: 'string', required: true },
            isolationReasons: { type: 'array', required: true, items: { type: 'string' } },
            counts: {
              type: 'object',
              required: true,
              additionalProperties: false,
              properties: {
                total: { type: 'integer', required: true },
                succeeded: { type: 'integer', required: true },
                failed: { type: 'integer', required: true },
                running: { type: 'integer', required: true },
                queued: { type: 'integer', required: true },
                blocked: { type: 'integer', required: true },
                cancelled: { type: 'integer', required: true },
              },
            },
            integrationMessage: { type: 'string' },
            branches: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  roleId: { type: 'string', required: true },
                  roleName: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  attempt: { type: 'integer', required: true },
                  durationMs: { type: 'integer', required: true },
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  contextPercent: { type: 'integer' },
                  contextEstimated: { type: 'boolean' },
                  summary: { type: 'string', required: true },
                  error: { type: 'string' },
                  dependsOn: { type: 'array', required: true, items: { type: 'string' } },
                  changedFiles: { type: 'array', required: true, items: { type: 'string' } },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: [
            `Parallel group "${value.title}" (${value.status}) — ${String(value.counts.succeeded)}/${String(value.counts.total)} succeeded`
              + `${value.counts.failed > 0 ? `, ${String(value.counts.failed)} failed` : ''} [${value.isolationStrategy}]`,
            ...value.integrationMessage === undefined ? [] : [`Integration: ${value.integrationMessage}`],
            ...value.branches.map(b => `- [${b.status}] ${b.id} (${b.roleName}): ${b.title} — ${b.summary.slice(0, 180)}`),
          ].join('\n'),
        }],
        presentationMeta: (_args, value) => ({
          kind: 'counter-parallel-group',
          groupId: value.groupId,
          title: value.title,
          status: value.status,
          isolationStrategy: value.isolationStrategy,
          isolationReasons: [...value.isolationReasons],
          ...value.integrationMessage === undefined ? {} : { integrationMessage: value.integrationMessage },
          counts: { ...value.counts },
          branches: value.branches.map(b => ({ ...b })),
        }),
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('flow_parallel requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const workspace = resolveWorkspace(exec.agent.session)
        if (workspace.restricted || workspace.readOnlyRoots.length) throw new ToolArgsError(['Use subagent for restricted workspace folders.'])
        const callerRole = requireCounterCapability(roleContext, 'flow.parallel', COUNTER_FLOW_PARALLEL_TOOL)
        const callerChain = resolveCounterDelegationChain(tracker, roleContext, exec.agent)
        const callerActor = callerRole.roleId

        const root = roleContext.projectRoot
        const project = roleContext.project
        const flow = roleContext.flow

        const rawBranches: ParallelBranchInput[] = args.branches.map(b => ({
          id: b.id.trim(),
          roleId: b.roleId.trim(),
          title: b.title.trim(),
          objective: b.objective.trim(),
          ...b.deliverable ? { deliverable: b.deliverable } : {},
          acceptance: b.acceptance.map(a => a.trim()).filter(Boolean),
          ...b.constraints === undefined ? {} : { constraints: b.constraints.map(c => c.trim()).filter(Boolean) },
          ...b.writeScope === undefined ? {} : { writeScope: b.writeScope.map(w => w.trim()).filter(Boolean) },
          ...b.dependsOn === undefined ? {} : { dependsOn: b.dependsOn.map(d => d.trim()).filter(Boolean) },
          ...b.l2Refs === undefined ? {} : { l2Refs: b.l2Refs.map(r => r.trim()).filter(Boolean) },
          ...b.assetRefs === undefined ? {} : { assetRefs: b.assetRefs.map(r => r.trim()).filter(Boolean) },
        }))

        let orderedSpecs: readonly ParallelBranchInput[]
        try {
          orderedSpecs = validateParallelDag(rawBranches)
        } catch (error: unknown) {
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }

        const roleByBranchId = new Map<string, {
          readonly role: FlowRoleRecord
          readonly binding: AIBindingRecord | undefined
          readonly budgetTokens: number
          readonly provider?: string
          readonly model?: string
        }>()
        const assetBindingsByBranchId = new Map<string, readonly ResolvedDesignAssetBinding[]>()
        const enrichedById = new Map<string, ParallelBranchInput>()

        // Validate every branch role, §4.2 depth/cycle/scope guard, confirmed asset refs, and R07 budget before launching.
        for (const spec of orderedSpecs) {
          const role = flow.roles.find(r => r.roleId === spec.roleId)
          if (role === undefined || role.kind !== 'specialist') {
            throw new ToolArgsError([
              `Branch "${spec.id}" targets invalid specialist role "${spec.roleId}". `
              + `Available specialists: ${flow.roles.filter(r => r.kind === 'specialist').map(r => r.roleId).join(', ')}.`,
            ])
          }
          try {
            validateSpecialistDelegation({
              caller: callerChain,
              targetRoleId: role.roleId,
              requestedWriteScope: spec.writeScope ?? [],
            })
          } catch (error: unknown) {
            if (error instanceof DelegationGuardError) {
              throw new ToolArgsError([`Branch "${spec.id}": ${error.message}`])
            }
            throw error
          }
          let resolvedAssets
          try {
            resolvedAssets = resolveDesignAssetRefs(store, project.id, spec.assetRefs ?? [])
          } catch (error: unknown) {
            if (error instanceof ToolArgsError) {
              throw new ToolArgsError([`Branch "${spec.id}": ${error.message}`])
            }
            throw error
          }
          assetBindingsByBranchId.set(spec.id, resolvedAssets.bindings)
          const mergedL2Refs = [...new Set([...(spec.l2Refs ?? []), ...resolvedAssets.l2Refs])]
          const mergedConstraints = [...new Set([...(spec.constraints ?? []), ...resolvedAssets.constraints])]
          enrichedById.set(spec.id, { ...spec, l2Refs: mergedL2Refs, constraints: mergedConstraints })
          const binding = resolveFlowRoleBinding(ctx, flow.bindings, role.roleId)
          const effectiveWindow = await resolveRoleEffectiveWindow(ctx, binding)
          try {
            const budget = validateHardConstraintBudget({
              title: spec.title,
              objective: spec.objective,
              acceptance: spec.acceptance,
              constraints: [...new Set([
                ...store.resolveTaskConstraints(project.id, { writeScope: spec.writeScope ?? [] }),
                ...resolvedAssets.bindings.map(item => `asset:${item.assetId}@${String(item.version)}`),
                ...mergedConstraints,
              ])],
              writeScope: spec.writeScope ?? [],
              effectiveWindow,
            })
            const displayRoute = await resolveDisplayRoute(ctx, binding)
            roleByBranchId.set(spec.id, {
              role,
              binding,
              budgetTokens: budget.budgetTokens,
              ...displayRoute.provider === undefined ? {} : { provider: displayRoute.provider },
              ...displayRoute.model === undefined ? {} : { model: displayRoute.model },
            })
          } catch (error: unknown) {
            if (error instanceof FlowBudgetExceededError || error instanceof TimelineValidationError) {
              throw new ToolArgsError([`Branch "${spec.id}": ${error.message}`])
            }
            throw error
          }
        }

        const enrichedSpecs = orderedSpecs.map(spec => enrichedById.get(spec.id) ?? spec)
        const isolationPlan = await planWriteIsolation(
          root,
          enrichedSpecs.map(s => ({ id: s.id, writeScope: s.writeScope ?? [] })),
        )

        const coordinator = new ParallelDagCoordinator({
          grantSignal: workspace.grantSignal,
          callId: exec.callId,
          title: args.title.trim(),
          projectId: project.id,
          workspaceRoot: root,
          maxConcurrency: args.maxConcurrency ?? resolveParallelDefaultConcurrency(ctx),
          store,
          isolationPlan,
          orderedSpecs: enrichedSpecs,
          roleByBranchId,
          assetBindingsByBranchId,
          actor: callerActor,
          sourceRef: `session:${exec.agent.session.id}`,
          runner: createSubagentBranchRunner({
            ctx,
            parentAgent: exec.agent,
            tracker,
            projectId: project.id,
            workspaceRoot: root,
            callerChain,
            parentBinding: flow.bindings[callerRole.roleId] ?? flow.bindings['main'],
            onFlowChanged,
            ...getCachedMetric === undefined ? {} : { getCachedMetric },
          }),
          onUpdate: (_snap, reason) => {
            onFlowChanged(`parallel_${reason}`)
          },
        })
        registry.register(coordinator)

        const settled = await coordinator.run(exec.signal)
        return {
          groupId: settled.groupId,
          title: settled.title,
          status: settled.status,
          isolationStrategy: settled.isolationStrategy,
          isolationReasons: [...settled.isolationReasons],
          counts: { ...settled.counts },
          ...settled.integration === undefined ? {} : { integrationMessage: settled.integration.message },
          branches: settled.branches.map(b => ({
            id: b.id,
            roleId: b.roleId,
            roleName: b.roleName,
            title: b.title,
            status: b.status,
            attempt: b.attempt,
            durationMs: b.durationMs,
            ...b.provider === undefined ? {} : { provider: b.provider },
            ...b.model === undefined ? {} : { model: b.model },
            ...b.contextPercent === undefined ? {} : { contextPercent: b.contextPercent },
            ...b.contextEstimated === undefined ? {} : { contextEstimated: b.contextEstimated },
            summary: b.summary,
            ...b.error === undefined ? {} : { error: b.error },
            dependsOn: [...b.dependsOn],
            changedFiles: [...b.changedFiles],
          })),
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Parallel · ${args.title}`,
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: register flow_parallel tool')
  })

  // HTTP control routes for live parallel card hydration, single-branch retry, and cancel.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/parallel',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const parsedUrl = new URL(request.url ?? '/api/counter/flow/parallel', 'http://localhost')
        const callId = parsedUrl.searchParams.get('callId')?.trim()
        const groupId = parsedUrl.searchParams.get('groupId')?.trim()
        let rawSnapshots
        if (groupId !== undefined && groupId !== '') {
          const g = registry.get(groupId)
          rawSnapshots = g === undefined ? [] : [g.snapshot()]
        } else if (callId !== undefined && callId !== '') {
          const g = registry.findByCallId(callId)
          rawSnapshots = g === undefined ? [] : [g.snapshot()]
        } else {
          rawSnapshots = registry.listSnapshots()
        }

        const projectFilter = parsedUrl.searchParams.get('projectId')
        if (projectFilter) rawSnapshots = rawSnapshots.filter(group => group.projectId === projectFilter)
        const enriched = await Promise.all(rawSnapshots.map(async group => ({
          ...group,
          branches: await Promise.all(group.branches.map(async (b) => {
            if (b.childSessionId === undefined || b.contextPercent !== undefined) return b
            let binding: AIBindingRecord | undefined
            try {
              const flowState = store.getFlowState(group.projectId)
              binding = resolveFlowRoleBinding(ctx, flowState.bindings, b.roleId)
            } catch {
              binding = undefined
            }
            const metric = (await computeSessionContextMetric(ctx, b.childSessionId, binding)
              .catch(() => undefined))
              ?? getCachedMetric?.(b.childSessionId)
            return metric === undefined
              ? b
              : { ...b, contextPercent: metric.percent, contextEstimated: metric.estimated }
          })),
        })))

        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, groups: enriched }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: parallel groups read route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/parallel/retry',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as { projectId?: string; groupId?: string; branchId?: string } | null
        const groupId = typeof body?.groupId === 'string' ? body.groupId.trim() : ''
        const branchId = typeof body?.branchId === 'string' ? body.branchId.trim() : ''
        if (groupId === '' || branchId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'groupId and branchId are required' }))
          return
        }
        const coordinator = registry.get(groupId)
        if (coordinator === undefined || (body?.projectId && coordinator.projectId !== body.projectId)) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Parallel group "${groupId}" is not active in memory` }))
          return
        }
        coordinator.grantSignal?.throwIfAborted()
        const target = coordinator.snapshot().branches.find(item => item.id === branchId)
        if (!target || !['failed', 'cancelled'].includes(target.status)) throw new Error('Branch is not eligible for retry')
        // Launch retry asynchronously so UI receives immediate acknowledgement & live SSE updates.
        void coordinator.retryBranch(branchId).catch(() => {})
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, group: coordinator.snapshot() }))
      } catch (error: unknown) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: parallel branch retry route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/parallel/cancel',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as { projectId?: string; groupId?: string; callId?: string } | null
        const groupId = typeof body?.groupId === 'string' ? body.groupId.trim() : ''
        const callId = typeof body?.callId === 'string' ? body.callId.trim() : ''
        let coordinator
        if (groupId !== '') coordinator = registry.get(groupId)
        else if (callId !== '') coordinator = registry.findByCallId(callId)
        if (coordinator === undefined || (body?.projectId && coordinator.projectId !== body.projectId)) {
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, cancelled: false }))
          return
        }
        const snap = await coordinator.cancel()
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, cancelled: true, group: snap }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: parallel group cancel route')

  return registry
}
