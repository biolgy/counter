/**
 * Counter v3 `atlas` tool: stateless, disposable read-only codebase locator.
 * Uses the user's Flow-configured `atlas` model and reasoning effort strictly
 * (never overridden by Main). Absorbs exploratory search noise and returns only
 * a compact scope pointer list (`<= 1,500 chars`, no large raw source dumps).
 * @module @deepseek-ai/dsh-web-app/counter-atlas-scout
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore } from '@counter/project'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { resolveFlowRoleBinding, type ActiveDelegationTracker, type SubagentRuntimeCapable } from './counter-flow-delegation.ts'
import { resolveCounterRole } from './counter-role-policy.ts'
import type { ResolveWorkspace } from './counter-workspace-folders.ts'

/** Model-facing tool name for Counter v3 read-only scope locator. */
export const COUNTER_ATLAS_SCOUT_TOOL = 'atlas'

/** Hard character cap applied to Atlas locator output so Main stays lean. */
export const MAX_ATLAS_OUTPUT_CHARS = 1_500

const MAX_FENCED_CODE_LINES = 12
const FEATURE_ROLLUP_THRESHOLD = 300
const MAX_LIBRARY_INDEX_ENTRIES = 250
const MAX_DESIGN_INDEX_ENTRIES = 80

/**
 * Build a deterministic, append-only L1 prefix for Atlas covering:
 * 1. Static Atlas instructions & output rules
 * 2. L1 Architecture Feature Index (`seq ASC`; rolls up by domain when >300 entries)
 * 3. Project Library Index (`placement: "library"`, ordered `createdAt ASC, id ASC`)
 * 4. UI Design Catalog (ordered `createdAt ASC, id ASC`)
 *
 * Placing this append-only block BEFORE the variable query maximizes Provider KV-Cache
 * prefix reuse across repeated Atlas calls.
 * @param store - Project SQLite store.
 * @param projectId - Project ID.
 * @returns Stable prefix string.
 */
export function buildAtlasPromptPrefix(store: CounterProjectStore, projectId: string): string {
  const sections: string[] = [
    'Atlas lookup instructions:',
    '- Use relevant index entries below. Expand a matching feature with atlas_expand or a matching asset ID with timeline_read. Skip empty indexes.',
    '- Follow imports and specific symbols to the decision and tests. Avoid generic keywords and same-name file sweeps. Stop once proven.',
    '- Batch related atlas_query calls: {op:"search",terms:["a","b"]} or {op:"read_range",paths:["x","y"]}. Skip searches already answered by snippets.',
    '- Read only. No shell. Answer first, then one plain relative path:lines per finding with symbol and exact decisive expression.',
    '- Include relevant tests and gaps. No links, headings or repeated call chains. Target 900 characters, hard limit 1,500.',
  ]

  // 1. L1 Architecture Features (append-only `seq ASC`)
  const features = store.listFeatureIndex(projectId)
  if (features.length > 0) {
    if (features.length <= FEATURE_ROLLUP_THRESHOLD) {
      sections.push(
        '',
        `L1 Architecture Features (${String(features.length)}; expand with atlas_expand({ featureIds: [...] })):`,
        ...features.map(f => `- [${f.featureId}] (${f.domain}) ${f.title} — ${f.summary}`),
      )
    } else {
      const byDomain = new Map<string, Array<(typeof features)[number]>>()
      for (const f of features) {
        const list = byDomain.get(f.domain) ?? []
        list.push(f)
        byDomain.set(f.domain, list)
      }
      const domainLines = [...byDomain.entries()].map(([domain, list]) => {
        const samples = list.slice(0, 4).map(f => f.title).join(', ')
        const more = list.length > 4 ? `, +${String(list.length - 4)} more` : ''
        return `- [${domain}] (${String(list.length)} features): ${samples}${more}`
      })
      sections.push(
        '',
        `L1 Architecture Domains (${String(features.length)} features across ${String(byDomain.size)} domains; expand with atlas_expand({ domain: "..." })):`,
        ...domainLines,
      )
    }
  }

  // 2. Project Library Index (append-only `createdAt ASC, id ASC`, latest version per id)
  const libraryById = new Map<string, ReturnType<CounterProjectStore['listAssets']>[number]>()
  for (const asset of store.listAssets(projectId)) {
    if (asset.placement !== 'library' || asset.state === 'archived') continue
    const prev = libraryById.get(asset.id)
    if (prev === undefined || asset.version > prev.version) libraryById.set(asset.id, asset)
  }
  const libraryEntries = [...libraryById.values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, MAX_LIBRARY_INDEX_ENTRIES)
  if (libraryEntries.length > 0) {
    sections.push(
      '',
      `Project Library Index (${String(libraryEntries.length)}; read full doc with timeline_read({ view: "asset_detail", assetId: "..." })):`,
      ...libraryEntries.map(a => `- [${a.id}] (${a.type}/${a.category}) ${a.title} — ${a.summary.replaceAll(/\s+/gu, ' ').trim().slice(0, 140)}`),
    )
  }

  // 3. UI Designs Catalog (append-only `createdAt ASC, id ASC`)
  const designs = [...store.listDesignDrafts(projectId)]
    .sort((a, b) => a.draft.createdAt.localeCompare(b.draft.createdAt) || a.draft.id.localeCompare(b.draft.id))
    .slice(0, MAX_DESIGN_INDEX_ENTRIES)
  if (designs.length > 0) {
    sections.push(
      '',
      `UI Designs Catalog (${String(designs.length)}; read constraints with timeline_read({ view: "asset_detail", assetId: "design:<id>" })):`,
      ...designs.map(({ draft, latestSummary }) => {
        const ver = draft.confirmedVersion ?? draft.latestVersion
        const state = draft.confirmedVersion !== null ? 'confirmed' : 'draft'
        const note = latestSummary.replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
        return `- [design:${draft.id}@v${String(ver)}] (${draft.mode}/${state}) ${draft.title}${note ? ` — ${note}` : ''}`
      }),
    )
  }

  return sections.join('\n')
}

