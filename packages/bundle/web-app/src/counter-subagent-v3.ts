/**
 * Counter v3 `subagent` tool: minimal native helper subagent built on `ctx.subagents`.
 * Adds only two clean controls over standard development:
 * 1. `fork: true` — branches from the current conversation baseline while strictly keeping
 *    Main's exact model and reasoning effort. Supports parallel write isolation via
 *    non-destructive working-tree snapshot commits + temporary Git worktrees + safe 3-way merge.
 * 2. `roleId` — selects the user's Flow-configured model and reasoning effort for standalone
 *    helper subagents (`fork: false`).
 * No rigid report templates, no forced verification gates — Main decides everything.
 * @module @deepseek-ai/dsh-web-app/counter-subagent-v3
 */

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore } from '@counter/project'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { resolveFlowRoleBinding, type ActiveDelegationTracker, type SubagentRuntimeCapable } from './counter-flow-delegation.ts'
import { resolveCounterRole, rolePresetId } from './counter-role-policy.ts'
import { formatDynamicContextPackPrompt, resolveDynamicContextPack } from './counter-context-pack.ts'
import {
  coordinateCrossRepoApply,
  planCrossRepoExecution,
  resolveCanonicalRepoKey,
  type CrossRepoBranchPlan,
  type CrossRepoRepoPatchBatch,
} from './counter-cross-repo.ts'
import type { ResolveExecution } from './counter-workspace-runtime.ts'
import {
  type DirectedWriteTarget,
} from './counter-session-mounts.ts'
import {
  createIsolatedWorktree,
  createWorkingTreeSnapshotCommit,
  extractWorktreePatch,
  integrateSnapshotPatchesSafely,
  type ExtractedBranchPatch,
  type IsolatedWorktreeHandle,
} from './counter-worktree-isolation.ts'
import type { CounterAcpPool } from './counter-acp-session.ts'
import { UnifiedCliSessionHub } from './counter-cli-hub.ts'
import { COUNTER_CLI_PROVIDER_PREFIX, mainCliAcpTaskKey } from './counter-cli-llm-adapter.ts'

/** Model-facing tool name for Counter v3 native helper subagents. */
export const COUNTER_SUBAGENT_V3_TOOL = 'subagent'

