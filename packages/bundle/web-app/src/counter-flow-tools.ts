/**
 * Model-facing Counter Flow & Basic Atlas tools registered on `ctx.tools`.
 * - `atlas_query`: Shared read-only codebase and project evidence lookup available to Main
 *   and every specialist role, automatically confined to the calling agent's authorized workspace (R04).
 * - `flow_revise`: Main-only tool to adjust Flow role structure or restore a historical Flow version
 *   while enforcing singleton Main and permanent Atlas invariants (R03 / R05).
 * @module @deepseek-ai/dsh-web-app/counter-flow-tools
 */

import { atlasBatchFields } from './counter-atlas-batch.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  timelineBlocksToText,
  FlowPolicyViolationError,
  type AIBindingRecord,
  type CounterProjectStore,
  type FlowRoleSpec,
} from '@counter/project'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ResolveWorkspace } from './counter-workspace-folders.ts'
import { flowDirectory, FLOW_READ_DESCRIPTION } from './counter-flow-directory.ts'
import { readWorkspaceReference } from './counter-session-mounts.ts'
import { formatCodeIndexSummary } from './counter-atlas-indexer.ts'
import {
  runFullAtlasQuery,
} from './counter-atlas-timeline.ts'
import type { CounterRoleSessionManager } from './counter-role-sessions.ts'
import {
  type ActiveDelegationTracker,
  resolveFlowRoleBinding,
  chooseSubagentProvider,
  type SubagentRuntimeCapable,
} from './counter-flow-delegation.ts'
import {
  ALL_COUNTER_ATLAS_READ_OPS,
  applyCounterRoleToolRestriction,
  counterAtlasReadOpsForRole,
  requireCounterMainCapability,
  resolveCounterRole,
  rolePresetId,
  type CounterRoleBinding,
} from './counter-role-policy.ts'
import {
  applySessionContextPolicyOverride,
  computeSessionContextMetric,
} from './counter-flow-service.ts'

/** Tool name for shared read-only Basic Atlas queries. */
export const COUNTER_ATLAS_QUERY_TOOL = 'atlas_query'

/** Tool name for fast read-only Flow inspection. */
export const COUNTER_FLOW_READ_TOOL = 'flow_read'

/** Tool name for Main-only Flow structure revisions and version restores. */
export const COUNTER_FLOW_REVISE_TOOL = 'flow_revise'

const MAX_INJECTED_GLOBAL_CONSTRAINTS = 12

/**
 * Project current rules into the change-only runtime context. Include short rule bodies
 * within one shared budget. Never inline design tokens, library docs, or targeted rules.
 * @param store - Project SQLite store.
 * @param projectId - Target project ID.
 * @returns Compact multi-line text, or empty string when none exist.
 */
export function buildCounterGlobalConstraintsDigest(
  store: CounterProjectStore,
  projectId: string,
): string {
  const ordered = store.listGlobalConstraints(projectId, MAX_INJECTED_GLOBAL_CONSTRAINTS + 1)
  if (!ordered.length) return ''
  let budget = 1_200
  const shown = ordered.slice(0, MAX_INJECTED_GLOBAL_CONSTRAINTS)
  const lines = shown.map((a) => {
    const summary = a.summary.replaceAll(/\s+/gu, ' ').trim()
    const uiGate = a.type === 'design-language' || a.id.startsWith('design-language-') ? ' [UI-REQUIRED: expand via timeline_read]' : ''
    const body = a.type === 'rule' && !uiGate ? timelineBlocksToText(a.body).trim() : ''
    const inline = body.length > 0 && body.length <= Math.min(480, budget)
    const label = summary.startsWith(a.title) ? summary : `${a.title}: ${summary}`
    const complete = !uiGate && label.length <= 260 && (!a.body.length || inline)
    const extra = inline && !label.includes(body) ? '\n' + body : ''
    budget -= extra.length
    return `- [${a.id}@v${String(a.version)}] (${a.type}, ${complete ? 'complete' : 'summary'})${uiGate} ${label.slice(0, 260)}${extra}`
  })
  if (ordered.length > shown.length) lines.push('More global rules available via timeline_read(view="assets", type="global").')
  return lines.join('\n')
}

const ATLAS_OPS = [
  'ask',
  'project_map',
  'search',
  'read_range',
  'task_lookup',
  'symbol_find',
  'references',
  'dependencies',
  'git_changes',
  'anchor_resolve',
] as const
const FLOW_ROLE_KINDS = ['main', 'specialist', 'atlas'] as const
const MAX_ATLAS_SUMMARY_CHARS = 3_600

function extractTextFromAtlasBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

async function resolveAtlasDisplayRoute(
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
 * Register Counter's `atlas_query`, `flow_read`, and `flow_revise` tools plus dynamic
 * Main system-prompt Flow awareness so Main knows current roles instantly without running shell commands.
 * @param ctx - Cordis context.
 * @param store - Project SQLite store backing Flow versions and project task records.
 * @param onFlowChanged - Callback triggered after a committed `flow_revise` mutation so live UI clients refresh.
 * @param tracker - Shared active delegation tracker binding child sessions to Flow roles.
 */
export function registerCounterFlowTools(
  ctx: Context,
  store: CounterProjectStore,
  onFlowChanged: (reason: string) => void,
  tracker: ActiveDelegationTracker,
  roleSessions: CounterRoleSessionManager | undefined,
  resolveWorkspace: ResolveWorkspace,
): void {
  const roleTracker = tracker

  // Cache the static v3 prompt per session for the entire lifetime (never reset on compaction
  // or stage switch) so the prefix stays byte-identical and emits exactly one system/message.
  const staticPolicyCache = new WeakMap<Agent['session'], string>()

  const buildRoleSystemContext = (agent: Agent): string => {
    const cachedPolicy = staticPolicyCache.get(agent.session)
    if (cachedPolicy !== undefined) return cachedPolicy
    const roleContext = resolveCounterRole(store, roleTracker, agent)
    const role = roleContext.role
    const isAtlas = role?.kind === 'atlas'
      || (agent.session.header.origin === 'subagent' && roleContext.agentPreset === 'counter-atlas')

    const compute = (): string => {
      if (isAtlas) {
        return [
          'You are Atlas, Counter\'s stateless read-only codebase & project knowledge locator.',
          'Use available indexes and verify exact lines. Skip unrelated assets and repeated searches.',
          'Return ONLY exact `path:start-end`, exported/key symbols, 1-line responsibilities, and matching library/design asset IDs. Keep replies under 1,500 chars and never paste large code blocks.',
        ].join('\n')
      }

      if (agent.session.header.origin === 'subagent') {
        return [
          role ? `Your specialty is ${role.name}. ${role.responsibility}` : 'You are a Counter subagent helping the main conversation.',
          'Complete your assigned task directly using your available tools and return a concise, factual summary of findings or changes.',
          '- `run_command`: run tests/builds/checks directly with default `outputMode: "compact"` (no `| head`/`| tail`; `pipefail` and failure detection are built in, passing tests collapse to 1 line, failures preserve context + `logPath`). Pass `outputMode: "raw"` for verbatim output.',
          'Do not call `subagent` or `switch_role` recursively.',
        ].join('\n')
      }

      const flow = roleContext.flow
      const roleLines = flow.roles
        .filter(r => r.kind !== 'atlas')
        .map(flowRole => `- ${flowRole.roleId} (${flowRole.name}): ${flowRole.responsibility}`)
      return [
        'Counter workspace & engineering discipline:',
        'Counter gives you three spaces — Chat (main conversation + inline UI Design cards), Timeline (persistent plans, constraints, library docs, and architecture memory), and Flow (specialist roles & model bindings). Work directly by default on clear, scoped work; use Counter tools whenever they genuinely save context or remove friction.',
        '',
        'Mandatory pre-edit & capture gates (never expose internal tool names — mention the UI view naturally in 1 sentence):',
        '- UI / CSS / layout / component edits: BEFORE editing any UI file, if `[UI-REQUIRED]` `design-language-*` constraints appear below, you MUST call `timeline_read({ view: "asset_detail", assetId })` to load the exact tokens/rules first. For new UI mockups, layouts, or style systems, call `design_publish` (`mode: "style"` | `"page"` | `"motion"`) instead of static throwaway HTML; call `design_confirm` once approved.',
        '- Multi-step roadmaps / milestone plans: persist tasks in Timeline via `project_apply_change(action: "create_task")` grouped by `phase` (keep `todo_write` for single-turn checklists).',
        '- Stable rules / specs / architecture: save rules via `apply_constraint` (omit placement for this project only, targeted needs bindTaskIds); save full specs/docs as `library` assets; after shipping a cross-file feature, call `record_architecture` so Atlas stays accurate.',
        '- Extension/plugin tools: to save context, installed plugin tools are lazy-loaded — call `counter_plugin_list` (with `includeSchema: true` for matched names) and then `counter_plugin_call`.',
        '',
        'Choose by expertise. Use the role IDs below directly. Check flow_read only for missing or updated details.',
        '- Unknown code scope, broad search or cross-module tracing: ask low-cost read-only atlas first. Use its evidence without repeating the search.',
        '- Known files or small fixes: work directly and verify once. Respect permissions. Do not repeat a blocked action.',
        '- Independent task: subagent with roleId. Use fork:true instead when a branch needs this conversation and model. Keep parallel writes disjoint.',
        '- Different expertise for your next stage: switch_role with the goal and remaining work. Counter handles model transitions.',
        '- `run_command`: built-in `pipefail` and failure detection; run tests/builds/lints directly with default `outputMode: "compact"` (use `"raw"` only when verbatim output is needed).',
        '',
        'Configured Flow roles:',
        ...roleLines,
      ].join('\n')
    }

    const computed = compute()
    staticPolicyCache.set(agent.session, computed)
    return computed
  }

  // Register static Counter helper intuition as a single immutable `systemPrompt.section`
  // Workspace paths belong to the separate runtime snapshot, never the static prefix.
  ctx.inject(['systemPrompt'], (promptCtx) => {
    const systemPrompt = (promptCtx as {
      get(name: string): {
        getContextOrder(name: string): number
        context(entry: {
          name: string
          order: number
          required: boolean
          interpolate: boolean
          text: (context: { agent?: Agent }) => string
        }): () => void
        getSectionOrder(name: string): number
        section(entry: {
          name: string
          order: number
          interpolate: boolean
          text: (context: { agent?: Agent }) => string
        }): () => void
      } | undefined
    }).get('systemPrompt')
    if (systemPrompt === undefined) return

    promptCtx.effect(() => systemPrompt.context({
      name: 'counter:timeline-rules',
      order: systemPrompt.getContextOrder('WORKING_DIRECTORY') + 2,
      required: true,
      interpolate: false,
      text: ({ agent }) => {
        if (!agent) return ''
        const binding = roleTracker.roleBindingOf(agent.session.id)
        const root = binding?.projectRoot ?? agent.session.header.cwd ?? process.cwd()
        const projectId = binding?.projectId ?? store.findProjectByRoot(root, agent.session.id)?.id
        if (!projectId) return ''
        const digest = buildCounterGlobalConstraintsDigest(store, projectId)
        return digest ? 'Current Timeline global rules. Cite complete entries directly by ID without rereading them.\n' + digest : ''
      },
    }), 'counter: refresh changed project rules')

    promptCtx.effect(() => systemPrompt.context({
      name: 'counter:workspace-folders',
      order: systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1,
      required: true,
      interpolate: false,
      text: ({ agent }) => agent === undefined ? '' : resolveWorkspace(agent.session).context,
    }), 'counter: project workspace roots into the runtime context')

    promptCtx.effect(() => systemPrompt.section({
      name: 'counter:static-policy',
      interpolate: false,
      order: systemPrompt.getSectionOrder('PLAN_POLICY'),
      text: context => context.agent === undefined ? '' : buildRoleSystemContext(context.agent),
    }), 'counter: inject static flow policy as system prompt section')
  })

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: 'workspace_read',
      host: 'independent',
      isConcurrencySafe: () => true,
      description: 'List a Counter workspace folder or read a text file via @alias[/relative/path]. For primary files use native tools.',
      parameters: {
        path: { type: 'string', required: true, description: 'Extra workspace folder or file, e.g. @sub/src/index.ts.' },
        startLine: { type: 'integer', description: 'First line, starting at 1.' },
        endLine: { type: 'integer', description: 'Last line (up to 200 lines).' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      execute(args, exec) {
        if (!exec.agent) throw new ToolContextUnavailableError('workspace_read requires an owning session')
        const { manifest } = resolveWorkspace(exec.agent.session)
        return Promise.resolve({ text: readWorkspaceReference(manifest, args.path, args.startLine, args.endLine) })
      },
    })), 'counter: read attached workspace folders')

    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_FLOW_READ_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description: FLOW_READ_DESCRIPTION,
      parameters: { detail: { type: 'boolean', description: 'Include version history.' } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            currentVersion: { type: 'integer', required: true },
            versions: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  version: { type: 'integer', required: true },
                  summary: { type: 'string', required: true },
                },
              },
            },
            roles: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  roleId: { type: 'string', required: true },
                  kind: { type: 'string', required: true, enum: [...FLOW_ROLE_KINDS] },
                  name: { type: 'string', required: true },
                  responsibility: { type: 'string', required: true },
                  modelSummary: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: [
            `Flow v${String(value.currentVersion)}:`,
            ...value.roles.map(r => `- ${r.name} (${r.roleId}, ${r.kind}): ${r.responsibility} [${r.modelSummary}]`),
            ...value.versions.map(v => `v${String(v.version)} ${v.summary}`),
          ].join('\n'),
        }],
      },
      execute(args, exec) {
        if (!exec.agent) throw new ToolContextUnavailableError('flow_read requires an owning agent session')
        const { flow } = resolveCounterRole(store, roleTracker, exec.agent)
        return Promise.resolve({
          ...flowDirectory(flow, id => resolveFlowRoleBinding(ctx, flow.bindings, id)),
          versions: args.detail ? flow.versions.map(v => ({ version: v.version, summary: v.summary })) : [],
        })
      },
      presentCall: () => ({
        card: 'generic',
        title: 'Read Flow',
        kind: 'read',
        rawInput: {},
      }),
    })), 'counter: register flow_read tool')
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_ATLAS_QUERY_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Counter\'s read-only codebase intelligence service (R04). '
        + 'Main can use `op: "ask"` with `question` to delegate natural-language architecture, codebase exploration, module mapping, or call-flow questions to Flow\'s dedicated read-only **Atlas AI**. '
        + 'Atomic read-only ops are `project_map`, `symbol_find`, `references`, `dependencies`, `search`, `read_range`, `git_changes`, `task_lookup`, and `anchor_resolve`; a role may use them only when its Flow capabilities or Atlas operation allowlist include them. '
        + 'Sensitive files and external paths are strictly blocked.',
      parameters: {
        op: {
          type: 'string',
          required: true,
          enum: [...ATLAS_OPS],
          description: 'ask (AI-powered codebase/architecture investigation) | project_map | symbol_find | references | dependencies | search | read_range | git_changes | task_lookup | anchor_resolve.',
        },
        mount: { type: 'string', description: 'Extra workspace alias, or * for all roots.' },
        question: {
          type: 'string',
          description: 'Natural-language codebase or architecture question for `op: "ask"`.',
        },
        path: {
          type: 'string',
          description: 'Optional workspace-relative path (scope for `ask`; file for `read_range`/`dependencies`; subdirectory for `project_map`/`search`/`symbol_find`).',
        },
        ...atlasBatchFields,
        query: {
          type: 'string',
          description: 'Search literal for `search`, symbol/keyword for `symbol_find`/`references`, or keyword filter for `task_lookup`.',
        },
        symbol: {
          type: 'string',
          description: 'Target symbol name for `symbol_find` or `references`.',
        },
        taskId: {
          type: 'string',
          description: 'Optional taskId filter for `task_lookup` or `anchor_resolve`.',
        },
        anchorId: {
          type: 'string',
          description: 'Optional anchorId filter for `anchor_resolve`.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional Git base ref (e.g. "HEAD~1", "main") for `git_changes`.',
        },
        startLine: {
          type: 'integer',
          description: '1-based start line for `read_range`.',
        },
        endLine: {
          type: 'integer',
          description: '1-based inclusive end line for `read_range` (max 200 lines per call).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum entries or search hits to return.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            projectId: { type: 'string', required: true },
            op: { type: 'string', required: true, enum: [...ATLAS_OPS] },
            summary: { type: 'string', required: true },
            evidence: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  mountAlias: { type: 'string' },
                  mountId: { type: 'string' },
                  startLine: { type: 'integer' },
                  endLine: { type: 'integer' },
                  contentHash: { type: 'string' },
                  snippet: { type: 'string', required: true },
                },
              },
            },
            truncated: { type: 'boolean', required: true },
            unknowns: {
              type: 'array',
              required: true,
              items: { type: 'string' },
            },
            title: { type: 'string' },
            status: { type: 'string' },
            provider: { type: 'string' },
            model: { type: 'string' },
            contextPercent: { type: 'number' },
            contextEstimated: { type: 'boolean' },
          },
        },
        render: (_args, value) => {
          const lines: string[] = [value.summary]
          for (const item of value.evidence) {
            let loc = item.path
            if (item.startLine !== undefined) {
              const range = item.endLine !== undefined && item.endLine !== item.startLine
                ? `-${String(item.endLine)}`
                : ''
              loc = `${item.path}:${String(item.startLine)}${range}`
            }
            const hashPart = item.contentHash !== undefined ? ` [${item.contentHash}]` : ''
            lines.push(`\n${loc}${hashPart}\n${item.snippet}`)
          }
          if (value.truncated) lines.push('\n[truncated — narrow path or query for more results]')
          if (value.unknowns.length > 0) lines.push(`\nUnknowns: ${value.unknowns.join(' ')}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
        presentationMeta: (_args, value) => {
          if (value.op !== 'ask') return {}
          return {
            kind: 'counter-delegation',
            runId: `atlas-${randomUUID().slice(0, 8)}`,
            taskId: 'atlas-ask',
            packId: 'atlas-readonly',
            attempt: 1,
            roleId: 'atlas',
            roleName: 'Atlas',
            title: value.title ?? 'Codebase exploration',
            status: value.status ?? 'succeeded',
            ...value.provider === undefined ? {} : { provider: value.provider },
            ...value.model === undefined ? {} : { model: value.model },
            summary: value.summary,
            changedFiles: [],
            acceptance: [],
            writeScope: [],
            l2Refs: [],
            ...value.contextPercent === undefined ? {} : { contextPercent: value.contextPercent },
            ...value.contextEstimated === undefined ? {} : { contextEstimated: value.contextEstimated },
          }
        },
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('atlas_query requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, roleTracker, exec.agent)
        const role = roleContext.role
        const isSubagent = exec.agent.session.header.origin === 'subagent'
        const isAtlasSession = isSubagent && (
          role?.kind === 'atlas' || roleContext.agentPreset === 'counter-atlas'
        )
        const project = roleContext.project
        const root = roleContext.projectRoot
        const requestedOp = args.op

        if (isAtlasSession) {
          if (requestedOp === 'ask') {
            throw new ToolArgsError([
              'Atlas cannot recursively invoke `atlas_query(op: "ask")`. Use the allowed atomic operations.',
            ])
          }
          const allowedOps = role !== undefined ? counterAtlasReadOpsForRole(role) : ALL_COUNTER_ATLAS_READ_OPS
          if (!allowedOps.includes(requestedOp)) {
            throw new ToolArgsError([
              `Atlas role "${role?.name ?? 'Atlas'}" is not permitted \`atlas_query\` op "${requestedOp}". `
              + `Allowed operations: ${allowedOps.join(', ') || '(none)'}.`,
            ])
          }
        } else if (requestedOp !== 'ask') {
          throw new ToolArgsError([
            `Only Atlas may call raw \`atlas_query(op: "${requestedOp}")\`. Call \`atlas\` ONCE instead — Atlas holds the L1 Root Feature Index and read-only search tools.`,
          ])
        } else {
          requireCounterMainCapability(roleContext, 'atlas.query', COUNTER_ATLAS_QUERY_TOOL)
          const question = (args.question ?? args.query ?? '').trim()
          if (question === '') {
            throw new ToolArgsError(['`atlas_query(op: "ask")` requires a non-empty `question`.'])
          }
          const flow = roleContext.flow
          const atlasRole = flow.roles.find(r => r.kind === 'atlas') ?? flow.roles.find(r => r.roleId === 'atlas')
          if (atlasRole === undefined) {
            throw new ToolArgsError(['Flow has no Atlas role to handle `atlas_query(op: "ask")`.'])
          }
          const rawAtlasBinding = flow.bindings[atlasRole.roleId] ?? flow.bindings['atlas']
          const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
          const registeredProviders = new Set(llm?.listProviders().map(p => p.id) ?? [])
          const isBindingLive = (b: AIBindingRecord | undefined): boolean =>
            b !== undefined && b.provider !== null && b.model !== null
            && (registeredProviders.size === 0 || registeredProviders.has(b.provider))
          const atlasBinding: AIBindingRecord | undefined = isBindingLive(rawAtlasBinding) ? rawAtlasBinding : undefined
          if (roleSessions !== undefined && atlasBinding !== undefined) {
            const outcome = await roleSessions.runRoleTurn({
              parentAgent: exec.agent,
              projectId: project.id,
              projectRoot: root,
              role: atlasRole,
              binding: atlasBinding,
              taskId: `atlas-${randomUUID().slice(0, 6)}`,
              title: question.slice(0, 60),
              promptText: question,
              signal: exec.signal,
            })
            return {
              projectId: project.id,
              op: 'ask' as const,
              title: question.slice(0, 72),
              status: outcome.status,
              summary: outcome.text.slice(0, MAX_ATLAS_SUMMARY_CHARS),
              evidence: [],
              truncated: outcome.text.length > MAX_ATLAS_SUMMARY_CHARS,
              unknowns: outcome.status === 'succeeded' ? [] : [outcome.error ?? `Atlas ended with ${outcome.status}.`],
            }
          }
          const subagents = (ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined

          // Graceful deterministic fallback when running without an attached subagent spawn runtime (e.g. headless unit tests).
          if (atlasBinding === undefined || subagents === undefined || subagents.getProvider('spawn') === undefined) {
            const mapRes = runFullAtlasQuery(store, {
              projectId: project.id,
              op: 'project_map',
              ...args.path === undefined ? {} : { path: args.path },
              limit: args.limit ?? 60,
            }, roleContext.projectRoot)
            return {
              projectId: project.id,
              op: 'ask' as const,
              title: question.slice(0, 72),
              status: 'succeeded',
              summary: mapRes.summary,
              evidence: mapRes.evidence.map(item => ({
                path: item.path,
                ...item.startLine === undefined ? {} : { startLine: item.startLine },
                ...item.endLine === undefined ? {} : { endLine: item.endLine },
                ...item.contentHash === undefined ? {} : { contentHash: item.contentHash },
                snippet: item.snippet,
              })),
              truncated: mapRes.truncated,
              unknowns: [...mapRes.unknowns, 'Atlas model or runtime unavailable. This is a directory map only; inspect the relevant files directly.'],
            }
          }

          const displayRoute: { readonly provider?: string; readonly model?: string } = await resolveAtlasDisplayRoute(ctx, atlasBinding)

          let agentOptions: AgentOptions | undefined
          if (atlasBinding.provider !== null && atlasBinding.model !== null) {
            const baseOptions = { provider: atlasBinding.provider, model: atlasBinding.model }
            agentOptions = atlasBinding.reasoningEffort === null
              ? baseOptions
              : { ...baseOptions, reasoningEffort: brandString<ReasoningEffortId>(atlasBinding.reasoningEffort) }
          }

          const owningAgent = exec.agent
          const atlasRoleBinding: CounterRoleBinding = {
            roleId: atlasRole.roleId,
            kind: atlasRole.kind,
            projectId: project.id,
            projectRoot: root,
            depth: 1,
            chain: ['main', atlasRole.roleId],
            allowedWriteScope: [],
          }
          let createdChildId: string | undefined
          const bindAtlasChild = (childId: string, createdAgent?: Agent): void => {
            createdChildId = childId
            roleTracker.bindRoleSession(childId, atlasRoleBinding)
            if (createdAgent !== undefined) {
              applyCounterRoleToolRestriction(createdAgent, atlasRole)
            }
          }
          const codeIndexSummary = formatCodeIndexSummary(root)
          const atlasPrompt = [
            `Workspace root: ${root}`,
            ...(codeIndexSummary === '' ? [] : ['', codeIndexSummary, '']),
            ...(args.path === undefined || args.path.trim() === '' ? [] : [`Focus scope: ${args.path.trim()}`]),
            `Question: ${question}`,
            '',
            `Use only read-only atomic \`atlas_query\` operations permitted to Atlas: ${counterAtlasReadOpsForRole(atlasRole).join(', ') || '(none)'}.`,
            'Start from the L1 Code Index above to target exact files in 1-2 calls, then return a clear, evidence-backed architectural summary with exact file paths, symbols, line ranges, and any unknowns.',
          ].join('\n')

          let activation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
          try {
            activation = await roleTracker.runExclusiveChildStart(owningAgent.session.id, async () => {
              let unwatchCreated: (() => void) | undefined
              if (typeof (ctx as { on?: unknown }).on === 'function') {
                unwatchCreated = (ctx as {
                  on(event: 'agent/created', listener: (payload: { agent: Agent }) => void): () => void
                }).on('agent/created', ({ agent: child }) => {
                  if (child.session.header.origin === 'subagent'
                    && child.session.header.parentSession === owningAgent.session.id) {
                    bindAtlasChild(child.session.id, child)
                    applySessionContextPolicyOverride(ctx, child.session.id, atlasBinding)
                  }
                })
              }
              try {
                const parentBinding = roleContext.flow.bindings[roleContext.role?.roleId ?? 'main'] ?? roleContext.flow.bindings['main']
                const parentMetric = await computeSessionContextMetric(ctx, owningAgent.session.id, parentBinding)
                const chosenProvider = chooseSubagentProvider({
                  subagents,
                  parentBinding,
                  childBinding: atlasBinding,
                  parentContextRatio: parentMetric === undefined ? undefined : parentMetric.percent / 100,
                  // Atlas is strictly read-only (`atlas.query`), which Main always has.
                  parentProvidesChildTools: true,
                })
                return await subagents.startActivation({
                  provider: chosenProvider,
                  label: `Atlas · ${question.slice(0, 48)}`,
                  name: `atlas-${randomUUID().slice(0, 6)}`,
                  prompt: [{ type: 'text', text: atlasPrompt }],
                  parent: owningAgent,
                  ...chosenProvider === 'fork' ? {} : { agentPreset: rolePresetId(atlasRole) },
                  ...agentOptions === undefined ? {} : { agentOptions },
                  signal: exec.signal,
                  delivery: 'caller',
                })
              } finally {
                unwatchCreated?.()
              }
            })
            bindAtlasChild(activation.childId)
            applySessionContextPolicyOverride(ctx, activation.childId, atlasBinding)
            const settled = await activation.result
            const metric = await computeSessionContextMetric(ctx, activation.childId, atlasBinding)
            const rawText = extractTextFromAtlasBlocks(settled.output)
            let status: 'succeeded' | 'failed' | 'cancelled'
            if (settled.stopReason === 'completed') {
              status = 'succeeded'
            } else if (settled.stopReason === 'aborted' || exec.signal.aborted) {
              status = 'cancelled'
            } else {
              status = 'failed'
            }
            const summary = (
              rawText !== '' ? rawText : (settled.diagnostic ?? `Atlas finished with status: ${settled.stopReason}`)
            ).slice(0, MAX_ATLAS_SUMMARY_CHARS)
            return {
              projectId: project.id,
              op: 'ask' as const,
              title: question.slice(0, 72),
              status,
              ...displayRoute.provider === undefined ? {} : { provider: displayRoute.provider },
              ...displayRoute.model === undefined ? {} : { model: displayRoute.model },
              ...metric === undefined ? {} : { contextPercent: metric.percent, contextEstimated: metric.estimated },
              summary,
              evidence: [],
              truncated: rawText.length > MAX_ATLAS_SUMMARY_CHARS,
              unknowns: status === 'succeeded' ? [] : [`Atlas subagent ended with ${settled.stopReason}.`],
            }
          } finally {
            if (createdChildId !== undefined) roleTracker.unbindRoleSession(createdChildId)
            if (activation !== undefined) {
              roleTracker.unbindRoleSession(activation.childId)
              await activation.dispose().catch(() => {})
            }
          }
        }

        try {
          const result = runFullAtlasQuery(store, {
            projectId: project.id,
            op: requestedOp,
            attachedMounts: resolveWorkspace(exec.agent.session).manifest.mounts,
            ...args.mount === undefined ? {} : { mount: args.mount },
            ...args.path === undefined ? {} : { path: args.path },
            ...args.terms === undefined ? {} : { terms: args.terms },
            ...args.paths === undefined ? {} : { paths: args.paths },
            ...args.query === undefined ? {} : { query: args.query },
            ...args.symbol === undefined ? {} : { symbol: args.symbol },
            ...args.taskId === undefined ? {} : { taskId: args.taskId },
            ...args.anchorId === undefined ? {} : { anchorId: args.anchorId },
            ...args.baseRef === undefined ? {} : { baseRef: args.baseRef },
            ...args.startLine === undefined ? {} : { startLine: args.startLine },
            ...args.endLine === undefined ? {} : { endLine: args.endLine },
            ...args.limit === undefined ? {} : { limit: args.limit },
          }, roleContext.projectRoot)
          return {
            projectId: result.projectId,
            op: result.op,
            summary: result.summary,
            evidence: result.evidence.map(item => ({
              path: item.path,
              ...item.startLine === undefined ? {} : { startLine: item.startLine },
              ...item.endLine === undefined ? {} : { endLine: item.endLine },
              ...item.contentHash === undefined ? {} : { contentHash: item.contentHash },
              snippet: item.snippet,
            })),
            truncated: result.truncated,
            unknowns: [...result.unknowns],
          }
        } catch (error: unknown) {
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: args.op === 'ask' && args.question !== undefined && args.question.trim() !== ''
          ? `Atlas · ${args.question.trim().slice(0, 48)}`
          : `Atlas · ${args.op}`,
        kind: 'read',
        rawInput: args,
      }),
    })), 'counter: register atlas_query tool')

    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_FLOW_REVISE_TOOL,
      host: 'independent',
      description:
        'Revise Counter Flow role structure (add, edit, or remove specialist roles) or restore a recent Flow version. '
        + 'Requires the Main role and the `flow.revise` capability. '
        + 'Must retain exactly one fixed `main` role and the permanent `atlas` base tool. '
        + 'Role `tools` entries must use the closed capability catalog; unknown or role-kind-incompatible capabilities are rejected. '
        + 'Always write each new or updated role\'s `name` and `responsibility` in the user\'s language.',
      parameters: {
        summary: {
          type: 'string',
          required: true,
          description: 'Short summary explaining what changed in this Flow version.',
        },
        restoreVersion: {
          type: 'integer',
          description: 'Optional historical version number to restore as a new Flow version (omit `roles` when set).',
        },
        roles: {
          type: 'array',
          description: 'Complete ordered role list for the new Flow version (required unless `restoreVersion` is set).',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              roleId: { type: 'string', required: true, description: 'Stable slug identifier (e.g. main, coder, ui-designer, research, qa, atlas).' },
              kind: { type: 'string', required: true, enum: [...FLOW_ROLE_KINDS], description: 'main | specialist | atlas.' },
              name: { type: 'string', required: true, description: 'Display name of the role.' },
              responsibility: { type: 'string', required: true, description: 'Concise scope of responsibility.' },
              tools: {
                type: 'array',
                required: true,
                description: 'Closed capability labels for this role. Main allows: fs, shell, git, ui-design, web, project.applyChange, flow.revise, flow.delegate, flow.parallel, atlas.query. Specialist allows: flow.delegate, flow.parallel, atlas.query, fs, shell, git, ui-design, plugin, web. Atlas allows: atlas.read or individual read operations (project_map, symbol_find, references, dependencies, search, read_range, git_changes, task_lookup, anchor_resolve).',
                items: { type: 'string' },
              },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            currentVersion: { type: 'integer', required: true },
            summary: { type: 'string', required: true },
            roles: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  roleId: { type: 'string', required: true },
                  kind: { type: 'string', required: true, enum: [...FLOW_ROLE_KINDS] },
                  name: { type: 'string', required: true },
                  responsibility: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Flow updated to v${String(value.currentVersion)} (${value.summary}). Roles: ${value.roles.map(r => `${r.name} (${r.roleId})`).join(', ')}.`,
        }],
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('flow_revise requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, roleTracker, exec.agent)
        const mainRole = requireCounterMainCapability(roleContext, 'flow.revise', COUNTER_FLOW_REVISE_TOOL)
        const project = roleContext.project
        const roles: FlowRoleSpec[] | undefined = args.roles?.map(role => ({
          roleId: role.roleId.trim(),
          kind: role.kind,
          name: role.name.trim(),
          responsibility: role.responsibility.trim(),
          tools: role.tools.map(item => item.trim()).filter(Boolean),
        }))

        try {
          const snapshot = store.reviseFlow({
            projectId: project.id,
            summary: args.summary.trim(),
            ...args.restoreVersion === undefined ? {} : { restoreVersion: args.restoreVersion },
            ...roles === undefined ? {} : { roles },
            requestId: `tool-flow-revise:${randomUUID()}`,
            actor: mainRole.roleId,
            sourceRef: `session:${exec.agent.session.id}`,
          })
          onFlowChanged('flow_revise')
          return Promise.resolve({
            currentVersion: snapshot.currentVersion,
            summary: args.summary.trim(),
            roles: snapshot.roles.map(r => ({
              roleId: r.roleId,
              kind: r.kind,
              name: r.name,
              responsibility: r.responsibility,
            })),
          })
        } catch (error: unknown) {
          if (error instanceof FlowPolicyViolationError) {
            throw new ToolArgsError([`[${error.code}] ${error.message}`])
          }
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Revise Flow · ${args.summary}`,
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: register flow_revise tool')
  })
}