/**
 * Sanitize and hard-cap Atlas output: collapses oversized fenced code blocks (>12 lines)
 * into a concise reminder and truncates at {@link MAX_ATLAS_OUTPUT_CHARS}.
 * @param raw - Raw assistant text produced by the stateless Atlas scout.
 * @returns Compact scope pointer text within the hard budget.
 */
export function sanitizeAtlasOutput(raw: string): string {
  // CLI-generated absolute Markdown links can consume the entire evidence budget.
  const concise = raw.replace(/\[([^\]\n]+)\]\(<file:\/\/[^>\n]+>\)/gu, '$1')
  const collapsed = concise.replace(/```[^\n]*\n([\s\S]*?)```/gu, (full, body: string) => {
    const lineCount = body.replace(/\r?\n$/u, '').split(/\r?\n/u).length
    if (lineCount > MAX_FENCED_CODE_LINES) {
      return `[code block omitted: ${String(lineCount)} lines — read the referenced file range directly]`
    }
    return full
  }).trim()
  if (collapsed.length <= MAX_ATLAS_OUTPUT_CHARS) return collapsed
  const suffix = '\n…(truncated at 1500 chars)'
  return `${collapsed.slice(0, MAX_ATLAS_OUTPUT_CHARS - suffix.length).trimEnd()}${suffix}`
}

function extractText(blocks: readonly ContentBlock[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim()
}

function buildAgentOptionsForAtlas(
  ctx: Context,
  store: CounterProjectStore,
  projectId: string,
  parent: Agent,
): AgentOptions {
  const flow = store.getFlowState(projectId)
  const binding = resolveFlowRoleBinding(ctx, flow.bindings, 'atlas')
  const parentModel = parent.model.current()
  const parentProvider = parentModel?.provider ?? parent.options.provider
  const parentModelId = parentModel?.model ?? parent.options.model
  const provider = binding?.provider ?? parentProvider
  const model = binding?.model ?? parentModelId
  const effort = binding?.reasoningEffort ?? undefined
  return {
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(effort) },
  }
}

/**
 * Register the concise stateless `atlas` scope-locator tool onto `ctx.tools`.
 * @param ctx - Cordis host context.
 * @param store - Project SQLite store.
 * @param tracker - Active delegation tracker for role binding & concurrency tracking.
 */
