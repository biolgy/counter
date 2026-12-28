/**
 * Loopback-only Streamable HTTP MCP endpoint exposing Counter Host tools to native ACP CLI agents
 * (e.g. `agy acp` via `mcpCapabilities.http: true`).
 *
 * Security invariants:
 * - Accepts loopback peers only (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
 * - Requires a per-session CSPRNG Bearer token verified with `timingSafeEqual`.
 * - Tokens live in memory only and are cleared on Host dispose.
 * - Exposes Counter-owned governance/knowledge tools only (never `fs` or `shell`).
 * - Mutation tools (`flow_revise`, `project_apply_change`) require `roleId === 'main'`
 *   and explicit capability authorization on the token grant.
 * @module @deepseek-ai/dsh-web-app/counter-mcp-server
 */

import { atlasBatchFields } from './counter-atlas-batch.ts'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  TIMELINE_ASSET_CATEGORIES,
  TIMELINE_ASSET_KINDS,
  TIMELINE_ASSET_PLACEMENTS,
  assertTimelineAssetCategory,
  assertTimelineAssetKind,
  assertTimelineAssetPlacement,
  parseMarkdownBlocks,
  type CounterProjectStore,
  type DesignMode,
  type FlowRoleSpec,
  type TaskStatus,
} from '@counter/project'
import { flowDirectory, FLOW_READ_DESCRIPTION } from './counter-flow-directory.ts'
import { readJsonBody } from './counter-cli-detect.ts'
import {
  buildProjectBlueprintDigest,
  constraintId,
  queryTimelineView,
  runFullAtlasQuery,
  TIMELINE_READ_VIEWS,
  type FullAtlasOp,
  type TimelineReadView,
} from './counter-atlas-timeline.ts'
import { compileDesignPrototype } from './counter-design-sandbox.ts'
import { recordExplicitFeature } from './counter-feature-indexer.ts'
import { formatJobWakeupSummary, type CounterAsyncJobHub } from './counter-mcp-jobs.ts'
import type { SessionMountRecord } from './counter-session-mounts.ts'

/** Read-only atomic Atlas operations exposed over the Counter HTTP MCP endpoint. */
export const COUNTER_MCP_ATLAS_OPS: readonly FullAtlasOp[] = [
  'project_map',
  'symbol_find',
  'references',
  'dependencies',
  'search',
  'read_range',
  'git_changes',
  'task_lookup',
  'anchor_resolve',
] as const

/** Closed capability names accepted on Counter HTTP MCP session grants. */
export type CounterMcpCapability =
  | 'atlas.read'
  | 'flow.read'
  | 'timeline.read'
  | 'design.read'
  | 'design.write'
  | 'pack.resolve'
  | 'web.search'
  | 'web.fetch'
  | 'project.applyChange'
  | 'flow.revise'

const ALLOWED_ATLAS_OP_SET = new Set<string>(COUNTER_MCP_ATLAS_OPS)
/** Explicitly supported MCP protocol versions, ordered newest-first. */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const
const MAX_TIMELINE_RECORDS = 100
const MCP_JOB_ID_RE = /^job-[a-f0-9-]+$/iu
const DEFAULT_MAIN_CAPABILITIES: readonly CounterMcpCapability[] = [
  'atlas.read',
  'flow.read',
  'timeline.read',
  'design.read',
  'design.write',
  'pack.resolve',
  'web.search',
  'web.fetch',
  'project.applyChange',
  'flow.revise',
]
const DEFAULT_READONLY_CAPABILITIES: readonly CounterMcpCapability[] = [
  'atlas.read',
  'flow.read',
  'timeline.read',
  'design.read',
  'pack.resolve',
  'web.search',
  'web.fetch',
]
const TASK_STATUSES = new Set<string>(['planned', 'ready', 'running', 'pending_review', 'done', 'blocked', 'cancelled'])
const DESIGN_MODES = new Set<string>(['style', 'page', 'motion'])

/** Scoped session grant backing one Bearer token for the Counter HTTP MCP endpoint. */
export interface CounterMcpSessionGrant {
  readonly projectId: string
  readonly roleId: string
  readonly sessionId?: string
  readonly origin?: 'main' | 'subagent'
  readonly allowedAtlasOps: readonly FullAtlasOp[]
  readonly capabilities: ReadonlySet<CounterMcpCapability>
  readonly createdAt: number
}

/** Narrow structural slice of `ctx.web` used by MCP `web_search` / `web_fetch`. */
export interface CounterMcpWebLike {
  search(request: { readonly query: string; readonly maxResults?: number }): Promise<unknown>
  fetch(request: { readonly url: string }): Promise<unknown>
}

/** Per-session MCP handshake & tool-list diagnostics for `GET /api/counter/mcp/status`. */
export interface CounterMcpSessionDiagnostics {
  readonly sessionId: string
  readonly roleId: string
  readonly lastMethod?: string
  readonly lastInitializeAt?: number
  readonly lastToolsListAt?: number
  readonly negotiatedProtocolVersion?: string
  readonly clientCapabilityKeys?: readonly string[]
  readonly toolCount: number
  readonly skippedPluginTools: readonly string[]
  readonly lastError?: string
}

/** Monotonic diagnostic record for one MCP RPC / async job lifecycle (zero secrets, prompts, or paths). */
export interface McpTimelineRecord {
  readonly traceId: string
  readonly sessionId: string
  readonly roleId: string
  readonly protocolVersion: string
  readonly rpcId: string | number
  readonly method: string
  readonly toolName?: string
  readonly jobId?: string
  readonly startedAt: number
  readonly responseDurationMs?: number
  readonly disconnectedMs?: number
  readonly jobSettledMs?: number
  readonly claimedMs?: number
  readonly wakeupSentMs?: number
  readonly responseBytes?: number
  readonly outcome: 'ok' | 'error' | 'disconnected' | 'in_flight'
}

/** Optional bridge letting `/api/counter/mcp` dynamically expose Counter plugin & Host tools. */
export interface CounterMcpHostToolBridge {
  /** Direct Counter-core Host tools injected directly into MCP `tools/list`. */
  listExtraTools(grant: CounterMcpSessionGrant): readonly Record<string, unknown>[]
  /** Lazy catalog of extension/plugin tools (served on demand via `counter_plugin_list`). */
  listPluginCatalog?(
    grant: CounterMcpSessionGrant,
    options?: {
      readonly query?: string
      readonly plugin?: string
      readonly includeSchema?: boolean
      readonly names?: readonly string[]
    },
  ): readonly Record<string, unknown>[]
  callExtraTool(
    grant: CounterMcpSessionGrant,
    name: string,
    args: Record<string, unknown>,
    onTerminalJob?: (jobId: string) => void,
    via?: 'direct' | 'plugin-gateway',
  ): Promise<{ readonly content: readonly { readonly type: 'text'; readonly text: string }[]; readonly isError?: boolean } | undefined>
  /** Optional list of plugin tool names skipped during schema normalization for diagnostics. */
  getSkippedTools?(grant: CounterMcpSessionGrant): readonly string[]
}

/** Optional callbacks wired by the Host so MCP writes trigger live SSE UI updates. */
export interface CounterMcpServerOptions {
  readonly onChanged?: (reason: string) => void
  readonly getWeb?: () => CounterMcpWebLike | undefined
  readonly hostToolBridge?: CounterMcpHostToolBridge
  readonly jobHub?: CounterAsyncJobHub
  readonly automaticJobDelivery?: boolean
  readonly getFlowDirectory?: (state: ReturnType<CounterProjectStore['getFlowState']>) => ReturnType<typeof flowDirectory>
  readonly getSessionRoot?: (sessionId: string | undefined) => string | undefined
  readonly getSessionMounts?: (sessionId: string | undefined) => readonly SessionMountRecord[]
}

/** Handle returned when registering the Counter HTTP MCP endpoint on a Host. */
export interface CounterMcpRegistry {
  issueToken(input: {
    readonly projectId: string
    readonly roleId?: string
    readonly sessionId?: string
    readonly origin?: 'main' | 'subagent'
    readonly allowedAtlasOps?: readonly FullAtlasOp[]
    readonly capabilities?: readonly CounterMcpCapability[]
  }): string
  revokeToken(token: string): boolean
  revokeSession?(sessionId: string): number
  activeTokenCount(): number
  getDiagnostics(sessionId?: string): readonly CounterMcpSessionDiagnostics[]
  getTimeline(sessionId?: string): readonly McpTimelineRecord[]
  recordJobEvent(jobId: string, event: 'settled' | 'claimed' | 'wakeup', atNs?: bigint): void
  dispose(): void
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false
  return remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1'
}

function extractBearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim())
  return match?.[1]
}

function findMatchingGrant(
  tokens: ReadonlyMap<string, CounterMcpSessionGrant>,
  candidate: string,
): CounterMcpSessionGrant | undefined {
  const candidateBuf = Buffer.from(candidate, 'utf8')
  let matched: CounterMcpSessionGrant | undefined
  for (const [stored, grant] of tokens) {
    const storedBuf = Buffer.from(stored, 'utf8')
    if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
      matched = grant
    }
  }
  return matched
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
}

function sendJson(response: ServerResponse, status: number, body: unknown): number {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(payload)
  return Buffer.byteLength(payload, 'utf8')
}

function sendRpcError(
  response: ServerResponse,
  id: unknown,
  code: number,
  message: string,
): number {
  return sendJson(response, 200, {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  })
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return SUPPORTED_MCP_PROTOCOL_VERSIONS[0]
}

function elapsedMs(startNs: bigint, endNs: bigint = process.hrtime.bigint()): number {
  return Math.max(0, Math.round((Number(endNs - startNs) / 1e6) * 100) / 100)
}

function extractReturnedJobId(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const first = content[0] as { type?: unknown; text?: unknown } | undefined
  if (first?.type !== 'text' || typeof first.text !== 'string') return undefined
  const trimmed = first.text.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as { jobId?: unknown }
    if (typeof parsed.jobId === 'string' && MCP_JOB_ID_RE.test(parsed.jobId)) {
      return parsed.jobId
    }
  } catch {
    return undefined
  }
  return undefined
}

function buildToolList(
  grant: CounterMcpSessionGrant,
  hasJobHub = false,
  hasPluginGateway = false,
  automaticJobDelivery = false,
): readonly Record<string, unknown>[] {
  const tools: Record<string, unknown>[] = [
    {
      name: 'counter_ping',
      description: 'Verify Counter Host HTTP MCP connectivity and return the supplied token with project/role metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          token: { type: 'string', description: 'Arbitrary token string to echo back.' },
        },
        required: ['token'],
        additionalProperties: false,
      },
    },
  ]

  if (grant.roleId === 'atlas' && grant.capabilities.has('atlas.read') && grant.allowedAtlasOps.length > 0) {
    tools.push({
      name: 'atlas_query',
      description: `Read-only Counter Atlas code & project fact lookup scoped to project ${grant.projectId}. Allowed ops: ${grant.allowedAtlasOps.join(' | ')}.`,
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: [...grant.allowedAtlasOps], description: 'Atomic read-only Atlas operation.' },
          ...atlasBatchFields,
          query: { type: 'string', description: 'Search text, symbol name, or anchor query.' },
          path: { type: 'string', description: 'Optional project-relative file or directory path.' },
          startLine: { type: 'integer', minimum: 1, description: 'Optional start line for read_range.' },
          endLine: { type: 'integer', minimum: 1, description: 'Optional end line for read_range.' },
          taskId: { type: 'string', description: 'Optional taskId filter for task_lookup or anchor_resolve.' },
          anchorId: { type: 'string', description: 'Optional anchorId filter for anchor_resolve.' },
          baseRef: { type: 'string', description: 'Optional git base ref for git_changes.' },
          mount: {
            type: 'string',
            description: 'Optional workspace alias/mountId for read-only queries, or "*" to search primary + attached mounts.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum evidence items to return.' },
        },
        required: ['op'],
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('flow.read')) {
    tools.push({
      name: 'flow_read',
      description: FLOW_READ_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: { detail: { type: 'boolean', description: 'Include full bindings and version history.' } },
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('timeline.read')) {
    tools.push({
      name: 'timeline_read',
      description: `Read project ${grant.projectId}. For project rules use overview once. Entries marked complete include the full rule. Use asset_detail only for missing details.`,
      inputSchema: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: [...TIMELINE_READ_VIEWS], description: 'overview | tasks | assets | library | asset_detail | architecture.' },
          query: { type: 'string', description: 'Optional keyword filter.' },
          assetId: { type: 'string', description: 'Asset ID or id@vN for asset_detail.' },
          taskId: { type: 'string', description: 'Exact task ID for view: "tasks".' },
          status: { type: 'string', description: 'Optional task status filter (active | planned | ready | running | pending_review | done | blocked | cancelled).' },
          type: { type: 'string', description: 'Optional asset type/category/placement filter. Use constraint for global and targeted rules.' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum items returned.' },
          includeDigest: { type: 'boolean', description: 'Include the full blueprint digest only when needed (default false).' },
        },
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('design.read')) {
    tools.push({
      name: 'design_read',
      description: `List Design drafts or read a specific Design version detail for project ${grant.projectId}.`,
      inputSchema: {
        type: 'object',
        properties: {
          designId: { type: 'string', description: 'Optional design draft ID. Omit to list all drafts.' },
          version: { type: 'integer', minimum: 1, description: 'Optional specific design version.' },
          includeCode: { type: 'boolean', description: 'Set true to include the full TSX prototype code and demoData for implementation or iteration.' },
        },
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('pack.resolve')) {
    tools.push({
      name: 'pack_resolve',
      description: `Read a Counter Context Pack (L1 summary or an authorized L2 ref) for project ${grant.projectId}.`,
      inputSchema: {
        type: 'object',
        properties: {
          packId: { type: 'string', description: 'Target Context Pack ID.' },
          ref: { type: 'string', description: 'Optional authorized L2 reference listed in l2Refs (e.g. asset:id@v or design-batch:designId:batchId).' },
        },
        required: ['packId'],
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('web.search')) {
    tools.push({
      name: 'web_search',
      description: 'Search the web natively through Counter Host (uses the built-in desktop browser provider when active).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string.' },
          maxResults: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum results to return (default 10).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    })
  }

  if (grant.capabilities.has('web.fetch')) {
    tools.push({
      name: 'web_fetch',
      description: 'Fetch an HTTP(S) URL natively through Counter Host.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target HTTP(S) URL.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    })
  }

  if (grant.roleId !== 'atlas' && grant.capabilities.has('design.write')) {
    tools.push({
      name: 'design_publish',
      description: 'Publish or iterate an interactive UI Design prototype (React TSX + Tailwind CSS) for user preview and annotation.',
      inputSchema: {
        type: 'object',
        properties: {
          designId: { type: 'string' },
          title: { type: 'string' },
          mode: { type: 'string', enum: ['style', 'page', 'motion'] },
          summary: { type: 'string' },
          code: { type: 'string' },
          demoData: { type: 'string' },
          states: { type: 'array', items: { type: 'string' } },
          constraints: { type: 'array', items: { type: 'string' } },
          parentVersion: { type: 'integer', minimum: 1 },
          resolveBatchId: { type: 'string' },
        },
        required: ['title', 'mode', 'summary', 'code'],
        additionalProperties: false,
      },
    })
    tools.push({
      name: 'design_confirm',
      description: 'Confirm a user-approved UI Design version as a project asset (style -> global design-language constraint; page/motion -> optional bindTaskIds).',
      inputSchema: {
        type: 'object',
        properties: {
          designId: { type: 'string' },
          version: { type: 'integer', minimum: 1 },
          hash: { type: 'string' },
          summary: { type: 'string' },
          bindTaskIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['designId', 'version'],
        additionalProperties: false,
      },
    })
  }

  if (grant.roleId !== 'atlas' && grant.capabilities.has('project.applyChange')) {
    const constraintKinds = TIMELINE_ASSET_KINDS.filter(k => k !== 'design')
    const constraintPlacements = TIMELINE_ASSET_PLACEMENTS.filter(p => p !== 'design')
    tools.push({
      name: 'project_apply_change',
      description: [
        'Controlled Timeline write tool. Required fields by action:',
        '- create_task: title, goal (optional: taskId, acceptance, dependsOn, phase, sortOrder, status)',
        '- update_task_plan: taskId (optional: status, phase, sortOrder, summary)',
        '- apply_constraint: assetId, summary (omit assetId for a new rule; put asset kind such as "design-language" or "rule" in `type`, NOT `category`; put subject domain such as "design-system" or "product-rules" in `category`)',
        '- record_architecture: title, summary (optional: featureId, domain, callChain, files, testFiles, ruleRefs)',
        '- record_event: title, summary (optional: eventKind, phase, taskId, assetId)',
        '- update_project: summary',
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create_task', 'update_task_plan', 'apply_constraint', 'record_architecture', 'record_event', 'update_project'],
            description: 'Mutation action to execute on the project Timeline.',
          },
          assetId: {
            type: 'string',
            description: 'Stable asset ID. Supply for updates; optional for new constraints (e.g. "rule.no-red-ring" or "design.warm-paper").',
          },
          type: {
            type: 'string',
            enum: [...constraintKinds],
            description: 'Timeline asset kind (for apply_constraint; defaults to "decision"). Use "design-language" here, NOT in category. Design assets use design_confirm.',
          },
          category: {
            type: 'string',
            enum: [...TIMELINE_ASSET_CATEGORIES],
            description: 'Timeline subject category (for apply_constraint, e.g. "product-rules", "design-system", "ui-design", "engineering", "general").',
          },
          placement: {
            type: 'string',
            enum: [...constraintPlacements],
            description: 'Omit for project-wide rules. Global means this project only. Use targeted with bindTaskIds, library for docs.',
          },
          title: { type: 'string', description: 'Title. Required for create_task, record_architecture, and record_event.' },
          summary: { type: 'string', description: 'Concise summary. Required for apply_constraint, record_architecture, record_event, and update_project.' },
          content: { type: 'string' },
          scope: { type: 'string', description: 'Asset scope ("project" or module/phase scope). Defaults to "project".' },
          goal: { type: 'string', description: 'Task goal. Required for create_task.' },
          acceptance: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'string' } },
          bindTaskIds: { type: 'array', items: { type: 'string' } },
          taskId: { type: 'string', description: 'Task ID. Required for update_task_plan.' },
          status: { type: 'string', enum: [...TASK_STATUSES] },
          phase: { type: 'string' },
          sortOrder: { type: 'integer' },
          eventKind: { type: 'string', enum: ['history', 'acceptance'] },
          featureId: { type: 'string' },
          domain: { type: 'string' },
          callChain: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          testFiles: { type: 'array', items: { type: 'string' } },
          ruleRefs: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
        additionalProperties: false,
      },
    })
  }

  if (grant.roleId === 'main' && grant.capabilities.has('flow.revise')) {
    tools.push({
      name: 'flow_revise',
      description: 'Main-only Flow team revision tool (creates a new immutable version and syncs globally).',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          restoreVersion: { type: 'integer', minimum: 1 },
          roles: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                roleId: { type: 'string' },
                kind: { type: 'string', enum: ['main', 'specialist', 'atlas'] },
                name: { type: 'string' },
                responsibility: { type: 'string' },
                tools: { type: 'array', items: { type: 'string' } },
              },
              required: ['roleId', 'kind', 'name', 'responsibility', 'tools'],
              additionalProperties: false,
            },
          },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    })
  }

  if (grant.roleId !== 'atlas' && hasJobHub) {
    tools.push(
      {
        name: 'job_status',
        description: 'Recover a job result after reconnect or answer an explicit user status request. Do not poll.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId'],
          properties: { jobId: { type: 'string' } },
        },
      },
      ...automaticJobDelivery ? [] : [{
        name: 'job_wait',
        description: 'Wait up to 20 seconds (bounded to avoid HTTP MCP timeouts) for a background Counter MCP job to finish, returning its current view.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId'],
          properties: {
            jobId: { type: 'string' },
            timeoutMs: { type: 'number', minimum: 100, maximum: 20_000 },
          },
        },
      }],
      {
        name: 'job_cancel',
        description: 'Cancel a running background Counter MCP job owned by this session.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId'],
          properties: { jobId: { type: 'string' } },
        },
      },
    )
  }

  if (grant.roleId !== 'atlas' && hasPluginGateway) {
    tools.push(
      {
        name: 'counter_plugin_list',
        description: 'List Counter extension and plugin tools lazily to save context. Omit `includeSchema` for a compact catalog; pass `query` or `names` with `includeSchema: true` before calling `counter_plugin_call`.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Optional case-insensitive keyword filter.' },
            plugin: { type: 'string', description: 'Optional exact extension/plugin ID filter.' },
            names: { type: 'array', items: { type: 'string' }, description: 'Optional exact tool names to inspect.' },
            includeSchema: { type: 'boolean', description: 'Set true to include full JSON inputSchema for matched tools.' },
          },
        },
      },
      {
        name: 'counter_plugin_call',
        description: 'Execute a Counter extension/plugin tool discovered via `counter_plugin_list`. Core Counter tools and CLI-native tools do not need this wrapper.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Exact tool name returned by `counter_plugin_list`.' },
            args: { type: 'object', description: 'Arguments matching the tool inputSchema.' },
          },
        },
      },
    )
  }

  return tools
}

