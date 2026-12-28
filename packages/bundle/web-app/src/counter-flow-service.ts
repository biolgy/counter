/**
 * Host-side Counter Flow & Basic Atlas service backed by `@counter/project` (`<COUNTER_RUNTIME_HOME>/counter.db`).
 * - Owns durable Project / FlowVersion / Role / AIBinding state in `node:sqlite`.
 * - Enforces strict AI-config field whitelist (R02) and syncs session compaction overrides (§8.2).
 * - Provides read-only Basic Atlas (`project_map`, `search`, `read_range`, `task_lookup`) strictly
 *   confined to the authorized project workspace root (R04), exposed over HTTP and `ctx.tools`.
 * @module @deepseek-ai/dsh-web-app/counter-flow-service
 */

import { atlasLiteralSearch } from './counter-atlas-batch.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  CounterProjectStore,
  FlowPolicyViolationError,
  RevisionConflictError,
  resolveCounterDataFilePath,
  type AIBindingRecord,
  type ContextWindowSetting,
  type FlowStateSnapshot,
} from '@counter/project'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { readJsonBody, resolveCliExecutable } from './counter-cli-detect.ts'
import {
  registerCounterTimelineAndProjectTools,
  runFullAtlasQuery,
  type FullAtlasQueryInput,
} from './counter-atlas-timeline.ts'
import { projectWorkspace } from './counter-workspace-runtime.ts'
import { registerCounterCommandPipelineTool } from './counter-command-pipeline.ts'
import { getCommandPathTelemetry, registerCounterRunCommandTool } from './counter-run-command.ts'
import {
  formatDynamicContextPackPrompt,
  resolveDynamicContextPack,
  SessionContextDeliveryLedger,
} from './counter-context-pack.ts'
import {
  evaluateScheduleCandidates,
  ScheduleDecisionRecorder,
  type ScheduleDecisionInput,
} from './counter-scheduler.ts'
import { registerCounterDesignService, type PublishedDesignRef } from './counter-design-service.ts'
import { registerCounterParallelFlow } from './counter-flow-parallel.ts'
import { registerCounterFlowTools } from './counter-flow-tools.ts'
import { CounterRoleSessionManager } from './counter-role-sessions.ts'
import { flowDirectory } from './counter-flow-directory.ts'
import { registerCounterFlowV2Tools } from './counter-flow-v2.ts'
import { registerCounterAtlasScoutTool } from './counter-atlas-scout.ts'
import { registerCounterSubagentV3Tool, validateSubagentTargets } from './counter-subagent-v3.ts'
import { registerCounterRoleHandoff } from './counter-role-handoff.ts'
import { refreshProjectHandoff } from './counter-handoff.ts'
import { registerCounterTimelineAutoSync } from './counter-timeline-autosync.ts'
import { CounterAcpPool } from './counter-acp-session.ts'
import { UnifiedCliSessionHub } from './counter-cli-hub.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  CounterAsyncJobHub,
  formatJobWakeupSummary,
  getMcpToolExecutionPolicy,
  normalizeToolInputSchema,
  type AsyncMcpBranchSummary,
  type AsyncMcpJobView,
} from './counter-mcp-jobs.ts'
import {
  registerCounterMcpRoute,
  type CounterMcpHostToolBridge,
  type CounterMcpRegistry,
  type CounterMcpSessionGrant,
} from './counter-mcp-server.ts'
import { findInheritedCliBinding, findLatestCliBinding } from './counter-acp-turn-bridge.ts'
import { mainCliAcpTaskKey, type CounterCliNativeAcpBridge } from './counter-cli-llm-adapter.ts'
import {
  buildUnifiedSlashCatalog,
  deriveExtensionIdFromToolName,
  resolveSlashSelection,
  type SlashCatalogEntry,
  type SlashSelectionPayload,
} from './counter-slash-router.ts'
import {
  attachSessionMount,
  EMPTY_SESSION_MOUNTS_MANIFEST,
  findLatestSessionMounts,
  listMountFiles,
  readMountFileRange,
  removeSessionMount,
  resolveMountReference,
  setSessionMountAccess,
  type SessionMountsManifest,
} from './counter-session-mounts.ts'
import {
  applyMountPresetToSession,
  deleteMountPreset,
  listMountPresets,
  saveMountPreset,
  type MountPresetEntry,
} from './counter-mount-presets.ts'
import { pickNativeDirectories } from './counter-native-picker.ts'
import {
  loadWorkspaceFoldersMap,
  normalizeWorkspaceFolders,
  type WorkspaceFolderEntry,
  type WorkspaceFolderInput,
} from './counter-workspace-folders.ts'
import type { HostCliModelSourceConfig } from './counter-quota-service.ts'
import {
  ActiveDelegationTracker,
  DEFAULT_GLOBAL_MAX_CONCURRENCY,
  decideAcpPermission,
  registerCounterDelegationTools,
  resolveFlowRoleBinding,
} from './counter-flow-delegation.ts'
import {
  applyCounterRoleToolRestriction,
  applyCounterToolAllowlist,
  counterFallbackToolNamesForPreset,
  resolveCounterRole,
} from './counter-role-policy.ts'

/** Selectable model option projected from live `ctx.llm` providers for Flow AI configuration. */
export interface FlowAvailableModel {
  readonly provider: string
  readonly providerName: string
  readonly kind: 'api' | 'cli'
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly reasoningEfforts: readonly { readonly id: string; readonly name: string }[]
}

/** Live context-window occupancy reading for one Flow role instance (§8.2). */
export interface FlowContextMetric {
  readonly usedTokens: number
  readonly maxTokens: number
  readonly percent: number
  readonly estimated: boolean
}

/** Complete payload returned by `GET /api/counter/flow`. */
export interface FlowEndpointSnapshot {
  /** Current routing policy and project-local live delegations, independent of saved overrides. */
  readonly roleRoutes: Readonly<Record<string, {
    readonly provider: string | null
    readonly model: string | null
    readonly inherited: boolean
    readonly running: number
  }>>
  readonly flow: FlowStateSnapshot
  readonly availableModels: readonly FlowAvailableModel[]
  readonly contextMetrics: Readonly<Record<string, FlowContextMetric>>
}

/** Input accepted by Basic Atlas read-only queries (`develop.md` §6.3). */
export interface BasicAtlasQueryInput {
  readonly projectId: string
  readonly op: 'project_map' | 'search' | 'read_range' | 'task_lookup'
  readonly path?: string
  readonly terms?: readonly string[]
  readonly query?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly limit?: number
}

/** Structured evidence entry returned by {@link runBasicAtlasQuery}. */
export interface AtlasEvidenceItem {
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
  readonly contentHash?: string
  readonly snippet: string
  readonly mountId?: string
  readonly mountAlias?: string
}

/** Return contract for Basic Atlas queries (§6.3). */
export interface BasicAtlasQueryResult {
  readonly ok: true
  readonly projectId: string
  readonly op: BasicAtlasQueryInput['op']
  readonly summary: string
  readonly evidence: readonly AtlasEvidenceItem[]
  readonly truncated: boolean
  readonly unknowns: readonly string[]
}

interface CompactionOverrideCapable {
  setSessionOverride?(sessionId: string, override: { readonly thresholdRatio?: number; readonly maxContextWindow?: number }): void
}

interface TokenMeterCapable {
  measure(session: Session): {
    readonly baseline: { readonly kind: 'none' | 'estimated' | 'usage' }
    readonly surfaceDeltaTokens: number
    readonly totalTokens: number
  }
  setSessionContextOverride?(
    sessionId: string,
    override: { readonly thresholdRatio?: number; readonly maxContextWindow?: number },
  ): void
}

interface AgentRegistryCapable {
  get(sessionId: string): Agent | undefined
}

interface SessionRegistryCapable {
  get(sessionId: string): Session | undefined
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'lib', '.next', '.nuxt', '.turbo', '.cache', 'coverage', '.desktop-build'])
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials\.yaml|id_rsa|id_ed25519|.*\.pem|.*\.key)$/iu

const HTTP_CONFIGURE_AI_ALLOWED_KEYS = new Set<string>([
  'projectId',
  'targetId',
  'provider',
  'model',
  'contextWindow',
  'thresholdRatio',
  'reasoningEffort',
  'expectedRevision',
  'requestId',
  'sessionId',
])