export function registerCounterAtlasScoutTool(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  resolveWorkspace: ResolveWorkspace,
): void {
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_ATLAS_SCOUT_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Low-cost, read-only code investigation. Use first when the relevant files are unknown, search is broad, or a call chain spans modules. '
        + 'Combine related code and test questions in one query. Returns file ranges, symbols and evidence. Read known files directly.',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'What feature, symbol, behavior, or call chain you need to locate.',
        },
        scope: {
          type: 'string',
          description: 'Optional directory or module hint to narrow the search.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            findings: { type: 'string', required: true },
            model: { type: 'string' },
          },
        },
        render(_args, value) {
          const hint = '\nUse this evidence directly. Reopen only missing or disputed lines and files to edit.'
          const text = value.findings.length + hint.length <= MAX_ATLAS_OUTPUT_CHARS ? value.findings + hint : value.findings
          return [{ type: 'text', text }]
        },
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('atlas requires an owning agent session')
        }
        const parent = exec.agent
        if (parent.session.header.origin === 'subagent') {
          throw new ToolArgsError(['atlas may only be called from the main conversation.'])
        }
        const subagents = (ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
        if (subagents === undefined) {
          throw new ToolContextUnavailableError('subagent runtime is unavailable for atlas')
        }
        const roleContext = resolveCounterRole(store, tracker, parent)
        const query = args.query.trim()
        if (query === '') throw new ToolArgsError(['query must not be empty'])

        // Prefix-first layout: append-only L1 indexes & rules come BEFORE the variable query
        // so consecutive Atlas calls hit provider KV-cache prefixes.
        const prefix = buildAtlasPromptPrefix(store, roleContext.project.id)
        const attachedMounts = resolveWorkspace(parent.session).manifest.mounts
        const mountLines = attachedMounts.length > 0
          ? [
            '',
            'Workspace folder permissions (Atlas always reads only, even on read-write folders; never read secondary Timelines):',
            ...attachedMounts.map(m => (
              `- @${m.alias} (${m.mountId}, ${m.access}, ${m.repoId !== undefined ? `git ${m.repoId}` : 'non-git'})`
              + ` — pass mount: "${m.alias}" or mount: "*" to atlas_query.`
            )),
          ]
          : []
        const promptText = [
          prefix,
          ...mountLines,
          '',
          '---',
          `Locate scope for: ${query}`,
          ...args.scope?.trim() ? [`Preferred scope: ${args.scope.trim()}`] : [],
        ].join('\n')

        const agentOptions = buildAgentOptionsForAtlas(ctx, store, roleContext.project.id, parent)
        const modelLabel = agentOptions.model !== undefined
          ? `${agentOptions.provider ?? 'default'}/${agentOptions.model}`
          : undefined

        const runId = `atlas-${randomUUID().slice(0, 8)}`
        const childId = brandString<SessionId>(randomUUID())
        exec.signal.throwIfAborted()
        const abort = new AbortController()
        const onAbort = (): void => { abort.abort(exec.signal.reason) }
        exec.signal.addEventListener('abort', onAbort, { once: true })

        let activation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
        try {
          const scopeLabel = args.scope?.trim() ? ` (${args.scope.trim()})` : ''
          tracker.bindRoleSession(childId, {
            roleId: 'atlas',
            kind: 'atlas',
            projectId: roleContext.project.id,
            projectRoot: roleContext.projectRoot,
            depth: 1,
            chain: ['main', 'atlas'],
            allowedWriteScope: [],
          })
          activation = await subagents.startActivation({
            childId,
            provider: 'spawn',
            parent,
            name: `atlas-${runId.slice(-6)}`,
            label: `${query.slice(0, 48)}${scopeLabel}`,
            agentPreset: 'counter-atlas',
            agentOptions,
            cwd: roleContext.projectRoot,
            prompt: [{ type: 'text', text: promptText }],
            delivery: 'caller',
            signal: abort.signal,
          })
          tracker.register({
            runId,
            projectId: roleContext.project.id,
            taskId: '',
            packId: '',
            roleId: 'atlas',
            roleName: 'Atlas',
            title: query.slice(0, 60),
            provider: agentOptions.provider ?? null,
            model: agentOptions.model ?? null,
            childSessionId: activation.childId,
            parentSessionId: parent.id,
            depth: 1,
            chain: ['main', 'atlas'],
            allowedWriteScope: [],
            status: 'running',
            startedAt: Date.now(),
            cancel: async () => { await activation?.dispose().catch(() => undefined) },
          })
          const result = await activation.result
          if (result.stopReason !== 'completed') throw new Error(`Atlas investigation incomplete (${result.stopReason}).`)
          const text = extractText(result.output)
          if (!text) throw new Error('Atlas returned no evidence.')
          const sanitized = sanitizeAtlasOutput(text)
          return {
            findings: sanitized,
            ...modelLabel === undefined ? {} : { model: modelLabel },
          }
        } finally {
          exec.signal.removeEventListener('abort', onAbort)
          tracker.remove(runId)
          tracker.unbindRoleSession(childId)
          if (activation !== undefined) {
            await activation.dispose().catch(() => undefined)
          }
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: 'Atlas',
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: atlas scout tool')
  })
}
