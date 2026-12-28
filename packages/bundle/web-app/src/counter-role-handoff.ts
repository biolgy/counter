/**
 * Counter v3 `switch_role` tool + automatic `turn/end` -> `idle` stage handoff executor.
 * - Model calls `switch_role(roleId, handoffNote?)` only at major phase transitions.
 * - Once the current turn settles into `idle`, the Host atomically:
 *   1. Short-circuits without compaction when target `(provider, model, effort)` matches current;
 *   2. Skips compaction for tiny histories (`< 8,000 tokens`);
 *   3. Otherwise compacts via `ctx.compaction.compactNow(agent)` (or deterministic project handoff fallback),
 *      switches `agent.model.select(target)` + compaction override, persists `session_active_roles`
 *      and `role_handoffs`, refreshes `project_handoffs`, notifies SSE, and wakes the new model.
 * - Exposes `GET /api/counter/session/handoffs?sessionId=<id>` for persistent Counter handoff cards.
 * @module @deepseek-ai/dsh-web-app/counter-role-handoff
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore, FlowRoleRecord } from '@counter/project'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { refreshProjectHandoff } from './counter-handoff.ts'
import { resolveFlowRoleBinding, type ActiveDelegationTracker } from './counter-flow-delegation.ts'
import { applySessionContextPolicyOverride } from './counter-flow-service.ts'
import { resolveCounterRole } from './counter-role-policy.ts'
import { COUNTER_CLI_PROVIDER_PREFIX, mainCliAcpTaskKey } from './counter-cli-llm-adapter.ts'
import type { CounterAcpPool } from './counter-acp-session.ts'
import { UnifiedCliSessionHub } from './counter-cli-hub.ts'

/** Model-facing tool name for Counter v3 automatic stage transitions. */
export const COUNTER_SWITCH_ROLE_TOOL = 'switch_role'

/** Below this estimated token count, cross-provider switching skips compaction to avoid wasted latency. */
const MIN_TOKENS_TO_COMPACT = 8_000
/** Same-provider model switching skips lossy compaction below this threshold. */
const TIER1_MIN_TOKENS_TO_COMPACT = 32_000

/** Switch cost classification shared between `switch_role` execution and `flow_read`. */
export type SwitchCostTier = 'same' | 'zero' | 'low' | 'phase'

/** Classify the route change of switching from `current` route to `target` route. */
export function classifySwitchCost(
  current: { readonly provider?: string | undefined; readonly model?: string | undefined; readonly reasoningEffort?: string | undefined },
  target: { readonly provider?: string | undefined; readonly model?: string | undefined; readonly reasoningEffort?: string | undefined },
): SwitchCostTier {
  const sameProvider = (current.provider ?? null) === (target.provider ?? null)
  const sameModel = sameProvider && (current.model ?? null) === (target.model ?? null)
  const sameEffort = (current.reasoningEffort ?? null) === (target.reasoningEffort ?? null)
  if (sameModel && sameEffort) return 'same'
  if (sameModel) return 'zero'
  if (sameProvider) return 'low'
  return 'phase'
}

/** Check whether a customizable Flow role handles UI/visual design without hardcoding role IDs. */
function isDesignOrientedRole(role: FlowRoleRecord): boolean {
  return /(?:design|ui|ux|visual|frontend|界面|视觉|设计)/iu.test(`${role.roleId} ${role.name} ${role.responsibility}`)
}

interface PendingRoleSwitch {
  readonly projectId: string
  readonly fromRoleId: string
  readonly fromRoleName: string
  readonly targetRole: FlowRoleRecord
  readonly handoffNote: string
  readonly requestedAt: number
}

export type RoleHandoffLivePhase = 'scheduled' | 'compacting' | 'switching' | 'completed'

export interface RoleHandoffLiveState {
  readonly phase: RoleHandoffLivePhase
  readonly fromRoleName: string
  readonly toRoleName: string
  readonly toModel: string | null
  readonly beforeTokens: number | null
  readonly afterTokens: number | null
  readonly compacted: boolean
  readonly updatedAt: number
}

interface CompactionServiceLike {
  compactNow?(agent: Agent, signal: AbortSignal): Promise<{ readonly summarySeq: number } | null>
}

interface TokenMeterServiceLike {
  measure(session: Agent['session']): { readonly totalTokens: number }
}

function readModelLabel(
  selection: { readonly provider?: string | undefined; readonly model?: string | undefined } | undefined,
): string | null {
  if (selection?.model === undefined || selection.model === '') return null
  return selection.provider ? `${selection.provider}/${selection.model}` : selection.model
}

