/**
 * Host-side Counter UI Design service (develop.md §07, P5.1–P5.3, R05/R10/R11).
 * - Exposes model tools `design_publish`, `design_read`, and `design_confirm`.
 * - Compiles prototypes through the restricted R11 sandbox (`counter-design-sandbox.ts`).
 * - Exposes HTTP endpoints for drafts, R05 version lists, air-gapped `srcdoc` previews,
 *   multi-pin annotations (Figure 1), and batch revision dispatch (§7.2 direct-role vs L0 Main handoff).
 * @module @deepseek-ai/dsh-web-app/counter-design-service
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  estimateContextTokens,
  RevisionConflictError,
  type CounterProjectStore,
  type DesignAnnotationRecord,
  type DesignMode,
  type FlowRoleRecord,
} from '@counter/project'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { readJsonBody } from './counter-cli-detect.ts'
import {
  buildSandboxedPreviewHtml,
  compileDesignPrototype,
} from './counter-design-sandbox.ts'
import {
  applySessionContextPolicyOverride,
  computeSessionContextMetric,
} from './counter-flow-service.ts'
import {
  resolveFlowRoleBinding,
  resolveRoleEffectiveWindow,
  validateHardConstraintBudget,
  type ActiveDelegationTracker,
  type SubagentRuntimeCapable,
} from './counter-flow-delegation.ts'
import {
  applyCounterRoleToolRestriction,
  resolveCounterRole,
  rolePresetId,
  type CounterRoleBinding,
} from './counter-role-policy.ts'

/** Tool name for designer roles to publish/iterate interactive UI prototypes. */
export const COUNTER_DESIGN_PUBLISH_TOOL = 'design_publish'

/** Tool name for reading design drafts, version history, constraints, and annotations. */
export const COUNTER_DESIGN_READ_TOOL = 'design_read'

/** Tool name for Main to freeze a user-approved design version into an immutable asset. */
export const COUNTER_DESIGN_CONFIRM_TOOL = 'design_confirm'

const DESIGN_MODES: readonly DesignMode[] = ['style', 'page', 'motion']

function hasDesignCapability(role: FlowRoleRecord): boolean {
  return role.kind !== 'atlas'
}

function designRevisionTaskStatus(
  status: 'succeeded' | 'failed' | 'cancelled',
): 'done' | 'cancelled' | 'blocked' {
  if (status === 'succeeded') return 'done'
  if (status === 'cancelled') return 'cancelled'
  return 'blocked'
}

function buildAnnotationRevisionPrompt(params: {
  readonly designId: string
  readonly title: string
  readonly mode: DesignMode
  readonly targetVersion: number
  readonly batchId: string
  readonly code: string
  readonly demoDataJson: string
  readonly constraints: readonly string[]
  readonly annotations: readonly DesignAnnotationRecord[]
}): string {
  const lines: string[] = [
    '[Counter UI Design Revision Task]',
    `Design: ${params.title} (designId: "${params.designId}", mode: ${params.mode}, base version: v${String(params.targetVersion)})`,
    `Batch ID: ${params.batchId}`,
    '',
    'User annotations to address in this revision (preserve unmentioned properties strictly):',
    ...params.annotations.map(ann => [
      `${String(ann.pinNumber)}. Element "${ann.elementLabel}" [stableId: ${ann.stableId}, path: ${ann.domPath}, rel: (${String(ann.relX)}, ${String(ann.relY)})]`,
      `   User comment: ${ann.comment}`,
    ].join('\n')),
  ]
  if (params.constraints.length > 0) {
    lines.push('', 'Active design constraints:', ...params.constraints.map(c => `- ${c}`))
  }
  lines.push(
    '',
    'Current version source code:',
    '```tsx',
    params.code,
    '```',
    '',
    'Current demoData JSON:',
    '```json',
    params.demoDataJson,
    '```',
    '',
    'Instructions:',
    '1. Modify the prototype to satisfy every numbered annotation above while keeping unrelated layout/typography unchanged.',
    '2. Keep stable `data-counter-id` attributes on key interactive elements so future annotations track accurately.',
    `3. Call \`design_publish\` with designId="${params.designId}", mode="${params.mode}", parentVersion=${String(params.targetVersion)}, resolveBatchId="${params.batchId}", and a concise summary of what changed.`,
  )
  return lines.join('\n')
}

/** Summary of a UI Design version published during one agent session (for Main delegation cards). */
export interface PublishedDesignRef {
  readonly designId: string
  readonly title: string
  readonly mode: DesignMode
  readonly version: number
  readonly summary: string
  readonly buildStatus: 'ready' | 'error'
  readonly projectRoot: string
}

/**
 * Register Counter's UI Design tools (`design_publish`, `design_read`, `design_confirm`)
 * and Host HTTP endpoints for previews, multi-pin annotations, and batch revision dispatch.
 * @param ctx - Cordis context providing `webServer`, `tools`, and optional `subagents`/`agents`/`llm`.
 * @param store - Project SQLite store (`counter.db`).
 * @param tracker - Active delegation tracker for resolving child session role IDs.
 * @param onNotify - Callback emitting live SSE notifications to connected clients.
 * @param onDesignPublished - Optional callback invoked whenever a session publishes a design version.
 */
