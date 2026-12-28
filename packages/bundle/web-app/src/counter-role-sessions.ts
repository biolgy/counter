/**
 * Flow v2.1 Persistent Role Session Manager (backed natively by `ctx.subagents`):
 * - One durable continuable DSH child session per `(projectId, roleId)` surviving
 *   across Main sessions and app restarts (persisted in SQLite `role_sessions`).
 * - EVERY turn executes through `ctx.subagents` (`startActivation` for fresh roles,
 *   `resumeOrAttachPersistent` for same-Main and cross-Main persistent resume) so
 *   Harness natively emits `subagent/descriptor`, `subagent/catalog`, `subagent/start`,
 *   and `subagent/end` — powering chat cards, top-right "子智能体" panel, live timers,
 *   token usage, and right-sidebar conversation viewing automatically.
 * - Strict KV-cache prefix immutability: `systemPrompt.section` is snapshotted once
 *   per session epoch (invalidated ONLY on `compaction/summary`). Rule updates,
 *   Atlas L1 index deltas, and parallel fork sync notes append strictly in `user/message`.
 * - Same-role warm Fork-on-Parallel uses `forkFromSessionId` under the live Main root
 *   plus Git Worktree isolation and safe patch integration.
 * @module @deepseek-ai/dsh-web-app/counter-role-sessions
 */

import { executeShellPipelineStep } from './counter-command-pipeline.ts'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {
  CounterProjectStore,
  FlowRoleRecord,
  AIBindingRecord,
  RoleSessionRecord,
} from '@counter/project'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  createIsolatedWorktree,
  extractWorktreePatch,
  integratePatchesSafely,
  planWriteIsolation,
  type ExtractedBranchPatch,
  type IsolatedWorktreeHandle,
} from './counter-worktree-isolation.ts'
import {
  formatAtlasIndexDelta,
  formatAtlasL1Index,
  seedInitialFeatureIndexIfEmpty,
  stripFeatureMetaBlock,
} from './counter-feature-indexer.ts'
import { applySessionContextPolicyOverride } from './counter-flow-service.ts'
import {
  applyCounterRoleToolRestriction,
  rolePresetId,
  type CounterRoleBinding,
} from './counter-role-policy.ts'
import type { ActiveDelegationTracker, SubagentRuntimeCapable } from './counter-flow-delegation.ts'

const execFileAsync = promisify(execFile)

/** Result of executing one turn on a persistent role session or forked worker. */
export interface RoleTurnResult {
  readonly sessionId: string
  readonly subagentName?: string
  readonly roleId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly text: string
  readonly changedFiles: readonly string[]
  readonly exitOk: boolean | null
  readonly checkSummary: string
  readonly usedWarmSession: boolean
  readonly error?: string
}

/** One branch task dispatched in parallel on the same role via warm Fork + Worktree. */
export interface ParallelRoleTask {
  readonly id: string
  readonly taskId: string
  readonly title: string
  readonly promptText: string
  readonly acceptanceCmd?: string
  readonly writeScope?: readonly string[]
}

/** Aggregate result of a parallel same-role fork batch. */
export interface ParallelRoleBatchResult {
  readonly usedFork: boolean
  readonly strategy: 'worktree_parallel' | 'sequential_mutex'
  readonly branches: readonly RoleTurnResult[]
  readonly mergedFiles: readonly string[]
  readonly mergeConflicts: readonly string[]
}

interface RoleQueueState {
  completedTurns: number
  pendingSyncNotes: string[]
  queue: Promise<unknown>
  live: boolean
}

interface SystemPromptCapable {
  section(entry: {
    readonly name: string
    readonly order: number
    readonly interpolate: boolean
    readonly text: (context: { readonly agent?: Agent }) => string
  }): () => void
}

function toSubagentName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replace(/^-+/u, '')
    .replace(/-+$/u, '')
  const prefixed = /^[a-z]/u.test(cleaned) ? cleaned : `role-${cleaned || 'agent'}`
  const truncated = prefixed.slice(0, 32).replace(/-+$/u, '')
  return truncated === '' || truncated === 'lead' ? 'role-agent' : truncated
}

function buildRoleRulesText(store: CounterProjectStore, projectId: string): { readonly text: string; readonly latestSeq: number } {
  const snap = store.getTimelineSnapshot(projectId)
  const rules = snap.assetSections.globalConstraints
    .filter(a => a.state === 'confirmed')
    .sort((a, b) => a.id.localeCompare(b.id))
  const latestSeq = snap.revisions?.reduce((max, r) => (
    (r.entityType === 'asset' || r.entityType === 'constraint_recheck') && r.seq > max ? r.seq : max
  ), 0) ?? 0
  if (rules.length === 0) return { text: '(none recorded yet)', latestSeq }
  const lines = rules.map(r => `- [${r.id}@v${String(r.latestVersion)}] ${r.title}: ${r.summary.slice(0, 200)}`)
  return { text: lines.join('\n'), latestSeq }
}