function textResult(data: unknown, isError = false): {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError?: boolean
} {
  return {
    ...isError ? { isError: true } : {},
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
  }
}

async function callTool(
  store: CounterProjectStore,
  grant: CounterMcpSessionGrant,
  name: string,
  rawArgs: unknown,
  options: CounterMcpServerOptions = {},
  onTerminalJob?: (jobId: string) => void,
): Promise<{ readonly content: readonly { readonly type: 'text'; readonly text: string }[]; readonly isError?: boolean }> {
  const { onChanged, getWeb, hostToolBridge } = options
  const args = (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs))
    ? rawArgs as Record<string, unknown>
    : {}

  try {
    if (name === 'counter_plugin_list') {
      if (grant.roleId === 'atlas') {
        return textResult('`counter_plugin_list` is unavailable for read-only Atlas.', true)
      }
      if (hostToolBridge?.listPluginCatalog === undefined) {
        return textResult({ tools: [] })
      }
      const query = typeof args['query'] === 'string' ? args['query'].trim() : undefined
      const plugin = typeof args['plugin'] === 'string' ? args['plugin'].trim() : undefined
      const names = Array.isArray(args['names'])
        ? args['names'].filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        : undefined
      const includeSchema = args['includeSchema'] === true
      const catalog = hostToolBridge.listPluginCatalog(grant, {
        ...query === undefined || query === '' ? {} : { query },
        ...plugin === undefined || plugin === '' ? {} : { plugin },
        ...names === undefined || names.length === 0 ? {} : { names },
        includeSchema,
      })
      return textResult({ count: catalog.length, tools: catalog })
    }
    if (name === 'counter_plugin_call') {
      if (grant.roleId === 'atlas') {
        return textResult('`counter_plugin_call` is unavailable for read-only Atlas.', true)
      }
      const targetName = typeof args['name'] === 'string' ? args['name'].trim() : ''
      if (targetName === '') {
        return textResult('counter_plugin_call requires a non-empty `name`.', true)
      }
      if (hostToolBridge === undefined) {
        return textResult(`Plugin bridge unavailable for tool "${targetName}".`, true)
      }
      const rawPluginArgs = args['args']
      const pluginArgs = (typeof rawPluginArgs === 'object' && rawPluginArgs !== null && !Array.isArray(rawPluginArgs))
        ? rawPluginArgs as Record<string, unknown>
        : {}
      const bridged = await hostToolBridge.callExtraTool(grant, targetName, pluginArgs, onTerminalJob, 'plugin-gateway')
      if (bridged === undefined) {
        return textResult(`Plugin tool not found or excluded for CLI: "${targetName}".`, true)
      }
      return bridged
    }
    // Atlas uses capability-checked built-in readers. Only its indexed expansion is hosted externally.
    const atlasReader = grant.roleId === 'atlas' && ['timeline_read', 'atlas_query', 'flow_read', 'design_read', 'pack_resolve'].includes(name)
    if (hostToolBridge !== undefined && !atlasReader && name !== 'flow_read') {
      const bridged = await hostToolBridge.callExtraTool(grant, name, args, onTerminalJob, 'direct')
      if (bridged !== undefined) return bridged
    }
    if (name === 'job_status') {
      const jobId = typeof args['jobId'] === 'string' ? args['jobId'].trim() : ''
      if (jobId === '' || options.jobHub === undefined) return textResult('job_status requires a valid jobId and active job hub.', true)
      const view = options.jobHub.get({ projectId: grant.projectId, sessionId: grant.sessionId }, jobId)
      if (view !== undefined && view.status !== 'running' && onTerminalJob) {
        if (!options.jobHub.reserveRead({ projectId: grant.projectId, sessionId: grant.sessionId }, jobId)) {
          return textResult({ jobId, status: view.status, delivery: 'Result delivery already in progress.' })
        }
        onTerminalJob(jobId)
      }
      return view === undefined ? textResult(`Job not found or access denied: ${jobId}`, true) : textResult(view)
    }
    if (name === 'job_wait') {
      const jobId = typeof args['jobId'] === 'string' ? args['jobId'].trim() : ''
      if (jobId === '' || options.jobHub === undefined) return textResult('job_wait requires a valid jobId and active job hub.', true)
      const timeoutMs = typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : undefined
      const view = await options.jobHub.wait({ projectId: grant.projectId, sessionId: grant.sessionId }, jobId, timeoutMs)
      if (view !== undefined && view.status !== 'running' && onTerminalJob) {
        if (!options.jobHub.reserveRead({ projectId: grant.projectId, sessionId: grant.sessionId }, jobId)) {
          return textResult({ jobId, status: view.status, delivery: 'Result delivery already in progress.' })
        }
        onTerminalJob(jobId)
      }
      return view === undefined ? textResult(`Job not found or access denied: ${jobId}`, true) : textResult(view)
    }
    if (name === 'job_cancel') {
      const jobId = typeof args['jobId'] === 'string' ? args['jobId'].trim() : ''
      if (jobId === '' || options.jobHub === undefined) return textResult('job_cancel requires a valid jobId and active job hub.', true)
      const view = options.jobHub.cancel({ projectId: grant.projectId, sessionId: grant.sessionId }, jobId)
      return view === undefined ? textResult(`Job not found or access denied: ${jobId}`, true) : textResult(view)
    }

    if (name === 'counter_ping') {
      const token = typeof args['token'] === 'string' ? args['token'] : ''
      return textResult({ ok: true, pong: token, projectId: grant.projectId, roleId: grant.roleId })
    }

    if (name === 'atlas_query') {
      if (grant.roleId !== 'atlas') {
        return textResult('`atlas_query` is reserved for read-only Atlas. Call the `atlas` tool instead.', true)
      }
      if (!grant.capabilities.has('atlas.read')) {
        return textResult(`Capability "atlas.read" is denied for role "${grant.roleId}".`, true)
      }
      const op = typeof args['op'] === 'string' ? args['op'].trim() : ''
      if (!ALLOWED_ATLAS_OP_SET.has(op) || !grant.allowedAtlasOps.includes(op as FullAtlasOp)) {
        return textResult(`Atlas op "${op}" is not permitted for role "${grant.roleId}". Allowed: ${grant.allowedAtlasOps.join(', ')}.`, true)
      }
      const attachedMounts = options.getSessionMounts?.(grant.sessionId)
      const result = runFullAtlasQuery(store, {
        projectId: grant.projectId,
        op: op as FullAtlasOp,
        ...args['terms'] === undefined ? {} : { terms: args['terms'] as string[] },
        ...args['paths'] === undefined ? {} : { paths: args['paths'] as string[] },
        ...typeof args['query'] === 'string' ? { query: args['query'] } : {},
        ...typeof args['path'] === 'string' ? { path: args['path'] } : {},
        ...typeof args['startLine'] === 'number' ? { startLine: args['startLine'] } : {},
        ...typeof args['endLine'] === 'number' ? { endLine: args['endLine'] } : {},
        ...typeof args['taskId'] === 'string' ? { taskId: args['taskId'] } : {},
        ...typeof args['anchorId'] === 'string' ? { anchorId: args['anchorId'] } : {},
        ...typeof args['baseRef'] === 'string' ? { baseRef: args['baseRef'] } : {},
        ...typeof args['mount'] === 'string' ? { mount: args['mount'] } : {},
        ...typeof args['limit'] === 'number' ? { limit: args['limit'] } : {},
        ...attachedMounts === undefined || attachedMounts.length === 0 ? {} : { attachedMounts },
      }, options.getSessionRoot?.(grant.sessionId))
      return textResult(result)
    }

    if (name === 'flow_read') {
      if (!grant.capabilities.has('flow.read')) {
        return textResult(`Capability "flow.read" is denied for role "${grant.roleId}".`, true)
      }
      const state = store.getFlowState(grant.projectId)
      if (args['detail'] === true) return textResult(state)
      return textResult(options.getFlowDirectory?.(state) ?? flowDirectory(state))
    }

    if (name === 'timeline_read') {
      if (!grant.capabilities.has('timeline.read')) {
        return textResult(`Capability "timeline.read" is denied for role "${grant.roleId}".`, true)
      }
      const project = store.getProject(grant.projectId)
      if (project === undefined) return textResult(`Project not found: ${grant.projectId}`, true)
      const hasScopedView = typeof args['view'] === 'string'
        || typeof args['query'] === 'string'
        || typeof args['assetId'] === 'string'
        || typeof args['taskId'] === 'string'
        || typeof args['status'] === 'string'
        || typeof args['type'] === 'string'
      if (hasScopedView) {
        const rawView = typeof args['view'] === 'string' ? args['view'].trim() : undefined
        const validView = rawView !== undefined && (TIMELINE_READ_VIEWS as readonly string[]).includes(rawView)
          ? rawView as TimelineReadView
          : undefined
        return textResult(queryTimelineView(store, grant.projectId, {
          ...validView === undefined ? {} : { view: validView },
          ...typeof args['query'] === 'string' ? { query: args['query'] } : {},
          ...typeof args['assetId'] === 'string' ? { assetId: args['assetId'] } : {},
          ...typeof args['taskId'] === 'string' ? { taskId: args['taskId'] } : {},
          ...typeof args['status'] === 'string' ? { status: args['status'] } : {},
          ...typeof args['type'] === 'string' ? { type: args['type'] } : {},
          ...typeof args['limit'] === 'number' ? { limit: args['limit'] } : {},
        }))
      }
      const snapshot = store.getTimelineSnapshot(grant.projectId)
      const includeDigest = args['includeDigest'] === true
      const overview = queryTimelineView(store, grant.projectId, { view: 'overview' }, snapshot)
      return textResult({
        projectId: grant.projectId,
        currentPhase: snapshot.currentPhase,
        stats: snapshot.stats,
        overview: overview.text,
        taskCount: snapshot.tasks.length,
        tasks: [...snapshot.tasks].sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt)).slice(0, 10).map(t => ({
          id: t.task.id,
          title: t.task.title,
          status: t.task.status,
          phase: t.task.phase,
          revision: t.task.revision,
          needsReview: t.task.needsReview,
        })),
        ...includeDigest ? { digest: buildProjectBlueprintDigest(store, project.root) } : {},
      })
    }

    if (name === 'design_read') {
      if (!grant.capabilities.has('design.read')) {
        return textResult(`Capability "design.read" is denied for role "${grant.roleId}".`, true)
      }
      const designId = typeof args['designId'] === 'string' ? args['designId'].trim() : ''
      if (designId === '') {
        return textResult({ drafts: store.listDesignDrafts(grant.projectId) })
      }
      const version = typeof args['version'] === 'number' ? args['version'] : undefined
      const detail = store.getDesignDetail(grant.projectId, designId, version)
      if (detail === undefined) {
        return textResult(`UI Design draft "${designId}" not found in this project.`, true)
      }
      if (args['includeCode'] === true) {
        const targetVersion = version ?? detail.draft.confirmedVersion ?? detail.draft.latestVersion
        const versionRecord = store.getDesignVersion(grant.projectId, designId, targetVersion)
        return textResult({
          ...detail,
          selectedVersion: versionRecord === undefined ? null : {
            version: versionRecord.version,
            summary: versionRecord.summary,
            states: versionRecord.states,
            constraints: versionRecord.constraints,
            buildStatus: versionRecord.buildStatus,
            buildError: versionRecord.buildError,
            hash: versionRecord.hash,
            code: versionRecord.code,
            demoDataJson: versionRecord.demoDataJson,
          },
        })
      }
      return textResult(detail)
    }

    if (name === 'pack_resolve') {
      if (!grant.capabilities.has('pack.resolve')) {
        return textResult(`Capability "pack.resolve" is denied for role "${grant.roleId}".`, true)
      }
      const packId = typeof args['packId'] === 'string' ? args['packId'].trim() : ''
      if (packId === '') return textResult('pack_resolve requires a non-empty packId.', true)
      const pack = store.getContextPack(grant.projectId, packId)
      if (pack === undefined) return textResult(`Context Pack "${packId}" not found in project.`, true)
      const ref = typeof args['ref'] === 'string' ? args['ref'].trim() : ''
      if (ref === '') {
        return textResult({
          packId: pack.id,
          taskId: pack.taskId,
          l0Title: pack.l0Title,
          l2Refs: [...pack.l2Refs],
          content: pack.l1,
        })
      }
      if (!pack.l2Refs.includes(ref)) {
        return textResult(`Reference "${ref}" is not listed in Pack ${pack.id} l2Refs.`, true)
      }
      if (ref.startsWith('asset:')) {
        const asset = store.listAssets(grant.projectId).find(item => `asset:${item.id}@${String(item.version)}` === ref)
        if (!asset) return textResult(`Missing referenced Timeline asset version: ${ref}`, true)
        return textResult({
          packId: pack.id,
          taskId: pack.taskId,
          resolvedRef: ref,
          contentHash: asset.hash,
          asset: { title: asset.title, summary: asset.summary, scope: asset.scope, body: asset.body },
        })
      }
      if (ref.startsWith('design-batch:')) {
        const rest = ref.slice('design-batch:'.length)
        const sep = rest.indexOf(':')
        const designId = sep === -1 ? '' : rest.slice(0, sep)
        const batchId = sep === -1 ? '' : rest.slice(sep + 1)
        const annotations = store.listDesignAnnotations(grant.projectId, designId).filter(a => a.batchId === batchId)
        if (annotations.length === 0) return textResult(`Referenced design annotation batch not found: ${ref}`, true)
        return textResult({ packId: pack.id, taskId: pack.taskId, resolvedRef: ref, annotations })
      }
      return textResult(`Unsupported l2Ref format: ${ref}`, true)
    }

    if (name === 'web_search') {
      if (!grant.capabilities.has('web.search')) {
        return textResult(`Capability "web.search" is denied for role "${grant.roleId}".`, true)
      }
      const web = getWeb?.()
      if (web === undefined) return textResult('Counter web service is unavailable.', true)
      const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
      if (query === '') return textResult('web_search requires a non-empty query.', true)
      const maxResults = typeof args['maxResults'] === 'number' && Number.isInteger(args['maxResults']) && args['maxResults'] > 0
        ? Math.min(20, args['maxResults'])
        : 10
      return textResult(await web.search({ query, maxResults }))
    }

    if (name === 'web_fetch') {
      if (!grant.capabilities.has('web.fetch')) {
        return textResult(`Capability "web.fetch" is denied for role "${grant.roleId}".`, true)
      }
      const web = getWeb?.()
      if (web === undefined) return textResult('Counter web service is unavailable.', true)
      const url = typeof args['url'] === 'string' ? args['url'].trim() : ''
      if (url === '') return textResult('web_fetch requires a non-empty url.', true)
      return textResult(await web.fetch({ url }))
    }

    if (name === 'design_publish') {
      if (grant.roleId === 'atlas' || !grant.capabilities.has('design.write')) {
        return textResult(`Capability "design.write" is denied for role "${grant.roleId}".`, true)
      }
      const title = typeof args['title'] === 'string' ? args['title'].trim() : ''
      const mode = typeof args['mode'] === 'string' ? args['mode'].trim() : ''
      const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
      const code = typeof args['code'] === 'string' ? args['code'] : ''
      if (title === '' || !DESIGN_MODES.has(mode) || summary === '' || code.trim() === '') {
        return textResult('design_publish requires title, valid mode (style|page|motion), summary, and code.', true)
      }
      const demoDataJson = typeof args['demoData'] === 'string' && args['demoData'].trim() !== '' ? args['demoData'].trim() : '{}'
      const compiled = await compileDesignPrototype(code, demoDataJson)
      const states = Array.isArray(args['states']) ? args['states'].filter((s): s is string => typeof s === 'string').map(s => s.trim()).filter(Boolean) : []
      const constraints = Array.isArray(args['constraints']) ? args['constraints'].filter((c): c is string => typeof c === 'string').map(c => c.trim()).filter(Boolean) : []
      const designId = typeof args['designId'] === 'string' && args['designId'].trim() !== '' ? args['designId'].trim() : undefined
      const parentVersion = typeof args['parentVersion'] === 'number' && Number.isInteger(args['parentVersion']) ? args['parentVersion'] : null
      const published = store.publishDesignVersion({
        projectId: grant.projectId,
        ...designId === undefined ? {} : { designId },
        title,
        mode: mode as DesignMode,
        ownerRoleId: grant.roleId,
        ownerSessionId: 'mcp:counter',
        summary,
        code,
        demoDataJson,
        states,
        constraints,
        dependencies: compiled.ok ? compiled.dependencies : ['react', 'tailwindcss'],
        buildStatus: compiled.ok ? 'ready' : 'error',
        buildError: compiled.ok ? null : compiled.error,
        compiledJs: compiled.ok ? compiled.compiledJs : null,
        compiledCss: compiled.ok ? compiled.compiledCss : null,
        parentVersion,
        requestId: `mcp-design-pub:${randomUUID()}`,
        actor: grant.roleId,
        sourceRef: 'mcp:counter',
      })
      const resolveBatchId = typeof args['resolveBatchId'] === 'string' ? args['resolveBatchId'].trim() : ''
      if (compiled.ok && resolveBatchId !== '') {
        store.resolveDesignAnnotationBatch(grant.projectId, published.draft.id, resolveBatchId, published.version.version)
      }
      onChanged?.(`design_published:${published.draft.id}@${String(published.version.version)}`)
      return textResult({
        ok: true,
        designId: published.draft.id,
        title: published.draft.title,
        mode: published.draft.mode,
        version: published.version.version,
        buildStatus: published.version.buildStatus,
        ...published.version.buildError === null ? {} : { buildError: published.version.buildError },
        hash: published.version.hash,
      })
    }

    if (name === 'design_confirm') {
      if (grant.roleId === 'atlas' || !grant.capabilities.has('design.write')) {
        return textResult(`Capability "design.write" is denied for role "${grant.roleId}".`, true)
      }
      const designId = typeof args['designId'] === 'string' ? args['designId'].trim() : ''
      const version = typeof args['version'] === 'number' && Number.isInteger(args['version']) ? args['version'] : 0
      if (designId === '' || version <= 0) return textResult('design_confirm requires designId and positive integer version.', true)
      const hash = typeof args['hash'] === 'string' ? args['hash'].trim() : undefined
      if (hash !== undefined && hash !== '' && store.getDesignVersion(grant.projectId, designId, version)?.hash !== hash) {
        return textResult('Approved design hash does not match the selected version.', true)
      }
      const bindTaskIds = Array.isArray(args['bindTaskIds'])
        ? args['bindTaskIds'].filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean)
        : undefined
      const result = store.confirmDesignVersion({
        projectId: grant.projectId,
        designId,
        version,
        ...typeof args['summary'] === 'string' && args['summary'].trim() !== '' ? { summary: args['summary'].trim() } : {},
        ...bindTaskIds === undefined ? {} : { bindTaskIds },
        requestId: `mcp-design-confirm:${randomUUID()}`,
        actor: grant.roleId,
        sourceRef: 'mcp:counter',
      })
      onChanged?.(`design_confirmed:${result.draft.id}@${String(result.asset.version)}`)
      return textResult({
        ok: true,
        assetRef: `${result.asset.id}@${String(result.asset.version)}`,
        type: result.asset.type,
        placement: result.asset.placement,
        hash: result.asset.hash,
        impactedTaskIds: result.impactedTaskIds,
      })
    }

    if (name === 'project_apply_change') {
      if (grant.roleId === 'atlas' || !grant.capabilities.has('project.applyChange')) {
        return textResult('project_apply_change requires a non-Atlas role with "project.applyChange" capability.', true)
      }
      const action = typeof args['action'] === 'string' ? args['action'] : ''
      if (action === 'create_task') {
        const title = typeof args['title'] === 'string' ? args['title'].trim() : ''
        const goal = typeof args['goal'] === 'string' ? args['goal'].trim() : ''
        if (title === '' || goal === '') return textResult('create_task requires non-empty title and goal.', true)
        const acceptance = Array.isArray(args['acceptance']) ? args['acceptance'].filter((a): a is string => typeof a === 'string').map(a => a.trim()).filter(Boolean) : []
        const dependsOn = Array.isArray(args['dependsOn']) ? args['dependsOn'].filter((d): d is string => typeof d === 'string').map(d => d.trim()).filter(Boolean) : undefined
        const created = store.createTask({
          ...typeof args['taskId'] === 'string' && args['taskId'].trim() !== '' ? { id: args['taskId'].trim() } : {},
          projectId: grant.projectId,
          title,
          goal,
          acceptance,
          ...dependsOn === undefined ? {} : { dependsOn },
          ...typeof args['phase'] === 'string' ? { phase: args['phase'].trim() } : {},
          ...typeof args['sortOrder'] === 'number' ? { sortOrder: args['sortOrder'] } : {},
          requestId: `mcp-task-create:${randomUUID()}`,
          actor: grant.roleId,
          sourceRef: 'mcp:counter',
        })
        let finalTask = created
        if (typeof args['status'] === 'string' && TASK_STATUSES.has(args['status']) && args['status'] !== created.status) {
          finalTask = store.updateTaskStatus({
            projectId: grant.projectId,
            taskId: created.id,
            expectedRevision: created.revision,
            status: args['status'] as TaskStatus,
            requestId: `mcp-task-status:${randomUUID()}`,
            actor: grant.roleId,
            sourceRef: 'mcp:counter',
          })
        }
        onChanged?.('timeline_task_created')
        return textResult({ ok: true, action, taskId: finalTask.id, task: finalTask })
      }
      if (action === 'apply_constraint') {
        const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
        if (!summary) return textResult('apply_constraint requires summary.', true)
        const assetId = constraintId(typeof args['assetId'] === 'string' ? args['assetId'] : undefined, summary)
        const kind = assertTimelineAssetKind(typeof args['type'] === 'string' && args['type'].trim() !== '' ? args['type'].trim() : 'decision')
        if (kind === 'design') return textResult('Design assets are created only through design_confirm.', true)
        const category = typeof args['category'] === 'string' && args['category'].trim() !== '' ? assertTimelineAssetCategory(args['category'].trim()) : undefined
        const placement = typeof args['placement'] === 'string' && args['placement'].trim() !== '' ? assertTimelineAssetPlacement(args['placement'].trim()) : undefined
        const body = typeof args['content'] === 'string' ? parseMarkdownBlocks(args['content']) : undefined
        const bindTaskIds = Array.isArray(args['bindTaskIds']) ? args['bindTaskIds'].filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean) : undefined
        const result = store.applyConstraintChange({
          projectId: grant.projectId,
          assetId,
          type: kind,
          scope: typeof args['scope'] === 'string' && args['scope'].trim() !== '' ? args['scope'].trim() : 'project',
          summary,
          ...typeof args['title'] === 'string' && args['title'].trim() !== '' ? { title: args['title'].trim() } : {},
          ...category === undefined ? {} : { category },
          ...placement === undefined ? {} : { placement },
          ...body === undefined ? {} : { body },
          ...bindTaskIds === undefined ? {} : { bindTaskIds },
          requestId: `mcp-constraint:${randomUUID()}`,
          actor: grant.roleId,
          sourceRef: 'mcp:counter',
        })
        onChanged?.('timeline_constraint_changed')
        return textResult({
          ok: true, action, assetId: result.asset.id, version: result.asset.version, impactedCount: result.impacts.length,
        })
      }
      if (action === 'record_architecture') {
        const title = typeof args['title'] === 'string' ? args['title'].trim() : ''
        const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
        if (title === '' || summary === '') return textResult('record_architecture requires non-empty title and summary.', true)
        const project = store.getProject(grant.projectId)
        if (project === undefined) return textResult(`Project not found: ${grant.projectId}`, true)
        const files = Array.isArray(args['files']) ? args['files'].filter((f): f is string => typeof f === 'string') : undefined
        const testFiles = Array.isArray(args['testFiles']) ? args['testFiles'].filter((f): f is string => typeof f === 'string') : undefined
        const ruleRefs = Array.isArray(args['ruleRefs']) ? args['ruleRefs'].filter((r): r is string => typeof r === 'string') : undefined
        const recorded = recordExplicitFeature(store, grant.projectId, project.root, {
          ...typeof args['featureId'] === 'string' ? { featureId: args['featureId'] } : {},
          ...typeof args['domain'] === 'string' ? { domain: args['domain'] } : {},
          title,
          summary,
          ...typeof args['callChain'] === 'string' ? { callChain: args['callChain'] } : {},
          ...files === undefined ? {} : { files },
          ...testFiles === undefined ? {} : { testFiles },
          ...ruleRefs === undefined ? {} : { ruleRefs },
        })
        onChanged?.('timeline_arch_recorded')
        return textResult({
          ok: true, action, featureId: recorded.featureId, domain: recorded.domain, entryPoints: recorded.entryPoints.length,
        })
      }
      if (action === 'record_event') {
        const title = typeof args['title'] === 'string' ? args['title'].trim() : ''
        const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
        const eventKind = args['eventKind'] === 'acceptance' ? 'acceptance' : 'history'
        if (title === '' || summary === '') return textResult('record_event requires non-empty title and summary.', true)
        const event = store.recordTimelineEvent({
          projectId: grant.projectId,
          kind: eventKind,
          title,
          summary,
          ...typeof args['phase'] === 'string' ? { phase: args['phase'] } : {},
          ...typeof args['taskId'] === 'string' && args['taskId'].trim() !== '' ? { taskId: args['taskId'].trim() } : {},
          ...typeof args['assetId'] === 'string' && args['assetId'].trim() !== '' ? { assetId: args['assetId'].trim() } : {},
          roleId: grant.roleId,
          requestId: `mcp-event:${randomUUID()}`,
          actor: grant.roleId,
          sourceRef: 'mcp:counter',
        })
        onChanged?.('timeline_event_recorded')
        return textResult({ ok: true, action, eventId: event.id })
      }
      if (action === 'update_project') {
        const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
        if (summary === '') return textResult('update_project requires a non-empty summary.', true)
        const updated = store.updateProjectDescription({
          projectId: grant.projectId,
          description: summary,
          requestId: `mcp-proj:${randomUUID()}`,
          actor: grant.roleId,
          sourceRef: 'mcp:counter',
        })
        onChanged?.('timeline_project_updated')
        return textResult({ ok: true, action, revision: updated.revision, description: updated.description })
      }
      if (action === 'update_task_plan') {
        const taskId = typeof args['taskId'] === 'string' ? args['taskId'].trim() : ''
        if (taskId === '') return textResult('update_task_plan requires taskId.', true)
        const existing = store.getTask(grant.projectId, taskId)
        if (existing === undefined) return textResult(`Task not found: ${taskId}`, true)
        const statusRaw = typeof args['status'] === 'string' ? args['status'] : existing.status
        if (!TASK_STATUSES.has(statusRaw)) return textResult(`Invalid task status: ${statusRaw}`, true)
        const updated = store.updateTaskStatus({
          projectId: grant.projectId,
          taskId: existing.id,
          expectedRevision: existing.revision,
          status: statusRaw as TaskStatus,
          ...typeof args['phase'] === 'string' ? { phase: args['phase'] } : {},
          ...typeof args['sortOrder'] === 'number' ? { sortOrder: args['sortOrder'] } : {},
          ...typeof args['summary'] === 'string' ? { summary: args['summary'] } : {},
          requestId: `mcp-task:${randomUUID()}`,
          actor: grant.roleId,
          sourceRef: 'mcp:counter',
        })
        onChanged?.('timeline_task_plan_updated')
        return textResult({ ok: true, action, task: updated })
      }
      return textResult(`Unsupported project_apply_change action over MCP: ${action}`, true)
    }

    if (name === 'flow_revise') {
      if (grant.roleId !== 'main' || !grant.capabilities.has('flow.revise')) {
        return textResult('flow_revise requires Main role with "flow.revise" capability.', true)
      }
      const summary = typeof args['summary'] === 'string' ? args['summary'].trim() : ''
      if (summary === '') return textResult('flow_revise requires a non-empty summary.', true)
      const restoreVersion = typeof args['restoreVersion'] === 'number' ? args['restoreVersion'] : undefined
      const roles = Array.isArray(args['roles']) ? args['roles'] as readonly FlowRoleSpec[] : undefined
      const updated = store.reviseFlow({
        projectId: grant.projectId,
        summary,
        ...restoreVersion === undefined ? {} : { restoreVersion },
        ...roles === undefined ? {} : { roles },
        requestId: `mcp-flow:${randomUUID()}`,
        actor: grant.roleId,
        sourceRef: 'mcp:counter',
      })
      onChanged?.('flow_revised')
      return textResult({ ok: true, currentVersion: updated.currentVersion, roles: updated.roles })
    }

    return textResult(`Unknown Counter MCP tool: ${name}`, true)
  } catch (error) {
    return textResult(error instanceof Error ? error.message : String(error), true)
  }
}