/** A textual assignment cannot authorize a different cwd. Reject it before creating a job. */
export function validateSubagentTargets(args: Record<string, unknown>): string | undefined {
  const tasks = Array.isArray(args['tasks']) && args['tasks'].length > 0 ? args['tasks'] as unknown[] : [args]
  for (const item of tasks) {
    if (!item || typeof item !== 'object') return 'Each subagent task must be an object.'
    const branch = item as Record<string, unknown>
    const target = branch['targetMount'] ?? args['targetMount']
    if (target !== undefined && (typeof target !== 'string' || !target.trim() || target.trim() === '@')) {
      return 'Set targetMount to primary or a writable folder alias.'
    }
    if (target === undefined && typeof branch['prompt'] === 'string' && /\btargetMount["']?\s*[:=]/u.test(branch['prompt'])) {
      return 'No worker started. Put targetMount beside prompt as a JSON field, not inside the prompt. Use primary for the main folder.'
    }
  }
  return undefined
}

interface SubagentBranchSpec {
  readonly title: string
  readonly prompt: string
  readonly taskId?: string
  readonly targetMount?: string
  readonly writeScope?: readonly string[]
}

/**
 * Enrich a subagent v3 branch prompt with dynamic Timeline hard constraints, UI design clauses,
 * and verified anchors matching the branch's `taskId` / `writeScope` (zero extra LLM calls).
 */
export function buildSubagentBranchPrompt(
  store: CounterProjectStore,
  projectId: string,
  branch: { readonly prompt: string; readonly writeScope?: readonly string[]; readonly taskId?: string },
): string {
  try {
    const pack = resolveDynamicContextPack(store, {
      projectId,
      ...branch.taskId === undefined || branch.taskId.trim() === '' ? {} : { taskId: branch.taskId.trim() },
      ...branch.writeScope === undefined ? {} : { writeScope: branch.writeScope },
      softBudgetTokens: 800,
    })
    if (pack.items.length === 0 && pack.conflicts.length === 0) return branch.prompt
    const header = formatDynamicContextPackPrompt(pack)
    return header === '' ? branch.prompt : `${header}\n\n---\n${branch.prompt}`
  } catch {
    return branch.prompt
  }
}

function extractText(blocks: readonly ContentBlock[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim()
}

function resolveBranchModelOptions(
  ctx: Context,
  store: CounterProjectStore,
  projectId: string,
  parent: Agent,
  fork: boolean,
  roleId: string | undefined,
): { readonly agentOptions: AgentOptions; readonly resolvedRoleId: string; readonly presetId: string } {
  const flow = store.getFlowState(projectId)
  const parentModel = parent.model.current()
  if (fork) {
    // Hard invariant: Fork ALWAYS preserves Main's exact provider, model, and reasoning effort.
    const provider = parentModel?.provider ?? parent.options.provider
    const model = parentModel?.model ?? parent.options.model
    const effort = parentModel?.reasoningEffort ?? parent.options.reasoningEffort
    return {
      agentOptions: {
        ...provider === undefined ? {} : { provider },
        ...model === undefined ? {} : { model },
        ...effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(effort) },
      },
      resolvedRoleId: 'main',
      presetId: 'counter-main',
    }
  }
  const targetRoleId = roleId?.trim() || flow.roles.find(r => r.kind === 'specialist')?.roleId
  const role = flow.roles.find(r => r.roleId === targetRoleId)
  if (role === undefined) throw new ToolArgsError([`Unknown Flow role: ${targetRoleId ?? '(none)'}. Select a configured role via flow_read.`])
  if (role.kind === 'atlas') {
    throw new ToolArgsError(['Use the `atlas` tool for read-only codebase locating instead of `subagent(roleId="atlas")`.'])
  }
  const binding = resolveFlowRoleBinding(ctx, flow.bindings, role.roleId)
  const parentProvider = parentModel?.provider ?? parent.options.provider
  const parentModelId = parentModel?.model ?? parent.options.model
  const provider = binding?.provider ?? parentProvider
  const model = binding?.model ?? parentModelId
  const effort = binding?.reasoningEffort ?? undefined
  return {
    agentOptions: {
      ...provider === undefined ? {} : { provider },
      ...model === undefined ? {} : { model },
      ...effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(effort) },
    },
    resolvedRoleId: role.roleId,
    presetId: rolePresetId(role),
  }
}

function latestTurnEndSeq(parent: Agent): number | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read for exact fork boundary.
  const events = parent.session.snapshotEvents()
  return events.findLast(event => event.type === 'turn/end')?.seq
}

/**
 * Register the minimal Counter v3 `subagent` tool supporting `fork` and Flow `roleId` selection.
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param tracker - Active delegation tracker.
 */