function extractText(blocks: readonly ContentBlock[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((b): b is Extract<ContentBlock, { readonly type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n\n')
    .trim()
}

async function listDirtyFiles(cwd: string): Promise<readonly string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-uall'], {
      cwd,
      timeout: 5_000,
    })
    return stdout
      .split(/\r?\n/u)
      .map(line => line.slice(3).trim())
      .filter(Boolean)
      .map(p => (p.includes(' -> ') ? p.split(' -> ').at(-1)?.trim() ?? p : p))
  } catch {
    return []
  }
}

async function runAcceptanceCommand(
  cwd: string,
  command: string,
  signal: AbortSignal,
): Promise<{ readonly exitOk: boolean; readonly summary: string }> {
  try {
    const { stdout, stderr, exitCode } = await executeShellPipelineStep({
      id: 'acceptance', kind: 'test', command, timeoutMs: 120_000,
    }, cwd, signal)
    const combined = `${stdout}\n${stderr}`.trim()
    const tail = combined.split(/\r?\n/u).slice(-6).join(' | ').slice(0, 320)
    if (exitCode !== 0 || signal.aborted) return { exitOk: false, summary: `FAIL (${command}): ${tail || 'cancelled'}` }
    return { exitOk: true, summary: `PASS (${command}): ${tail || 'exit 0'}` }
  } catch (error: unknown) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string; message?: string }
    const combined = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim()
    const tail = combined.split(/\r?\n/u).slice(-10).join(' | ').slice(0, 500)
    return { exitOk: false, summary: `FAIL (${command}, code=${String(err.code ?? 'err')}): ${tail}` }
  }
}

function resolveLiveAgentOptions(ctx: Context, binding: AIBindingRecord | undefined): AgentOptions | undefined {
  if (binding === undefined || binding.provider === null || binding.model === null) return undefined
  const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
  const registered = llm?.listProviders().map(p => p.id) ?? []
  if (registered.length > 0 && !registered.includes(binding.provider)) return undefined
  const base: AgentOptions = { provider: binding.provider, model: binding.model }
  return binding.reasoningEffort === null
    ? base
    : { ...base, reasoningEffort: brandString<ReasoningEffortId>(binding.reasoningEffort) }
}

/**
 * Manages persistent project-scoped Flow role sessions natively on `ctx.subagents`
 * and same-role warm Fork parallelism with Git Worktree isolation.
 */
export class CounterRoleSessionManager {
  private readonly states = new Map<string, RoleQueueState>()
  private readonly epochPinnedPrompts = new Map<string, string>()
  private readonly compactionUnsub: (() => void) | undefined

  constructor(
    private readonly ctx: Context,
    private readonly store: CounterProjectStore,
    private readonly tracker: ActiveDelegationTracker,
    private readonly onFlowChanged: (reason: string) => void,
  ) {
    // Clear the frozen epoch prompt ONLY after a full compaction summary so the
    // prefix remains 100% byte-immutable throughout every epoch (zero sysReplaces).
    this.compactionUnsub = ctx.on('session/event', (session, event: { readonly type: string }) => {
      if (event.type !== 'compaction/summary') return
      this.epochPinnedPrompts.delete(session.id)
      const roleBinding = this.tracker.findByChildSession(session.id)
      if (roleBinding?.projectId !== undefined) {
        this.store.incrementRoleCompaction(roleBinding.projectId, roleBinding.roleId)
        this.onFlowChanged('role_compacted')
      }
    }, { global: true })
  }

  private key(projectId: string, roleId: string): string {
    return `${projectId}::${roleId}`
  }

  private stateOf(projectId: string, roleId: string): RoleQueueState {
    const k = this.key(projectId, roleId)
    let state = this.states.get(k)
    if (state === undefined) {
      const persisted = this.store.getRoleSession(projectId, roleId)
      state = {
        completedTurns: persisted !== undefined && (persisted.lastRuleSeq > 0 || persisted.lastFeatureSeq > 0) ? 1 : 0,
        pendingSyncNotes: [],
        queue: Promise.resolve(),
        live: false,
      }
      this.states.set(k, state)
    }
    return state
  }