/**
 * Create an in-memory scoped token registry and HTTP request handler for `/api/counter/mcp`.
 * @param store - Live Counter SQLite project store.
 * @param options - Optional Host event hooks.
 * @returns Token registry plus Node HTTP handler.
 */
export function createCounterMcpServer(
  store: CounterProjectStore,
  options: CounterMcpServerOptions = {},
): {
  readonly registry: CounterMcpRegistry
  readonly handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
} {
  const tokens = new Map<string, CounterMcpSessionGrant>()
  const diagnostics = new Map<string, CounterMcpSessionDiagnostics>()
  interface MutableTimelineEntry {
    readonly startNs: bigint
    record: McpTimelineRecord
  }
  const timeline: MutableTimelineEntry[] = []
  const timelineByJobId = new Map<string, MutableTimelineEntry>()
  const jobEventTimestamps = new Map<string, { settledNs?: bigint; claimedNs?: bigint; wakeupNs?: bigint }>()
  const applyJobEventToRecord = (
    entry: MutableTimelineEntry,
    event: 'settled' | 'claimed' | 'wakeup',
    atNs: bigint,
  ): void => {
    const ms = elapsedMs(entry.startNs, atNs)
    if (event === 'settled') entry.record = { ...entry.record, jobSettledMs: ms }
    else if (event === 'claimed') entry.record = { ...entry.record, claimedMs: ms }
    else entry.record = { ...entry.record, wakeupSentMs: ms }
  }
  const pushTimeline = (
    grant: CounterMcpSessionGrant,
    rpcId: unknown,
    method: string,
    toolName?: string,
  ): MutableTimelineEntry => {
    const sessionKey = grant.sessionId ?? grant.projectId
    const diag = diagnostics.get(sessionKey)
    const entry: MutableTimelineEntry = {
      startNs: process.hrtime.bigint(),
      record: {
        traceId: `mcp-${randomUUID().slice(0, 12)}`,
        sessionId: sessionKey,
        roleId: grant.roleId,
        protocolVersion: diag?.negotiatedProtocolVersion ?? SUPPORTED_MCP_PROTOCOL_VERSIONS[0],
        rpcId: typeof rpcId === 'string' || typeof rpcId === 'number' ? rpcId : '',
        method,
        ...toolName === undefined ? {} : { toolName },
        startedAt: Date.now(),
        outcome: 'in_flight',
      },
    }
    timeline.push(entry)
    while (timeline.length > MAX_TIMELINE_RECORDS) {
      const removed = timeline.shift()
      if (removed?.record.jobId !== undefined && timelineByJobId.get(removed.record.jobId) === removed) {
        timelineByJobId.delete(removed.record.jobId)
      }
    }
    return entry
  }
  const bindJobToTimeline = (jobId: string, entry: MutableTimelineEntry): void => {
    entry.record = { ...entry.record, jobId }
    timelineByJobId.set(jobId, entry)
    const pending = jobEventTimestamps.get(jobId)
    if (pending !== undefined) {
      if (pending.settledNs !== undefined) applyJobEventToRecord(entry, 'settled', pending.settledNs)
      if (pending.claimedNs !== undefined) applyJobEventToRecord(entry, 'claimed', pending.claimedNs)
      if (pending.wakeupNs !== undefined) applyJobEventToRecord(entry, 'wakeup', pending.wakeupNs)
    }
  }
  const updateDiagnostics = (grant: CounterMcpSessionGrant, patch: Partial<CounterMcpSessionDiagnostics>): void => {
    const key = grant.sessionId ?? grant.projectId
    const prev = diagnostics.get(key) ?? {
      sessionId: key,
      roleId: grant.roleId,
      toolCount: 0,
      skippedPluginTools: [],
    }
    diagnostics.delete(key)
    diagnostics.set(key, { ...prev, ...patch, sessionId: key, roleId: grant.roleId })
    if (diagnostics.size > 50) {
      const oldest = diagnostics.keys().next().value
      if (oldest !== undefined) diagnostics.delete(oldest)
    }
  }

  const registry: CounterMcpRegistry = {
    issueToken(input) {
      const token = randomBytes(32).toString('base64url')
      const roleId = input.roleId ?? 'main'
      const requested = input.allowedAtlasOps ?? COUNTER_MCP_ATLAS_OPS
      const allowedAtlasOps = requested.filter(op => ALLOWED_ATLAS_OP_SET.has(op))
      const defaultCaps = roleId === 'main' ? DEFAULT_MAIN_CAPABILITIES : DEFAULT_READONLY_CAPABILITIES
      const capabilities = new Set<CounterMcpCapability>(input.capabilities ?? defaultCaps)
      tokens.set(token, {
        projectId: input.projectId,
        roleId,
        ...input.sessionId === undefined ? {} : { sessionId: input.sessionId },
        ...input.origin === undefined ? {} : { origin: input.origin },
        allowedAtlasOps,
        capabilities,
        createdAt: Date.now(),
      })
      return token
    },
    revokeToken(token) {
      return tokens.delete(token)
    },
    revokeSession(sessionId) {
      let removed = 0
      for (const [token, grant] of tokens.entries()) {
        if (grant.sessionId === sessionId) {
          tokens.delete(token)
          removed += 1
        }
      }
      diagnostics.delete(sessionId)
      return removed
    },
    activeTokenCount() {
      return tokens.size
    },
    getDiagnostics(sessionId?: string) {
      if (sessionId !== undefined && sessionId !== '') {
        const entry = diagnostics.get(sessionId)
        return entry === undefined ? [] : [entry]
      }
      return [...diagnostics.values()]
    },
    getTimeline(sessionId?: string) {
      const items = sessionId !== undefined && sessionId !== ''
        ? timeline.filter(item => item.record.sessionId === sessionId)
        : timeline
      return items.map(item => item.record)
    },
    recordJobEvent(jobId, event, atNs = process.hrtime.bigint()) {
      const slot = jobEventTimestamps.get(jobId) ?? {}
      if (event === 'settled') slot.settledNs = atNs
      else if (event === 'claimed') slot.claimedNs = atNs
      else slot.wakeupNs = atNs
      jobEventTimestamps.delete(jobId)
      jobEventTimestamps.set(jobId, slot)
      while (jobEventTimestamps.size > MAX_TIMELINE_RECORDS * 2) {
        const oldest = jobEventTimestamps.keys().next().value
        if (oldest !== undefined) jobEventTimestamps.delete(oldest)
      }
      const entry = timelineByJobId.get(jobId)
      if (entry !== undefined) applyJobEventToRecord(entry, event, atNs)
    },
    dispose() {
      tokens.clear()
      diagnostics.clear()
      timeline.length = 0
      timelineByJobId.clear()
      jobEventTimestamps.clear()
    },
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      sendJson(response, 403, { ok: false, error: 'Counter MCP endpoint accepts loopback requests only.' })
      return
    }

    const token = extractBearerToken(request)
    const grant = token === undefined ? undefined : findMatchingGrant(tokens, token)
    if (grant === undefined) {
      sendJson(response, 401, { ok: false, error: 'Unauthorized Counter MCP token.' })
      return
    }

    if (request.method === 'DELETE') {
      if (token !== undefined) tokens.delete(token)
      response.writeHead(204)
      response.end()
      return
    }

    if (request.method === 'GET') {
      sendJson(response, 405, { ok: false, error: 'Use POST for Counter MCP JSON-RPC requests.' })
      return
    }

    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, error: 'Method not allowed.' })
      return
    }

    let body: JsonRpcRequest | null
    try {
      const parsed = await readJsonBody(request)
      body = (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        ? parsed
        : null
    } catch {
      sendRpcError(response, null, -32700, 'Parse error')
      return
    }

    if (body === null || typeof body.method !== 'string') {
      sendRpcError(response, body?.id, -32600, 'Invalid JSON-RPC request')
      return
    }

    if (!('id' in body) || body.id === undefined) {
      response.writeHead(202)
      response.end()
      return
    }

    const id = body.id
    const params = (typeof body.params === 'object' && body.params !== null && !Array.isArray(body.params))
      ? body.params as Record<string, unknown>
      : {}

    switch (body.method) {
      case 'initialize': {
        const negotiatedVersion = negotiateProtocolVersion(params['protocolVersion'])
        const rawClientCaps = params['capabilities']
        const clientCapabilityKeys = (typeof rawClientCaps === 'object' && rawClientCaps !== null && !Array.isArray(rawClientCaps))
          ? Object.keys(rawClientCaps)
          : []
        const entry = pushTimeline(grant, id, 'initialize')
        entry.record = { ...entry.record, protocolVersion: negotiatedVersion }
        updateDiagnostics(grant, {
          lastMethod: 'initialize',
          lastInitializeAt: Date.now(),
          negotiatedProtocolVersion: negotiatedVersion,
          clientCapabilityKeys,
        })
        const bytes = sendJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiatedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'counter-host', version: '0.3.0-rc.1' },
          },
        })
        entry.record = {
          ...entry.record,
          responseDurationMs: elapsedMs(entry.startNs),
          responseBytes: bytes,
          outcome: 'ok',
        }
        return
      }
      case 'ping': {
        const entry = pushTimeline(grant, id, 'ping')
        const bytes = sendJson(response, 200, { jsonrpc: '2.0', id, result: {} })
        entry.record = {
          ...entry.record,
          responseDurationMs: elapsedMs(entry.startNs),
          responseBytes: bytes,
          outcome: 'ok',
        }
        return
      }
      case 'tools/list': {
        const entry = pushTimeline(grant, id, 'tools/list')
        const baseTools = buildToolList(
          grant,
          options.jobHub !== undefined,
          options.hostToolBridge?.listPluginCatalog !== undefined,
          options.automaticJobDelivery,
        )
        let extraTools: readonly Record<string, unknown>[] = []
        let skippedPluginTools: readonly string[] = []
        let lastError: string | undefined
        try {
          extraTools = options.hostToolBridge?.listExtraTools(grant) ?? []
          skippedPluginTools = options.hostToolBridge?.getSkippedTools?.(grant) ?? []
        } catch (error) {
          extraTools = []
          lastError = error instanceof Error ? error.message : String(error)
        }
        const toolNameOf = (tool: Record<string, unknown>): string => (typeof tool['name'] === 'string' ? tool['name'] : '')
        const seen = new Set(baseTools.map(toolNameOf))
        const merged = [...baseTools, ...extraTools.filter(t => !seen.has(toolNameOf(t)))]
        updateDiagnostics(grant, {
          lastMethod: 'tools/list',
          lastToolsListAt: Date.now(),
          toolCount: merged.length,
          skippedPluginTools,
          ...lastError === undefined ? {} : { lastError },
        })
        const bytes = sendJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: { tools: merged },
        })
        entry.record = {
          ...entry.record,
          responseDurationMs: elapsedMs(entry.startNs),
          responseBytes: bytes,
          outcome: lastError === undefined ? 'ok' : 'error',
        }
        return
      }
      case 'tools/call': {
        const name = typeof params['name'] === 'string' ? params['name'].trim() : ''
        if (name === '') {
          const entry = pushTimeline(grant, id, 'tools/call')
          const bytes = sendRpcError(response, id, -32602, 'tools/call requires a non-empty tool name')
          entry.record = {
            ...entry.record,
            responseDurationMs: elapsedMs(entry.startNs),
            responseBytes: bytes,
            outcome: 'error',
          }
          return
        }
        const entry = pushTimeline(grant, id, 'tools/call', name)
        const scope = { projectId: grant.projectId, sessionId: grant.sessionId }
        const terminalJobIds = new Set<string>()
        let responseFinished = false
        const client = { disconnected: false }
        let toolIsError = false
        const events: { once?: (name: string, callback: () => void) => unknown } = response
        events.once?.('finish', () => {
          responseFinished = true
          entry.record = {
            ...entry.record,
            responseDurationMs: elapsedMs(entry.startNs),
            ...entry.record.outcome === 'in_flight' ? { outcome: toolIsError ? 'error' : 'ok' } : {},
          }
          if (!client.disconnected) {
            for (const jobId of terminalJobIds) {
              options.jobHub?.acknowledge(scope, jobId)
            }
          }
        })
        events.once?.('close', () => {
          if (!responseFinished) {
            client.disconnected = true
            entry.record = {
              ...entry.record,
              disconnectedMs: elapsedMs(entry.startNs),
              outcome: 'disconnected',
            }
            for (const jobId of terminalJobIds) {
              options.jobHub?.releaseToBackground(scope, jobId)
            }
          }
        })
        updateDiagnostics(grant, { lastMethod: `tools/call:${name}` })
        const result = await callTool(store, grant, name, params['arguments'], options, (jobId) => {
          if (client.disconnected) options.jobHub?.releaseToBackground(scope, jobId)
          else terminalJobIds.add(jobId)
          bindJobToTimeline(jobId, entry)
        })
        toolIsError = result.isError === true
        if (entry.record.jobId === undefined) {
          const startedJobId = extractReturnedJobId(result)
          if (startedJobId !== undefined) bindJobToTimeline(startedJobId, entry)
        }
        if (client.disconnected) return
        // Attach an independent result only to a normal main-session tool response.
        // Keep status/recovery, plugin, error and structured control replies unchanged.
        const completed = options.automaticJobDelivery && grant.roleId === 'main' && grant.origin !== 'subagent'
          && !toolIsError && events.once && ['run_command', 'workspace_read', 'timeline_read', 'atlas'].includes(name)
          ? options.jobHub?.reserveDelegation(scope) : undefined
        if (completed) terminalJobIds.add(completed.jobId)
        const payload = completed ? {
          ...result,
          content: [...result.content, { type: 'text', text: formatJobWakeupSummary(completed, 1_200) }],
        } : result
        const bytes = sendJson(response, 200, { jsonrpc: '2.0', id, result: payload })
        entry.record = {
          ...entry.record,
          responseDurationMs: elapsedMs(entry.startNs),
          responseBytes: bytes,
          ...entry.record.outcome === 'in_flight' ? { outcome: toolIsError ? 'error' : 'ok' } : {},
        }
        return
      }
      default: {
        const entry = pushTimeline(grant, id, body.method)
        const bytes = sendRpcError(response, id, -32601, `Unsupported MCP method: ${body.method}`)
        entry.record = {
          ...entry.record,
          responseDurationMs: elapsedMs(entry.startNs),
          responseBytes: bytes,
          outcome: 'error',
        }
      }
    }
  }

  return { registry, handler }
}

