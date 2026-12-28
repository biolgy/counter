/**
 * Flow v2 & Atlas v2 model-facing tools:
 * - `atlas_expand`: deterministic SQLite L1 -> L2 feature detail lookup (0ms, no LLM).
 * - `atlas_ask`: single-hop persistent Atlas memory query (no Main file crawling).
 * - `flow_dispatch`: unified persistent role continuation + same-role warm Fork parallelism
 *   with Git Worktree isolation and simplified auto-acceptance (no reviewKey deadlocks).
 * @module @deepseek-ai/dsh-web-app/counter-flow-v2
 */

import type { ResolveExecution } from './counter-workspace-runtime.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore, FlowRoleRecord } from '@counter/project'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { resolveFlowRoleBinding } from './counter-flow-delegation.ts'
import {
  recordFeatureFromTaskRun,
  stripFeatureMetaBlock,
} from './counter-feature-indexer.ts'
import type { CounterRoleSessionManager, ParallelRoleTask, RoleTurnResult } from './counter-role-sessions.ts'
import {
  requireCounterMainCapability,
  resolveCounterRole,
} from './counter-role-policy.ts'
import type { ActiveDelegationTracker } from './counter-flow-delegation.ts'

/** Tool name for deterministic L1 -> L2 feature detail expansion. */
export const COUNTER_ATLAS_EXPAND_TOOL = 'atlas_expand'

/** Tool name for Main's single-entry persistent Atlas codebase memory query. */
export const COUNTER_ATLAS_ASK_TOOL = 'atlas_ask'

/** Tool name for unified Flow v2 role dispatch (serial warm continuation + parallel warm Fork). */
export const COUNTER_FLOW_DISPATCH_TOOL = 'flow_dispatch'

const MAX_RESPONSE_CHARS = 12_000

function activeRuleRefs(store: CounterProjectStore, projectId: string): string[] {
  return store.getTimelineSnapshot(projectId).assetSections.globalConstraints
    .filter(a => a.state === 'confirmed')
    .map(a => `${a.id}@v${String(a.latestVersion)}`)
}

function buildThinDeltaBrief(params: {
  readonly title: string
  readonly goal: string
  readonly acceptanceCmd?: string
  readonly contextHints?: string
  readonly ruleRefs?: readonly string[]
}): string {
  const lines = [
    `# Task: ${params.title}`,
    params.goal.trim(),
  ]
  if (params.contextHints !== undefined && params.contextHints.trim() !== '') {
    lines.push('', 'Context hints (from Main/Atlas):', params.contextHints.trim())
  }
  if (params.ruleRefs !== undefined && params.ruleRefs.length > 0) {
    lines.push('', `Relevant rules: ${params.ruleRefs.join(', ')}`)
  }
  if (params.acceptanceCmd !== undefined && params.acceptanceCmd.trim() !== '') {
    lines.push('', `Verification command to run before finishing: \`${params.acceptanceCmd.trim()}\``)
  }
  lines.push(
    '',
    'Reply concisely with: (1) what changed (files), (2) exact test output & exit code, (3) any caveat.',
  )
  return lines.join('\n')
}

function ensureTimelineTask(
  store: CounterProjectStore,
  projectId: string,
  input: {
    readonly taskId?: string
    readonly title: string
    readonly goal: string
    readonly phase?: string
    readonly acceptanceCmd?: string
    readonly writeScope?: readonly string[]
    readonly ephemeral: boolean
  },
): { readonly id: string; readonly revision: number; readonly created: boolean } {
  if (input.taskId !== undefined && input.taskId.trim() !== '') {
    const existing = store.getTask(projectId, input.taskId.trim())
    if (existing !== undefined) {
      return { id: existing.id, revision: existing.revision, created: false }
    }
  }
  const taskId = `T-${randomUUID().slice(0, 8)}`
  const created = store.createTask({
    id: taskId,
    projectId,
    parentId: null,
    dependsOn: [],
    title: input.title,
    goal: input.goal,
    acceptance: input.acceptanceCmd ? [input.acceptanceCmd] : ['Complete task and report evidence'],
    writeScope: input.writeScope ? [...input.writeScope] : [],
    phase: input.phase ?? (input.ephemeral ? '' : 'Core'),
    ephemeral: input.ephemeral,
    requestId: `v2-task:${taskId}`,
    actor: 'main',
    sourceRef: 'flow_dispatch',
  })
  return { id: created.id, revision: created.revision, created: true }
}