  /** Return persisted + live summary for all role sessions of a project (for Flow UI). */
  listStatus(projectId: string): Array<RoleSessionRecord & { readonly live: boolean; readonly completedTurns: number }> {
    return this.store.listRoleSessions(projectId).map((rec) => {
      const state = this.states.get(this.key(projectId, rec.roleId))
      return {
        ...rec,
        live: state?.live ?? false,
        completedTurns: state?.completedTurns ?? (rec.lastRuleSeq > 0 || rec.lastFeatureSeq > 0 ? 1 : 0),
      }
    })
  }

  /** Release manager listeners cleanly on Cordis unload (`ctx.subagents` owns child disposal). */
  dispose(): void {
    this.compactionUnsub?.()
    this.states.clear()
  }

  private buildPinnedRolePrompt(projectId: string, projectRoot: string, role: FlowRoleRecord): string {
    const { text: rulesText } = buildRoleRulesText(this.store, projectId)
    if (role.kind === 'atlas') {
      seedInitialFeatureIndexIfEmpty(this.store, projectId, projectRoot)
      const l1 = formatAtlasL1Index(this.store.listFeatureIndex(projectId))
      return [
        `You are Atlas, Counter's persistent codebase-memory specialist for "${projectRoot}".`,
        'Your L1 Root Feature Index is pinned below (append-only, ordered by seq ASC):',
        l1,
        '',
        'Active Project Rules (immutable for this epoch):',
        rulesText,
        '',
        'Operating protocol (minimal hops, strictly read-only):',
        '1. Check the pinned L1 index above first; call `atlas_expand({ featureIds: [...] })` for 0ms Timeline L2 cache (entry points, symbols, call chains, tests).',
        '2. When code is not in the cache or exact lines must be verified, use native `grep`, `glob`, and `read` directly.',
        '3. Return concise factual answers with verified `file:line` references. Never edit files or run commands.',
      ].join('\n')
    }

    if (role.roleId === 'git') {
      return [
        `You are the persistent Git specialist for "${projectRoot}".`,
        'Active Project Rules (immutable for this epoch):',
        rulesText,
        '',
        'Operating protocol:',
        '- Run concise, safe git operations via `run_command` (`git status`, `git add`, `git commit`, `git log -n 5 --oneline`).',
        '- Never force-push, rewrite shared history, or discard user edits unless explicitly requested.',
        '- Reply with the commit hash, subject, and clean/dirty status in <= 5 lines.',
      ].join('\n')
    }

    return [
      `You are Counter's persistent "${role.name}" (${role.roleId}) specialist for "${projectRoot}".`,
      `Responsibility: ${role.responsibility}`,
      'Active Project Rules (MUST always follow; never silently violate):',
      rulesText,
      '',
      'Operating protocol:',
      '- You RETAIN memory of this project across turns. Do NOT re-read files you already created or inspected unless they changed.',
      '- Make complete, clean changes using `read`/`grep`/`glob`/`edit`/`write`/`apply_patch`, and run commands/tests via `run_command` (compact summary; `logPath` holds full logs when long).',
      '- End code-changing replies with a concise optional metadata block so Timeline updates automatically:',
      '  <feature-meta>{"featureId":"short-slug","domain":"domain-name","title":"Short title","summary":"One-line summary","callChain":"a.js -> b.js"}</feature-meta>',
      '- Report exact test counts and exit codes honestly.',
    ].join('\n')
  }

  private frozenEpochPrompt(
    session: Agent['session'],
    projectId: string,
    projectRoot: string,
    role: FlowRoleRecord,
  ): string {
    const cached = this.epochPinnedPrompts.get(session.id)
    if (cached !== undefined) return cached
    const snapshot = this.buildPinnedRolePrompt(projectId, projectRoot, role)
    this.epochPinnedPrompts.set(session.id, snapshot)
    return snapshot
  }