/**
 * Mount the loopback-only `/api/counter/mcp` endpoint onto the Host `webServer` with releasable lifecycle cleanup.
 * @param ctx - Cordis context providing `webServer`.
 * @param store - Live Counter project store.
 * @param options - Optional Host event hooks.
 * @returns Scoped token registry for ACP agent sessions.
 */
export function registerCounterMcpRoute(
  ctx: Context,
  store: CounterProjectStore,
  options: CounterMcpServerOptions = {},
): CounterMcpRegistry {
  const { registry, handler } = createCounterMcpServer(store, {
    ...options,
    getWeb: options.getWeb ?? (() => (ctx as { get(name: string): unknown }).get('web') as CounterMcpWebLike | undefined),
  })
  ctx.effect(() => {
    const unregisterMcp = ctx.webServer.register({
      kind: 'exact',
      path: '/api/counter/mcp',
      // Delegate auth from DSH browser cookies to this endpoint's own loopback +
      // CSPRNG Bearer token verification (`isLoopbackAddress` + `timingSafeEqual`).
      auth: 'anonymous',
      handler,
    })
    const unregisterStatus = ctx.webServer.register({
      kind: 'exact',
      path: '/api/counter/mcp/status',
      handler: (request, response) => {
        if (!isLoopbackAddress(request.socket.remoteAddress)) {
          sendJson(response, 403, { ok: false, error: 'Loopback only.' })
          return
        }
        const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
        const sessionId = reqUrl.searchParams.get('sessionId')?.trim() || undefined
        sendJson(response, 200, {
          ok: true,
          activeTokens: registry.activeTokenCount(),
          sessions: registry.getDiagnostics(sessionId),
          timeline: registry.getTimeline(sessionId),
        })
      },
    })
    return () => {
      unregisterStatus()
      unregisterMcp()
      registry.dispose()
    }
  }, 'counter: loopback http mcp route')
  return registry
}