function finalizeTaskAndIndex(
  store: CounterProjectStore,
  projectId: string,
  workspaceRoot: string,
  taskId: string,
  title: string,
  goal: string,
  outcome: RoleTurnResult,
  ephemeral: boolean,
  onFlowChanged: (reason: string) => void,
): { readonly featureId?: string } {
  const current = store.getTask(projectId, taskId)
  if (current !== undefined) {
    const nextStatus = outcome.status === 'succeeded'
      ? 'done'
      : outcome.status === 'cancelled'
        ? 'cancelled'
        : 'blocked'
    store.updateTaskStatus({
      projectId,
      taskId,
      expectedRevision: current.revision,
      status: nextStatus,
      needsReview: false,
      requestId: `v2-finish:${taskId}:${randomUUID().slice(0, 8)}`,
      actor: outcome.roleId,
      sourceRef: 'flow_dispatch',
    })
  }
  let featureId: string | undefined
  if (!ephemeral && outcome.status === 'succeeded' && outcome.roleId !== 'git' && outcome.roleId !== 'atlas') {
    const recorded = recordFeatureFromTaskRun(store, projectId, workspaceRoot, {
      taskId,
      taskTitle: title,
      taskGoal: goal,
      changedFiles: outcome.changedFiles,
      outputText: outcome.text,
      ruleRefs: activeRuleRefs(store, projectId),
    })
    featureId = recorded?.featureId
  }
  onFlowChanged('task_settled')
  return featureId === undefined ? {} : { featureId }
}

/**
 * Register Atlas v2 (`atlas_expand`, `atlas_ask`) and Flow v2 (`flow_dispatch`) tools.
 * @param ctx - Cordis context.
 * @param store - Project SQLite store.
 * @param tracker - Active delegation tracker.
 * @param roleSessions - Persistent role session manager.
 * @param onFlowChanged - Live UI refresh callback.
 */