  private async seedFrozenPromptFromSessionQuery(
    sessionId: SessionId,
    roleId: string,
  ): Promise<void> {
    if (this.epochPinnedPrompts.has(sessionId)) return
    const query = (this.ctx as { get(name: string): unknown }).get('sessionQuery') as {
      observeSession?(id: SessionId, options: { readonly signal: AbortSignal }): Promise<{
        readonly events: readonly { readonly type: string; readonly seq: number; readonly data?: unknown }[]
        [Symbol.dispose]?: () => void
      }>
    } | undefined
    if (query?.observeSession === undefined) return
    let observation: Awaited<ReturnType<NonNullable<typeof query.observeSession>>> | undefined
    try {
      observation = await query.observeSession(sessionId, { signal: AbortSignal.timeout(5_000) })
      const events = observation.events
      let lastCompactionSeq = -1
      for (const ev of events) {
        if (ev.type === 'compaction/summary') lastCompactionSeq = ev.seq
      }
      const markers = [
        'You are Atlas, Counter\'s persistent codebase-memory specialist',
        'You are the persistent Git specialist',
        'You are Counter\'s persistent "',
      ]
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev === undefined || ev.seq <= lastCompactionSeq) break
        if (ev.type !== 'system/message') continue
        const data = ev.data as { readonly message?: { readonly content?: readonly ContentBlock[] } } | undefined
        const blocks = data?.message?.content ?? []
        for (const block of blocks) {
          if (block.type !== 'text') continue
          if (markers.some(m => block.text.startsWith(m))
            && (roleId !== 'atlas' || block.text.includes('L1 Root Feature Index'))) {
            this.epochPinnedPrompts.set(sessionId, block.text)
            return
          }
        }
      }
    } catch {
      // Fall back to fresh snapshot on unreadable history.
    } finally {
      observation?.[Symbol.dispose]?.()
    }
  }

  private requireSubagents(): SubagentRuntimeCapable {
    const subagents = (this.ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
    if (subagents === undefined) {
      throw new Error('Subagent runtime (`ctx.subagents`) is unavailable.')
    }
    return subagents
  }

  private attachChildHooks(params: {
    readonly child: Agent
    readonly role: FlowRoleRecord
    readonly binding: AIBindingRecord | undefined
    readonly projectId: string
    readonly projectRoot: string
    readonly executionRoot?: string
    readonly depth: number
    readonly chain: readonly string[]
    readonly allowedWriteScope: readonly string[] | null
    readonly isFresh: boolean
  }): () => void {
    const { child, role, binding, projectId, projectRoot, executionRoot, depth, chain, allowedWriteScope, isFresh } = params
    const roleBinding: CounterRoleBinding = {
      roleId: role.roleId,
      kind: role.kind,
      projectId,
      projectRoot,
      ...executionRoot === undefined ? {} : { executionRoot },
      depth,
      chain,
      allowedWriteScope,
      snapshot: role,
    }
    this.tracker.bindRoleSession(child.session.id, roleBinding)

    if (isFresh) {
      const policySession = child.session as { append(type: string, payload: Record<string, unknown>): void }
      if (role.kind !== 'atlas') {
        try {
          policySession.append('sandbox/mode', { mode: 'workspace-write', source: 'delegation' })
        } catch { /* ignore if unsupported */ }
      }
      try {
        policySession.append('approval/policy', { policy: 'never', source: 'delegation' })
      } catch { /* ignore if unsupported */ }
    }

    const agentCtx = (child as { readonly ctx?: Context }).ctx
    const sysPrompt = (agentCtx as { get?(name: string): unknown } | undefined)?.get?.('systemPrompt') as SystemPromptCapable | undefined
    const promptDisposer = sysPrompt?.section({
      name: `counter:role-pinned:${role.roleId}`,
      order: 120,
      interpolate: false,
      text: ({ agent }) => this.frozenEpochPrompt(agent?.session ?? child.session, projectId, projectRoot, role),
    })
    const toolDisposer = applyCounterRoleToolRestriction(child, role)
    if (binding !== undefined) {
      applySessionContextPolicyOverride(this.ctx, child.session.id, binding)
    }

    return () => {
      try { promptDisposer?.() } catch { /* ignore */ }
      try { toolDisposer?.() } catch { /* ignore */ }
      this.tracker.unbindRoleSession(child.session.id)
    }
  }

  /** Execute one serialized turn on the persistent `ctx.subagents` session for `(projectId, role.roleId)`. */
  async runRoleTurn(params: {
    readonly parentAgent: Agent
    readonly projectId: string
    readonly projectRoot: string
    readonly role: FlowRoleRecord
    readonly binding: AIBindingRecord | undefined
    readonly taskId: string
    readonly title: string
    readonly promptText: string
    readonly acceptanceCmd?: string
    readonly signal?: AbortSignal
  }): Promise<RoleTurnResult> {
    const state = this.stateOf(params.projectId, params.role.roleId)

    const runWork = async (): Promise<RoleTurnResult> => {
      const subagents = this.requireSubagents()
      const runId = `role-run-${randomUUID().slice(0, 8)}`
      const cancelController = new AbortController()
      const parentSignal = params.signal
      if (parentSignal !== undefined) {
        if (parentSignal.aborted) cancelController.abort(parentSignal.reason)
        else parentSignal.addEventListener('abort', () => { cancelController.abort(parentSignal.reason) }, { once: true })
      }
      let activeActivation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
      let detachHooks: (() => void) | undefined

      this.tracker.register({
        runId,
        callId: runId,
        projectId: params.projectId,
        taskId: params.taskId,
        packId: `direct-${runId}`,
        roleId: params.role.roleId,
        roleName: params.role.name,
        title: params.title,
        provider: params.binding?.provider ?? null,
        model: params.binding?.model ?? null,
        status: 'running',
        startedAt: Date.now(),
        cancel: async () => {
          cancelController.abort()
          await activeActivation?.dispose().catch(() => undefined)
        },
      })
      state.live = true
      this.onFlowChanged('role_turn_started')

      let sessionId = ''
      let subagentName: string | undefined
      let usedWarmSession = false
      try {
        const beforeDirty = params.role.kind === 'atlas' ? [] : await listDirtyFiles(params.projectRoot)
        const beforeSet = new Set(beforeDirty)
        const persisted = this.store.getRoleSession(params.projectId, params.role.roleId)
        const { latestSeq: ruleSeq } = buildRoleRulesText(this.store, params.projectId)
        const prefixes: string[] = []

        const willResumeCandidate = persisted !== undefined
        if (willResumeCandidate && ruleSeq > persisted.lastRuleSeq && persisted.lastRuleSeq > 0) {
          const { text: updatedRules } = buildRoleRulesText(this.store, params.projectId)
          prefixes.push(`[Rules Updated]\n${updatedRules}`)
        }
        if (params.role.kind === 'atlas' && willResumeCandidate) {
          const delta = formatAtlasIndexDelta(this.store, params.projectId, persisted.lastFeatureSeq)
          if (delta.text !== '') prefixes.push(delta.text)
        }
        if (state.pendingSyncNotes.length > 0) {
          prefixes.push(`[Parallel Sync]\n${state.pendingSyncNotes.join('\n')}`)
          state.pendingSyncNotes.length = 0
        }

        const fullPrompt = prefixes.length > 0
          ? `${prefixes.join('\n\n')}\n\n${params.promptText}`
          : params.promptText
        const agentOptions = resolveLiveAgentOptions(this.ctx, params.binding)
        const preferredName = toSubagentName(params.role.roleId)

        const startWithChildHooks = async (
          targetId: SessionId,
          isFresh: boolean,
          run: () => Promise<Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined>,
        ): Promise<Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined> => (
          this.tracker.runExclusiveChildStart(params.parentAgent.session.id, async () => {
            let unwatch: (() => void) | undefined
            if (typeof (this.ctx as { on?: unknown }).on === 'function') {
              unwatch = (this.ctx as {
                on(event: 'agent/created', listener: (payload: { agent: Agent }) => void): () => void
              }).on('agent/created', ({ agent: child }) => {
                if (child.session.id === targetId) {
                  detachHooks = this.attachChildHooks({
                    child,
                    role: params.role,
                    binding: params.binding,
                    projectId: params.projectId,
                    projectRoot: params.projectRoot,
                    depth: 1,
                    chain: ['main', params.role.roleId],
                    allowedWriteScope: params.role.kind === 'atlas' ? [] : null,
                    isFresh,
                  })
                }
              })
            }
            try {
              return await run()
            } finally {
              unwatch?.()
            }
          })
        )

        // 1) Resume existing persisted continuable child session (idempotently attached to current Main catalog).
        if (persisted !== undefined && subagents.resumeOrAttachPersistent !== undefined) {
          const persistedId = brandString<SessionId>(persisted.sessionId)
          const host = subagents
          const resume = host.resumeOrAttachPersistent?.bind(host)
          if (resume === undefined) throw new Error('resumeOrAttachPersistent unavailable')
          await this.seedFrozenPromptFromSessionQuery(persistedId, params.role.roleId)
          activeActivation = await startWithChildHooks(persistedId, false, () => resume({
            parent: params.parentAgent,
            childId: persistedId,
            provider: 'spawn',
            name: preferredName,
            label: params.role.name,
            prompt: [{ type: 'text', text: fullPrompt }],
            agentPreset: rolePresetId(params.role),
            ...agentOptions === undefined ? {} : { agentOptions },
            signal: cancelController.signal,
          }))
          if (activeActivation !== undefined) {
            usedWarmSession = true
          } else {
            // Stale session or legacy session without subagent/descriptor — recreate cleanly on ctx.subagents.
            detachHooks?.()
            detachHooks = undefined
            this.store.deleteRoleSession(params.projectId, params.role.roleId)
          }
        }

        // 2) Create fresh persistent continuable child session directly on ctx.subagents.
        if (activeActivation === undefined) {
          const newId = brandString<SessionId>(`role-${params.role.roleId}-${randomUUID().slice(0, 12)}`)
          activeActivation = await startWithChildHooks(newId, true, () => subagents.startActivation({
            provider: 'spawn',
            parent: params.parentAgent,
            childId: newId,
            name: preferredName,
            label: params.role.name,
            cwd: params.projectRoot,
            agentPreset: rolePresetId(params.role),
            ...agentOptions === undefined ? {} : { agentOptions },
            prompt: [{ type: 'text', text: params.promptText }],
            signal: cancelController.signal,
            delivery: 'caller',
          }))
        }

        if (activeActivation === undefined) {
          throw new Error(`Subagent activation failed to start for role "${params.role.roleId}".`)
        }
        const runningActivation = activeActivation
        sessionId = runningActivation.childId
        subagentName = runningActivation.name
        const settled = await runningActivation.result
        cancelController.signal.throwIfAborted()

        if (settled.stopReason !== 'completed') {
          const errMsg = settled.diagnostic ?? `Role turn ended with ${settled.stopReason}`
          this.store.upsertRoleSession({
            projectId: params.projectId,
            roleId: params.role.roleId,
            sessionId,
            lastRuleSeq: persisted?.lastRuleSeq ?? ruleSeq,
            lastFeatureSeq: persisted?.lastFeatureSeq ?? 0,
          })
          return {
            sessionId,
            subagentName,
            roleId: params.role.roleId,
            status: settled.stopReason === 'aborted' ? 'cancelled' : 'failed',
            text: extractText(settled.output),
            changedFiles: await listDirtyFiles(params.projectRoot),
            exitOk: false,
            checkSummary: '',
            usedWarmSession,
            error: errMsg,
          }
        }

        const rawText = extractText(settled.output)
        const cleanText = stripFeatureMetaBlock(rawText)
        state.completedTurns++

        const latestFeatureSeq = this.store.latestFeatureSeq(params.projectId)
        this.store.upsertRoleSession({
          projectId: params.projectId,
          roleId: params.role.roleId,
          sessionId,
          lastRuleSeq: ruleSeq,
          lastFeatureSeq: params.role.kind === 'atlas' ? latestFeatureSeq : (persisted?.lastFeatureSeq ?? latestFeatureSeq),
        })

        const afterDirty = params.role.kind === 'atlas' ? [] : await listDirtyFiles(params.projectRoot)
        const changedFiles = afterDirty.filter(f => !beforeSet.has(f) || afterDirty.includes(f))
        const uniqueChanged = params.role.kind === 'atlas' ? [] : [...new Set(changedFiles)]

        let exitOk: boolean | null = null
        let checkSummary = ''
        if (params.acceptanceCmd !== undefined && params.acceptanceCmd.trim() !== '' && params.role.kind !== 'atlas') {
          const check = await runAcceptanceCommand(params.projectRoot, params.acceptanceCmd, cancelController.signal)
          exitOk = check.exitOk
          checkSummary = check.summary
        }

        return {
          sessionId,
          subagentName,
          roleId: params.role.roleId,
          status: exitOk === false ? 'failed' : 'succeeded',
          text: rawText || cleanText,
          changedFiles: uniqueChanged,
          exitOk,
          checkSummary,
          usedWarmSession,
        }
      } catch (error: unknown) {
        const cancelled = cancelController.signal.aborted
        return {
          sessionId,
          ...subagentName === undefined ? {} : { subagentName },
          roleId: params.role.roleId,
          status: cancelled ? 'cancelled' : 'failed',
          text: '',
          changedFiles: [],
          exitOk: false,
          checkSummary: '',
          usedWarmSession,
          error: error instanceof Error ? error.message : String(error),
        }
      } finally {
        await activeActivation?.dispose().catch(() => undefined)
        detachHooks?.()
        state.live = false
        this.tracker.remove(runId)
        this.onFlowChanged('role_turn_settled')
      }
    }

    const next = state.queue.then(runWork, runWork)
    state.queue = next.catch(() => undefined)
    return next
  }

  /**
   * Run 2+ independent tasks concurrently on the same role.
   * - In Git repos with a HEAD commit: spawns parallel workers under `parentAgent`
   *   seeded from the persistent role's persisted session (`forkFromSessionId`) so
   *   they share the warm role KV-cache prefix AND appear natively in Main's subagent UI,
   *   isolated inside Git Worktrees with automatic patch integration.
   * - Falls back to sequential persistent turns when not in a Git repo or no HEAD exists.
   */
  async runParallelRoleForks(params: {
    readonly parentAgent: Agent
    readonly projectId: string
    readonly projectRoot: string
    readonly role: FlowRoleRecord
    readonly binding: AIBindingRecord | undefined
    readonly tasks: readonly ParallelRoleTask[]
    readonly signal?: AbortSignal
  }): Promise<ParallelRoleBatchResult> {
    if (params.tasks.length <= 1) {
      const only = params.tasks[0]
      if (only === undefined) {
        return { usedFork: false, strategy: 'sequential_mutex', branches: [], mergedFiles: [], mergeConflicts: [] }
      }
      const res = await this.runRoleTurn({
        parentAgent: params.parentAgent,
        projectId: params.projectId,
        projectRoot: params.projectRoot,
        role: params.role,
        binding: params.binding,
        taskId: only.taskId,
        title: only.title,
        promptText: only.promptText,
        ...only.acceptanceCmd === undefined ? {} : { acceptanceCmd: only.acceptanceCmd },
        ...params.signal === undefined ? {} : { signal: params.signal },
      })
      return {
        usedFork: false,
        strategy: 'sequential_mutex',
        branches: [res],
        mergedFiles: res.changedFiles,
        mergeConflicts: [],
      }
    }

    const isolation = await planWriteIsolation(params.projectRoot, params.tasks.map(t => ({
      id: t.id,
      writeScope: [...(t.writeScope ?? [])],
    })))
    const subagents = (this.ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
    const canWorktreeFork = isolation.strategy === 'worktree_parallel'
      && isolation.git.headCommit !== null
      && subagents !== undefined

    if (!canWorktreeFork) {
      const branches: RoleTurnResult[] = []
      const allFiles = new Set<string>()
      for (const task of params.tasks) {
        const res = await this.runRoleTurn({
          parentAgent: params.parentAgent,
          projectId: params.projectId,
          projectRoot: params.projectRoot,
          role: params.role,
          binding: params.binding,
          taskId: task.taskId,
          title: task.title,
          promptText: task.promptText,
          ...task.acceptanceCmd === undefined ? {} : { acceptanceCmd: task.acceptanceCmd },
          ...params.signal === undefined ? {} : { signal: params.signal },
        })
        branches.push(res)
        for (const f of res.changedFiles) allFiles.add(f)
      }
      return {
        usedFork: false,
        strategy: 'sequential_mutex',
        branches,
        mergedFiles: [...allFiles],
        mergeConflicts: [],
      }
    }

    const persisted = this.store.getRoleSession(params.projectId, params.role.roleId)
    const shouldFork = persisted !== undefined
    const forkFromSessionId = shouldFork ? brandString<SessionId>(persisted.sessionId) : undefined
    const sessionsSvc = (this.ctx as { get(name: string): unknown }).get('sessions') as {
      get?(id: SessionId): { snapshotEvents?(): readonly { type: string; seq: number }[] } | undefined
    } | undefined
    const forkAtSeq = forkFromSessionId !== undefined
      ? sessionsSvc?.get?.(forkFromSessionId)?.snapshotEvents?.().findLast(ev => ev.type === 'turn/end')?.seq
      : undefined
    const headCommit = isolation.git.headCommit
    const worktrees: IsolatedWorktreeHandle[] = []
    const state = this.stateOf(params.projectId, params.role.roleId)

    try {
      const branchPromises = params.tasks.map(async (task) => {
        const wt = await createIsolatedWorktree(params.projectRoot, task.id, headCommit)
        worktrees.push(wt)
        const wtPrompt = [
          `[Isolated Worktree] Execute ALL file edits and tests inside: ${wt.worktreePath}`,
          'Do NOT edit files outside that worktree directory.',
          '',
          task.promptText,
        ].join('\n')
        const agentOptions = resolveLiveAgentOptions(this.ctx, params.binding)
        const branchSignal = params.signal ?? new AbortController().signal
        const branchChildId = brandString<SessionId>(`fork-${params.role.roleId}-${randomUUID().slice(0, 8)}`)
        let detachHooks: (() => void) | undefined

        const activation = await this.tracker.runExclusiveChildStart(params.parentAgent.session.id, async () => {
          let unwatch: (() => void) | undefined
          if (typeof (this.ctx as { on?: unknown }).on === 'function') {
            unwatch = (this.ctx as {
              on(event: 'agent/created', listener: (payload: { agent: Agent }) => void): () => void
            }).on('agent/created', ({ agent: child }) => {
              if (child.session.id === branchChildId) {
                detachHooks = this.attachChildHooks({
                  child,
                  role: params.role,
                  binding: params.binding,
                  projectId: params.projectId,
                  projectRoot: params.projectRoot,
                  executionRoot: wt.worktreePath,
                  depth: 1,
                  chain: ['main', params.role.roleId, task.id],
                  allowedWriteScope: task.writeScope && task.writeScope.length > 0 ? [...task.writeScope] : null,
                  isFresh: true,
                })
              }
            })
          }
          try {
            return await subagents.startActivation({
              provider: 'spawn',
              cwd: wt.worktreePath,
              childId: branchChildId,
              ...forkFromSessionId === undefined ? {} : {
                forkFromSessionId,
                ...forkAtSeq === undefined ? {} : { forkAtSeq },
              },
              label: `${params.role.name} (fork) · ${task.title}`,
              name: toSubagentName(`${params.role.roleId}-${task.id}`),
              prompt: [{ type: 'text', text: wtPrompt }],
              parent: params.parentAgent,
              agentPreset: rolePresetId(params.role),
              ...agentOptions === undefined ? {} : { agentOptions },
              signal: branchSignal,
              delivery: 'caller',
            })
          } finally {
            unwatch?.()
          }
        })
        try {
          const settled = await activation.result
          const completed = settled.stopReason === 'completed'
          const rawText = completed ? extractText(settled.output) : (settled.diagnostic ?? '')
          const patch = completed
            ? await extractWorktreePatch(wt.worktreePath, wt.baseCommit, task.id, [...(task.writeScope ?? [])])
            : undefined
          let exitOk: boolean | null = completed
          let checkSummary = ''
          if (completed && task.acceptanceCmd !== undefined && task.acceptanceCmd.trim() !== '') {
            const check = await runAcceptanceCommand(wt.worktreePath, task.acceptanceCmd, branchSignal)
            exitOk = check.exitOk
            checkSummary = check.summary
          }
          return {
            patch,
            outcome: {
              sessionId: activation.childId,
              subagentName: activation.name,
              roleId: params.role.roleId,
              status: completed && exitOk ? 'succeeded' as const : 'failed' as const,
              text: rawText,
              changedFiles: patch?.touchedFiles ?? [],
              exitOk,
              checkSummary,
              usedWarmSession: shouldFork,
              ...completed ? {} : { error: settled.stopReason },
            } satisfies RoleTurnResult,
          }
        } finally {
          detachHooks?.()
          await activation.dispose().catch(() => undefined)
        }
      })

      const outcomes = await Promise.allSettled(branchPromises)
      const settled = outcomes.map((outcome) => {
        if (outcome.status === 'rejected') throw outcome.reason
        return outcome.value
      })
      const validPatches: ExtractedBranchPatch[] = settled
        .map(s => s.patch)
        .filter((p): p is ExtractedBranchPatch => p !== undefined && p.touchedFiles.length > 0)
      const integration = validPatches.length > 0
        ? await integratePatchesSafely(params.projectRoot, validPatches, undefined, params.signal)
        : { ok: true, appliedBranchIds: [] as string[], conflictBranchIds: [] as string[], dirtyConflictPaths: [] as string[], preservedPatchFiles: [] as string[], message: '' }

      params.signal?.throwIfAborted()
      const branches = settled.map(s => s.outcome)
      const conflictNotes = integration.ok ? [] : [integration.message, ...integration.preservedPatchFiles]
      const mergedFiles = [...new Set(validPatches
        .filter(p => integration.appliedBranchIds.includes(p.branchId)).flatMap(p => p.touchedFiles))]

      const syncLines = branches.map(b => `- ${b.roleId} (${b.status}): ${b.changedFiles.slice(0, 6).join(', ') || '(no files)'}`)
      state.pendingSyncNotes.push(`Parallel batch (${String(branches.length)} forked workers) ${integration.ok ? 'merged' : 'blocked'}:\n${syncLines.join('\n')}`)

      return {
        usedFork: shouldFork,
        strategy: 'worktree_parallel',
        branches,
        mergedFiles,
        mergeConflicts: conflictNotes,
      }
    } catch (error) {
      if (!params.signal?.aborted) throw error
      throw new Error('Cancelled. Worktrees retained at ' + worktrees.map(wt => wt.worktreePath).join(', '), { cause: error })
    } finally {
      if (!params.signal?.aborted) await Promise.allSettled(worktrees.map(wt => wt.cleanup()))
    }
  }
}