function extractSummaryPreview(agent: Agent, summarySeq: number | null): string {
  if (summarySeq === null) return ''
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- Read single committed summary event preview.
    const event: unknown = agent.session.eventAt(summarySeq as never)
    const record = event as { readonly type?: unknown; readonly data?: { readonly summary?: unknown } } | undefined
    if (record?.type !== 'compaction/summary' || !Array.isArray(record.data?.summary)) return ''
    const blocks: readonly unknown[] = record.data.summary
    return blocks
      .filter((b): b is { readonly type: string; readonly text: string } => (
        typeof b === 'object' && b !== null
        && (b as { readonly type?: unknown }).type === 'text'
        && typeof (b as { readonly text?: unknown }).text === 'string'
      ))
      .map(b => b.text)
      .join('\n')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 600)
  } catch {
    return ''
  }
}

/**
 * Register the `switch_role` tool, `idle`-boundary handoff executor, and handoffs HTTP endpoint.
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param tracker - Active delegation tracker.
 * @param onFlowChanged - SSE refresh emitter.
 */
export function registerCounterRoleHandoff(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  onFlowChanged: (reason: string) => void,
  acpPool?: CounterAcpPool,
  cliHub?: UnifiedCliSessionHub,
): void {
  const hub = cliHub ?? (acpPool !== undefined ? new UnifiedCliSessionHub(acpPool) : undefined)
  const pendingSwitches = new Map<string, PendingRoleSwitch>()
  const executing = new Set<string>()
  const activeStates = new Map<string, RoleHandoffLiveState>()
  const emitState = (sessionId: string, state: RoleHandoffLiveState): void => {
    activeStates.set(sessionId, state)
    onFlowChanged(`role_handoff_state:${sessionId}`)
  }

  const executePendingSwitch = async (agent: Agent, pending: PendingRoleSwitch): Promise<void> => {
    if (executing.has(agent.id)) return
    executing.add(agent.id)
    try {
      const flow = store.getFlowState(pending.projectId)
      const current = agent.model.current() ?? agent.options
      const targetBinding = resolveFlowRoleBinding(ctx, flow.bindings, pending.targetRole.roleId)
      const targetProvider = targetBinding?.provider ?? current.provider
      const targetModel = targetBinding?.model ?? current.model
      const sameModel = targetProvider === current.provider && targetModel === current.model
      const targetEffort = targetBinding?.reasoningEffort ?? undefined
      const sameRoute = sameModel && (targetEffort ?? null) === (current.reasoningEffort ?? null)
      const costTier = classifySwitchCost(current, {
        provider: targetProvider,
        model: targetModel,
        reasoningEffort: targetEffort,
      })

      const meter = (ctx as { get(name: string): unknown }).get('tokenMeter') as TokenMeterServiceLike | undefined
      const beforeTokens = meter !== undefined ? meter.measure(agent.session).totalTokens : null
      // Tier 0 (effort-only) never compacts; Tier 1 skips compaction below 32k; Tier 2 skips below 8k.
      const compactThreshold = costTier === 'low' ? TIER1_MIN_TOKENS_TO_COMPACT : MIN_TOKENS_TO_COMPACT
      const shouldCompact = !sameModel && (beforeTokens === null || beforeTokens >= compactThreshold)

      let compacted = false
      let summarySeq: number | null = null
      let afterTokens: number | null = beforeTokens
      let summaryPreview = pending.handoffNote
      let usedAcpNative = false

      if (shouldCompact) {
        emitState(agent.id, {
          phase: 'compacting',
          fromRoleName: pending.fromRoleName,
          toRoleName: pending.targetRole.name,
          toModel: readModelLabel({ provider: targetProvider, model: targetModel }),
          beforeTokens,
          afterTokens: null,
          compacted: false,
          updatedAt: Date.now(),
        })

        // Warm ACP CLI cross-runtime fast path: extract handoff summary on the hot prefix before switching away.
        // For same-CLI switches, run `compaction.compactNow` first so `CounterCliLlmAdapter` executes
        // native `compactSession()` AND commits a real `compaction/summary` event into DSH session state
        // (preventing adapter cursor desync), then update the warm model in place.
        const currentProvider = current.provider
        const currentIsCli = currentProvider !== undefined && currentProvider.startsWith(COUNTER_CLI_PROVIDER_PREFIX)
        if (currentIsCli && targetProvider !== currentProvider && hub !== undefined) {
          const abort = new AbortController()
          const timer = setTimeout(() => { abort.abort(new Error('stage handoff CLI operation timed out')) }, 45_000)
          try {
            const extracted = await hub.extractHandoffSummary(
              currentProvider,
              mainCliAcpTaskKey(agent.id, currentProvider),
              pending.handoffNote,
              abort.signal,
            )
            if (extracted !== '') {
              summaryPreview = extracted.slice(0, 1_500)
              compacted = true
              usedAcpNative = true
            }
          } catch (error) {
            ctx.logger.warn(`counter: switch_role CLI handoff failed (${String(error)}); falling back`)
          } finally {
            clearTimeout(timer)
          }
        }

        if (!usedAcpNative) {
          const compaction = (ctx as { get(name: string): unknown }).get('compaction') as CompactionServiceLike | undefined
          if (compaction?.compactNow !== undefined) {
            const abort = new AbortController()
            const timer = setTimeout(() => { abort.abort(new Error('stage handoff compaction timed out')) }, 45_000)
            try {
              const result = await compaction.compactNow(agent, abort.signal)
              if (result !== null) {
                compacted = true
                summarySeq = result.summarySeq
                afterTokens = meter !== undefined ? meter.measure(agent.session).totalTokens : null
                const extracted = extractSummaryPreview(agent, summarySeq)
                if (extracted !== '') summaryPreview = extracted
              }
            } catch (error) {
              ctx.logger.warn(`counter: switch_role compaction skipped (${String(error)}); falling back to project handoff digest`)
              const digest = await refreshProjectHandoff(store, pending.projectId).catch(() => undefined)
              if (digest !== undefined && summaryPreview === '') {
                summaryPreview = digest.digestMarkdown.slice(0, 600)
              }
            } finally {
              clearTimeout(timer)
            }
          }
        }

        // Keep same-CLI warm session (`agy`, `codex`, `claude`, or custom template) aligned with new model/effort
        // (and fall back to native compact when no DSH compaction service exists).
        if (currentIsCli && targetProvider === currentProvider && hub !== undefined) {
          const taskKey = mainCliAcpTaskKey(agent.id, currentProvider)
          const abort = new AbortController()
          const timer = setTimeout(() => { abort.abort(new Error('stage handoff CLI route sync timed out')) }, 45_000)
          try {
            if (!compacted) {
              const ran = await hub.compactSession(currentProvider, taskKey, abort.signal)
              if (ran) {
                compacted = true
                usedAcpNative = true
              }
            }
            await hub.syncRoute(currentProvider, taskKey, {
              ...targetModel === undefined ? {} : { model: targetModel.trim() },
              ...targetEffort === undefined ? {} : { effort: targetEffort },
            })
          } catch (error) {
            ctx.logger.warn(`counter: switch_role same-CLI sync failed (${String(error)})`)
          } finally {
            clearTimeout(timer)
          }
        }
      }

      emitState(agent.id, {
        phase: 'switching',
        fromRoleName: pending.fromRoleName,
        toRoleName: pending.targetRole.name,
        toModel: readModelLabel({ provider: targetProvider, model: targetModel }),
        beforeTokens,
        afterTokens,
        compacted,
        updatedAt: Date.now(),
      })

      if (targetProvider !== undefined && targetModel !== undefined && !sameRoute) {
        const selection: ModelSelection = {
          provider: targetProvider,
          model: targetModel,
          ...targetEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(targetEffort) },
        }
        agent.model.select(selection)
      }
      if (targetBinding !== undefined) {
        applySessionContextPolicyOverride(ctx, agent.session.id, targetBinding)
      }

      store.setSessionActiveRole(agent.id, pending.projectId, pending.targetRole.roleId)
      const handoff = store.recordRoleHandoff({
        id: `hf-${randomUUID().slice(0, 12)}`,
        projectId: pending.projectId,
        sessionId: agent.id,
        fromRoleId: pending.fromRoleId,
        toRoleId: pending.targetRole.roleId,
        fromRoleName: pending.fromRoleName,
        toRoleName: pending.targetRole.name,
        fromModel: readModelLabel(current),
        toModel: readModelLabel({ provider: targetProvider, model: targetModel }),
        fromEffort: current.reasoningEffort ?? null,
        toEffort: targetEffort ?? null,
        compacted,
        summarySeq,
        beforeTokens,
        afterTokens,
        summaryPreview,
      })
      void refreshProjectHandoff(store, pending.projectId).catch(() => undefined)
      activeStates.delete(agent.id)
      onFlowChanged(`role_handoff:${handoff.id}`)

      const uiDesignContextLines: string[] = []
      if (isDesignOrientedRole(pending.targetRole)) {
        const drafts = store.listDesignDrafts(pending.projectId).slice(0, 12)
        if (drafts.length > 0) {
          uiDesignContextLines.push(
            'Existing UI designs in this project (use `design_read` if iterating):',
            ...drafts.map(({ draft }) => `- ${draft.id} (${draft.mode}, ${draft.confirmedVersion !== null ? `confirmed v${String(draft.confirmedVersion)}` : `draft v${String(draft.latestVersion)}`}): ${draft.title}`),
          )
        }
      }

      const resumeLines = [
        `Stage switched to **${pending.targetRole.name}** (\`${pending.targetRole.roleId}\`). ${pending.targetRole.responsibility}`,
        ...pending.handoffNote.trim() !== '' ? [`Handoff focus: ${pending.handoffNote.trim()}`] : [],
        ...uiDesignContextLines,
        ...((!compacted || (usedAcpNative && targetProvider !== current.provider))
          && summaryPreview.trim() !== ''
          && summaryPreview.trim() !== pending.handoffNote.trim())
          ? [`Context snapshot:\n${summaryPreview.trim()}`]
          : [],
        'Before editing code or UI, verify active Timeline task/constraints via `timeline_read` if needed; continue seamlessly from where the previous stage finished.',
      ]
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: resumeLines.join('\n') }],
        source: { kind: 'user', rpcId: `switch-role-${handoff.id}` as never },
      }))
    } finally {
      executing.delete(agent.id)
    }
  }

  ctx.inject(['agents'], (agentCtx) => {
    agentCtx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const pending = pendingSwitches.get(agent.id)
      if (pending === undefined) return
      pendingSwitches.delete(agent.id)
      queueMicrotask(() => {
        void executePendingSwitch(agent, pending)
      })
    })
    agentCtx.on('agent/disposed', ({ agent }) => {
      pendingSwitches.delete(agent.id)
      executing.delete(agent.id)
      activeStates.delete(agent.id)
    })
  })

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_SWITCH_ROLE_TOOL,
      host: 'independent',
      isConcurrencySafe: () => false,
      description:
        'Change your own Flow role when another specialty fits the next stage. Use an available roleId or look it up with flow_read. '
        + 'Keep working after an in-place change. For a scheduled handoff, end this turn so the next role can continue.',
      parameters: {
        roleId: {
          type: 'string',
          required: true,
          description: 'Target Flow role ID from `flow_read` (user-customizable). Cannot be `atlas`.',
        },
        handoffNote: {
          type: 'string',
          description: 'For phase transitions, summarize the next stage goal, unfinished taskId, modified files, verification status, and any constraint IDs to expand.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scheduled: { type: 'boolean', required: true },
            appliedInPlace: { type: 'boolean' },
            responsibility: { type: 'string', required: true },
            cliPending: { type: 'boolean' },
            costTier: { type: 'string' },
            targetRoleId: { type: 'string', required: true },
            targetRoleName: { type: 'string', required: true },
          },
        },
        render(_args, value) {
          if (value.appliedInPlace === true) {
            return [{
              type: 'text',
              text: `Active role: ${value.targetRoleName} (${value.targetRoleId}). ${value.responsibility}`
                + (value.cliPending ? ' CLI effort change requested. The running loop may retain its previous effort.' : ''),
            }]
          }
          return [{
            type: 'text',
            text: `Stage handoff to ${value.targetRoleName} (${value.targetRoleId}) scheduled. End this turn to continue.`,
          }]
        },
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('switch_role requires an owning agent session')
        }
        const agent = exec.agent
        if (agent.session.header.origin === 'subagent') {
          throw new ToolArgsError(['switch_role is only available in the main conversation.'])
        }
        const roleContext = resolveCounterRole(store, tracker, agent)
        const requested = args.roleId.trim()
        const targetRole = roleContext.flow.roles.find(r => r.roleId === requested)
        if (targetRole === undefined) {
          const valid = roleContext.flow.roles.filter(r => r.kind !== 'atlas').map(r => r.roleId).join(', ')
          throw new ToolArgsError([`Unknown Flow role "${requested}". Call \`flow_read\` for configured roles: ${valid}.`])
        }
        if (targetRole.kind === 'atlas') {
          throw new ToolArgsError(['Cannot switch the main conversation into read-only `atlas`. Call the `atlas` tool instead.'])
        }

        const current = agent.model.current() ?? agent.options
        const targetBinding = resolveFlowRoleBinding(ctx, roleContext.flow.bindings, targetRole.roleId)
        const targetProvider = targetBinding?.provider ?? current.provider
        const targetModel = targetBinding?.model ?? current.model
        const targetEffort = targetBinding?.reasoningEffort ?? undefined
        const costTier = classifySwitchCost(current, {
          provider: targetProvider,
          model: targetModel,
          reasoningEffort: targetEffort,
        })

        // Tier 0 / same-route fast path: apply immediately in-place with zero compaction and zero extra wakeup turn.
        if (costTier === 'same' || costTier === 'zero') {
          // An in-place decision supersedes an earlier handoff requested in the same CLI turn.
          if (pendingSwitches.delete(agent.id)) activeStates.delete(agent.id)
          if (costTier === 'zero' && targetProvider !== undefined && targetModel !== undefined) {
            const selection: ModelSelection = {
              provider: targetProvider,
              model: targetModel,
              ...targetEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(targetEffort) },
            }
            agent.model.select(selection)
            if (hub !== undefined && targetProvider.startsWith(COUNTER_CLI_PROVIDER_PREFIX)) {
              void hub.syncRoute(targetProvider, mainCliAcpTaskKey(agent.id, targetProvider), {
                ...targetEffort === undefined ? {} : { effort: targetEffort },
              }).catch(() => {})
            }
          }
          if (targetBinding !== undefined) {
            applySessionContextPolicyOverride(ctx, agent.session.id, targetBinding)
          }
          store.setSessionActiveRole(agent.id, roleContext.project.id, targetRole.roleId)
          if (costTier === 'zero' || (roleContext.role?.roleId ?? 'main') !== targetRole.roleId) {
            const handoff = store.recordRoleHandoff({
              id: `hf-${randomUUID().slice(0, 12)}`,
              projectId: roleContext.project.id,
              sessionId: agent.id,
              fromRoleId: roleContext.role?.roleId ?? 'main',
              toRoleId: targetRole.roleId,
              fromRoleName: roleContext.role?.name ?? 'Main',
              toRoleName: targetRole.name,
              fromModel: readModelLabel(current),
              toModel: readModelLabel({ provider: targetProvider, model: targetModel }),
              fromEffort: current.reasoningEffort ?? null,
              toEffort: targetEffort ?? null,
              compacted: false,
              summarySeq: null,
              beforeTokens: null,
              afterTokens: null,
              summaryPreview: args.handoffNote?.trim() ?? '',
            })
            const { id, fromRoleName, toRoleName, toModel, fromEffort, toEffort } = handoff
            agent.session.append('counter/role-switch', { id, fromRoleName, toRoleName, toModel, fromEffort, toEffort })
            onFlowChanged(`role_handoff:inplace:${targetRole.roleId}`)
          }
          return Promise.resolve({
            scheduled: false,
            appliedInPlace: true,
            responsibility: targetRole.responsibility,
            cliPending: costTier === 'zero' && !!targetProvider?.startsWith(COUNTER_CLI_PROVIDER_PREFIX),
            costTier,
            targetRoleId: targetRole.roleId,
            targetRoleName: targetRole.name,
          })
        }

        pendingSwitches.set(agent.id, {
          projectId: roleContext.project.id,
          fromRoleId: roleContext.role?.roleId ?? 'main',
          fromRoleName: roleContext.role?.name ?? 'Main',
          targetRole,
          handoffNote: args.handoffNote?.trim() ?? '',
          requestedAt: Date.now(),
        })
        emitState(agent.id, {
          phase: 'scheduled',
          fromRoleName: roleContext.role?.name ?? 'Main',
          toRoleName: targetRole.name,
          toModel: null,
          beforeTokens: null,
          afterTokens: null,
          compacted: false,
          updatedAt: Date.now(),
        })
        return Promise.resolve({
          scheduled: true,
          appliedInPlace: false,
          responsibility: targetRole.responsibility,
          costTier,
          targetRoleId: targetRole.roleId,
          targetRoleName: targetRole.name,
        })
      },
      presentCall: args => ({
        card: 'generic',
        title: 'Handoff',
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: switch_role tool')
  })

  // HTTP endpoint backing Counter's persistent role handoff cards in the chat stream.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session/handoffs',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const parsed = new URL(request.url ?? '/api/counter/session/handoffs', 'http://localhost')
      const sessionId = parsed.searchParams.get('sessionId')?.trim() ?? ''
      if (sessionId === '') {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Missing sessionId' }))
        return
      }
      const handoffs = store.listSessionRoleHandoffs(sessionId)
      const activeState = activeStates.get(sessionId) ?? null
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, handoffs, activeState }))
    },
  }), 'counter: session handoffs route')
}