function resolveCounterDbPath(overridePath?: string): string {
  if (overridePath !== undefined && overridePath.trim() !== '') return overridePath
  return resolveCounterDataFilePath('counter.db')
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function assertInsideProjectRoot(projectRoot: string, candidatePath: string): { readonly abs: string; readonly rel: string } {
  if (!existsSync(projectRoot)) {
    throw new Error(`Project root does not exist: ${projectRoot}`)
  }
  const canonicalRoot = realpathSync(projectRoot)
  const resolved = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(canonicalRoot, candidatePath)
  const rel = relative(canonicalRoot, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Atlas access denied: path "${candidatePath}" is outside project boundary`)
  }
  if (existsSync(resolved)) {
    const canonicalTarget = realpathSync(resolved)
    const canonicalRel = relative(canonicalRoot, canonicalTarget)
    if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
      throw new Error(`Atlas access denied: symlink "${candidatePath}" escapes project boundary`)
    }
    if (SENSITIVE_FILE_RE.test(canonicalRel.replaceAll('\\', '/'))) {
      throw new Error(`Atlas access denied: sensitive path "${canonicalRel}" is excluded`)
    }
    return { abs: canonicalTarget, rel: canonicalRel.replaceAll('\\', '/') || '.' }
  }
  if (SENSITIVE_FILE_RE.test(rel.replaceAll('\\', '/'))) {
    throw new Error(`Atlas access denied: sensitive path "${rel}" is excluded`)
  }
  return { abs: resolved, rel: rel.replaceAll('\\', '/') || '.' }
}

/**
 * Execute a read-only Basic Atlas query strictly bounded to a single Counter project root (R04).
 * @param store - Project store holding authoritative project root & task records.
 * @param input - Structured Atlas query parameters.
 * @returns Short conclusion, bounded evidence with content hashes, truncation flag, and unknowns.
 */
export function runBasicAtlasQuery(
  store: CounterProjectStore,
  input: BasicAtlasQueryInput,
): BasicAtlasQueryResult {
  const project = store.getProject(input.projectId)
  if (project === undefined) {
    throw new Error(`Atlas access denied: unknown project "${input.projectId}"`)
  }

  if (input.op === 'task_lookup') {
    const tasks = store.listTasks(project.id)
    const changes = store.listChangesSince(project.id, 0).slice(-10)
    const queryLower = input.query?.trim().toLowerCase() ?? ''
    const filtered = queryLower === ''
      ? tasks
      : tasks.filter(t => t.title.toLowerCase().includes(queryLower) || t.goal.toLowerCase().includes(queryLower))
    const evidence: AtlasEvidenceItem[] = filtered.slice(0, input.limit ?? 15).map(t => ({
      path: `project:${project.id}/task:${t.id}`,
      snippet: `[${t.status}] ${t.title} — ${t.goal}`,
    }))
    return {
      ok: true,
      projectId: project.id,
      op: 'task_lookup',
      summary: `Found ${String(filtered.length)} project task(s) and ${String(changes.length)} recent change(s).`,
      evidence,
      truncated: filtered.length > evidence.length,
      unknowns: filtered.length === 0 ? ['No matching project tasks recorded yet.'] : [],
    }
  }

  if (input.op === 'project_map') {
    const target = assertInsideProjectRoot(project.root, input.path ?? '.')
    const maxEntries = Math.min(80, Math.max(10, input.limit ?? 40))
    const lines: string[] = []
    let truncated = false

    const walk = (dirAbs: string, prefix: string, depth: number): void => {
      if (depth > 2 || lines.length >= maxEntries) {
        if (lines.length >= maxEntries) truncated = true
        return
      }
      const entries = readdirSync(dirAbs, { withFileTypes: true })
        .filter(e => !SKIP_DIRS.has(e.name) && !SENSITIVE_FILE_RE.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (lines.length >= maxEntries) {
          truncated = true
          return
        }
        const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        lines.push(entry.isDirectory() ? `${relPath}/` : relPath)
        if (entry.isDirectory() && depth < 2) {
          walk(join(dirAbs, entry.name), relPath, depth + 1)
        }
      }
    }

    walk(target.abs, target.rel === '.' ? '' : target.rel, 0)
    return {
      ok: true,
      projectId: project.id,
      op: 'project_map',
      summary: `Mapped ${String(lines.length)} path(s) under ${target.rel}.`,
      evidence: [{ path: target.rel, snippet: lines.join('\n') }],
      truncated,
      unknowns: ['Directory map uses filesystem traversal (symbol graph / LSP arrives in P6).'],
    }
  }

  if (input.op === 'read_range') {
    if (input.path === undefined || input.path.trim() === '') {
      throw new Error('Atlas read_range requires a relative file path')
    }
    const target = assertInsideProjectRoot(project.root, input.path)
    const stat = statSync(target.abs)
    if (!stat.isFile()) throw new Error(`Atlas read_range target is not a file: ${target.rel}`)
    const raw = readFileSync(target.abs, 'utf8')
    const allLines = raw.split(/\r?\n/u)
    const start = Math.max(1, input.startLine ?? 1)
    const requestedEnd = input.endLine ?? Math.min(allLines.length, start + 119)
    const end = Math.min(allLines.length, Math.max(start, Math.min(requestedEnd, start + 199)))
    const snippet = allLines
      .slice(start - 1, end)
      .map((line, i) => `${String(start + i)}: ${line}`)
      .join('\n')
    return {
      ok: true,
      projectId: project.id,
      op: 'read_range',
      summary: `Read lines ${String(start)}–${String(end)} of ${target.rel} (${String(allLines.length)} total).`,
      evidence: [{
        path: target.rel,
        startLine: start,
        endLine: end,
        contentHash: sha256Short(raw),
        snippet,
      }],
      truncated: end < allLines.length,
      unknowns: [],
    }
  }

  // `search` — bounded literal text search across project source files.
  const { needle, matches } = atlasLiteralSearch(input)
  const baseTarget = assertInsideProjectRoot(project.root, input.path ?? '.')
  const maxHits = Math.min(30, Math.max(1, input.limit ?? 12))
  const evidence: AtlasEvidenceItem[] = []
  let truncated = false
  let scannedFiles = 0
  const MAX_FILES = 400

  const scan = (dirAbs: string, relDir: string): void => {
    if (evidence.length >= maxHits || scannedFiles >= MAX_FILES) {
      truncated = true
      return
    }
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (evidence.length >= maxHits || scannedFiles >= MAX_FILES) {
        truncated = true
        return
      }
      if (SKIP_DIRS.has(entry.name)) continue
      const childRel = relDir === '' || relDir === '.' ? entry.name : `${relDir}/${entry.name}`
      if (SENSITIVE_FILE_RE.test(childRel)) continue
      const childAbs = join(dirAbs, entry.name)
      if (entry.isDirectory()) {
        scan(childAbs, childRel)
      } else if (entry.isFile()) {
        scannedFiles += 1
        try {
          const st = statSync(childAbs)
          if (st.size > 256 * 1024) continue
          const content = readFileSync(childAbs, 'utf8')
          if (!matches(content)) continue
          const hash = sha256Short(content)
          const lines = content.split(/\r?\n/u)
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? ''
            if (matches(line)) {
              evidence.push({
                path: childRel,
                startLine: i + 1,
                endLine: i + 1,
                contentHash: hash,
                snippet: line.trim().slice(0, 220),
              })
              if (evidence.length >= maxHits) {
                truncated = true
                return
              }
            }
          }
        } catch {
          // Ignore unreadable or binary files.
        }
      }
    }
  }

  scan(baseTarget.abs, baseTarget.rel === '.' ? '' : baseTarget.rel)
  return {
    ok: true,
    projectId: project.id,
    op: 'search',
    summary: `Found ${String(evidence.length)} text hit(s) for "${needle}" across ${String(scannedFiles)} file(s).`,
    evidence,
    truncated,
    unknowns: ['Text search only; semantic/LSP references arrive in P6.'],
  }
}

async function listLiveAvailableModels(ctx: Context): Promise<FlowAvailableModel[]> {
  const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
  if (llm === undefined) return []

  const providers = llm.listProviders()
  const out: FlowAvailableModel[] = []
  for (const provider of providers) {
    if (provider.id === 'counter-unconfigured') continue
    const models = await llm.listModels(provider.id).catch(() => [])
    const kind: 'api' | 'cli' = provider.id.startsWith('cli:') ? 'cli' : 'api'
    for (const model of models) {
      const resolved = await llm.resolveModelInfo(provider.id, model.id).catch(() => undefined)
      const contextWindow = resolved?.context?.contextWindow
      const efforts = (resolved?.reasoning?.efforts ?? []).map(e => ({ id: String(e.id), name: e.name }))
      out.push({
        provider: provider.id,
        providerName: provider.name,
        kind,
        id: model.id,
        name: model.name,
        ...contextWindow === undefined ? {} : { contextWindow },
        reasoningEfforts: efforts,
      })
    }
  }
  return out
}

/**
 * Publish a session's effective context window cap and automatic compaction threshold
 * onto the host-plane `tokenMeter` (readable by `agent-loop` and every preset-isolated
 * compaction engine) and mirror onto `compaction` when mounted on the same plane.
 * @param ctx - Cordis context providing optional `tokenMeter` and `compaction`.
 * @param sessionId - Target session identifier.
 * @param binding - Flow AI binding defining `thresholdRatio` and optional numeric `contextWindow`.
 * @returns `true` if at least one runtime accepted the override.
 */
export function applySessionContextPolicyOverride(
  ctx: Context,
  sessionId: string,
  binding: Pick<AIBindingRecord, 'thresholdRatio' | 'contextWindow'>,
): boolean {
  const override = {
    thresholdRatio: binding.thresholdRatio,
    ...typeof binding.contextWindow === 'number' ? { maxContextWindow: binding.contextWindow } : {},
  }
  let applied = false
  const meter = (ctx as { get(name: string): unknown }).get('tokenMeter') as TokenMeterCapable | undefined
  if (meter?.setSessionContextOverride !== undefined) {
    meter.setSessionContextOverride(sessionId, override)
    applied = true
  }
  const compaction = (ctx as { get(name: string): unknown }).get('compaction') as CompactionOverrideCapable | undefined
  if (compaction?.setSessionOverride !== undefined) {
    compaction.setSessionOverride(sessionId, override)
    applied = true
  }
  return applied
}

async function applyBindingToLiveAgent(
  ctx: Context,
  agent: Agent,
  binding: AIBindingRecord,
): Promise<{ readonly appliedModel: boolean; readonly appliedCompaction: boolean }> {
  let appliedModel = false
  const appliedCompaction = applySessionContextPolicyOverride(ctx, agent.session.id, binding)

  if (binding.provider !== null && binding.model !== null) {
    const llm = (ctx as { get(name: string): unknown }).get('llm') as LlmRuntime | undefined
    const selection: ModelSelection = {
      provider: binding.provider,
      model: binding.model,
      ...binding.reasoningEffort === null ? {} : { reasoningEffort: brandString<ReasoningEffortId>(binding.reasoningEffort) },
    }
    try {
      if (llm !== undefined) {
        await llm.resolveCallConfig(selection)
      }
      agent.model.select(selection)
      appliedModel = true
    } catch {
      // Bound provider or model may have been removed from Model Hub; skip without blocking session boot.
    }
  }

  return { appliedModel, appliedCompaction }
}

/**
 * Apply the project's Flow `main` AI binding (model, reasoning effort, and compaction cap)
 * onto a newly created or resumed Main agent. Subagent sessions are intentionally untouched.
 * @param ctx - Cordis context providing optional `llm` and `compaction`.
 * @param store - Counter project SQLite store.
 * @param agent - Newly created or resumed Agent instance.
 * @returns Whether model selection and/or compaction override were applied.
 */
export async function applyMainBindingToAgent(
  ctx: Context,
  store: CounterProjectStore,
  agent: Agent,
): Promise<{ readonly appliedModel: boolean; readonly appliedCompaction: boolean }> {
  if (agent.session.header.origin === 'subagent') {
    return { appliedModel: false, appliedCompaction: false }
  }
  const cwd = agent.session.header.cwd?.trim()
  if (cwd === undefined || cwd === '') {
    return { appliedModel: false, appliedCompaction: false }
  }
  const project = store.ensureProjectByRoot(cwd, '', agent.session.id)
  const flow = store.getFlowState(project.id)
  const activeRole = store.getSessionActiveRole(agent.session.id)
  const preferredRoleId = activeRole?.projectId === project.id ? activeRole.roleId : 'main'
  const binding = flow.bindings[preferredRoleId]
    ?? (preferredRoleId === 'coder' ? flow.bindings['developer'] : undefined)
    ?? (preferredRoleId === 'developer' ? flow.bindings['coder'] : undefined)
    ?? flow.bindings['main']
  if (binding === undefined) {
    return { appliedModel: false, appliedCompaction: false }
  }
  return applyBindingToLiveAgent(ctx, agent, binding)
}

/**
 * Measure live context-window occupancy for an active session using `ctx.tokenMeter` and
 * the effective context cap (`min(modelWindow, userCap)` per develop.md §8.2).
 * Returns `undefined` when token usage or window capacity is genuinely unknown (never fabricates).
 * @param ctx - Cordis context providing optional `agents`, `sessions`, `tokenMeter`, and `llm`.
 * @param sessionId - Target active session ID.
 * @param binding - Optional Flow AI binding for user window cap and fallback route lookup.
 * @returns Live occupancy reading, or `undefined` when unknown.
 */
export async function computeSessionContextMetric(
  ctx: Context,
  sessionId: string,
  binding: AIBindingRecord | undefined,
): Promise<FlowContextMetric | undefined> {
  if (sessionId.trim() === '') return undefined
  const get = (ctx as { get(name: string): unknown }).get.bind(ctx)
  const agents = get('agents') as AgentRegistryCapable | undefined
  const sessions = get('sessions') as SessionRegistryCapable | undefined
  const meter = get('tokenMeter') as TokenMeterCapable | undefined
  if (meter === undefined) return undefined

  const session = agents?.get(sessionId)?.session ?? sessions?.get(sessionId)
  if (session === undefined) return undefined

  const routed = session.requestHeader()?.config
  const provider = routed?.provider ?? binding?.provider ?? undefined
  const model = routed?.model ?? binding?.model ?? undefined
  let usedTokens: number
  let estimated = false
  if (provider?.startsWith('cli:')) {
    // oxlint-disable-next-line typescript/no-deprecated -- Use only the latest binding for this CLI and session.
    const events = session.snapshotEvents()
    const sample = findLatestCliBinding(events, provider, session.inheritedEventCount)?.contextUsedTokens
    if (sample === undefined || !Number.isFinite(sample) || sample < 0) return undefined
    usedTokens = sample
  } else {
    const measured = meter.measure(session)
    if (measured.totalTokens <= 0) return undefined
    usedTokens = measured.totalTokens
    estimated = !(measured.baseline.kind === 'usage' && measured.surfaceDeltaTokens === 0)
  }
  let modelWindow: number | undefined
  if (provider !== undefined && model !== undefined) {
    const llm = get('llm') as LlmRuntime | undefined
    const info = await llm?.resolveModelInfo(provider, model).catch(() => undefined)
    modelWindow = info?.context?.contextWindow
  }

  const userCap = typeof binding?.contextWindow === 'number' ? binding.contextWindow : undefined
  const effectiveMax = userCap !== undefined && modelWindow !== undefined
    ? Math.min(modelWindow, userCap)
    : (userCap ?? modelWindow)
  if (effectiveMax === undefined || effectiveMax <= 0) return undefined

  const percent = Math.min(100, Math.round((usedTokens / effectiveMax) * 100))
  return {
    usedTokens,
    maxTokens: effectiveMax,
    percent,
    estimated,
  }
}

function flowBindingForProject(
  store: CounterProjectStore,
  projectId: string | undefined,
  roleId: string,
): AIBindingRecord | undefined {
  if (projectId === undefined || projectId === '') return undefined
  try {
    return store.getFlowState(projectId).bindings[roleId]
  } catch {
    return undefined
  }
}

function pickDominantContextMetric(
  current: FlowContextMetric | undefined,
  candidate: FlowContextMetric,
): FlowContextMetric {
  if (current === undefined) return candidate
  if (candidate.percent !== current.percent) return candidate.percent > current.percent ? candidate : current
  if (candidate.usedTokens !== current.usedTokens) return candidate.usedTokens > current.usedTokens ? candidate : current
  if (current.estimated && !candidate.estimated) return candidate
  return current
}

/**
 * Mount Counter's persistent `counter.db` Flow service, AI-binding whitelist API,
 * live SSE update stream, agent lifecycle model-binding sync, model-facing `atlas_query`
 * and `flow_revise` tools, and read-only Basic Atlas HTTP route onto the Host.
 * @param ctx - Cordis context providing `webServer`.
 * @returns The live {@link CounterProjectStore} handle.
 */
// Exclude basic CLI-native overlapping file/shell tools plus `atlas_query` (strictly Atlas-only;
// Atlas receives `atlas_query` from `counter-mcp-server.ts` baseTools, never non-Atlas roles).
const CLI_NATIVE_EXCLUDED_HOST_TOOLS = new Set<string>([
  'read',
  'write',
  'edit',
  'apply_patch',
  'grep',
  'glob',
  'ls',
  'bash',
  'shell',
  'atlas_query',
  'job_status',
  'job_wait',
  'job_cancel',
  'counter_plugin_list',
  'counter_plugin_call',
])

// Counter-unique core Host tools kept directly in MCP `tools/list` (zero extra lookup round-trip).
// All other Host/plugin tools are served lazily via `counter_plugin_list` + `counter_plugin_call`.
const DIRECT_COUNTER_MCP_TOOLS = new Set<string>([
  'atlas',
  'atlas_expand',
  'workspace_read',
  'run_command',
  'subagent',
  'switch_role',
  'ask_user_question',
])

const MAIN_ONLY_MCP_HOST_TOOLS = new Set<string>(['atlas', 'subagent', 'switch_role', 'cli_bridge_save'])

const BASE_MCP_TOOL_NAMES = new Set<string>([
  'counter_ping',
  'flow_read',
  'flow_revise',
  'timeline_read',
  'design_read',
  'design_publish',
  'design_confirm',
  'pack_resolve',
  'web_search',
  'web_fetch',
  'project_apply_change',
])

/**
 * Single authorization gate shared by MCP direct calls, `counter_plugin_call`,
 * and session-scoped slash catalog construction.
 */
export function authorizeMcpHostToolCall(input: {
  readonly grant: CounterMcpSessionGrant
  readonly name: string
  readonly via?: 'direct' | 'plugin-gateway'
  readonly sessionMode?: string
}): { readonly allowed: true } | { readonly allowed: false; readonly reason: 'excluded' | 'denied'; readonly message: string } {
  const { grant, name, via, sessionMode } = input
  if (name === '' || CLI_NATIVE_EXCLUDED_HOST_TOOLS.has(name)) {
    return { allowed: false, reason: 'excluded', message: `Tool "${name}" is excluded for CLI sessions.` }
  }
  if (grant.roleId === 'atlas') {
    if (via === 'direct' && name === 'atlas_expand' && grant.capabilities.has('atlas.read')) return { allowed: true }
    return { allowed: false, reason: 'denied', message: `Tool "${name}" is denied for read-only Atlas.` }
  }
  if (grant.origin === 'subagent' && MAIN_ONLY_MCP_HOST_TOOLS.has(name)) {
    return { allowed: false, reason: 'denied', message: `Tool "${name}" is only available in the main conversation.` }
  }
  if (via === 'plugin-gateway' && sessionMode === 'plan') {
    return { allowed: false, reason: 'denied', message: 'Plugin unavailable under read-only restrictions.' }
  }
  if (via === 'plugin-gateway' && (BASE_MCP_TOOL_NAMES.has(name) || DIRECT_COUNTER_MCP_TOOLS.has(name))) {
    return {
      allowed: false,
      reason: 'denied',
      message: `Tool "${name}" must be called directly and cannot be invoked via counter_plugin_call.`,
    }
  }
  if (sessionMode === 'plan' && (name === 'run_command' || name === 'subagent' || name === 'command_pipeline')) {
    return { allowed: false, reason: 'denied', message: `${name} is unavailable in plan mode.` }
  }
  return { allowed: true }
}

const RICH_CARD_MCP_TOOLS = new Set<string>(['design_publish', 'flow_delegate', 'flow_parallel', 'subagent'])

// Default inline wait budget when a bounded tool policy does not specify one.
const INLINE_RESULT_WAIT_MS = 5_000
const ASK_USER_MCP_WAIT_MS = 20_000

function extractBranchSummaries(meta: Record<string, unknown> | undefined): {
  readonly branchSummaries?: readonly AsyncMcpBranchSummary[]
  readonly mergeNote?: string
} {
  if (meta === undefined) return {}
  const mergeNote = typeof meta['mergeNote'] === 'string' && meta['mergeNote'].trim() !== ''
    ? meta['mergeNote'].trim()
    : undefined
  if (meta['kind'] === 'counter-subagent' && Array.isArray(meta['results'])) {
    const branchSummaries: AsyncMcpBranchSummary[] = []
    for (const item of meta['results']) {
      if (typeof item !== 'object' || item === null) continue
      const r = item as { title?: unknown; status?: unknown; touchedFiles?: unknown; output?: unknown }
      const title = typeof r.title === 'string' ? r.title : 'Branch'
      const status = typeof r.status === 'string' ? r.status : 'unknown'
      const touchedFiles = Array.isArray(r.touchedFiles)
        ? r.touchedFiles.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
        : undefined
      const failureReason = status !== 'completed' && typeof r.output === 'string' && r.output.trim() !== ''
        ? r.output.trim()
        : undefined
      branchSummaries.push({
        title,
        status,
        ...touchedFiles === undefined || touchedFiles.length === 0 ? {} : { touchedFiles },
        ...failureReason === undefined ? {} : { failureReason },
      })
    }
    return {
      ...branchSummaries.length === 0 ? {} : { branchSummaries },
      ...mergeNote === undefined ? {} : { mergeNote },
    }
  }
  if (meta['kind'] === 'counter-flow-parallel' && Array.isArray(meta['branches'])) {
    const branchSummaries: AsyncMcpBranchSummary[] = []
    for (const item of meta['branches']) {
      if (typeof item !== 'object' || item === null) continue
      const b = item as {
        title?: unknown
        branchId?: unknown
        status?: unknown
        touchedFiles?: unknown
        error?: unknown
        summary?: unknown
      }
      const title = typeof b.title === 'string' ? b.title : (typeof b.branchId === 'string' ? b.branchId : 'Branch')
      const status = typeof b.status === 'string' ? b.status : 'unknown'
      const touchedFiles = Array.isArray(b.touchedFiles)
        ? b.touchedFiles.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
        : undefined
      const failureReason = status !== 'succeeded' && status !== 'completed'
        ? (typeof b.error === 'string' && b.error.trim() !== ''
          ? b.error.trim()
          : (typeof b.summary === 'string' && b.summary.trim() !== '' ? b.summary.trim() : undefined))
        : undefined
      branchSummaries.push({
        title,
        status,
        ...touchedFiles === undefined || touchedFiles.length === 0 ? {} : { touchedFiles },
        ...failureReason === undefined ? {} : { failureReason },
      })
    }
    return {
      ...branchSummaries.length === 0 ? {} : { branchSummaries },
      ...mergeNote === undefined ? {} : { mergeNote },
    }
  }
  return mergeNote === undefined ? {} : { mergeNote }
}

function readSessionPolicy(session: Session) {
  // oxlint-disable-next-line typescript/no-deprecated -- Restore persisted policy once per session or policy change.
  const events = session.snapshotEvents() as readonly { readonly type: string; readonly data?: unknown }[]
  const sandbox = (events.findLast(ev => ev.type === 'sandbox/mode')?.data as { mode?: string } | undefined)?.mode
  const policy = (events.findLast(ev => ev.type === 'approval/policy')?.data as { policy?: string } | undefined)?.policy
  const modeId = policy === 'never' || policy === 'auto' ? 'auto' : policy === 'on-failure' ? 'accept-edits' : 'default'
  return { sandbox, modeId } as const
}

interface HostToolDefLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output?: {
    render?(args: unknown, value: unknown): readonly { readonly type: string; readonly text?: string }[]
    presentationMeta?(args: unknown, value: unknown): Record<string, unknown> | undefined
  }
  execute(args: unknown, exec: { readonly agent: Agent; readonly callId: string; readonly signal: AbortSignal }): Promise<unknown>
}

interface HostToolsServiceLike {
  get(name: string, scope?: object): HostToolDefLike | undefined
  getAll?(scope?: object): readonly HostToolDefLike[]
}

function formatToolExecutionText(tool: HostToolDefLike, args: unknown, value: unknown): string {
  const rendered = tool.output?.render?.(args, value)
  if (Array.isArray(rendered) && rendered.length > 0) {
    const text = rendered
      .filter((part: { readonly type: string; readonly text?: string }): part is { readonly type: string; readonly text: string } =>
        part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function registerCounterFlowRoutes(
  ctx: Context,
  options: {
    readonly getCliSources?: () => readonly HostCliModelSourceConfig[]
    readonly acpPool?: CounterAcpPool
    readonly cliHub?: UnifiedCliSessionHub
    readonly onNativeAcpBridge?: (bridge: CounterCliNativeAcpBridge) => void
  } = {},
): CounterProjectStore {
  const store = new CounterProjectStore(resolveCounterDbPath())
  store.reconcileInterruptedExecutions({ actor: 'host', sourceRef: 'host:startup' })
  const sseClients = new Set<ServerResponse>()
  const activeDelegations = new ActiveDelegationTracker(() => {
    const subagents = (ctx as { get(name: string): unknown }).get('subagents') as { readonly maxActiveSubagents?: number } | undefined
    return subagents?.maxActiveSubagents ?? DEFAULT_GLOBAL_MAX_CONCURRENCY
  })
  const sessionMetricsCache = new Map<string, FlowContextMetric>()
  const publishedDesignsBySession = new Map<string, PublishedDesignRef[]>()
  const contextDeliveryLedger = new SessionContextDeliveryLedger()
  const scheduleRecorder = new ScheduleDecisionRecorder()
  const mountPresetsDir = resolveCounterDataFilePath('mount-presets')
  const workspaceFoldersFile = resolveCounterDataFilePath('workspace-folders.json')
  const sessionVisibilitySeqs = new Map<string, { compactionSeq: number; modelSeq: number }>()

  const registry = () => (ctx as { get(name: string): unknown }).get('workspaceRegistry') as {
    list(): readonly { id: string; path: string; sessionIds: readonly string[] }[]
    projectBindings?(): { projectId: string; path: string; sessionIds: readonly string[] }[]
    getFolderPolicy?(id: string): { projectId?: string; revision: number; folders: readonly WorkspaceFolderEntry[] } | undefined
    setWorkspaceExtraPaths?(primary: string, extras: readonly string[]): void
    configureFolders?(input: {
      projectId?: string
      id?: string
      expectedRevision: number
      folders: readonly WorkspaceFolderEntry[]
      title?: string
    }): Promise<{ id: string; path: string; title: string }>
  } | undefined
  store.setWorkspaceBindings(() => {
    const service = registry()
    return service?.projectBindings?.() ?? service?.list().flatMap((ws) => {
      const projectId = service.getFolderPolicy?.(ws.id)?.projectId
      return projectId ? [{ projectId, path: ws.path, sessionIds: ws.sessionIds }] : []
    }) ?? []
  })
  const workspaceSignals = new Map<string, { fingerprint: string; controller: AbortController }>()
  const sessionSignals = new WeakMap<Session, AbortController>()
  const grantKey = (folders: readonly WorkspaceFolderEntry[] = []) =>
    JSON.stringify(folders.map(f => [f.path, f.primary, f.alias, f.access]))
  const invalidateWorkspace = (id: string, next?: readonly WorkspaceFolderEntry[]) => {
    const prior = workspaceSignals.get(id)
    if (!prior || (next && prior.fingerprint === grantKey(next))) return
    workspaceSignals.delete(id)
    prior.controller.abort(new Error('Workspace folder grants changed.'))
  }
  // Existing records are upgraded on edit. Their legacy document is never rewritten or used over a managed policy.
  const readFolders = (id: string) => registry()?.getFolderPolicy?.(id)?.folders ?? loadWorkspaceFoldersMap(workspaceFoldersFile)[id]
  try {
    const service = registry()
    const legacy = loadWorkspaceFoldersMap(workspaceFoldersFile)
    for (const ws of service?.list() ?? []) {
      const folders = legacy[ws.id]
      if (folders && !service?.getFolderPolicy?.(ws.id) && folders[0]?.path === ws.path) {
        service?.setWorkspaceExtraPaths?.(ws.path, folders.slice(1).map(f => f.path))
      }
    }
  } catch (error) {
    ctx.logger.warn(`counter: legacy workspace permissions unavailable: ${String(error)}`)
  }
  const domainEvents = ctx as { on(name: string, fn: (event: {
    domain?: string
    table?: string
    operation?: string
    key?: string
    value?: { folderPolicy?: { folders: readonly WorkspaceFolderEntry[] } }
  }) => void): unknown }
  domainEvents.on('domain/changed', (change) => {
    if (change.domain !== 'workspace' || change.table !== 'workspaces' || !change.key) return
    if (change.operation === 'put' && change.value?.folderPolicy) invalidateWorkspace(change.key, change.value.folderPolicy.folders)
    if (change.operation === 'deleted') {
      invalidateWorkspace(change.key)
      notifyFlowChanged('workspace_folders_deleted')
    }
  })

  let slashCatalogRevision = 1
  const notifyFlowChanged = (reason: string): void => {
    slashCatalogRevision += 1
    const payload = `event: flow-updated\ndata: ${JSON.stringify({ reason, at: Date.now() })}\n\n`
    for (const client of sseClients) {
      try {
        client.write(payload)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': keepalive\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, 25_000)
  heartbeat.unref()

  const ownsAcpPool = options.acpPool === undefined
  const acpPool = options.acpPool ?? new CounterAcpPool()
  const cliHub = options.cliHub ?? new UnifiedCliSessionHub(acpPool)
  acpPool.setCommandsUpdatedListener(() => {
    slashCatalogRevision += 1
  })
  cliHub.codexPool.setCommandsUpdatedListener(() => {
    slashCatalogRevision += 1
  })
  cliHub.claudePool.setCommandsUpdatedListener(() => {
    slashCatalogRevision += 1
  })
  ctx.effect(() => () => {
    acpPool.setCommandsUpdatedListener(undefined)
    cliHub.codexPool.setCommandsUpdatedListener(undefined)
    cliHub.claudePool.setCommandsUpdatedListener(undefined)
    clearInterval(heartbeat)
    if (ownsAcpPool && options.cliHub === undefined) void cliHub.disposeAll()
    for (const client of sseClients) {
      try {
        client.end()
      } catch {
        // Ignore already-closed SSE responses during Host teardown.
      }
    }
    sseClients.clear()
    store.close()
  }, 'counter: project sqlite store, acp pool, and flow sse lifecycle')

  const getLiveAgent = (sessionId: string | undefined): Agent | undefined => {
    if (sessionId === undefined || sessionId === '') return undefined
    const agents = (ctx as { get(name: string): unknown }).get('agents') as { get(id: string): Agent | undefined } | undefined
    return agents?.get(sessionId)
  }

  const getLiveSessionOrAgent = (sessionId: string | undefined): {
    readonly session: Session
    readonly project: ReturnType<CounterProjectStore['ensureProjectByRoot']>
    readonly projectRoot: string
  } | undefined => {
    if (sessionId === undefined || sessionId === '') return undefined
    const agent = getLiveAgent(sessionId)
    if (agent !== undefined) {
      const roleContext = resolveCounterRole(store, activeDelegations, agent)
      return {
        session: agent.session,
        project: roleContext.project,
        projectRoot: roleContext.projectRoot,
      }
    }
    const sessions = (ctx as { get(name: string): unknown }).get('sessions') as {
      get?(id: string): Session | undefined
    } | undefined
    const liveSession = sessions?.get?.(sessionId)
    if (liveSession === undefined) return undefined
    const projectRoot = liveSession.header.cwd?.trim() || process.cwd()
    return {
      session: liveSession,
      project: store.ensureProjectByRoot(projectRoot, '', sessionId),
      projectRoot,
    }
  }

  const getWorkspaceForSession = (session: Session) => {
    const workspaces = registry()?.list() ?? []
    const cwd = session.header.cwd?.trim()
    // A standalone session in an extra directory must never inherit an unrelated
    // workspace's folders. Membership wins, with a primary-only startup fallback.
    const workspace = workspaces.find(ws => ws.sessionIds.includes(session.id))
      ?? workspaces.find(ws => ws.path === cwd)
    if (workspace === undefined) return undefined
    const folders = readFolders(workspace.id)
    invalidateWorkspace(workspace.id, folders ?? [])
    const grant = workspaceSignals.get(workspace.id) ?? { fingerprint: grantKey(folders), controller: new AbortController() }
    workspaceSignals.set(workspace.id, grant)
    const signal = grant.controller.signal
    // During a primary switch the registry and folder file may temporarily disagree.
    if (!folders && cwd && cwd !== workspace.path) return { folders: [], signal }
    if (folders && !folders.some(f => f.primary && f.path === workspace.path)) return { folders: [], signal }
    return { folders, signal }
  }

  // The optional sandbox and approval plugins register these event types at runtime.
  const sandboxEvent: string = 'sandbox/mode'
  const policyEvents = new Set<string>(['sandbox/mode', 'approval/policy'])
  const policies = new WeakMap<Session, ReturnType<typeof readSessionPolicy>>()
  const sessionPolicy = (session: Session) => {
    const cached = policies.get(session)
    if (cached) return cached
    const policy = readSessionPolicy(session)
    policies.set(session, policy)
    return policy
  }
  const sessionMounts = new WeakMap<Session, SessionMountsManifest>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'counter/session-mounts') sessionMounts.delete(session)
    if (event.type === 'counter/session-mounts' || event.type === sandboxEvent) {
      const prior = sessionSignals.get(session)
      sessionSignals.delete(session)
      prior?.abort(new Error('Session folder or sandbox permissions changed.'))
    }
    if (policyEvents.has(event.type)) policies.delete(session)
  })
  const readOwnMounts = (session: Session): SessionMountsManifest => {
    const cached = sessionMounts.get(session)
    if (cached !== undefined) return cached
    // oxlint-disable-next-line typescript/no-deprecated -- Restore the last manifest once on resume.
    const own = findLatestSessionMounts(session.snapshotEvents())
    sessionMounts.set(session, own)
    return own
  }

  const resolveWorkspace = (session: Session, inspectGit = false) => {
    let owner = session
    let own = readOwnMounts(session)
    const seen = new Set<string>()
    while (owner.header.origin === 'subagent' && owner.header.parentSession && !seen.has(owner.id)) {
      seen.add(owner.id)
      const parent = getLiveAgent(owner.header.parentSession)?.session
      if (parent === undefined) break
      owner = parent
      if (own.revision === 0) own = readOwnMounts(owner)
    }
    const binding = activeDelegations.roleBindingOf(session.id)
    const workspace = getWorkspaceForSession(owner)
    const folders = workspace?.folders
    const signals = workspace ? [workspace.signal] : []
    for (const subject of new Set([session, owner])) {
      const controller = sessionSignals.get(subject) ?? new AbortController()
      sessionSignals.set(subject, controller)
      signals.push(controller.signal)
    }
    const projectRoot = binding?.projectRoot ?? (owner.header.cwd?.trim() || folders?.find(f => f.primary)?.path || process.cwd())
    return projectWorkspace({
      projectRoot, folders, own, binding, inspectGit, grantSignal: AbortSignal.any(signals),
      worker: session.header.origin === 'subagent',
      restricted: binding?.kind === 'atlas' || sessionPolicy(session).sandbox === 'read-only'
        || (owner !== session && sessionPolicy(owner).sandbox === 'read-only')
        || (!!binding?.assignedMount && owner === session),
    })
  }
  const getSessionMountsManifest = (sessionId: string | undefined, inspectGit = true): SessionMountsManifest => {
    const target = getLiveSessionOrAgent(sessionId)
    return target === undefined ? EMPTY_SESSION_MOUNTS_MANIFEST : resolveWorkspace(target.session, inspectGit).manifest
  }

  const saveSessionMountsManifest = (session: Session, manifest: SessionMountsManifest, removedId?: string): void => {
    // Preserve offline or temporarily shadowed session entries when editing another folder.
    const own = manifest.mounts.filter(m => !m.mountId.startsWith('ws_'))
    for (const stored of readOwnMounts(session).mounts) {
      if (stored.mountId === removedId || stored.mountId.startsWith('ws_')) continue
      if (!own.some(m => m.mountId === stored.mountId)) own.push(stored)
    }
    session.append('counter/session-mounts', {
      revision: manifest.revision,
      mounts: own.map(m => ({
        mountId: m.mountId,
        alias: m.alias,
        rootPath: m.rootPath,
        access: m.access,
        environmentId: m.environmentId,
        ...m.repoId === undefined ? {} : { repoId: m.repoId },
        ...m.checkoutId === undefined ? {} : { checkoutId: m.checkoutId },
        attachedAt: m.attachedAt,
      })),
      updatedAt: manifest.updatedAt,
    })
    notifyFlowChanged('session_mounts_updated')
  }

  const pendingJobCards = new Map<string, {
    readonly callId: string
    readonly name: string
    readonly argsRaw: string
    readonly args: Record<string, unknown>
    readonly def: HostToolDefLike
    finalMeta?: Record<string, unknown>
  }>()
  const appendRichToolCard = (
    agent: Agent,
    event: {
      readonly callId: string
      readonly name: string
      readonly title: string
      readonly status: 'in_progress' | 'completed' | 'failed'
      readonly argsRaw?: string
      readonly contentText?: string
      readonly meta?: Record<string, unknown>
    },
  ): void => {
    try {
      agent.session.append('acp/tool-event', {
        callId: event.callId,
        kind: 'other',
        name: event.name,
        title: event.title,
        status: event.status,
        ...event.argsRaw === undefined ? {} : { argsRaw: event.argsRaw },
        ...event.contentText === undefined ? {} : { contentText: event.contentText },
        ...event.meta === undefined ? {} : { meta: event.meta },
        timestamp: Date.now(),
      })
    } catch (error) {
      ctx.logger.warn(`counter: failed to emit rich MCP card (${String(error)})`)
    }
  }

  const buildJobDeliveryMessage = (jobs: readonly AsyncMcpJobView[]) => {
    const summary = jobs.map(job => `${job.toolName} ${job.jobId} ${job.status} (${String(job.durationMs)}ms)`).join(', ')
    const limit = Math.min(2_000, Math.floor(8_000 / Math.max(1, jobs.length)))
    const text = jobs.map(job => formatJobWakeupSummary(job, limit)).join('\n\n')
    return { summary, text }
  }
  const mcpRegistryBox: { current?: CounterMcpRegistry } = {}
  const jobHub = new CounterAsyncJobHub({
    storeDir: resolveCounterDataFilePath('mcp-jobs'),
    onSettled(job, scope) {
      mcpRegistryBox.current?.recordJobEvent(job.jobId, 'settled')
      const parent = getLiveAgent(scope.sessionId)
      const card = pendingJobCards.get(job.jobId)
      pendingJobCards.delete(job.jobId)
      if (parent === undefined) return
      const summary = job.status === 'completed'
        ? (job.resultText?.slice(0, 2_000) ?? '(completed)')
        : (job.error ?? job.status)
      if (card !== undefined) {
        appendRichToolCard(parent, {
          callId: card.callId,
          name: card.name,
          title: card.name,
          status: job.status === 'completed' && card.finalMeta?.['status'] !== 'failed' ? 'completed' : 'failed',
          argsRaw: card.argsRaw,
          contentText: summary.slice(0, 4_000),
          meta: card.finalMeta ?? {
            kind: card.name === 'subagent' ? 'counter-subagent' : `counter-${card.name}`,
            jobId: job.jobId,
            status: job.status,
            durationMs: job.durationMs,
            ...card.args['fork'] === true ? { mode: Array.isArray(card.args['tasks']) && card.args['tasks'].length > 1 ? 'fork_parallel' : 'fork' } : { mode: 'spawn' },
            ...typeof card.args['title'] === 'string' ? { title: card.args['title'] } : {},
          },
        })
      }
    },
    canNotify(scope) {
      const parent = getLiveAgent(scope.sessionId)
      if (parent === undefined || parent.status !== 'idle') return false
      // oxlint-disable-next-line typescript/no-deprecated -- Existing synchronous job notification gate.
      const lastEnd = parent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
      return lastEnd?.data.reason.kind !== 'aborted'
    },
    hasQueuedInput(scope) {
      const parent = getLiveAgent(scope.sessionId)
      return parent !== undefined && (parent.inbox.nextTurn.length > 0 || parent.inbox.nextStep.length > 0)
    },
    onClaimed(jobId) {
      mcpRegistryBox.current?.recordJobEvent(jobId, 'claimed')
    },
    onWakeupSent(jobIds) {
      for (const jobId of jobIds) mcpRegistryBox.current?.recordJobEvent(jobId, 'wakeup')
    },
    onAttachToQueued(jobs, scope) {
      const parent = getLiveAgent(scope.sessionId)
      if (parent === undefined) return
      const { summary, text } = buildJobDeliveryMessage(jobs)
      try {
        parent.inject(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'tool-jobs', form: 'notice', summary } as never,
        }))
      } catch (error) {
        ctx.logger.warn(`counter: failed to attach job results to queued input (${summary}: ${String(error)})`)
      }
    },
    onUnclaimed(jobs, scope) {
      const parent = getLiveAgent(scope.sessionId)
      if (parent === undefined) return
      const { summary, text } = buildJobDeliveryMessage(jobs)
      try {
        parent.followup(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'tool-jobs', form: 'notice', summary } as never,
        }))
      } catch (error) {
        ctx.logger.warn(`counter: failed to wake parent session for ${summary} (${String(error)})`)
      }
    },
  })
  ctx.effect(() => () => { jobHub.dispose() }, 'counter: dispose mcp async job hub')

  const skippedToolsBySession = new Map<string, readonly string[]>()
  const hostToolBridge: CounterMcpHostToolBridge = {
    listExtraTools(grant: CounterMcpSessionGrant) {
      const agent = getLiveAgent(grant.sessionId)
      const tools = (ctx as { get(name: string): unknown }).get('tools') as HostToolsServiceLike | undefined
      if (agent === undefined || tools === undefined || tools.getAll === undefined) return []
      const out: Record<string, unknown>[] = []
      const skipped: string[] = []
      const workspace = resolveWorkspace(agent.session)
      const sessionMode = workspace.restricted ? 'plan' : 'default'
      for (const def of tools.getAll(agent)) {
        if (!DIRECT_COUNTER_MCP_TOOLS.has(def.name) || !authorizeMcpHostToolCall({ grant, name: def.name, via: 'direct', sessionMode }).allowed) continue
        if (def.name === 'workspace_read' && !workspace.manifest.mounts.length) continue
        try {
          const inputSchema = normalizeToolInputSchema(def.parameters)
          if (inputSchema === undefined) {
            skipped.push(def.name)
            continue
          }
          out.push({
            name: def.name,
            description: def.description,
            inputSchema,
          })
        } catch {
          skipped.push(def.name)
        }
      }
      skippedToolsBySession.set(grant.sessionId ?? grant.projectId, skipped)
      return out
    },
    listPluginCatalog(grant: CounterMcpSessionGrant, opts = {}) {
      if (grant.roleId === 'atlas') return []
      const agent = getLiveAgent(grant.sessionId)
      const tools = (ctx as { get(name: string): unknown }).get('tools') as HostToolsServiceLike | undefined
      if (agent === undefined || tools === undefined || tools.getAll === undefined) return []
      const workspace = resolveWorkspace(agent.session)
      if (workspace.restricted || workspace.readOnlyRoots.length) return []
      const query = opts.query?.toLowerCase().trim() ?? ''
      const pluginFilter = opts.plugin?.trim() ?? ''
      const nameFilter = opts.names !== undefined && opts.names.length > 0 ? new Set(opts.names) : undefined
      const includeSchema = opts.includeSchema === true
      const out: Record<string, unknown>[] = []
      for (const def of tools.getAll(agent)) {
        if (!authorizeMcpHostToolCall({ grant, name: def.name, via: 'plugin-gateway' }).allowed) continue
        const extensionId = deriveExtensionIdFromToolName(def.name)
        if (pluginFilter !== '' && extensionId !== pluginFilter) continue
        if (nameFilter !== undefined && !nameFilter.has(def.name)) continue
        if (query !== '' && !def.name.toLowerCase().includes(query) && !def.description.toLowerCase().includes(query)) continue
        const summary = def.description.replaceAll(/\s+/gu, ' ').trim().slice(0, 140)
        if (!includeSchema) {
          out.push({ name: def.name, summary, extensionId })
          continue
        }
        try {
          const inputSchema = normalizeToolInputSchema(def.parameters)
          if (inputSchema === undefined) continue
          out.push({ name: def.name, summary, extensionId, description: def.description, inputSchema })
        } catch {
          // Skip tools whose schema cannot be normalized to JSON Schema.
        }
      }
      return out
    },
    getSkippedTools(grant: CounterMcpSessionGrant) {
      return skippedToolsBySession.get(grant.sessionId ?? grant.projectId) ?? []
    },
    async callExtraTool(grant, name, args, onTerminalJob, via = 'direct') {
      const preAuth = authorizeMcpHostToolCall({ grant, name, via })
      if (!preAuth.allowed) {
        if (preAuth.reason === 'excluded') return undefined
        return { isError: true, content: [{ type: 'text' as const, text: preAuth.message }] }
      }
      const agent = getLiveAgent(grant.sessionId)
      const tools = (ctx as { get(name: string): unknown }).get('tools') as HostToolsServiceLike | undefined
      if (agent === undefined || tools === undefined) {
        return { isError: true, content: [{ type: 'text' as const, text: `Live Host session unavailable for tool "${name}".` }] }
      }
      const def = tools.get(name, agent)
      if (def === undefined) return undefined
      const workspace = resolveWorkspace(agent.session)
      const grantSignal = workspace.grantSignal ?? new AbortController().signal
      grantSignal.throwIfAborted()
      if (!DIRECT_COUNTER_MCP_TOOLS.has(name) && !BASE_MCP_TOOL_NAMES.has(name)
        && (workspace.restricted || workspace.readOnlyRoots.length)) {
        return { isError: true, content: [{ type: 'text', text: 'Plugin cannot enforce workspace read-only folders.' }] }
      }
      const modeAuth = authorizeMcpHostToolCall({
        grant,
        name,
        via,
        sessionMode: workspace.restricted ? 'plan' : 'default',
      })
      if (!modeAuth.allowed) {
        return { isError: true, content: [{ type: 'text', text: modeAuth.message }] }
      }

      if (name === 'subagent') {
        const error = validateSubagentTargets(args)
        if (error) return { isError: true, content: [{ type: 'text', text: error }] }
      }

      // Caller-owned child activations can be disposed as soon as their CLI returns.
      // Never detach their commands from the lifetime of the isolated worktree.
      const policy = getMcpToolExecutionPolicy(name)
      const callerOptedBackground = args['background'] === true
      const isBounded = grant.origin !== 'subagent'
        && grant.sessionId !== undefined
        && policy.executionMode === 'bounded'
        && name !== 'ask_user_question'
        && !callerOptedBackground
      const isAsync = policy.executionMode === 'async'
        || (grant.origin !== 'subagent'
          && grant.sessionId !== undefined
          && policy.executionMode === 'bounded'
          && name !== 'ask_user_question'
          && callerOptedBackground)
      // Keep delegation non-blocking. Bounded tools use a single commit point between inline and detached.
      if (isAsync || isBounded) {
        const argsRaw = JSON.stringify(args)
        const cardCallId = `mcp-card-${randomUUID().slice(0, 10)}`
        const jobEntry: {
          readonly callId: string
          readonly name: string
          readonly argsRaw: string
          readonly args: Record<string, unknown>
          readonly def: HostToolDefLike
          finalMeta?: Record<string, unknown>
        } = { callId: cardCallId, name, argsRaw, args, def }
        const scope = { projectId: grant.projectId, sessionId: grant.sessionId }
        // Reuse an in-flight delegation only. Never cache shell effects, completed work or a different caller's result.
        const dedupKey = (name === 'subagent' || name === 'atlas') && grant.sessionId
          ? 'delegation-' + sha256Short(JSON.stringify([grant.sessionId, grant.roleId, name, args])) : undefined
        const pending = dedupKey ? jobHub.runningOperation(scope, dedupKey) : undefined
        if (pending) {
          return { content: [{ type: 'text', text: JSON.stringify({
            ...pending, hint: 'Identical delegation already running. Result will be delivered automatically. Do not poll.',
          }) }] }
        }
        const provider = agent.model.current()?.provider ?? agent.options.provider
        const deliverToTurn = name === 'subagent' && grant.sessionId && provider
          ? cliHub.codexPool.captureJobDelivery(mainCliAcpTaskKey(grant.sessionId, provider)) : undefined
        const job = jobHub.start(
          scope,
          name,
          async (signal) => {
            const execution = AbortSignal.any([signal, grantSignal])
            execution.throwIfAborted()
            const value = await def.execute(args, {
              agent,
              callId: cardCallId,
              signal: execution,
            })
            execution.throwIfAborted()
            const computedMeta = def.output?.presentationMeta?.(args, value)
            if (computedMeta !== undefined) jobEntry.finalMeta = computedMeta
            const branchMeta = extractBranchSummaries(computedMeta)
            return {
              resultText: formatToolExecutionText(def, args, value),
              failed: computedMeta?.['status'] === 'failed'
                || (name === 'run_command' && (value as { ok?: boolean } | undefined)?.ok === false),
              ...branchMeta,
            }
          },
          {
            ...dedupKey ? { dedupKey } : {},
            ...deliverToTurn ? { deliverToTurn } : {},
            deliveryPolicy: policy.deliveryPolicy,
            ...isBounded ? { holdNotification: true } : {},
          },
        )
        let handleView = job
        if (isBounded) {
          const outcome = await jobHub.waitForInlineOrDetach(scope, job.jobId, policy.inlineBudgetMs ?? INLINE_RESULT_WAIT_MS)
          if (outcome?.mode === 'inline') {
            onTerminalJob?.(outcome.job.jobId)
            return {
              ...outcome.job.status === 'completed' ? {} : { isError: true },
              content: [{ type: 'text', text: outcome.job.resultText ?? outcome.job.error ?? outcome.job.status }],
            }
          }
          if (outcome !== undefined) handleView = outcome.job
        }
        if (RICH_CARD_MCP_TOOLS.has(name)) {
          pendingJobCards.set(handleView.jobId, jobEntry)
          const rawTasks = Array.isArray(args['tasks']) ? args['tasks'] : undefined
          const initialMeta: Record<string, unknown> = name === 'subagent'
            ? {
              kind: 'counter-subagent',
              jobId: handleView.jobId,
              status: 'running',
              mode: args['fork'] === true ? (rawTasks !== undefined && rawTasks.length > 1 ? 'fork_parallel' : 'fork') : 'spawn',
              ...typeof args['title'] === 'string' ? { title: args['title'] } : {},
              ...rawTasks !== undefined ? { results: rawTasks.map((t: unknown) => ({ title: (t as { title?: string }).title ?? 'Branch', status: 'running', output: '' })) } : {},
            }
            : { kind: `counter-${name}`, jobId: handleView.jobId, status: 'running' }
          appendRichToolCard(agent, {
            callId: cardCallId,
            name,
            title: name,
            status: 'in_progress',
            argsRaw,
            meta: initialMeta,
          })
        }
        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({
              ...handleView,
              hint: 'Background task accepted. Do independent work, then end the turn. Counter will resume you on completion. '
                + 'Do not sleep, poll, or re-read files to check progress.',
            }, null, 2),
          }],
        }
      }

      if (name === 'ask_user_question') {
        const execPromise = def.execute(args, {
          agent,
          callId: `mcp-${randomUUID().slice(0, 8)}`,
          signal: grantSignal,
        }).then((value) => {
          grantSignal.throwIfAborted()
          return { done: true as const, value }
        })
        const outcome = await Promise.race([
          execPromise,
          new Promise<{ done: false }>(resolve => setTimeout(() => { resolve({ done: false }) }, ASK_USER_MCP_WAIT_MS)),
        ])
        if (!outcome.done) {
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify({
                status: 'pending_user',
                message: 'The question is still open waiting for user input in Counter UI; wait for the user response before continuing.',
              }),
            }],
          }
        }
        return { content: [{ type: 'text' as const, text: formatToolExecutionText(def, args, outcome.value) }] }
      }

      const callId = `mcp-card-${randomUUID().slice(0, 10)}`
      const value = await def.execute(args, {
        agent,
        callId,
        signal: grantSignal,
      })
      grantSignal.throwIfAborted()
      const renderedText = formatToolExecutionText(def, args, value)
      if (RICH_CARD_MCP_TOOLS.has(name)) {
        const meta = def.output?.presentationMeta?.(args, value)
        if (meta !== undefined) {
          appendRichToolCard(agent, {
            callId,
            name,
            title: name,
            status: 'completed',
            argsRaw: JSON.stringify(args),
            contentText: renderedText.slice(0, 4_000),
            meta,
          })
        }
      }
      return { content: [{ type: 'text' as const, text: renderedText }] }
    },
  }

  const mcpRegistry = registerCounterMcpRoute(ctx, store, {
    onChanged: notifyFlowChanged,
    hostToolBridge,
    jobHub,
    automaticJobDelivery: true,
    getFlowDirectory: state => flowDirectory(state, id => resolveFlowRoleBinding(ctx, state.bindings, id)),
    getSessionRoot: sessionId => getLiveSessionOrAgent(sessionId)?.projectRoot,
    getSessionMounts: sessionId => getSessionMountsManifest(sessionId).mounts,
  })
  mcpRegistryBox.current = mcpRegistry
  const getMcpUrl = (): string | undefined => {
    const port = ctx.webServer.port
    return port === undefined ? undefined : `http://127.0.0.1:${String(port)}/api/counter/mcp`
  }
  const nativeAcpBridge: CounterCliNativeAcpBridge = {
    mcpRegistry,
    getMcpUrl,
    resolveSession(sessionId: string) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return undefined
      const roleContext = resolveCounterRole(store, activeDelegations, agent)
      const role = roleContext.role
      // Child headers identify the owning project. The execution root may
      // instead be an authorized secondary directory or an isolated worktree.
      const workspace = resolveWorkspace(agent.session)
      const cwd = workspace.executionRoot
      const roleKind = role?.kind ?? 'main'
      const { sandbox, modeId: preferredMode } = sessionPolicy(agent.session)
      const readOnly = workspace.restricted || roleKind === 'atlas'
      const modeId = readOnly ? 'plan' : preferredMode
      return {
        ...readOnly ? { sandboxMode: 'read-only' as const }
          : sandbox === 'workspace-write' ? { sandboxMode: 'workspace-write' as const } : {},
        async requestCodexApproval(toolName, reason, signal) {
          if (readOnly || signal.aborted || getLiveAgent(sessionId) !== agent) return false
          const approval = (ctx as { get(name: string): unknown }).get('approval') as {
            request(req: { agent: Agent; toolName: string; reason: string; signal: AbortSignal }): Promise<string>
          } | undefined
          const outcome = await approval?.request({ agent, toolName, reason, signal })
          if (outcome !== 'allowed-once') {
            ctx.logger.warn(`counter: Codex approval ${toolName}: ${outcome ?? 'unavailable'}`)
            return false
          }
          if (getLiveAgent(sessionId) !== agent) return false
          const current = resolveWorkspace(agent.session)
          return !current.restricted && current.executionRoot === cwd && current.context === workspace.context
        },
        cwd,
        workspaceContext: workspace.context,
        grantSignal: workspace.grantSignal,
        readOnlyRoots: readOnly
          ? [...new Set([realpathSync(cwd), ...workspace.readOnlyRoots, ...workspace.manifest.mounts.map(m => m.rootPath)])].sort()
          : workspace.readOnlyRoots,
        projectId: roleContext.project.id,
        roleId: role?.roleId ?? 'main',
        origin: agent.session.header.origin === 'subagent' ? 'subagent' : 'main',
        modeId,
        canEditFiles: !readOnly,
      }
    },
    onPermissionRequest(sessionId, request, meta) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return undefined
      const roleContext = resolveCounterRole(store, activeDelegations, agent)
      const role = roleContext.role
      if (role === undefined) return undefined
      const canEdit = meta.canEditFiles && !resolveWorkspace(agent.session).restricted
      const decision = decideAcpPermission(role, canEdit, request.toolName, request.options, {
        ...request.toolKind === undefined ? {} : { toolKind: request.toolKind },
        ...request.toolTitle === undefined ? {} : { toolTitle: request.toolTitle },
      })
      if (decision === undefined) {
        const detail = [
          `tool="${request.toolName}"`,
          request.toolKind === undefined ? '' : `kind="${request.toolKind}"`,
          request.toolTitle === undefined ? '' : `title="${request.toolTitle}"`,
        ].filter(Boolean).join(', ')
        ctx.logger.warn(`counter: ACP permission denied for ${detail} in role "${role.roleId}" (mode=${meta.modeId})`)
      }
      return decision
    },
    resolveRewindSource(sessionId, provider) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return undefined
      const header = agent.session.header as { readonly origin?: string; readonly parentSession?: string }
      if (header.origin !== 'rewind' || typeof header.parentSession !== 'string' || header.parentSession.trim() === '') {
        return undefined
      }
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Read inherited prefix for safe rewind cut verification.
        const events = agent.session.snapshotEvents() as readonly {
          readonly type: string
          readonly seq?: number
          readonly data?: unknown
        }[]
        const inheritedEventCount = agent.session.inheritedEventCount
        const binding = findInheritedCliBinding(events, provider, inheritedEventCount)
        if (binding === undefined) return undefined
        const ceiling = Math.min(events.length, Math.max(0, inheritedEventCount))
        let cutTurnEndSeq: number | undefined
        for (let i = ceiling - 1; i >= 0; i -= 1) {
          const ev = events[i]
          if (ev?.type === 'turn/end' && typeof ev.seq === 'number') {
            cutTurnEndSeq = ev.seq
            break
          }
        }
        const verifiedLastTurnId = binding.lastTurnId !== undefined
          && cutTurnEndSeq !== undefined
          && binding.lastSyncedSeq >= cutTurnEndSeq
          ? binding.lastTurnId
          : undefined
        return {
          parentSessionId: header.parentSession.trim(),
          parentLastSyncedSeq: binding.lastSyncedSeq,
          inheritedEventCount,
          ...verifiedLastTurnId === undefined ? {} : { lastTurnId: verifiedLastTurnId },
        }
      } catch {
        return undefined
      }
    },
    readCliBinding(sessionId, provider) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return undefined
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Read latest `counter/cli-binding` event owned by this session.
        const events = agent.session.snapshotEvents() as readonly { readonly type: string; readonly data?: unknown }[]
        return findLatestCliBinding(events, provider, agent.session.inheritedEventCount)
      } catch {
        return undefined
      }
    },
    writeCliBinding(sessionId, binding) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return
      try {
        agent.session.append('counter/cli-binding', {
          provider: binding.provider,
          cliSessionId: binding.cliSessionId,
          track: binding.track,
          lastSyncedSeq: binding.lastSyncedSeq,
          ...binding.lastTurnId === undefined ? {} : { lastTurnId: binding.lastTurnId },
          ...binding.contextUsedTokens === undefined ? {} : { contextUsedTokens: binding.contextUsedTokens },
          updatedAt: binding.updatedAt,
        })
      } catch (error) {
        ctx.logger.warn(`counter: failed to persist counter/cli-binding (${String(error)})`)
      }
    },
    getSessionHeadSeq(sessionId) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return -1
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Read current head seq for binding watermark.
        const events = agent.session.snapshotEvents() as readonly { readonly seq?: number }[]
        const last = events[events.length - 1]
        return typeof last?.seq === 'number' ? last.seq : -1
      } catch {
        return -1
      }
    },
    emitToolEvent(sessionId, event) {
      const agent = getLiveAgent(sessionId)
      if (agent === undefined) return
      try {
        agent.session.append('acp/tool-event', {
          callId: event.callId,
          ...event.turn === undefined ? {} : { turn: event.turn },
          ...event.step === undefined ? {} : { step: event.step },
          ...event.kind === undefined ? {} : { kind: event.kind },
          ...event.name === undefined ? {} : { name: event.name },
          ...event.title === undefined ? {} : { title: event.title },
          ...event.command === undefined ? {} : { command: event.command },
          status: event.status,
          ...event.exitCode === undefined ? {} : { exitCode: event.exitCode },
          ...event.locations === undefined
            ? {}
            : {
              locations: event.locations.map(l => ({
                path: l.path,
                ...l.line === undefined ? {} : { line: l.line },
              })),
            },
          ...event.contentText === undefined ? {} : { contentText: event.contentText },
          ...event.argsRaw === undefined ? {} : { argsRaw: event.argsRaw },
          ...event.meta === undefined ? {} : { meta: event.meta },
          timestamp: event.timestamp,
        })
      } catch (error) {
        ctx.logger.warn(`counter: failed to append acp/tool-event (${String(error)})`)
      }
    },
    onWarning(message) {
      ctx.logger.warn(message)
    },
  }
  options.onNativeAcpBridge?.(nativeAcpBridge)
  // Register model-facing `atlas_query`, `flow_read`, and `flow_revise` tools + Main/peer Flow system prompts.
  const roleSessions = new CounterRoleSessionManager(ctx, store, activeDelegations, notifyFlowChanged)
  ctx.effect(() => () => { roleSessions.dispose() }, 'counter: dispose persistent role sessions')
  registerCounterFlowTools(ctx, store, notifyFlowChanged, activeDelegations, roleSessions, resolveWorkspace)
  registerCounterFlowV2Tools(ctx, store, activeDelegations, roleSessions, resolveWorkspace, notifyFlowChanged)
  // Counter v3 concise helpers: stateless `atlas`, native `subagent` (`fork` + `roleId`), and `switch_role` stage handoff.
  registerCounterAtlasScoutTool(ctx, store, activeDelegations, resolveWorkspace)
  registerCounterSubagentV3Tool(ctx, store, activeDelegations, acpPool, cliHub, resolveWorkspace)
  registerCounterRoleHandoff(ctx, store, activeDelegations, notifyFlowChanged, acpPool, cliHub)
  registerCounterTimelineAutoSync(ctx, store, notifyFlowChanged)
  // Register Context Pack delegation (`flow_delegate`, `pack_resolve`) with R07 budget,
  // cached child metrics, cancel support, and the warm native ACP CLI pool.
  registerCounterDelegationTools(
    ctx,
    store,
    activeDelegations,
    notifyFlowChanged,
    resolveWorkspace,
    sessionId => sessionMetricsCache.get(sessionId),
    sessionId => publishedDesignsBySession.get(sessionId) ?? [],
    {
      mcpRegistry,
      acpPool,
      getMcpUrl,
      getCliSources: options.getCliSources ?? (() => []),
    },
  )
  // Register parallel DAG scheduler (`flow_parallel`) & command pipeline (`command_pipeline`) with R08/R09/R12 safety.
  const parallel = registerCounterParallelFlow(
    ctx,
    store,
    activeDelegations,
    notifyFlowChanged,
    resolveWorkspace,
    sessionId => sessionMetricsCache.get(sessionId),
  )
  registerCounterCommandPipelineTool(ctx, store, activeDelegations, resolveWorkspace)
  registerCounterRunCommandTool(ctx, store, activeDelegations, resolveWorkspace)
  // Register P6 Main-only `project_apply_change` tool & strictly read-only `/api/counter/timeline` route (R01).
  registerCounterTimelineAndProjectTools(ctx, store, notifyFlowChanged, activeDelegations)
  // Register UI Design service (`design_publish`, `design_read`, `design_confirm`, sandbox preview & multi-pin annotations).
  registerCounterDesignService(ctx, store, activeDelegations, notifyFlowChanged, (sessionId, ref) => {
    const list = publishedDesignsBySession.get(sessionId) ?? []
    list.push(ref)
    publishedDesignsBySession.set(sessionId, list)
  })

  const captureAgentMetric = async (agent: Agent): Promise<void> => {
    const origin = agent.session.header.origin
    const cwd = agent.session.header.cwd?.trim()
    let binding: AIBindingRecord | undefined
    try {
      if (origin === 'subagent') {
        const activeRun = activeDelegations.findByChildSession(agent.session.id)
        if (activeRun !== undefined) {
          if (activeRun.projectId !== undefined) {
            binding = flowBindingForProject(store, activeRun.projectId, activeRun.roleId)
          } else if (cwd !== undefined && cwd !== '') {
            binding = store.getFlowState(store.ensureProjectByRoot(cwd, '', agent.session.id).id).bindings[activeRun.roleId]
          }
        }
      } else if (cwd !== undefined && cwd !== '') {
        binding = store.getFlowState(store.ensureProjectByRoot(cwd, '', agent.session.id).id).bindings['main']
      }
    } catch {
      // Non-fatal: computeSessionContextMetric still reads routed model capacity.
    }
    const metric = await computeSessionContextMetric(ctx, agent.session.id, binding)
    if (metric !== undefined) {
      sessionMetricsCache.set(agent.session.id, metric)
      if (sessionMetricsCache.size > 128) {
        const oldestKey = sessionMetricsCache.keys().next().value
        if (oldestKey !== undefined) sessionMetricsCache.delete(oldestKey)
      }
    }
  }

  // Apply Flow Main AI binding on agent creation/resume and capture live ContextRing occupancy before teardown.
  ctx.inject(['agents'], (agentCtx) => {
    agentCtx.on('agent/created', async ({ agent }) => {
      const roleContext = resolveCounterRole(store, activeDelegations, agent)
      if (roleContext.role !== undefined) {
        applyCounterRoleToolRestriction(agent, roleContext.role)
      } else if (agent.session.header.origin === 'subagent' && roleContext.agentPreset !== undefined) {
        const fallback = counterFallbackToolNamesForPreset(roleContext.agentPreset, roleContext.flow)
        if (fallback !== undefined) applyCounterToolAllowlist(agent, fallback)
      }
      await applyMainBindingToAgent(ctx, store, agent)
    })
    agentCtx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        try {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing synchronous visibility watermark.
          const events = agent.session.snapshotEvents() as readonly { readonly type?: string; readonly seq?: number }[]
          let maxCompactionSeq = -1
          let maxModelSeq = -1
          for (const ev of events) {
            const seq = typeof ev.seq === 'number' ? ev.seq : -1
            if (ev.type === 'compaction/end' && seq > maxCompactionSeq) maxCompactionSeq = seq
            else if (ev.type === 'model/selection' && seq > maxModelSeq) maxModelSeq = seq
          }
          const prevSeq = sessionVisibilitySeqs.get(agent.id)
          if (prevSeq !== undefined) {
            if (maxCompactionSeq > prevSeq.compactionSeq) {
              contextDeliveryLedger.resetVisibility(agent.id, 'compaction')
            } else if (maxModelSeq > prevSeq.modelSeq) {
              contextDeliveryLedger.resetVisibility(agent.id, 'model-switch')
            }
          }
          sessionVisibilitySeqs.set(agent.id, { compactionSeq: maxCompactionSeq, modelSeq: maxModelSeq })
        } catch {
          // Non-fatal: visibility ledger reset is best-effort.
        }
        if (jobHub.hasPendingDelivery(agent.id)) {
          // oxlint-disable-next-line typescript/no-deprecated -- Check the terminal cause before waking a stopped parent.
          const lastEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
          const stopped = lastEnd?.data.reason.kind === 'aborted'
          queueMicrotask(() => { jobHub.parentIdle(agent.id, stopped) })
        }
        void captureAgentMetric(agent).then(() => {
          notifyFlowChanged(agent.session.header.origin === 'subagent' ? 'subagent_idle' : 'agent_idle')
        })
        if (agent.session.header.origin !== 'subagent') {
          const cwd = agent.session.header.cwd?.trim()
          if (cwd !== undefined && cwd !== '') {
            try {
              const project = store.ensureProjectByRoot(cwd, '', agent.session.id)
              void refreshProjectHandoff(store, project.id).catch(() => undefined)
            } catch {
              // Non-fatal background refresh.
            }
          }
        }
      }
    })
    agentCtx.on('agent/inbox/inserted', ({ agent }) => {
      if (jobHub.hasPendingDelivery(agent.id)) {
        jobHub.flushQueuedForSession(agent.id)
      }
    })
    agentCtx.on('agent/disposed', ({ agent }) => {
      sessionVisibilitySeqs.delete(agent.id)
      contextDeliveryLedger.resetVisibility(agent.id, 'restart')
      void captureAgentMetric(agent)
    })
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/events',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      response.write(': connected\n\n')
      sseClients.add(response)
      request.on('close', () => {
        sseClients.delete(response)
      })
    },
  }), 'counter: flow sse route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const parsedUrl = new URL(request.url ?? '/api/counter/flow', 'http://localhost')
        const rawRoot = parsedUrl.searchParams.get('root')?.trim()
        const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() ?? ''
        const fallbackProject = rawRoot === undefined || rawRoot === ''
          ? store.listProjects().find(item => !item.root.includes('/runtime/profiles/'))
          : undefined
        const root = rawRoot !== undefined && rawRoot !== ''
          ? rawRoot
          : (fallbackProject?.root ?? '')
        if (root === '') {
          response.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, error: 'No workspace root provided and no registered project found.' }))
          return
        }
        const project = store.ensureProjectByRoot(root, '', sessionId)
        const detail = parsedUrl.searchParams.get('runId')
        if (detail) {
          const run = store.listRuns(project.id, parsedUrl.searchParams.get('taskId') ?? '').find(item => item.id === detail)
          if (!run) throw new Error('Unknown attempt')
          const pack = store.getContextPack(project.id, run.packId)
          const result = JSON.parse(run.resultJson ?? '{}') as { delivery?: import('./counter-delivery.ts').Delivery }
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, pack: pack?.l1, diff: result.delivery?.diff, report: result.delivery?.report }))
          return
        }
        const flow = store.getFlowState(project.id)
        const availableModels = await listLiveAvailableModels(ctx)
        const contextMetrics: Record<string, FlowContextMetric> = {}
        if (sessionId !== '') {
          const mainMetric = await computeSessionContextMetric(ctx, sessionId, flow.bindings['main'])
          if (mainMetric !== undefined) {
            contextMetrics['main'] = mainMetric
          }
        }
        const runs = activeDelegations.list().filter(run => run.projectId === project.id)
        const roleRoutes = Object.fromEntries(flow.roles.map((role) => {
          const binding = resolveFlowRoleBinding(ctx, flow.bindings, role.roleId)
          return [role.roleId, {
            provider: binding?.provider ?? null,
            model: binding?.model ?? null,
            inherited: binding?.targetId === 'main' && role.kind !== 'main' && role.kind !== 'atlas',
            running: runs.filter(run => run.roleId === role.roleId && run.status === 'running').length,
          }]
        }))
        for (const run of runs) {
          if (run.childSessionId === undefined) continue
          const binding = flowBindingForProject(store, run.projectId, run.roleId) ?? flow.bindings[run.roleId]
          const roleMetric = (await computeSessionContextMetric(ctx, run.childSessionId, binding)
            .catch(() => undefined))
            ?? sessionMetricsCache.get(run.childSessionId)
          if (roleMetric !== undefined) {
            contextMetrics[run.roleId] = pickDominantContextMetric(contextMetrics[run.roleId], roleMetric)
          }
        }
        const payload: FlowEndpointSnapshot = { flow, availableModels, contextMetrics, roleRoutes }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        const roleHistory = Object.fromEntries(flow.versions.slice(0, 5)
          .map(ver => [ver.version, store.flowRolesAt(project.id, ver.version)]))
        const groups = parallel.listSnapshots().filter(group => group.projectId === project.id).map(group => ({
          groupId: group.groupId, title: group.title, status: group.status, isolation: group.isolationStrategy,
          branches: group.branches.map(({ id, runId, title, status, dependsOn }) => ({ id, runId, title, status, dependsOn })),
        }))
        const activity = store.listRuns(project.id).map((run) => {
          const task = store.getTask(project.id, run.taskId)
          const result = JSON.parse(run.resultJson ?? '{}') as {
            role?: { tools?: string[] }
            displayRoute?: { model?: string }
            isolation?: string
            binding?: AIBindingRecord
            mode?: string
            feedback?: string
            previousRunId?: string
            groupId?: string
            version?: number
            delivery?: import('./counter-delivery.ts').Delivery
            integrationPending?: boolean
            integrated?: boolean
          }
          const live = runs.find(item => item.runId === run.id)
          return {
            id: run.id, taskId: run.taskId, attempt: run.attempt, role: run.roleId, title: task?.title ?? run.taskId,
            state: task?.status, status: live?.status ?? run.status,
            verification: result.role?.tools?.includes('shell'),
            model: result.binding?.model ?? result.displayRoute?.model ?? live?.model,
            created: run.createdAt, updated: run.updatedAt, summary: run.summary.slice(0, 1000),
            isolation: result.isolation, groupId: result.groupId, version: result.version, mode: result.mode,
            feedback: result.feedback?.slice(0, 800),
            previousRunId: result.previousRunId, issues: result.delivery?.issues,
            pending: result.integrationPending, integrated: result.integrated,
            actual: result.delivery?.actualChangedFiles.slice(0, 50), declared: result.delivery?.declaredChangedFiles.slice(0, 50),
            outside: result.delivery?.outOfScopeFiles.slice(0, 50), checks: result.delivery?.checks.slice(-8),
          }
        })
        const roleSessionsList = roleSessions.listStatus(project.id)
        response.end(JSON.stringify({ ok: true, ...payload, roleHistory, groups, activity, roleSessions: roleSessionsList }))
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: flow read route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/restore',
    handler: async (request, response) => {
      try {
        if (request.method !== 'POST') throw new Error('POST required')
        const { projectId, expectedVersion, restoreVersion } = await readJsonBody(request) as Record<string, unknown>
        if (typeof projectId !== 'string' || typeof expectedVersion !== 'number' || typeof restoreVersion !== 'number'
          || expectedVersion === restoreVersion
          || !store.getFlowState(projectId).versions.slice(0, 5).some(item => item.version === restoreVersion)) {
          throw new Error('Select a recent historical version')
        }
        const restored = store.reviseFlow({
          projectId, expectedVersion, restoreVersion, summary: 'Restore v' + String(restoreVersion),
          requestId: randomUUID(), actor: 'user', sourceRef: 'ui:flow',
        })
        notifyFlowChanged('flow_restored')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: true, version: restored.currentVersion }))
      } catch (error) {
        response.writeHead(error instanceof RevisionConflictError ? 409 : 400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: restore local flow roles')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/configure-ai',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as Record<string, unknown> | null
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'INVALID_VALUE', error: 'JSON object body required' }))
          return
        }
        for (const key of Object.keys(body)) {
          if (!HTTP_CONFIGURE_AI_ALLOWED_KEYS.has(key)) {
            response.writeHead(400, { 'content-type': 'application/json' })
            response.end(JSON.stringify({
              ok: false,
              code: 'FORBIDDEN_FIELD',
              error: `Field "${key}" is not allowed on flow.configureAI; Flow structure is read-only from the UI`,
            }))
            return
          }
        }

        const projectId = typeof body['projectId'] === 'string' ? body['projectId'] : ''
        const targetId = typeof body['targetId'] === 'string' ? body['targetId'] : ''
        if (projectId === '' || targetId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'INVALID_VALUE', error: 'projectId and targetId are required' }))
          return
        }

        const binding: AIBindingRecord = store.configureAI({
          projectId,
          targetId,
          ...body['provider'] === undefined ? {} : { provider: body['provider'] as string | null },
          ...body['model'] === undefined ? {} : { model: body['model'] as string | null },
          ...body['contextWindow'] === undefined ? {} : { contextWindow: body['contextWindow'] as ContextWindowSetting },
          ...typeof body['thresholdRatio'] === 'number' ? { thresholdRatio: body['thresholdRatio'] } : {},
          ...body['reasoningEffort'] === undefined ? {} : { reasoningEffort: body['reasoningEffort'] as string | null },
          ...typeof body['expectedRevision'] === 'number' ? { expectedRevision: body['expectedRevision'] } : {},
          requestId: typeof body['requestId'] === 'string' && body['requestId'].trim() !== ''
            ? body['requestId'].trim()
            : `cfg-ai:${randomUUID()}`,
          actor: 'user',
          sourceRef: 'ui:flow',
        })

        // Sync effective window cap, threshold ratio, and live Main model selection when bound to a session.
        const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : ''
        if (sessionId !== '' && targetId === 'main') {
          const agents = (ctx as { get(name: string): unknown }).get('agents') as AgentRegistryCapable | undefined
          const liveAgent = agents?.get(sessionId)
          if (liveAgent !== undefined) {
            await applyBindingToLiveAgent(ctx, liveAgent, binding)
          } else {
            applySessionContextPolicyOverride(ctx, sessionId, binding)
          }
        }

        notifyFlowChanged('configure_ai')

        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, binding }))
      } catch (error) {
        if (error instanceof FlowPolicyViolationError) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: error.code, error: error.message }))
          return
        }
        if (error instanceof RevisionConflictError) {
          response.writeHead(409, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'REVISION_CONFLICT', error: error.message }))
          return
        }
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: flow configure-ai route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/runs',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const project = new URL(request.url ?? '/', 'http://localhost').searchParams.get('projectId')
        const snapshots = activeDelegations.list().filter(run => project ? run.projectId === project : run.status !== 'queued')
        const enriched = await Promise.all(snapshots.map(async (item) => {
          if (item.childSessionId === undefined) return item
          const binding = flowBindingForProject(store, item.projectId, item.roleId)
          const metric = (await computeSessionContextMetric(ctx, item.childSessionId, binding).catch(() => undefined))
            ?? sessionMetricsCache.get(item.childSessionId)
          return metric === undefined ? item : { ...item, contextMetric: metric }
        }))
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, runs: enriched }))
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: active flow runs route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/flow/run/cancel',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as { runId?: string; callId?: string; projectId?: string } | null
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : undefined
        const callId = typeof body?.callId === 'string' ? body.callId.trim() : undefined
        if (body?.projectId !== undefined
          && (callId || !activeDelegations.list().some(run => run.runId === runId && run.projectId === body.projectId))) {
          throw new Error('Run not active in this project')
        }
        const cancelled = await activeDelegations.cancel({
          ...runId === undefined || runId === '' ? {} : { runId },
          ...callId === undefined || callId === '' ? {} : { callId },
        })
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, cancelled }))
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: cancel flow run route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/atlas/query',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as (Partial<FullAtlasQueryInput> & { sessionId?: string }) | null
        if (body === null || typeof body.projectId !== 'string' || typeof body.op !== 'string') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'projectId and op are required' }))
          return
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined
        const target = getLiveSessionOrAgent(sessionId)
        if (target && target.project.id !== body.projectId) throw new Error('Session does not belong to this project.')
        const result = runFullAtlasQuery(store, {
          ...(body as FullAtlasQueryInput),
          attachedMounts: target ? resolveWorkspace(target.session, true).manifest.mounts : [],
        }, target?.projectRoot)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify(result))
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const status = /access denied/iu.test(msg) ? 403 : 400
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: msg }))
      }
    },
  }), 'counter: atlas query route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts',
    handler: async (request, response) => {
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET') {
        const sessionId = reqUrl.searchParams.get('sessionId')?.trim() ?? ''
        const target = getLiveSessionOrAgent(sessionId)
        if (target === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
          return
        }
        const workspace = resolveWorkspace(target.session, reqUrl.searchParams.get('view') !== 'references')
        const { manifest } = workspace
        const hasWritableMount = !workspace.restricted && target.session.header.origin !== 'subagent'
          && manifest.mounts.some(m => m.access === 'read-write')
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          sessionId,
          projectId: target.project.id,
          primaryRoot: target.projectRoot,
          revision: manifest.revision,
          mounts: manifest.mounts,
          cliWriteAccess: workspace.restricted ? 'read-only' : hasWritableMount ? 'directed' : 'primary-only',
          warning: hasWritableMount
            ? 'Use targetMount on run_command, command_pipeline or subagent. The session cwd stays unchanged.'
            : 'Attached references grant no additional write access to this session.',
        }))
        return
      }
      if (request.method === 'PATCH') {
        try {
          const body = (await readJsonBody(request)) as {
            sessionId?: unknown
            mountId?: unknown
            alias?: unknown
            access?: unknown
          } | null
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
          const mountId = typeof body?.mountId === 'string' ? body.mountId.trim() : ''
          const alias = typeof body?.alias === 'string' ? body.alias.trim() : ''
          const access = body?.access
          if (access !== 'read-only' && access !== 'read-write') {
            response.writeHead(400, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'access must be "read-only" or "read-write".' }))
            return
          }
          const target = getLiveSessionOrAgent(sessionId)
          if (target === undefined) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
            return
          }
          const current = getSessionMountsManifest(sessionId)
          if (current.mounts.some(m => m.mountId.startsWith('ws_')
            && (m.mountId === mountId || m.alias.toLowerCase() === alias.toLowerCase()))) {
            throw new Error('Edit workspace folders in workspace settings.')
          }
          const next = setSessionMountAccess(
            current,
            {
              ...mountId === '' ? {} : { mountId },
              ...alias === '' ? {} : { alias },
            },
            access,
          )
          saveSessionMountsManifest(target.session, next.manifest)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: true,
            revision: next.manifest.revision,
            mount: next.mount,
            mounts: next.manifest.mounts,
          }))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (request.method === 'POST') {
        try {
          const body = (await readJsonBody(request)) as {
            sessionId?: unknown
            dirPath?: unknown
            alias?: unknown
          } | null
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
          const dirPath = typeof body?.dirPath === 'string' ? body.dirPath.trim() : ''
          const alias = typeof body?.alias === 'string' ? body.alias.trim() : undefined
          const target = getLiveSessionOrAgent(sessionId)
          if (target === undefined) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
            return
          }
          const current = getSessionMountsManifest(sessionId)
          const next = attachSessionMount(current, {
            primaryRoot: target.projectRoot,
            dirPath,
            ...alias === undefined || alias === '' ? {} : { alias },
          })
          saveSessionMountsManifest(target.session, next.manifest)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: true,
            revision: next.manifest.revision,
            mount: next.mount,
            mounts: next.manifest.mounts,
          }))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (request.method === 'DELETE') {
        try {
          const body = (await readJsonBody(request).catch(() => null)) as {
            sessionId?: unknown
            mountId?: unknown
            alias?: unknown
          } | null
          const sessionId = (typeof body?.sessionId === 'string' ? body.sessionId : reqUrl.searchParams.get('sessionId') ?? '').trim()
          const mountId = (typeof body?.mountId === 'string' ? body.mountId : reqUrl.searchParams.get('mountId') ?? '').trim()
          const alias = (typeof body?.alias === 'string' ? body.alias : reqUrl.searchParams.get('alias') ?? '').trim()
          const target = getLiveSessionOrAgent(sessionId)
          if (target === undefined) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
            return
          }
          const current = getSessionMountsManifest(sessionId)
          if (current.mounts.some(m => m.mountId.startsWith('ws_')
            && (m.mountId === mountId || m.alias.toLowerCase() === alias.toLowerCase()))) {
            throw new Error('Edit workspace folders in workspace settings.')
          }
          const next = removeSessionMount(current, {
            ...mountId === '' ? {} : { mountId },
            ...alias === '' ? {} : { alias },
          })
          saveSessionMountsManifest(target.session, next.manifest, next.removed.mountId)
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: true,
            revision: next.manifest.revision,
            removed: next.removed,
            mounts: next.manifest.mounts,
          }))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
    },
  }), 'counter: session mounts route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/workspaces/folders',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const byWorkspaceId: Record<string, readonly WorkspaceFolderEntry[]> = {}
        const revisions: Record<string, number> = {}
        const service = registry()
        let legacy: ReturnType<typeof loadWorkspaceFoldersMap> | undefined
        for (const ws of service?.list() ?? []) {
          const policy = service?.getFolderPolicy?.(ws.id)
          revisions[ws.id] = policy?.revision ?? 0
          const folders = policy?.folders ?? (legacy ??= loadWorkspaceFoldersMap(workspaceFoldersFile))[ws.id]
          if (folders) byWorkspaceId[ws.id] = folders
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, byWorkspaceId, revisions }))
      } catch (error) {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: String(error) }))
      }
    },
  }), 'counter: workspace folders read route')

  for (const operation of ['create', 'update'] as const) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/api/counter/workspaces/' + operation,
      handler: async (request, response) => {
        const update = operation === 'update'
        if (request.method !== 'POST' && !(update && request.method === 'PUT')) {
          response.writeHead(405, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
          return
        }
        try {
          const body = await readJsonBody(request) as {
            workspaceId?: string
            title?: string
            folders?: WorkspaceFolderInput[]
            expectedRevision?: number
          }
          const id = update ? body.workspaceId?.trim() : undefined
          if (update && !id) throw new Error('workspaceId is required.')
          const service = registry()
          if (!service?.configureFolders) throw new Error('Workspace registry unavailable. Update the workspace package.')
          const previous = id ? readFolders(id) : undefined
          const folders = normalizeWorkspaceFolders(Array.isArray(body.folders) ? body.folders : [], previous)
          const expectedRevision = update ? body.expectedRevision ?? 0 : 0
          const original = id && service.list().find(ws => ws.id === id)
          // Pin identity on the first move. Fresh workspaces still create their project lazily.
          const projectId = original && original.path !== folders[0]?.path
            ? store.ensureProjectByRoot(original.path).id : undefined
          const workspace = await service.configureFolders({
            ...projectId ? { projectId } : {},
            ...id ? { id } : {}, expectedRevision, folders, ...body.title?.trim() ? { title: body.title.trim() } : {},
          })
          if (id) invalidateWorkspace(id, folders)
          notifyFlowChanged('workspace_folders_updated')
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: true, revision: expectedRevision + 1, folders,
            workspace: { workspaceId: workspace.id, path: workspace.path, title: workspace.title },
          }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const status = message === 'Workspace revision conflict.' ? 409 : message === 'Workspace not found.' ? 404 : 400
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: message }))
        }
      },
    }), 'counter: workspace folders ' + operation)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/pick-directories',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const controller = new AbortController()
      response.once('close', () => {
        if (!response.writableEnded) controller.abort()
      })
      try {
        const directoryPicker = (ctx as { get(name: string): unknown }).get('directoryPicker') as {
          capability?(): { kind?: string; pick?(signal: AbortSignal): Promise<string | null> }
        } | undefined
        const cap = directoryPicker?.capability?.()
        const nativePick = cap?.kind === 'native' && cap.pick !== undefined
          ? cap.pick.bind(cap)
          : undefined
        const fallbackSinglePick = nativePick === undefined
          ? undefined
          : () => nativePick(controller.signal)
        const paths = await pickNativeDirectories(controller.signal, {
          ...fallbackSinglePick === undefined ? {} : { fallbackSinglePick },
        })
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, paths }))
      } catch (error) {
        if (controller.signal.aborted) return
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: native multi-directory picker route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/diff',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as {
          sessionId?: unknown
          mount?: unknown
          baseRef?: unknown
        } | null
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const mount = typeof body?.mount === 'string' ? body.mount.trim() : undefined
        const baseRef = typeof body?.baseRef === 'string' ? body.baseRef.trim() : undefined
        const target = getLiveSessionOrAgent(sessionId)
        if (target === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
          return
        }
        const manifest = getSessionMountsManifest(sessionId)
        const resolved = resolveMountReference({
          primaryRoot: target.projectRoot,
          manifest,
          ...mount === undefined || mount === '' ? {} : { mount },
        })
        const result = runFullAtlasQuery(store, {
          projectId: target.project.id,
          op: 'git_changes',
          ...baseRef === undefined || baseRef === '' ? {} : { baseRef },
          ...mount === undefined || mount === '' ? {} : { mount },
          attachedMounts: manifest.mounts,
        }, target.projectRoot)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, mount: resolved, result }))
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const status = /access denied/iu.test(msg) ? 403 : 400
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: msg }))
      }
    },
  }), 'counter: session mount diff route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/files',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const sessionId = reqUrl.searchParams.get('sessionId')?.trim() ?? ''
      const mountKey = reqUrl.searchParams.get('mount')?.trim() ?? ''
      const query = reqUrl.searchParams.get('query')?.trim() || undefined
      const limitRaw = reqUrl.searchParams.get('limit')
      const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined
      const manifest = getSessionMountsManifest(sessionId, false)
      const target = manifest.mounts.find(m => m.mountId === mountKey || m.alias.toLowerCase() === mountKey.toLowerCase())
      if (target === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: `Attached directory "${mountKey}" not found or was removed.` }))
        return
      }
      const files = listMountFiles(target, {
        ...query === undefined ? {} : { query },
        ...limit === undefined ? {} : { limit },
      })
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, mount: target, files }))
    },
  }), 'counter: session mount files route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/read',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as {
          sessionId?: unknown
          path?: unknown
          mount?: unknown
          startLine?: unknown
          endLine?: unknown
        } | null
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const refPath = typeof body?.path === 'string' ? body.path.trim() : ''
        const mount = typeof body?.mount === 'string' ? body.mount.trim() : undefined
        const target = getLiveSessionOrAgent(sessionId)
        if (target === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
          return
        }
        const manifest = getSessionMountsManifest(sessionId)
        const resolved = resolveMountReference({
          primaryRoot: target.projectRoot,
          manifest,
          referencePath: refPath,
          ...mount === undefined || mount === '' ? {} : { mount },
        })
        const range = readMountFileRange(resolved, {
          ...typeof body?.startLine === 'number' ? { startLine: body.startLine } : {},
          ...typeof body?.endLine === 'number' ? { endLine: body.endLine } : {},
        })
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, resolved, ...range }))
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const status = /access denied/iu.test(msg) ? 403 : 400
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: msg }))
      }
    },
  }), 'counter: session mount read route')

  const buildSessionSlashContext = (sessionId: string): {
    readonly provider?: string
    readonly cwd?: string
    readonly catalogRevision: number
    readonly entries: readonly SlashCatalogEntry[]
    readonly commands: readonly { readonly name: string; readonly description?: string; readonly source: 'cli'; readonly provider: string }[]
    readonly toolDefs: ReadonlyMap<string, HostToolDefLike>
  } => {
    const commands: { readonly name: string; readonly description?: string; readonly source: 'cli'; readonly provider: string }[] = []
    const toolDefs = new Map<string, HostToolDefLike>()
    const pluginTools: { readonly name: string; readonly description?: string; readonly extensionId: string }[] = []
    const sources = options.getCliSources?.() ?? []
    const agent = getLiveAgent(sessionId)
    const session = (ctx as { get(name: string): unknown }).get('sessions') as {
      get?(id: string): {
        snapshotEvents?(): readonly { readonly type?: string; readonly data?: Record<string, unknown> }[]
        readonly header?: { readonly cwd?: string }
      } | undefined
    } | undefined
    const liveSession = sessionId !== '' ? session?.get?.(sessionId) : undefined
    let eventProvider: string | undefined
    const sessionEvents = liveSession?.snapshotEvents?.()
    if (sessionEvents !== undefined) {
      for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
        const ev = sessionEvents[i]
        if (ev?.type === 'model/selection' && typeof ev.data?.['provider'] === 'string' && ev.data['provider'] !== '') {
          eventProvider = ev.data['provider']
          break
        }
      }
    }
    const activeProvider = eventProvider ?? agent?.model.current()?.provider ?? agent?.options.provider
    const cwd = agent?.session.header.cwd?.trim() || liveSession?.header?.cwd?.trim() || undefined
    const seen = new Set<string>()
    for (const source of sources) {
      const provider = `cli:${source.id}`
      if (activeProvider !== provider) continue
      const executablePath = resolveCliExecutable(source.command) ?? resolveCliExecutable(source.executablePath)
      if (executablePath === null) continue
      const scoped = cliHub.getProviderCommands(provider, mainCliAcpTaskKey(sessionId, provider), executablePath)
      for (const cmd of scoped) {
        if (seen.has(cmd.name)) continue
        seen.add(cmd.name)
        commands.push({
          name: cmd.name,
          ...cmd.description === undefined ? {} : { description: cmd.description },
          source: 'cli',
          provider,
        })
      }
    }
    if (agent !== undefined) {
      const tools = (ctx as { get(name: string): unknown }).get('tools') as HostToolsServiceLike | undefined
      if (tools?.getAll !== undefined) {
        const roleContext = resolveCounterRole(store, activeDelegations, agent)
        const roleKind = roleContext.role?.kind ?? 'main'
        const workspace = resolveWorkspace(agent.session)
        const sessionMode = roleKind === 'atlas' || workspace.restricted || workspace.readOnlyRoots.length ? 'plan' : 'default'
        const grant: CounterMcpSessionGrant = {
          projectId: roleContext.project.id,
          roleId: roleContext.role?.roleId ?? 'main',
          sessionId,
          origin: agent.session.header.origin === 'subagent' ? 'subagent' : 'main',
          allowedAtlasOps: [],
          capabilities: new Set(),
          createdAt: 0,
        }
        for (const def of tools.getAll(agent)) {
          if (!authorizeMcpHostToolCall({ grant, name: def.name, via: 'plugin-gateway', sessionMode }).allowed) continue
          toolDefs.set(def.name, def)
          pluginTools.push({
            name: def.name,
            description: def.description,
            extensionId: deriveExtensionIdFromToolName(def.name),
          })
        }
      }
    }
    const catalog = buildUnifiedSlashCatalog({
      ...activeProvider === undefined ? {} : { activeProvider },
      catalogRevision: slashCatalogRevision,
      cliCommands: commands,
      pluginTools,
    })
    return {
      ...catalog.provider === undefined ? {} : { provider: catalog.provider },
      ...cwd === undefined ? {} : { cwd },
      catalogRevision: catalog.catalogRevision,
      entries: catalog.entries,
      commands,
      toolDefs,
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-commands',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const sessionId = reqUrl.searchParams.get('sessionId')?.trim() ?? ''
      const snapshot = buildSessionSlashContext(sessionId)
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({
        ok: true,
        ...snapshot.provider === undefined ? {} : { provider: snapshot.provider },
        ...snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd },
        catalogRevision: snapshot.catalogRevision,
        entries: snapshot.entries,
        commands: snapshot.commands,
      }))
    },
  }), 'counter: cli commands route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-commands/resolve',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as {
          sessionId?: unknown
          selection?: Partial<SlashSelectionPayload> | null
        } | null
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const selection = body?.selection
        if (sessionId === '' || selection === undefined || selection === null || typeof selection !== 'object') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'sessionId and selection are required.' }))
          return
        }
        const snapshot = buildSessionSlashContext(sessionId)
        const resolved = resolveSlashSelection({
          selection: selection as SlashSelectionPayload,
          ...snapshot.provider === undefined ? {} : { activeProvider: snapshot.provider },
          catalogRevision: snapshot.catalogRevision,
          entries: snapshot.entries,
          getToolSchema: (toolName) => {
            const def = snapshot.toolDefs.get(toolName)
            if (def === undefined) return undefined
            try {
              return normalizeToolInputSchema(def.parameters)
            } catch {
              return undefined
            }
          },
          getPluginActions: (extensionId) => {
            const entry = snapshot.entries.find(item => item.kind === 'counter-plugin' && item.actionId === extensionId)
            return entry?.toolNames
          },
        })
        if (!resolved.ok) {
          const status = resolved.code === 'provider_changed' || resolved.code === 'invalid_scope'
            ? 409
            : resolved.code === 'unauthorized'
              ? 403
              : 404
          response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify(resolved))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          mode: resolved.mode,
          serializedText: resolved.serializedText,
          entry: resolved.entry,
          catalogRevision: snapshot.catalogRevision,
        }))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: cli commands resolve route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/context-pack',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as {
          projectId?: unknown
          sessionId?: unknown
          branchKey?: unknown
          taskId?: unknown
          phase?: unknown
          targetDir?: unknown
          writeScope?: unknown
          softBudgetTokens?: unknown
          hardBudgetTokens?: unknown
          deltaOnly?: unknown
        } | null
        const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : ''
        if (projectId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'projectId is required.' }))
          return
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const branchKey = typeof body?.branchKey === 'string' && body.branchKey.trim() !== ''
          ? body.branchKey.trim()
          : 'main'
        const previousManifest = sessionId !== ''
          ? contextDeliveryLedger.getManifest(sessionId, branchKey)
          : undefined
        const writeScope = Array.isArray(body?.writeScope)
          ? body.writeScope.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
          : undefined
        const pack = resolveDynamicContextPack(store, {
          projectId,
          ...typeof body?.taskId === 'string' && body.taskId.trim() !== '' ? { taskId: body.taskId.trim() } : {},
          ...typeof body?.phase === 'string' && body.phase.trim() !== '' ? { phase: body.phase.trim() } : {},
          ...typeof body?.targetDir === 'string' && body.targetDir.trim() !== '' ? { targetDir: body.targetDir.trim() } : {},
          ...writeScope === undefined ? {} : { writeScope },
          ...previousManifest === undefined ? {} : { previousManifest },
          ...typeof body?.softBudgetTokens === 'number' ? { softBudgetTokens: body.softBudgetTokens } : {},
          ...typeof body?.hardBudgetTokens === 'number' ? { hardBudgetTokens: body.hardBudgetTokens } : {},
        })
        if (sessionId !== '') contextDeliveryLedger.recordDelivery(sessionId, branchKey, pack)
        const formatted = formatDynamicContextPackPrompt(pack, { deltaOnly: body?.deltaOnly === true })
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, pack, formatted }))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: dynamic context pack route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/scheduler/evaluate',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as Partial<ScheduleDecisionInput> | null
        if (body === null || typeof body.projectId !== 'string' || body.projectId.trim() === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'projectId is required.' }))
          return
        }
        const evaluation = evaluateScheduleCandidates(body as ScheduleDecisionInput)
        scheduleRecorder.record(body.projectId, evaluation, body.sessionId)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, evaluation }))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: scheduler evaluate route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/scheduler/decisions',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const projectId = reqUrl.searchParams.get('projectId')?.trim() || undefined
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, decisions: scheduleRecorder.list(projectId) }))
    },
  }), 'counter: scheduler decisions route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/presets',
    handler: async (request, response) => {
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET') {
        const projectId = reqUrl.searchParams.get('projectId')?.trim() ?? ''
        if (projectId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'projectId is required.' }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, presets: listMountPresets(mountPresetsDir, projectId) }))
        return
      }
      if (request.method === 'POST') {
        try {
          const body = (await readJsonBody(request)) as {
            projectId?: unknown
            id?: unknown
            name?: unknown
            entries?: unknown
          } | null
          const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : ''
          const name = typeof body?.name === 'string' ? body.name.trim() : ''
          const entries = Array.isArray(body?.entries) ? body.entries as readonly MountPresetEntry[] : []
          if (projectId === '') {
            response.writeHead(400, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, error: 'projectId is required.' }))
            return
          }
          const preset = saveMountPreset(mountPresetsDir, projectId, {
            ...typeof body?.id === 'string' && body.id.trim() !== '' ? { id: body.id.trim() } : {},
            name,
            entries,
          })
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, preset }))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (request.method === 'DELETE') {
        const body = (await readJsonBody(request).catch(() => null)) as { projectId?: unknown; id?: unknown } | null
        const projectId = (typeof body?.projectId === 'string' ? body.projectId : reqUrl.searchParams.get('projectId') ?? '').trim()
        const id = (typeof body?.id === 'string' ? body.id : reqUrl.searchParams.get('id') ?? '').trim()
        if (projectId === '' || id === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'projectId and id are required.' }))
          return
        }
        const deleted = deleteMountPreset(mountPresetsDir, projectId, id)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, deleted }))
        return
      }
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
    },
  }), 'counter: mount presets route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/session-mounts/presets/apply',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as { sessionId?: unknown; presetId?: unknown } | null
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const presetId = typeof body?.presetId === 'string' ? body.presetId.trim() : ''
        const target = getLiveSessionOrAgent(sessionId)
        if (target === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Live session not found.' }))
          return
        }
        const preset = listMountPresets(mountPresetsDir, target.project.id).find(p => p.id === presetId)
        if (preset === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: `Mount preset "${presetId}" not found.` }))
          return
        }
        const current = getSessionMountsManifest(sessionId)
        const result = applyMountPresetToSession(current, {
          primaryRoot: target.projectRoot,
          preset,
        })
        if (result.applied.length > 0) saveSessionMountsManifest(target.session, result.manifest)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          revision: result.manifest.revision,
          applied: result.applied,
          skipped: result.skipped,
          mounts: result.manifest.mounts,
        }))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: apply mount preset route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/diagnostics/summary',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const sessionId = reqUrl.searchParams.get('sessionId')?.trim() || undefined
      const projectId = reqUrl.searchParams.get('projectId')?.trim() || undefined
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({
        ok: true,
        mcp: {
          activeTokens: mcpRegistry.activeTokenCount(),
          sessions: mcpRegistry.getDiagnostics(sessionId),
          timeline: mcpRegistry.getTimeline(sessionId),
        },
        asyncJobs: jobHub.listBySession(sessionId),
        mounts: sessionId !== undefined ? getSessionMountsManifest(sessionId) : undefined,
        contextPackEvidence: sessionId !== undefined ? contextDeliveryLedger.getEvidence(sessionId) : undefined,
        schedulerDecisions: scheduleRecorder.list(projectId),
        commandPathTelemetry: getCommandPathTelemetry(),
      }))
    },
  }), 'counter: unified diagnostics summary route')

  const deletePersistedSession = async (sessionId: string): Promise<{ deletedDirs: number }> => {
    const brandedId = brandString<Session['id']>(sessionId)

    const services = ctx as { get(name: string): unknown }
    const persistence = services.get('sessionPersistence') as { delete?(id: Session['id']): Promise<boolean> } | undefined
    if (persistence?.delete === undefined) throw new Error('Session storage does not support deletion.')
    const loop = services.get('agentLoop') as { disposeSession(id: Session['id']): Promise<void> } | undefined
    const workspace = services.get('workspaceRegistry') as { deleteSession(id: Session['id']): Promise<void> } | undefined
    const projections = services.get('sessionProjectionCache') as { delete(id: Session['id']): Promise<void> } | undefined
    // The owner's disposer drains the writer and detaches the live session used by reference search.
    mcpRegistry.revokeSession?.(sessionId)
    await loop?.disposeSession(brandedId)
    const sessions = services.get('sessions') as { get(id: Session['id']): Session | undefined } | undefined
    if (sessions?.get(brandedId) !== undefined || getLiveAgent(sessionId) !== undefined) {
      throw new Error('Session is still in use. Please retry deletion after it closes.')
    }
    const deletedDirs = await persistence.delete(brandedId) ? 1 : 0
    await projections?.delete(brandedId)
    await workspace?.deleteSession(brandedId)
    sessionVisibilitySeqs.delete(sessionId)
    publishedDesignsBySession.delete(sessionId)

    ;(ctx as { emit?(name: string, ...args: unknown[]): void }).emit?.('api-session/removed', sessionId)
    return { deletedDirs }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/sessions/delete',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as { sessionId?: unknown } | null
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '' || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Invalid sessionId.' }))
          return
        }
        const { deletedDirs } = await deletePersistedSession(sessionId)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, sessionId, deletedDirs }))
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: delete session route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/sessions/clear-archived',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      try {
        const workspaceRegistry = (ctx as { get(name: string): unknown }).get('workspaceRegistry') as {
          readonly archivedSessionIds?: readonly string[]
        } | undefined
        const archivedIds = [...(workspaceRegistry?.archivedSessionIds ?? [])]
        const deletedSessionIds: string[] = []
        for (const sessionId of archivedIds) {
          const id = sessionId.trim()
          if (id === '' || id.includes('/') || id.includes('\\') || id.includes('..')) continue
          await deletePersistedSession(id)
          deletedSessionIds.push(id)
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          deletedSessionIds,
          deletedCount: deletedSessionIds.length,
        }))
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: clear archived sessions route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/metrics/command-path',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Method not allowed' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, telemetry: getCommandPathTelemetry() }))
    },
  }), 'counter: command path telemetry route')

  return store
}