export function registerCounterFlowV2Tools(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  roleSessions: CounterRoleSessionManager,
  resolveWorkspace: ResolveExecution,
  onFlowChanged: (reason: string) => void,
): void {
  ctx.inject(['tools'], (toolCtx) => {
    // 1) Deterministic L1 -> L2 expansion (0ms SQLite lookup, available to Atlas & Main).
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_ATLAS_EXPAND_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Expand feature IDs or an entire domain from Atlas\'s L1 Architecture Index into full L2 implementation details '
        + '(entry point files, exported symbols, call chain, linked rules, test files, latest commit). Zero LLM cost.',
      parameters: {
        featureIds: {
          type: 'array',
          description: 'Optional feature IDs listed in the L1 Architecture Index.',
          items: { type: 'string' },
        },
        domain: {
          type: 'string',
          description: 'Optional domain name from a rolled-up L1 domain index to expand all features in that domain.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'number', required: true },
            features: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  featureId: { type: 'string', required: true },
                  domain: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  summary: { type: 'string', required: true },
                  callChain: { type: 'string', required: true },
                  entryPoints: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        file: { type: 'string', required: true },
                        symbols: { type: 'array', required: true, items: { type: 'string' } },
                        layer: { type: 'string', required: true },
                      },
                    },
                  },
                  testFiles: { type: 'array', required: true, items: { type: 'string' } },
                  ruleRefs: { type: 'array', required: true, items: { type: 'string' } },
                  lastCommit: { type: 'string' },
                },
              },
            },
          },
        },
        render(_args, value) {
          if (value.count === 0) return [{ type: 'text', text: 'No matching features found in L1/L2 index.' }]
          const text = value.features.map((f) => {
            const eps = f.entryPoints.map(ep => `  - ${ep.file} [${ep.layer}]${ep.symbols.length > 0 ? `: ${ep.symbols.join(', ')}` : ''}`).join('\n')
            return [
              `[${f.featureId}] ${f.domain} | ${f.title}${f.lastCommit ? ` (${f.lastCommit.slice(0, 8)})` : ''}`,
              `  Summary: ${f.summary}`,
              ...f.callChain ? [`  Chain: ${f.callChain}`] : [],
              ...eps ? ['  Entry points:', eps] : [],
              ...f.testFiles.length > 0 ? [`  Tests: ${f.testFiles.join(', ')}`] : [],
              ...f.ruleRefs.length > 0 ? [`  Rules: ${f.ruleRefs.join(', ')}`] : [],
            ].join('\n')
          }).join('\n\n')
          return [{ type: 'text', text }]
        },
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('atlas_expand requires an owning agent session')
        }
        const featureIds = args.featureIds ?? []
        const domain = args.domain?.trim() ?? ''
        if (featureIds.length === 0 && domain === '') {
          throw new ToolArgsError(['atlas_expand requires at least one of featureIds or domain.'])
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const byId = featureIds.length > 0 ? store.expandFeatures(roleContext.project.id, featureIds) : []
        const byDomain = domain !== '' ? store.expandFeaturesByDomain(roleContext.project.id, domain) : []
        const merged = new Map<string, (typeof byId)[number]>()
        for (const r of [...byId, ...byDomain]) merged.set(r.featureId, r)
        const records = [...merged.values()].sort((a, b) => a.seq - b.seq)
        return Promise.resolve({
          count: records.length,
          features: records.map(r => ({
            featureId: r.featureId,
            domain: r.domain,
            title: r.title,
            summary: r.summary,
            callChain: r.callChain,
            entryPoints: r.entryPoints.map(ep => ({ file: ep.file, symbols: [...ep.symbols], layer: ep.layer })),
            testFiles: [...r.testFiles],
            ruleRefs: [...r.ruleRefs],
            ...r.lastCommit === null ? {} : { lastCommit: r.lastCommit },
          })),
        })
      },
    })), 'counter: register atlas_expand tool')

    // 2) Single-entry persistent Atlas question tool (Main never crawls files directly).
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_ATLAS_ASK_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description: 'Ask Atlas (persistent L1->L2 codebase memory) one question to locate files, symbols, or call chains.',
      parameters: {
        question: { type: 'string', description: 'Codebase question.', required: true },
        scope: { type: 'string', description: 'Optional domain/dir hint.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
            usedWarmSession: { type: 'boolean', required: true },
            subagentId: { type: 'string' },
            subagentName: { type: 'string' },
            answer: { type: 'string', required: true },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          const tag = value.usedWarmSession ? 'warm' : 'cold'
          const idTag = value.subagentName ? ` · ${value.subagentName}` : ''
          return [{ type: 'text', text: `[Atlas · ${tag} · ${value.status}${idTag}]\n${value.answer}${value.error ? `\nError: ${value.error}` : ''}` }]
        },
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('atlas_ask requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const grant = resolveWorkspace(exec.agent.session).grantSignal
        const signal = grant ? AbortSignal.any([grant, exec.signal]) : exec.signal
        requireCounterMainCapability(roleContext, 'atlas.query', COUNTER_ATLAS_ASK_TOOL)
        const atlasRole = roleContext.flow.roles.find(r => r.kind === 'atlas')
          ?? roleContext.flow.roles.find(r => r.roleId === 'atlas')
        if (atlasRole === undefined) {
          throw new ToolArgsError(['Flow has no Atlas role configured.'])
        }
        const atlasBinding = resolveFlowRoleBinding(ctx, roleContext.flow.bindings, atlasRole.roleId)
        if (atlasBinding === undefined) {
          throw new ToolArgsError(['Atlas requires its own configured model in Flow settings (does not inherit Main).'])
        }
        const promptText = args.scope !== undefined && args.scope.trim() !== ''
          ? `Scope hint: ${args.scope.trim()}\nQuestion: ${args.question.trim()}`
          : args.question.trim()
        const outcome = await roleSessions.runRoleTurn({
          parentAgent: exec.agent,
          projectId: roleContext.project.id,
          projectRoot: roleContext.projectRoot,
          role: atlasRole,
          binding: atlasBinding,
          taskId: `atlas-${randomUUID().slice(0, 6)}`,
          title: args.question.trim().slice(0, 60),
          promptText,
          signal,
        })
        return {
          status: outcome.status,
          usedWarmSession: outcome.usedWarmSession,
          ...outcome.sessionId === '' ? {} : { subagentId: outcome.sessionId },
          ...outcome.subagentName === undefined ? {} : { subagentName: outcome.subagentName },
          answer: stripFeatureMetaBlock(outcome.text).slice(0, MAX_RESPONSE_CHARS),
          ...outcome.error === undefined ? {} : { error: outcome.error },
        }
      },
    })), 'counter: register atlas_ask tool')

    // 3) Unified Flow v2 dispatch: 1 task = warm persistent continuation; 2+ same-role = warm Fork + Git Worktree!
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_FLOW_DISPATCH_TOOL,
      host: 'independent',
      isConcurrencySafe: () => false,
      description:
        'Dispatch 1+ tasks to persistent Flow roles (1 task resumes warm memory; 2+ same-role tasks fork in parallel via Git Worktree and auto-merge; passing tests auto-mark done).',
      parameters: {
        tasks: {
          type: 'array',
          description: 'Tasks to run.',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              roleId: { type: 'string', description: 'Role ID (e.g. developer, git, ui-designer).', required: true },
              title: { type: 'string', description: 'Short title.', required: true },
              goal: { type: 'string', description: 'Objective and requirements.', required: true },
              contextHints: { type: 'string', description: 'Optional hints from Atlas.' },
              acceptanceCmd: { type: 'string', description: 'Optional test command (e.g. npm test).' },
              phase: { type: 'string', description: 'Optional phase label.' },
              taskId: { type: 'string', description: 'Optional existing task ID.' },
              writeScope: { type: 'array', items: { type: 'string' }, description: 'Optional path hints.' },
              ephemeral: { type: 'boolean', description: 'Hide quick checks/commits from plan tree.' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            strategy: { type: 'string', required: true },
            usedFork: { type: 'boolean', required: true },
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  taskId: { type: 'string', required: true },
                  roleId: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  usedWarmSession: { type: 'boolean', required: true },
                  subagentId: { type: 'string' },
                  subagentName: { type: 'string' },
                  changedFiles: { type: 'array', required: true, items: { type: 'string' } },
                  checkSummary: { type: 'string' },
                  featureId: { type: 'string' },
                  summary: { type: 'string', required: true },
                  error: { type: 'string' },
                },
              },
            },
            mergeConflicts: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render(_args, value) {
          const head = `flow_dispatch (${value.strategy}${value.usedFork ? ', forked from warm role' : ''}):`
          const lines = value.results.map((r) => {
            const warmTag = r.usedWarmSession ? 'warm' : 'cold'
            const files = r.changedFiles.length > 0 ? ` | files: ${r.changedFiles.slice(0, 8).join(', ')}` : ''
            const feat = r.featureId ? ` | indexed: ${r.featureId}` : ''
            const chk = r.checkSummary ? `\n  check: ${r.checkSummary}` : ''
            const err = r.error ? `\n  error: ${r.error}` : ''
            return `- [${r.status}] ${r.taskId} (${r.roleId}, ${warmTag}) ${r.title}${files}${feat}${chk}${err}\n  ${r.summary}`
          })
          const conflicts = value.mergeConflicts.length > 0
            ? [`\nMerge conflicts:\n${value.mergeConflicts.map(c => `- ${c}`).join('\n')}`]
            : []
          return [{ type: 'text', text: [head, ...lines, ...conflicts].join('\n') }]
        },
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('flow_dispatch requires an owning agent session')
        }
        const parentAgent = exec.agent
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const workspace = resolveWorkspace(parentAgent.session)
        if (workspace.restricted || workspace.readOnlyRoots.length) throw new ToolArgsError(['Use subagent for restricted workspace folders.'])
        const signal = workspace.grantSignal ? AbortSignal.any([workspace.grantSignal, exec.signal]) : exec.signal
        requireCounterMainCapability(roleContext, 'flow.delegate', COUNTER_FLOW_DISPATCH_TOOL)
        if (args.tasks.length === 0) {
          throw new ToolArgsError(['`flow_dispatch` requires at least one task.'])
        }
        const projectId = roleContext.project.id
        const projectRoot = roleContext.projectRoot
        const ruleRefs = activeRuleRefs(store, projectId)

        // Group tasks by roleId so 2+ same-role tasks fork in parallel from that role's warm node.
        const byRole = new Map<string, Array<{
          readonly spec: (typeof args.tasks)[number]
          readonly role: FlowRoleRecord
          readonly taskId: string
          readonly ephemeral: boolean
        }>>()

        for (const spec of args.tasks) {
          const role = roleContext.flow.roles.find(r => r.roleId === spec.roleId)
          if (role === undefined) {
            throw new ToolArgsError([`Unknown Flow role "${spec.roleId}".`])
          }
          if (role.kind === 'main') {
            throw new ToolArgsError(['Cannot dispatch work to the `main` role.'])
          }
          if (role.kind === 'atlas') {
            throw new ToolArgsError(['Use `atlas_ask` to query Atlas instead of `flow_dispatch`.'])
          }
          const ephemeral = spec.ephemeral ?? role.roleId === 'git'
          const ensured = ensureTimelineTask(store, projectId, {
            ...spec.taskId === undefined ? {} : { taskId: spec.taskId },
            title: spec.title,
            goal: spec.goal,
            ...spec.phase === undefined ? {} : { phase: spec.phase },
            ...spec.acceptanceCmd === undefined ? {} : { acceptanceCmd: spec.acceptanceCmd },
            ...spec.writeScope === undefined ? {} : { writeScope: spec.writeScope },
            ephemeral,
          })
          store.updateTaskStatus({
            projectId,
            taskId: ensured.id,
            expectedRevision: ensured.revision,
            status: 'running',
            requestId: `v2-start:${ensured.id}:${randomUUID().slice(0, 6)}`,
            actor: 'main',
            sourceRef: 'flow_dispatch',
          })
          const list = byRole.get(role.roleId) ?? []
          list.push({ spec, role, taskId: ensured.id, ephemeral })
          byRole.set(role.roleId, list)
        }
        onFlowChanged('dispatch_started')

        const allResults: Array<{
          readonly taskId: string
          readonly roleId: string
          readonly title: string
          readonly status: string
          readonly usedWarmSession: boolean
          readonly subagentId?: string
          readonly subagentName?: string
          readonly changedFiles: string[]
          readonly checkSummary?: string
          readonly featureId?: string
          readonly summary: string
          readonly error?: string
        }> = []
        const allConflicts: string[] = []
        let usedFork = false
        let strategy = 'persistent_warm'

        // Execute distinct role groups concurrently; within each role group, 2+ tasks warm-fork in worktrees.
        await Promise.all([...byRole.entries()].map(async ([roleId, items]) => {
          const first = items[0]
          if (first === undefined) return
          const role = first.role
          const binding = resolveFlowRoleBinding(ctx, roleContext.flow.bindings, roleId)
          if (items.length === 1) {
            const item = first
            const outcome = await roleSessions.runRoleTurn({
              parentAgent,
              projectId,
              projectRoot,
              role,
              binding,
              taskId: item.taskId,
              title: item.spec.title,
              promptText: buildThinDeltaBrief({
                title: item.spec.title,
                goal: item.spec.goal,
                ...item.spec.acceptanceCmd === undefined ? {} : { acceptanceCmd: item.spec.acceptanceCmd },
                ...item.spec.contextHints === undefined ? {} : { contextHints: item.spec.contextHints },
                ruleRefs,
              }),
              ...item.spec.acceptanceCmd === undefined ? {} : { acceptanceCmd: item.spec.acceptanceCmd },
              signal,
            })
            const { featureId } = finalizeTaskAndIndex(
              store, projectId, projectRoot, item.taskId, item.spec.title, item.spec.goal, outcome, item.ephemeral, onFlowChanged,
            )
            allResults.push({
              taskId: item.taskId,
              roleId,
              title: item.spec.title,
              status: outcome.status,
              usedWarmSession: outcome.usedWarmSession,
              ...outcome.sessionId === '' ? {} : { subagentId: outcome.sessionId },
              ...outcome.subagentName === undefined ? {} : { subagentName: outcome.subagentName },
              changedFiles: [...outcome.changedFiles],
              ...outcome.checkSummary === '' ? {} : { checkSummary: outcome.checkSummary },
              ...featureId === undefined ? {} : { featureId },
              summary: stripFeatureMetaBlock(outcome.text).slice(0, MAX_RESPONSE_CHARS),
              ...outcome.error === undefined ? {} : { error: outcome.error },
            })
            return
          }

          const parallelTasks: ParallelRoleTask[] = items.map((item, idx) => ({
            id: `b${String(idx + 1)}-${item.taskId}`,
            taskId: item.taskId,
            title: item.spec.title,
            promptText: buildThinDeltaBrief({
              title: item.spec.title,
              goal: item.spec.goal,
              ...item.spec.acceptanceCmd === undefined ? {} : { acceptanceCmd: item.spec.acceptanceCmd },
              ...item.spec.contextHints === undefined ? {} : { contextHints: item.spec.contextHints },
              ruleRefs,
            }),
            ...item.spec.acceptanceCmd === undefined ? {} : { acceptanceCmd: item.spec.acceptanceCmd },
            ...item.spec.writeScope === undefined ? {} : { writeScope: item.spec.writeScope },
          }))
          const batch = await roleSessions.runParallelRoleForks({
            parentAgent,
            projectId,
            projectRoot,
            role,
            binding,
            tasks: parallelTasks,
            signal,
          })
          if (batch.usedFork) usedFork = true
          strategy = batch.strategy
          allConflicts.push(...batch.mergeConflicts)
          for (let i = 0; i < items.length; i++) {
            const item = items[i]
            const outcome = batch.branches[i]
            if (item === undefined || outcome === undefined) continue
            const { featureId } = finalizeTaskAndIndex(
              store, projectId, projectRoot, item.taskId, item.spec.title, item.spec.goal, outcome, item.ephemeral, onFlowChanged,
            )
            allResults.push({
              taskId: item.taskId,
              roleId,
              title: item.spec.title,
              status: outcome.status,
              usedWarmSession: outcome.usedWarmSession,
              ...outcome.sessionId === '' ? {} : { subagentId: outcome.sessionId },
              ...outcome.subagentName === undefined ? {} : { subagentName: outcome.subagentName },
              changedFiles: [...outcome.changedFiles],
              ...outcome.checkSummary === '' ? {} : { checkSummary: outcome.checkSummary },
              ...featureId === undefined ? {} : { featureId },
              summary: stripFeatureMetaBlock(outcome.text).slice(0, MAX_RESPONSE_CHARS),
              ...outcome.error === undefined ? {} : { error: outcome.error },
            })
          }
        }))

        return {
          strategy,
          usedFork,
          results: allResults,
          mergeConflicts: allConflicts,
        }
      },
    })), 'counter: register flow_dispatch tool')
  })
}