export function registerCounterSubagentV3Tool(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  acpPool: CounterAcpPool | undefined,
  cliHub: UnifiedCliSessionHub | undefined,
  resolveWorkspace: ResolveExecution,
): void {
  const hub = cliHub ?? (acpPool !== undefined ? new UnifiedCliSessionHub(acpPool) : undefined)
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_SUBAGENT_V3_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Delegate a self-contained task to a specialist by roleId. Use fork:true only when the branch needs the current conversation and model. '
        + 'Parallel edits need disjoint writeScope. Pass targetMount beside prompt for an attached repo. Handle small local edits directly.',
      parameters: {
        prompt: {
          type: 'string',
          description: 'Task prompt for a single subagent run (omit when passing `tasks`).',
        },
        title: {
          type: 'string',
          description: 'Optional short display title for a single subagent run.',
        },
        fork: {
          type: 'boolean',
          description: 'When true, fork from the current conversation baseline while preserving exact model and reasoning effort.',
        },
        roleId: {
          type: 'string',
          description: 'Optional Flow role ID whose user-configured model/effort should run when `fork` is false.',
        },
        taskId: {
          type: 'string',
          description: 'Optional Timeline task ID whose constraints, acceptance, and anchors should be bundled.',
        },
        targetMount: {
          type: 'string',
          description: 'Writable alias for the assigned cwd. Required when delegating an attached repo. Defaults to primary. Individual tasks may override it.',
        },
        tasks: {
          type: 'array',
          description: 'Optional list of independent tasks to run concurrently (e.g. parallel fork branches a1, a2).',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              title: { type: 'string', required: true },
              prompt: { type: 'string', required: true },
              taskId: { type: 'string' },
              targetMount: { type: 'string' },
              writeScope: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', required: true },
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  title: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  output: { type: 'string', required: true },
                  targetMount: { type: 'string' },
                  touchedFiles: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            mergeNote: { type: 'string' },
            mergeFailed: { type: 'boolean' },
          },
        },
        render(_args, value) {
          const blocks = value.results.map((r) => {
            const files = r.touchedFiles && r.touchedFiles.length > 0 ? ` [${r.touchedFiles.join(', ')}]` : ''
            const folder = r.targetMount === undefined ? '' : ` [${r.targetMount}]`
            return `### ${r.title}${folder} (${r.status})${files}\n${r.output}`
          })
          if (value.mergeNote !== undefined && value.mergeNote !== '') {
            blocks.push(`\n**Merge:** ${value.mergeNote}`)
          }
          return [{ type: 'text', text: blocks.join('\n\n') }]
        },
        presentationMeta: (_args, value) => ({
          kind: 'counter-subagent',
          status: value.mergeFailed === true || value.results.some(r => r.status !== 'completed') ? 'failed' : 'completed',
          mode: value.mode,
          results: value.results.map(r => ({
            title: r.title,
            status: r.status,
            output: r.output.slice(0, 1_200),
            ...r.targetMount === undefined ? {} : { targetMount: r.targetMount },
            ...r.touchedFiles === undefined ? {} : { touchedFiles: [...r.touchedFiles] },
          })),
          ...value.mergeNote === undefined ? {} : { mergeNote: value.mergeNote },
        }),
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('subagent requires an owning agent session')
        }
        const targetError = validateSubagentTargets(args)
        if (targetError) throw new ToolArgsError([targetError])
        const parent = exec.agent
        if (parent.session.header.origin === 'subagent') {
          throw new ToolArgsError(['Nested subagent calls are disabled; complete your task directly.'])
        }
        const subagents = (ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
        if (subagents === undefined) {
          throw new ToolContextUnavailableError('subagent runtime is unavailable')
        }

        const roleContext = resolveCounterRole(store, tracker, parent)
        const fork = args.fork === true
        const branches: SubagentBranchSpec[] = Array.isArray(args.tasks) && args.tasks.length > 0
          ? args.tasks.map(t => ({
            title: t.title.trim() || 'Branch',
            prompt: t.prompt.trim(),
            ...typeof t.taskId === 'string' && t.taskId.trim() !== '' ? { taskId: t.taskId.trim() } : {},
            ...t.targetMount !== undefined ? { targetMount: t.targetMount.trim() }
              : args.targetMount !== undefined ? { targetMount: args.targetMount.trim() } : {},
            ...Array.isArray(t.writeScope) ? { writeScope: t.writeScope } : {},
          }))
          : args.prompt !== undefined && args.prompt.trim() !== ''
            ? [{
              title: args.title?.trim() || 'Subagent',
              prompt: args.prompt.trim(),
              ...typeof args.taskId === 'string' && args.taskId.trim() !== '' ? { taskId: args.taskId.trim() } : {},
              ...typeof args.targetMount === 'string' && args.targetMount.trim() !== '' ? { targetMount: args.targetMount.trim() } : {},
            }]
            : []
        if (branches.length === 0 || branches.some(b => b.prompt === '')) {
          throw new ToolArgsError(['Provide either a non-empty `prompt` or non-empty `tasks` array.'])
        }

        const { agentOptions, resolvedRoleId, presetId } = resolveBranchModelOptions(
          ctx,
          store,
          roleContext.project.id,
          parent,
          fork,
          args.roleId,
        )
        const forkAtSeq = fork ? latestTurnEndSeq(parent) : undefined

        // Resolve directed write targets against session-attached mounts (§04 M2).
        const workspace = resolveWorkspace(parent.session, true)
        const targets: DirectedWriteTarget[] = branches.map(b => workspace.selectTarget(b.targetMount))
        const hasSecondaryMount = targets.some(t => t.kind === 'mount')

        // Isolate parallel write branches using non-destructive working-tree snapshot commits
        // so forked workers see the exact live workspace state (including uncommitted edits).
        const useWorktrees = branches.length > 1
        let snapshotCommit: string | undefined
        const repoSnapshots = new Map<string, {
          readonly snapshotCommit: string
          readonly expectedHead: string
          readonly expectedBranch: string
          readonly repoRoot: string
          readonly alias: string
        }>()
        const branchPlans: CrossRepoBranchPlan[] = []
        const worktrees: IsolatedWorktreeHandle[] = []
        const retained = new Set<IsolatedWorktreeHandle>()
        // A project opened below the Git top level needs the same path translation
        // as a secondary folder, even when every branch targets the primary.
        const planByRepo = useWorktrees && (hasSecondaryMount
          || resolveCanonicalRepoKey(roleContext.projectRoot).gitTopLevel !== targets[0]?.executionRoot)
        if (planByRepo) {
          const crossPlan = planCrossRepoExecution(branches.map((branch, idx) => ({
            branchId: `${String(idx + 1)}-${branch.title}`,
            title: branch.title,
            targetMountId: targets[idx]?.mountId ?? 'primary',
            targetAlias: targets[idx]?.alias ?? 'primary',
            targetRoot: targets[idx]?.executionRoot ?? roleContext.projectRoot,
            writeScope: branch.writeScope ?? [],
          })))
          if (!crossPlan.canRunParallel) {
            throw new ToolContextUnavailableError(
              `Cross-repo parallel isolation failed: ${crossPlan.serialFallbackReasons.join(' | ')}`,
            )
          }
          branchPlans.push(...crossPlan.branches)
          try {
            for (let i = 0; i < crossPlan.branches.length; i += 1) {
              const plan = crossPlan.branches[i]
              if (plan === undefined) continue
              const repoRoot = plan.gitTopLevel ?? plan.targetRoot
              let snap = repoSnapshots.get(plan.repoKey)
              if (snap === undefined) {
                const expectedBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
                  cwd: repoRoot, encoding: 'utf8', timeout: 5_000,
                }).trim()
                const created = await createWorkingTreeSnapshotCommit(repoRoot)
                snap = {
                  snapshotCommit: created.snapshotCommit, expectedHead: created.baseHeadCommit,
                  expectedBranch, repoRoot, alias: plan.targetAlias,
                }
                repoSnapshots.set(plan.repoKey, snap)
              }
              const wt = await createIsolatedWorktree(
                repoRoot,
                `${resolvedRoleId}-${String(i + 1)}`,
                snap.snapshotCommit,
              )
              worktrees.push(wt)
            }
          } catch (error) {
            await Promise.all(worktrees.map(wt => wt.cleanup().catch(() => undefined)))
            throw new ToolContextUnavailableError(`Cross-repo parallel isolation failed. ${String(error)}`)
          }
        } else if (useWorktrees) {
          try {
            const snapshot = await createWorkingTreeSnapshotCommit(roleContext.projectRoot)
            snapshotCommit = snapshot.snapshotCommit
            for (let i = 0; i < branches.length; i += 1) {
              const wt = await createIsolatedWorktree(
                roleContext.projectRoot,
                `${resolvedRoleId}-${String(i + 1)}`,
                snapshotCommit,
              )
              worktrees.push(wt)
            }
          } catch (error) {
            // A declared read-only scope alone cannot prevent a native CLI from writing.
            await Promise.all(worktrees.map(wt => wt.cleanup().catch(() => undefined)))
            throw new ToolContextUnavailableError(`Parallel isolation failed. Run branches individually. ${String(error)}`)
          }
        }

        const abort = new AbortController()
        const signal = workspace.grantSignal ? AbortSignal.any([exec.signal, workspace.grantSignal]) : exec.signal
        const onAbort = (): void => { abort.abort(signal.reason) }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()

        try {
          // Route all branches through `subagents.startActivation` so API and CLI sessions
          // share parallel execution, tool cards, and Git worktree isolation.
          // When `fork: true` on a CLI parent (`agy`, `codex`, `claude`, or templated CLI),
          // attempt a native fork via `UnifiedCliSessionHub` and surface the strategy cleanly.
          const parentProvider = agentOptions.provider
          const isCliFork = fork && parentProvider !== undefined && parentProvider.startsWith(COUNTER_CLI_PROVIDER_PREFIX)
          const runBranch = async (branch: SubagentBranchSpec, idx: number) => {
            abort.signal.throwIfAborted()
            const childId = brandString<SessionId>(randomUUID())
            const childKey = parentProvider === undefined ? undefined : mainCliAcpTaskKey(childId, parentProvider)
            const runId = `sub-${randomUUID().slice(0, 8)}`
            const target = targets[idx]
            const plan = branchPlans[idx]
            const targetRoot = target?.executionRoot ?? roleContext.projectRoot
            const subdirOffset = plan?.gitTopLevel !== undefined
              ? relative(plan.gitTopLevel, targetRoot)
              : ''
            const worktreeRoot = worktrees[idx]?.worktreePath
            const cwd = worktreeRoot !== undefined
              ? (subdirOffset !== '' && subdirOffset !== '.' ? join(worktreeRoot, subdirOffset) : worktreeRoot)
              : targetRoot
            const allowNativeFork = isCliFork && hub !== undefined && target?.kind !== 'mount'
            const nativeFork = allowNativeFork
              ? await hub.forkFromTask(
                parentProvider,
                mainCliAcpTaskKey(parent.id, parentProvider),
                { cwd, signal: abort.signal },
              ).catch(() => undefined)
              : undefined

            const childName = `${resolvedRoleId.replace(/[^a-z0-9-]+/giu, '-').toLowerCase().slice(0, 18) || 'agent'}-${String(idx + 1)}-${runId.slice(-4)}`
            let activation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
            try {
              if (hub !== undefined && childKey !== undefined && parentProvider !== undefined) {
                if (nativeFork?.mode === 'native-fork' && nativeFork.sessionId !== undefined) {
                  hub.stageForkedBinding(childKey, parentProvider, nativeFork.sessionId)
                } else if (nativeFork?.mode === 'fork-on-prompt' && nativeFork.parentSessionId !== undefined) {
                  hub.stageClaudeFork(childKey, nativeFork.parentSessionId)
                }
              }
              tracker.bindRoleSession(childId, {
                roleId: resolvedRoleId,
                kind: fork ? 'main' : 'specialist',
                projectId: roleContext.project.id,
                projectRoot: roleContext.projectRoot,
                executionRoot: cwd,
                ...target?.kind === 'mount' ? { assignedMount: { mountId: target.mountId, rootPath: target.executionRoot } } : {},
                depth: 1,
                chain: ['main', resolvedRoleId],
                allowedWriteScope: branch.writeScope ?? null,
              })
              const branchPrompt = buildSubagentBranchPrompt(store, roleContext.project.id, branch)
              const effectivePrompt = target?.kind === 'mount'
                ? `Assigned workspace root: @${target.alias}. Work only in the assigned cwd ${JSON.stringify(cwd)}; use paths relative to it.\n${branchPrompt}`
                : branchPrompt
              activation = await subagents.startActivation({
                childId,
                provider: 'spawn',
                parent,
                name: childName,
                label: branch.title.slice(0, 56),
                agentPreset: presetId,
                agentOptions,
                cwd,
                ...fork ? {
                  forkFromSessionId: parent.id,
                  ...forkAtSeq === undefined ? {} : { forkAtSeq },
                } : {},
                prompt: [{ type: 'text', text: effectivePrompt }],
                delivery: 'caller',
                signal: abort.signal,
              })
              tracker.register({
                runId,
                projectId: roleContext.project.id,
                taskId: '',
                packId: '',
                roleId: resolvedRoleId,
                roleName: resolvedRoleId,
                title: branch.title.slice(0, 60),
                provider: agentOptions.provider ?? null,
                model: agentOptions.model ?? null,
                childSessionId: activation.childId,
                parentSessionId: parent.id,
                depth: 1,
                chain: ['main', resolvedRoleId],
                status: 'running',
                startedAt: Date.now(),
                cancel: async () => { await activation?.dispose().catch(() => undefined) },
              })
              const disposeChild = (): void => { void activation?.dispose().catch(() => undefined) }
              abort.signal.addEventListener('abort', disposeChild, { once: true })
              if (abort.signal.aborted) disposeChild()
              const res = await activation.result.finally(() => { abort.signal.removeEventListener('abort', disposeChild) })
              let patch: ExtractedBranchPatch | undefined
              const worktree = worktrees[idx]
              const repoSnap = plan !== undefined ? repoSnapshots.get(plan.repoKey) : undefined
              const patchBase = repoSnap?.snapshotCommit ?? snapshotCommit
              if (patchBase !== undefined && worktree !== undefined) {
                try {
                  patch = await extractWorktreePatch(
                    worktree.worktreePath,
                    patchBase,
                    `${String(idx + 1)}-${branch.title}`,
                    plan !== undefined ? plan.repoRelativeWriteScope : (branch.writeScope ?? []),
                  )
                } catch (error) {
                  retained.add(worktree)
                  throw new Error(`Patch extraction failed. Worktree retained at ${worktree.worktreePath}: ${String(error)}`)
                }
              }
              return {
                title: branch.title,
                status: res.stopReason,
                output: extractText(res.output) || `(finished: ${res.stopReason})`,
                touchedFiles: patch?.touchedFiles ?? [],
                patch,
                readOnly: branch.writeScope?.length === 0,
                repoKey: plan?.repoKey,
              }
            } finally {
              tracker.remove(runId)
              tracker.unbindRoleSession(childId)
              if (hub !== undefined && childKey !== undefined && parentProvider !== undefined) {
                hub.takeForkedBinding(childKey, parentProvider)
                hub.takeClaudeFork(childKey)
              }
              if (activation !== undefined) {
                await activation.dispose().catch(() => undefined)
              }
            }
          }

          // Do not remove a sibling worktree while its activation is still running.
          const outcomes = await Promise.allSettled(branches.map(runBranch))
          // A cancelled activation can reject before patch extraction. Preserve its isolated files instead of cleaning them up.
          if (workspace.grantSignal?.aborted && worktrees.length > 0) {
            for (const wt of worktrees) retained.add(wt)
            const paths = worktrees.map(wt => wt.worktreePath).join(', ')
            throw new Error(`Workspace grants changed. No merge started. Worktrees retained at ${paths}`)
          }
          const settled = outcomes.map((outcome, idx) => outcome.status === 'fulfilled'
            ? outcome.value
            : {
              title: branches[idx]?.title ?? 'Branch',
              status: 'error',
              output: String(outcome.reason),
              touchedFiles: [],
              patch: undefined,
              readOnly: true,
              repoKey: branchPlans[idx]?.repoKey,
            })

          let mergeNote: string | undefined
          let mergeFailed = false
          if (repoSnapshots.size > 0) {
            const byRepo = new Map<string, ExtractedBranchPatch[]>()
            for (const item of settled) {
              if (item.patch === undefined || item.repoKey === undefined) continue
              const list = byRepo.get(item.repoKey) ?? []
              list.push(item.patch)
              byRepo.set(item.repoKey, list)
            }
            const batches: CrossRepoRepoPatchBatch[] = []
            for (const [repoKey, snap] of repoSnapshots) {
              batches.push({
                repoKey,
                alias: snap.alias,
                targetRoot: snap.repoRoot,
                baseSnapshotCommit: snap.snapshotCommit,
                expectedHead: snap.expectedHead,
                expectedBranch: snap.expectedBranch,
                patches: byRepo.get(repoKey) ?? [],
              })
            }
            const blocked = settled.some(item => item.status !== 'completed'
              || (item.readOnly && item.touchedFiles.length > 0)
              || (item.patch?.outOfScopeFiles.length ?? 0) > 0)
            // The user may have removed a folder or revoked writes while a worker ran.
            // Preserve the whole patch batch for recovery instead of applying stale grants.
            const current = resolveWorkspace(parent.session)
            const revoked = current.restricted || targets.some(target => target.kind === 'mount' && !current.manifest.mounts.some(mount =>
              mount.mountId === target.mountId && mount.rootPath === target.executionRoot && mount.access === 'read-write',
            ))
            const blockReason = revoked ? 'Workspace folder removed or write permission revoked.'
              : blocked ? 'Branch failed or changed files outside its declared scope.' : undefined
            const coord = await coordinateCrossRepoApply(batches, {
              ...blockReason === undefined ? {} : { blockReason },
              signal: abort.signal,
            })
            mergeFailed = coord.status !== 'applied' || blocked || revoked
            const conflict = coord.repos.find(r => r.status === 'conflict' || r.status === 'failed')
            const reason = blockReason ?? conflict?.message
            const applied = coord.repos.filter(r => r.status === 'applied')
            mergeNote = coord.status === 'applied'
              ? applied.length > 0 ? `Applied cleanly: ${applied.map(r => r.alias).join(', ')}.`
                : blockReason ?? 'No file changes produced.'
              : `Cross-repo status: ${coord.status}${reason ? ` (${reason})` : ''}`
                + (coord.retryableRepos.length > 0 ? ` (retryable: ${coord.retryableRepos.join(', ')})` : '')
                + (coord.recoveryManifestPath !== undefined ? ` Manifest: ${coord.recoveryManifestPath}` : '')
          } else if (snapshotCommit !== undefined) {
            const patches = settled
              .map(item => item.patch)
              .filter((p): p is ExtractedBranchPatch => p !== undefined)
            const blocked = settled.some(item => item.status !== 'completed'
              || (item.readOnly && item.touchedFiles.length > 0)
              || (item.patch?.outOfScopeFiles.length ?? 0) > 0)
            const revoked = resolveWorkspace(parent.session).restricted
            const merged = await integrateSnapshotPatchesSafely(roleContext.projectRoot, patches, undefined,
              revoked ? 'Workspace write permission revoked.'
                : blocked ? 'Branch failed or changed files outside its declared scope.' : undefined, abort.signal)
            mergeFailed = !merged.ok || blocked || revoked
            mergeNote = merged.preservedPatchFiles.length > 0
              ? `${merged.message} Saved patches: ${merged.preservedPatchFiles.join(', ')}`
              : merged.message
          }

          if (abort.signal.aborted && mergeNote) throw new Error(mergeNote)
          abort.signal.throwIfAborted()
          return {
            mode: fork ? (branches.length > 1 ? 'fork_parallel' : 'fork') : 'spawn',
            results: settled.map((item, index) => ({
              ...hasSecondaryMount ? { targetMount: targets[index]?.kind === 'mount' ? `@${targets[index].alias}` : 'primary' } : {},
              title: item.title,
              status: item.status,
              output: item.output,
              ...item.touchedFiles.length > 0 ? { touchedFiles: [...item.touchedFiles] } : {},
            })),
            ...mergeNote === undefined ? {} : { mergeNote, mergeFailed },
          }
        } catch (error) {
          if (!worktrees.length || worktrees.every(wt => retained.has(wt))) throw error
          for (const wt of worktrees) retained.add(wt)
          throw new Error(String(error) + ' Worktrees retained at ' + worktrees.map(wt => wt.worktreePath).join(', '), { cause: error })
        } finally {
          signal.removeEventListener('abort', onAbort)
          await Promise.all(worktrees.filter(wt => !retained.has(wt)).map(wt => wt.cleanup().catch(() => undefined)))
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: args.fork === true
          ? (Array.isArray(args.tasks) && args.tasks.length > 1 ? `Fork ×${String(args.tasks.length)}` : 'Fork')
          : 'Subagent',
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: subagent v3 tool')
  })
}