export function registerCounterDesignService(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  onNotify: (reason: string) => void,
  onDesignPublished?: (sessionId: string, ref: PublishedDesignRef) => void,
): void {
  // ── 1. Model Tools ────────────────────────────────────────────────────────
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_DESIGN_PUBLISH_TOOL,
      host: 'independent',
      description:
        'Publish or iterate an interactive UI Design prototype (React TSX + Tailwind CSS + optional motion) '
        + 'for restricted zero-privilege preview and user element annotation (develop.md §07). '
        + 'Supports `style`, `page`, and `motion` modes. Allowed imports: react, react-dom, lucide-react, motion/react, framer-motion. '
        + 'Import shared components from @counter/ui/client (Button, Card, Input, Tabs, Progress, Task, TaskTrigger, TaskContent, TaskItem). '
        + 'Never access Node APIs, fetch(), localStorage, or host files. Add `data-counter-id` attributes to key interactive controls.',
      parameters: {
        designId: {
          type: 'string',
          description: 'Optional existing designId to iterate as v(n+1), or a concise slug (e.g. "bookshelf-style-a", "bookshelf-home").',
        },
        title: {
          type: 'string',
          required: true,
          description: 'Concise human-readable title in the user\'s language (e.g. "书架首页 · 空状态").',
        },
        mode: {
          type: 'string',
          required: true,
          enum: [...DESIGN_MODES],
          description: 'Prototype mode: style | page | motion.',
        },
        summary: {
          type: 'string',
          required: true,
          description: 'Short summary of this version or what changed.',
        },
        code: {
          type: 'string',
          required: true,
          description: 'Self-contained React TSX component exporting default function Preview({ demoData }). Uses Tailwind CSS classes.',
        },
        demoData: {
          type: 'string',
          description: 'Optional JSON string injected as `demoData` prop and global `DEMO_DATA` (defaults to "{}").',
        },
        states: {
          type: 'array',
          description: 'Optional UI states demonstrated by this prototype (e.g. ["empty", "loading", "populated"]).',
          items: { type: 'string' },
        },
        constraints: {
          type: 'array',
          description: 'Optional design constraints/tokens carried by this prototype (e.g. ["低饱和灰绿主色", "按钮圆角 8px"]).',
          items: { type: 'string' },
        },
        parentVersion: {
          type: 'integer',
          description: 'Optional parent version number this version iterates from.',
        },
        resolveBatchId: {
          type: 'string',
          description: 'Optional submitted annotation batchId resolved by this new version.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            designId: { type: 'string', required: true },
            title: { type: 'string', required: true },
            mode: { type: 'string', required: true, enum: [...DESIGN_MODES] },
            version: { type: 'integer', required: true },
            summary: { type: 'string', required: true },
            states: { type: 'array', required: true, items: { type: 'string' } },
            constraints: { type: 'array', required: true, items: { type: 'string' } },
            buildStatus: { type: 'string', required: true, enum: ['ready', 'error'] },
            buildError: { type: 'string' },
            fallbackReadyVersion: { type: 'integer' },
            hash: { type: 'string', required: true },
            confirmed: { type: 'boolean', required: true },
            projectRoot: { type: 'string', required: true },
          },
        },
        render: (_args, value) => {
          let text: string
          if (value.buildStatus === 'ready') {
            text = `Published UI Design "${value.title}" (${value.designId} v${String(value.version)}, ${value.mode}, hash ${value.hash}). ${value.summary}`
          } else {
            const preserved = value.fallbackReadyVersion !== undefined
              ? ` (previous ready v${String(value.fallbackReadyVersion)} preserved).`
              : '.'
            text = `UI Design "${value.title}" (${value.designId} v${String(value.version)}) failed sandbox build: ${value.buildError ?? 'unknown error'}${preserved}`
          }
          return [{ type: 'text', text }]
        },
        presentationMeta: (_args, value) => ({
          kind: 'counter-design',
          designId: value.designId,
          title: value.title,
          mode: value.mode,
          version: value.version,
          summary: value.summary,
          states: [...value.states],
          constraints: [...value.constraints],
          buildStatus: value.buildStatus,
          ...value.buildError === undefined ? {} : { buildError: value.buildError },
          ...value.fallbackReadyVersion === undefined ? {} : { fallbackReadyVersion: value.fallbackReadyVersion },
          hash: value.hash,
          confirmed: value.confirmed,
          projectRoot: value.projectRoot,
        }),
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('design_publish requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const authorRole = roleContext.role
        if (authorRole === undefined) {
          throw new ToolArgsError(['design_publish requires a Counter Flow role with the ui-design capability.'])
        }
        if (!hasDesignCapability(authorRole)) {
          throw new ToolArgsError([`Role "${authorRole.name}" (${authorRole.roleId}) does not have ui-design capability.`])
        }
        const root = roleContext.projectRoot
        const project = roleContext.project
        const authorRoleId = authorRole.roleId

        const packId = roleContext.binding?.packId
        const refs = packId ? store.getContextPack(project.id, packId)?.l2Refs ?? [] : []
        const batchRef = refs.find(ref => ref.startsWith('design-batch:'))
        const batchId = args.resolveBatchId?.trim()
        const targetId = args.designId?.trim()
        const demoDataJson = args.demoData?.trim() || '{}'
        const compiled = await compileDesignPrototype(args.code, demoDataJson)
        const states = (args.states ?? []).map(s => s.trim()).filter(Boolean)
        const constraints = (args.constraints ?? []).map(c => c.trim()).filter(Boolean)

        if (batchRef && (!targetId || !batchId || batchRef !== 'design-batch:' + targetId + ':' + batchId
          || !refs.includes('design:' + targetId + '@' + String(args.parentVersion)))) {
          throw new ToolArgsError(['Revision must target the design, parentVersion and resolveBatchId in the assigned pack.'])
        }
        if (batchId && (!targetId || !args.parentVersion
          || !store.listDesignAnnotations(project.id, targetId, args.parentVersion)
            .some(item => item.batchId === batchId && item.status === 'submitted'))) {
          throw new ToolArgsError(['No open annotation batch matches the requested design and parentVersion.'])
        }
        const published = store.publishDesignVersion({
          projectId: project.id,
          ...args.designId === undefined || args.designId.trim() === '' ? {} : { designId: args.designId.trim() },
          title: args.title.trim(),
          mode: args.mode,
          ownerRoleId: authorRoleId,
          ownerSessionId: exec.agent.session.id,
          summary: args.summary.trim(),
          code: args.code,
          demoDataJson,
          states,
          constraints,
          dependencies: compiled.ok ? compiled.dependencies : ['react', 'tailwindcss'],
          buildStatus: compiled.ok ? 'ready' : 'error',
          buildError: compiled.ok ? null : compiled.error,
          compiledJs: compiled.ok ? compiled.compiledJs : null,
          compiledCss: compiled.ok ? compiled.compiledCss : null,
          parentVersion: args.parentVersion ?? null,
          requestId: `design-publish:${randomUUID()}`,
          actor: authorRoleId,
          sourceRef: `session:${exec.agent.session.id}`,
        })

        if (compiled.ok && args.resolveBatchId !== undefined && args.resolveBatchId.trim() !== '') {
          store.resolveDesignAnnotationBatch(
            project.id,
            published.draft.id,
            args.resolveBatchId.trim(),
            published.version.version,
          )
        }

        const detail = store.getDesignDetail(project.id, published.draft.id)
        onDesignPublished?.(exec.agent.session.id, {
          designId: published.draft.id,
          title: published.draft.title,
          mode: published.draft.mode,
          version: published.version.version,
          summary: published.version.summary,
          buildStatus: published.version.buildStatus,
          projectRoot: root,
        })
        onNotify(`design_published:${published.draft.id}@${String(published.version.version)}`)

        return {
          designId: published.draft.id,
          title: published.draft.title,
          mode: published.draft.mode,
          version: published.version.version,
          summary: published.version.summary,
          states: [...published.version.states],
          constraints: [...published.version.constraints],
          buildStatus: published.version.buildStatus,
          ...published.version.buildError === null ? {} : { buildError: published.version.buildError },
          ...detail?.latestReadyVersion !== null && detail?.latestReadyVersion !== undefined
            ? { fallbackReadyVersion: detail.latestReadyVersion }
            : {},
          hash: published.version.hash,
          confirmed: published.draft.confirmedVersion === published.version.version,
          projectRoot: root,
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `UI Design · ${args.title}`,
        kind: 'other',
        rawInput: {
          designId: args.designId ?? null,
          title: args.title,
          mode: args.mode,
          summary: args.summary,
          states: args.states ?? [],
        },
      }),
    })), 'counter: register design_publish tool')

    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_DESIGN_READ_TOOL,
      host: 'independent',
      isConcurrencySafe: () => true,
      description:
        'Read Counter UI Design drafts, version history (recent 5 + confirmed/task-referenced snapshots), '
        + 'design constraints, element annotations, and optionally prototype source code. '
        + 'Use to inspect confirmed designs, answer why a UI choice was made, or review annotations.',
      parameters: {
        designId: {
          type: 'string',
          description: 'Optional designId to inspect in detail; omit to list all designs in the current project.',
        },
        version: {
          type: 'integer',
          description: 'Optional exact version number to fetch (defaults to confirmed or latest version).',
        },
        includeCode: {
          type: 'boolean',
          description: 'Set true to include the full TSX prototype code and demoData for implementation or iteration.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { type: 'string', required: true },
            payloadJson: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `${value.summary}\n${value.payloadJson}` }],
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('design_read requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const role = roleContext.role
        if (role === undefined) {
          throw new ToolArgsError(['design_read requires a Counter Flow role.'])
        }
        if (role.kind !== 'main' && !hasDesignCapability(role)) {
          throw new ToolArgsError([`Role "${role.name}" (${role.roleId}) does not have ui-design capability or the Main role.`])
        }
        const project = roleContext.project
        const designId = args.designId?.trim() ?? ''

        if (designId === '') {
          const list = store.listDesignDrafts(project.id)
          return Promise.resolve({
            summary: `Found ${String(list.length)} UI Design draft(s) in project.`,
            payloadJson: JSON.stringify(list, null, 2),
          })
        }

        const detail = store.getDesignDetail(project.id, designId)
        if (detail === undefined) {
          throw new ToolArgsError([`UI Design draft "${designId}" not found in this project.`])
        }
        const targetVersion = args.version ?? detail.draft.confirmedVersion ?? detail.draft.latestVersion
        const versionRecord = store.getDesignVersion(project.id, designId, targetVersion)
        const selectedVersion = (() => {
          if (versionRecord === undefined) return null
          const base = {
            version: versionRecord.version,
            summary: versionRecord.summary,
            states: versionRecord.states,
            constraints: versionRecord.constraints,
            buildStatus: versionRecord.buildStatus,
            buildError: versionRecord.buildError,
            hash: versionRecord.hash,
          }
          if (args.includeCode !== true) return base
          return { ...base, code: versionRecord.code, demoDataJson: versionRecord.demoDataJson }
        })()
        const out = {
          draft: detail.draft,
          versions: detail.versions,
          annotations: detail.annotations,
          selectedVersion,
        }
        return Promise.resolve({
          summary: `UI Design "${detail.draft.title}" (${detail.draft.id}) v${String(targetVersion)} — ${String(detail.annotations.length)} annotation(s).`,
          payloadJson: JSON.stringify(out, null, 2),
        })
      },
      presentCall: args => ({
        card: 'generic',
        title: args.designId !== undefined ? `Read Design · ${args.designId}` : 'Read Designs',
        kind: 'read',
        rawInput: args,
      }),
    })), 'counter: register design_read tool')

    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_DESIGN_CONFIRM_TOOL,
      host: 'independent',
      description:
        'Confirm a user-approved UI Design version as an immutable project asset (`design:<designId>@<version>`). '
        + 'Style designs (`mode: "style"`) are saved as global project design-language constraints; '
        + 'page/motion designs can optionally bind to Timeline tasks via `bindTaskIds`. '
        + 'Main conversation only (works across switched Flow stages); flags tasks bound to older versions for review.',
      parameters: {
        designId: {
          type: 'string',
          required: true,
          description: 'Design ID to confirm.',
        },
        version: {
          type: 'integer',
          required: true,
          description: 'Version number approved by the user.',
        },
        hash: { type: 'string', description: 'Expected hash from the user-approved preview.' },
        summary: {
          type: 'string',
          description: 'Optional concise confirmation note capturing user-approved design decisions.',
        },
        bindTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Timeline task IDs to bind this confirmed page/motion design to.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            assetRef: { type: 'string', required: true },
            designId: { type: 'string', required: true },
            version: { type: 'integer', required: true },
            hash: { type: 'string', required: true },
            impactedTaskIds: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Confirmed ${value.assetRef} (hash ${value.hash}).`
            + (value.impactedTaskIds.length > 0
              ? ` Impacted tasks flagged for review (R10): ${value.impactedTaskIds.join(', ')}.`
              : ' Stored in Timeline assets.'),
        }],
      },
      execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('design_confirm requires an owning agent session')
        }
        if (exec.agent.session.header.origin === 'subagent') {
          throw new ToolArgsError(['design_confirm is restricted to the main conversation after user approval.'])
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const mainRole = roleContext.role
        if (mainRole === undefined || mainRole.kind === 'atlas') {
          throw new ToolArgsError(['design_confirm is unavailable for read-only Atlas or unbound sessions.'])
        }
        const project = roleContext.project
        try {
          if (args.hash !== undefined && store.getDesignVersion(project.id, args.designId.trim(), args.version)?.hash !== args.hash) {
            throw new Error('Approved design hash does not match the selected version.')
          }
          const result = store.confirmDesignVersion({
            projectId: project.id,
            designId: args.designId.trim(),
            version: args.version,
            ...args.summary === undefined ? {} : { summary: args.summary.trim() },
            ...args.bindTaskIds === undefined ? {} : { bindTaskIds: args.bindTaskIds },
            requestId: `design-confirm:${randomUUID()}`,
            actor: mainRole.roleId,
            sourceRef: `session:${exec.agent.session.id}`,
          })
          onNotify(`design_confirmed:${result.draft.id}@${String(result.asset.version)}`)
          return Promise.resolve({
            assetRef: `${result.asset.id}@${String(result.asset.version)}`,
            designId: result.draft.id,
            version: result.asset.version,
            hash: result.asset.hash,
            impactedTaskIds: [...result.impactedTaskIds],
          })
        } catch (error: unknown) {
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Confirm Design · ${args.designId} v${String(args.version)}`,
        kind: 'other',
        rawInput: args,
      }),
    })), 'counter: register design_confirm tool')
  })

  // ── 2. Host HTTP Routes ───────────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/designs',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const parsed = new URL(request.url ?? '/api/counter/designs', 'http://localhost')
        const rawRoot = parsed.searchParams.get('root')?.trim()
        const root = rawRoot !== undefined && rawRoot !== '' ? rawRoot : process.cwd()
        const project = store.ensureProjectByRoot(root)
        const drafts = store.listDesignDrafts(project.id)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, projectId: project.id, drafts }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: designs list route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/design',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const parsed = new URL(request.url ?? '/api/counter/design', 'http://localhost')
        const rawRoot = parsed.searchParams.get('root')?.trim()
        const designId = parsed.searchParams.get('designId')?.trim() ?? ''
        const root = rawRoot !== undefined && rawRoot !== '' ? rawRoot : process.cwd()
        const project = store.ensureProjectByRoot(root)
        if (designId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'designId is required' }))
          return
        }
        const requested = parsed.searchParams.get('version')
        const detail = store.getDesignDetail(project.id, designId, requested === null ? undefined : Number(requested))
        if (requested !== null && !detail?.versions.some(item => item.version === Number(requested))) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Unknown design version' }))
          return
        }
        if (detail === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Design "${designId}" not found` }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, projectId: project.id, detail }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: design detail route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/design/restore',
    handler: async (request, response) => {
      try {
        if (request.method !== 'POST') throw new Error('POST required')
        const { root, designId, version, expectedVersion } = await readJsonBody(request) as Record<string, unknown>
        if (typeof root !== 'string' || typeof designId !== 'string' || typeof version !== 'number'
          || typeof expectedVersion !== 'number' || !Number.isSafeInteger(version) || version < 1
          || !Number.isSafeInteger(expectedVersion) || version >= expectedVersion) {
          throw new Error('Invalid design selection')
        }
        const project = store.findProjectByRoot(root)
        if (!project) throw new Error('Unknown project')
        const draft = store.getDesignDraft(project.id, designId)
        const old = store.getDesignVersion(project.id, designId, version)
        if (!draft || !old || old.buildStatus !== 'ready' || !old.compiledJs || old.compiledCss === null) {
          throw new Error('Only a ready design can be restored')
        }
        const restored = store.publishDesignVersion({
          projectId: project.id, designId, title: draft.title, mode: draft.mode, ownerRoleId: draft.ownerRoleId,
          code: old.code, demoDataJson: old.demoDataJson, states: old.states, constraints: old.constraints,
          dependencies: old.dependencies, compiledJs: old.compiledJs, compiledCss: old.compiledCss, buildStatus: 'ready',
          summary: 'v' + String(version) + ' · ' + old.summary, parentVersion: version, expectedVersion,
          actor: 'user', sourceRef: 'ui:design-restore', requestId: randomUUID(),
        })
        onNotify('design_published:' + draft.id + '@' + String(restored.version.version))
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, version: restored.version.version }))
      } catch (error) {
        response.writeHead(error instanceof RevisionConflictError ? 409 : 400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: restore a design without changing the confirmed asset')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/design/preview',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const parsed = new URL(request.url ?? '/api/counter/design/preview', 'http://localhost')
        const rawRoot = parsed.searchParams.get('root')?.trim()
        const designId = parsed.searchParams.get('designId')?.trim() ?? ''
        const verParam = parsed.searchParams.get('version')
        const reducedMotion = parsed.searchParams.get('reducedMotion') === '1'
        const root = rawRoot !== undefined && rawRoot !== '' ? rawRoot : process.cwd()
        const project = store.ensureProjectByRoot(root)
        const detail = store.getDesignDetail(project.id, designId)
        if (detail === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Design "${designId}" not found` }))
          return
        }
        const requestedVersion = verParam === null ? detail.draft.latestVersion : Number(verParam)
        if (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1) throw new Error('Invalid version')
        const versionRecord = store.getDesignVersion(project.id, designId, requestedVersion)
        if (versionRecord === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Design version v${String(requestedVersion)} not found` }))
          return
        }

        let html: string | null = null
        let renderedVersion = versionRecord.version
        if (versionRecord.buildStatus === 'ready' && versionRecord.compiledJs !== null && versionRecord.compiledCss !== null) {
          html = buildSandboxedPreviewHtml({
            designId: detail.draft.id,
            version: versionRecord.version,
            title: detail.draft.title,
            compiledJs: versionRecord.compiledJs,
            compiledCss: versionRecord.compiledCss,
            demoDataJson: versionRecord.demoDataJson,
            reducedMotion,
          })
        } else if (detail.latestReadyVersion !== null) {
          // §7.2: Preserve previous ready preview on build failure.
          const fallback = store.getDesignVersion(project.id, designId, detail.latestReadyVersion)
          if (fallback !== undefined && fallback.compiledJs !== null && fallback.compiledCss !== null) {
            renderedVersion = fallback.version
            html = buildSandboxedPreviewHtml({
              designId: detail.draft.id,
              version: fallback.version,
              title: detail.draft.title,
              compiledJs: fallback.compiledJs,
              compiledCss: fallback.compiledCss,
              demoDataJson: fallback.demoDataJson,
              reducedMotion,
            })
          }
        }

        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          designId: detail.draft.id,
          requestedVersion: versionRecord.version,
          renderedVersion,
          buildStatus: versionRecord.buildStatus,
          buildError: versionRecord.buildError,
          html,
        }))
      } catch (error: unknown) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: design preview route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/design/annotations',
    handler: async (request, response) => {
      try {
        const body = (await readJsonBody(request)) as Record<string, unknown> | null
        if (body === null || typeof body !== 'object') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'JSON object body required' }))
          return
        }
        const rawRoot = typeof body['root'] === 'string' ? body['root'].trim() : ''
        const project = store.ensureProjectByRoot(rawRoot !== '' ? rawRoot : process.cwd())

        if (request.method === 'POST') {
          const designId = typeof body['designId'] === 'string' ? body['designId'].trim() : ''
          const targetVersion = typeof body['targetVersion'] === 'number' ? body['targetVersion'] : 0
          const stableId = typeof body['stableId'] === 'string' ? body['stableId'] : ''
          const elementLabel = typeof body['elementLabel'] === 'string' ? body['elementLabel'] : 'Element'
          const domPath = typeof body['domPath'] === 'string' ? body['domPath'] : ''
          const comment = typeof body['comment'] === 'string' ? body['comment'] : ''
          const relX = typeof body['relX'] === 'number' ? body['relX'] : 0.5
          const relY = typeof body['relY'] === 'number' ? body['relY'] : 0.5
          const relW = typeof body['relW'] === 'number' ? body['relW'] : 0.1
          const relH = typeof body['relH'] === 'number' ? body['relH'] : 0.05
          const cropDataUrl = typeof body['cropDataUrl'] === 'string' && body['cropDataUrl'].length <= 64_000
            ? body['cropDataUrl']
            : null

          const annotation = store.addDesignAnnotation({
            projectId: project.id,
            designId,
            targetVersion,
            stableId,
            elementLabel,
            domPath,
            relX,
            relY,
            relW,
            relH,
            cropDataUrl,
            comment,
            requestId: `ann-add:${randomUUID()}`,
            actor: 'user',
            sourceRef: 'ui:design-panel',
          })
          onNotify(`design_annotation:${designId}`)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, annotation }))
          return
        }

        if (request.method === 'PATCH') {
          const annotationId = typeof body['annotationId'] === 'string' ? body['annotationId'].trim() : ''
          const comment = typeof body['comment'] === 'string' ? body['comment'] : ''
          const updated = store.updateDesignAnnotationComment(project.id, annotationId, comment)
          if (updated === undefined) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'Annotation not found' }))
            return
          }
          onNotify(`design_annotation:${updated.designId}`)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, annotation: updated }))
          return
        }

        if (request.method === 'DELETE') {
          const annotationId = typeof body['annotationId'] === 'string' ? body['annotationId'].trim() : ''
          if (annotationId !== '') {
            const deleted = store.deleteDesignAnnotation(project.id, annotationId)
            onNotify('design_annotation_deleted')
            response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            response.end(JSON.stringify({ ok: true, deleted }))
            return
          }
          const designId = typeof body['designId'] === 'string' ? body['designId'].trim() : ''
          const targetVersion = typeof body['targetVersion'] === 'number' ? body['targetVersion'] : 0
          const cleared = store.clearDraftDesignAnnotations(project.id, designId, targetVersion)
          onNotify(`design_annotation:${designId}`)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, cleared }))
          return
        }

        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
      } catch (error: unknown) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: design annotations route')

  // ── 3. Batch Annotation Submit & §7.2 Smart Revision Dispatch ─────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/design/annotations/submit',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as Record<string, unknown> | null
        if (body === null || typeof body !== 'object') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'JSON object body required' }))
          return
        }
        const rawRoot = typeof body['root'] === 'string' ? body['root'].trim() : ''
        const designId = typeof body['designId'] === 'string' ? body['designId'].trim() : ''
        const targetVersion = typeof body['targetVersion'] === 'number' ? body['targetVersion'] : 0
        const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : ''
        const project = store.ensureProjectByRoot(rawRoot !== '' ? rawRoot : process.cwd())

        const draft = store.getDesignDraft(project.id, designId)
        const versionRecord = store.getDesignVersion(project.id, designId, targetVersion)
        if (draft === undefined || versionRecord === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Design ${designId}@v${String(targetVersion)} not found` }))
          return
        }

        const flow = store.getFlowState(project.id)
        const ownerRole = flow.roles.find(r => r.roleId === draft.ownerRoleId)
        const ownerValid = ownerRole !== undefined && hasDesignCapability(ownerRole)
        const roleBinding = ownerValid ? resolveFlowRoleBinding(ctx, flow.bindings, ownerRole.roleId) : undefined
        const effectiveWindow = await resolveRoleEffectiveWindow(ctx, roleBinding)
        const annotations = store.listDesignAnnotations(project.id, designId, targetVersion).filter(a => a.status === 'draft')
        const l0Title = `根据 ${String(annotations.length)} 条批注修订「${draft.title}」(v${String(targetVersion)})`
        const goal = annotations.map(a => `#${String(a.pinNumber)} [${a.elementLabel}]: ${a.comment}`).join('\n')
        const acceptance = annotations.map(a => `满足批注 #${String(a.pinNumber)}（${a.elementLabel}）：${a.comment}`)
        const constraints = [...store.resolveTaskConstraints(project.id, { writeScope: [] }), ...versionRecord.constraints]
        const { budgetTokens } = validateHardConstraintBudget({
          title: l0Title, objective: goal, acceptance, constraints, writeScope: [], effectiveWindow,
        })
        const preview = buildAnnotationRevisionPrompt({
          designId, title: draft.title, mode: draft.mode, targetVersion, batchId: 'batch-' + randomUUID(),
          code: versionRecord.code, demoDataJson: versionRecord.demoDataJson, constraints, annotations,
        })
        if (estimateContextTokens(preview) > effectiveWindow) throw new Error('Design revision exceeds the effective model window.')
        const { task, pack, batch } = store.createDesignRevision({
          projectId: project.id, designId, targetVersion, title: l0Title, goal, acceptance,
          assigneeRoleId: ownerValid ? ownerRole.roleId : 'unassigned-design',
          budgetTokens, constraints: versionRecord.constraints,
        })

        onNotify(`design_annotations_submitted:${designId}:${batch.batchId}`)

        // Case A (§7.2): Original designer role is still in Flow & has ui-design capability -> direct dispatch!
        const agents = (ctx as { get(name: string): unknown }).get('agents') as { get(id: string): Agent | undefined } | undefined
        const subagents = (ctx as { get(name: string): unknown }).get('subagents') as SubagentRuntimeCapable | undefined
        const parentAgent = sessionId !== '' ? agents?.get(sessionId) : undefined

        if (body['handoffMain'] !== true && ownerValid && parentAgent !== undefined && subagents !== undefined && subagents.getProvider('spawn') !== undefined) {
          const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
          let agentOptions: AgentOptions | undefined
          if (roleBinding?.provider !== null
            && roleBinding?.provider !== undefined
            && roleBinding.model !== null) {
            const baseOptions = { provider: roleBinding.provider, model: roleBinding.model }
            agentOptions = roleBinding.reasoningEffort === null
              ? baseOptions
              : { ...baseOptions, reasoningEffort: brandString<ReasoningEffortId>(roleBinding.reasoningEffort) }
          }
          const run = store.createRunAttempt({
            projectId: project.id,
            taskId: task.id,
            roleId: ownerRole.roleId,
            packId: pack.id,
            requestId: `ann-run:${batch.batchId}`,
            actor: ownerRole.roleId,
            sourceRef: `design:${designId}@v${String(targetVersion)}`,
          })
          let taskRevision = task.revision

          const revisionPrompt = buildAnnotationRevisionPrompt({
            designId,
            title: draft.title,
            mode: draft.mode,
            targetVersion,
            batchId: batch.batchId,
            code: versionRecord.code,
            demoDataJson: versionRecord.demoDataJson,
            constraints: pack.l1.constraints,
            annotations: batch.annotations,
          })

          const runningTask = store.updateTaskStatus({
            projectId: project.id,
            taskId: task.id,
            expectedRevision: taskRevision,
            status: 'running',
            summary: `Dispatched design revision to ${ownerRole.name}`,
            requestId: `ann-task-running:${run.id}`,
            actor: ownerRole.roleId,
            sourceRef: `design:${designId}@v${String(targetVersion)}`,
          })
          taskRevision = runningTask.revision

          // Launch direct specialist revision asynchronously so HTTP returns immediately with live status.
          void (async () => {
            const abort = new AbortController()
            let activation: Awaited<ReturnType<SubagentRuntimeCapable['startActivation']>> | undefined
            let activationDisposed = false
            const disposeActivationOnce = async (): Promise<void> => {
              if (activation === undefined || activationDisposed) return
              activationDisposed = true
              const current = activation
              await current.dispose().catch(() => {})
            }
            let finalizedStatus: 'succeeded' | 'failed' | 'cancelled' | undefined
            const childRoleBinding: CounterRoleBinding = {
              roleId: ownerRole.roleId,
              kind: ownerRole.kind,
              projectId: project.id,
              projectRoot: project.root,
              packId: pack.id,
              taskId: task.id,
              runId: run.id,
              depth: 1,
              chain: ['main', ownerRole.roleId],
              allowedWriteScope: [],
            }
            try {
              activation = await tracker.runExclusiveChildStart(parentAgent.session.id, async () => {
                let unwatch: (() => void) | undefined
                if (typeof (ctx as { on?: unknown }).on === 'function') {
                  unwatch = (ctx as {
                    on(event: 'agent/created', listener: (p: { agent: Agent }) => void): () => void
                  }).on('agent/created', ({ agent: child }) => {
                    if (child.session.header.origin === 'subagent' && child.session.header.parentSession === parentAgent.session.id) {
                      tracker.bindRoleSession(child.session.id, childRoleBinding)
                      applyCounterRoleToolRestriction(child, ownerRole)
                      if (roleBinding !== undefined) {
                        applySessionContextPolicyOverride(ctx, child.session.id, roleBinding)
                      }
                    }
                  })
                }
                try {
                  return await subagents.startActivation({
                    provider: 'spawn',
                    label: `${ownerRole.name} · ${l0Title}`,
                    name: `design-rev-${ownerRole.roleId}-${String(run.attempt)}`,
                    prompt: [{ type: 'text', text: revisionPrompt }],
                    parent: parentAgent,
                    agentPreset: rolePresetId(ownerRole),
                    ...agentOptions === undefined ? {} : { agentOptions },
                    signal: abort.signal,
                    delivery: 'caller',
                  })
                } finally {
                  unwatch?.()
                }
              })
              tracker.bindRoleSession(activation.childId, childRoleBinding)
              if (roleBinding !== undefined) {
                applySessionContextPolicyOverride(ctx, activation.childId, roleBinding)
              }
              const providerName = roleBinding?.provider !== null && roleBinding?.provider !== undefined
                ? (llm?.listProviders().find(p => p.id === roleBinding.provider)?.name ?? roleBinding.provider)
                : null
              const liveActivation = activation
              tracker.register({
                runId: run.id,
                projectId: project.id,
                taskId: task.id,
                packId: pack.id,
                roleId: ownerRole.roleId,
                roleName: ownerRole.name,
                title: l0Title,
                provider: providerName,
                model: roleBinding?.model ?? null,
                childSessionId: liveActivation.childId,
                parentSessionId: parentAgent.session.id,
                depth: 1,
                chain: ['main', ownerRole.roleId],
                allowedWriteScope: [],
                status: 'running',
                startedAt: Date.now(),
                cancel: async () => {
                  abort.abort(new Error('Cancelled by user'))
                  await disposeActivationOnce()
                },
              })
              onNotify(`design_revision_started:${designId}:${run.id}`)
              const settled = await liveActivation.result
              let outcomeStatus: 'succeeded' | 'failed' | 'cancelled'
              if (settled.stopReason === 'completed' && !abort.signal.aborted) {
                outcomeStatus = 'succeeded'
              } else if (settled.stopReason === 'aborted' || abort.signal.aborted) {
                outcomeStatus = 'cancelled'
              } else {
                outcomeStatus = 'failed'
              }
              const childMetric = await computeSessionContextMetric(ctx, liveActivation.childId, roleBinding)
                .catch(() => undefined)
              const conflict = outcomeStatus === 'succeeded' ? store.contextConstraintConflict(pack) : undefined
              let outcomeSummary: string
              if (conflict !== undefined) {
                outcomeStatus = 'failed'
                outcomeSummary = conflict
              } else if (outcomeStatus === 'succeeded') {
                outcomeSummary = `Completed design revision for ${designId}`
              } else if (settled.diagnostic !== undefined) {
                outcomeSummary = settled.diagnostic
              } else {
                outcomeSummary = outcomeStatus === 'cancelled' ? 'Revision cancelled' : 'Revision failed'
              }
              store.reportRunResult({
                projectId: project.id,
                runId: run.id,
                status: outcomeStatus,
                summary: outcomeSummary,
                result: {
                  stopReason: settled.stopReason,
                  childSessionId: liveActivation.childId,
                  ...childMetric === undefined ? {} : { contextMetric: childMetric },
                },
                requestId: `ann-run-end:${run.id}`,
                actor: ownerRole.roleId,
                sourceRef: `session:${liveActivation.childId}`,
              })
              finalizedStatus = outcomeStatus
              const nextTaskStatus = designRevisionTaskStatus(outcomeStatus)
              const updatedTask = store.updateTaskStatus({
                projectId: project.id,
                taskId: task.id,
                expectedRevision: taskRevision,
                status: nextTaskStatus,
                summary: `${ownerRole.name} ${outcomeStatus}: ${outcomeSummary.slice(0, 120)}`,
                requestId: `ann-task-end:${run.id}`,
                actor: ownerRole.roleId,
                sourceRef: `session:${liveActivation.childId}`,
              })
              taskRevision = updatedTask.revision
              onNotify(`design_revision_finished:${designId}:${run.id}`)
            } catch (err: unknown) {
              const cancelled = abort.signal.aborted
              if (finalizedStatus !== undefined) {
                const currentTask = store.getTask(project.id, task.id)
                if (currentTask?.status === 'running') {
                  try {
                    const nextStatus = designRevisionTaskStatus(finalizedStatus)
                    store.updateTaskStatus({
                      projectId: project.id,
                      taskId: task.id,
                      expectedRevision: currentTask.revision,
                      status: nextStatus,
                      summary: `${ownerRole.name} ${finalizedStatus}; task sync retried after error`,
                      requestId: `ann-task-sync:${run.id}`,
                      actor: ownerRole.roleId,
                      sourceRef: `session:${activation === undefined ? designId : activation.childId}`,
                    })
                  } catch {
                    // The run outcome is already persisted; avoid overwriting it with a duplicate failure report.
                  }
                }
                onNotify(`design_revision_finished:${designId}:${run.id}`)
                return
              }
              store.reportRunResult({
                projectId: project.id,
                runId: run.id,
                status: cancelled ? 'cancelled' : 'failed',
                summary: err instanceof Error ? err.message : String(err),
                requestId: `ann-run-err:${run.id}`,
                actor: ownerRole.roleId,
                sourceRef: activation === undefined ? `design:${designId}` : `session:${activation.childId}`,
              })
              try {
                const updatedTask = store.updateTaskStatus({
                  projectId: project.id,
                  taskId: task.id,
                  expectedRevision: taskRevision,
                  status: cancelled ? 'cancelled' : 'blocked',
                  summary: `${ownerRole.name} revision ${cancelled ? 'cancelled' : 'failed'}`,
                  requestId: `ann-task-fail:${run.id}`,
                  actor: ownerRole.roleId,
                  sourceRef: `design:${designId}`,
                })
                taskRevision = updatedTask.revision
              } catch {
                // Preserve the original failure when the task revision changed concurrently.
              }
              onNotify(`design_revision_failed:${designId}:${run.id}`)
            } finally {
              tracker.remove(run.id)
              await disposeActivationOnce()
            }
          })()

          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: true,
            route: 'direct-role',
            roleId: ownerRole.roleId,
            roleName: ownerRole.name,
            batchId: batch.batchId,
            taskId: task.id,
            packId: pack.id,
            runId: run.id,
            l0Title,
            annotationCount: batch.annotations.length,
          }))
          return
        }

        // Case B (§7.2): Original designer role deleted/replaced -> L0-only handoff to Main!
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          route: 'handoff-main-l0',
          reason: body['handoffMain'] === true ? 'review-in-main' : ownerValid ? 'no-active-session' : 'owner-role-replaced',
          batchId: batch.batchId,
          taskId: task.id,
          packId: pack.id,
          l0Title,
          annotationCount: batch.annotations.length,
        }))
      } catch (error: unknown) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: submit design annotation batch route')
}
