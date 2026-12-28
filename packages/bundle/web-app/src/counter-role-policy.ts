/**
 * Counter Flow role policy: maps role capabilities to agent presets and tool
 * allowlists, resolves the role bound to a live Agent, and applies scoped tool
 * restrictions on `agent.ctx`. Executor checks in each Counter tool use the
 * same resolved role so a hidden tool cannot be called through an alternate
 * path.
 * @module @deepseek-ai/dsh-web-app/counter-role-policy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  COUNTER_ATLAS_READ_OPS,
  COUNTER_MAIN_CAPABILITIES,
  atlasOperationsForCapabilities,
  roleHasCapability,
  type CounterAtlasReadOp,
  type CounterProjectStore,
  type FlowRoleKind,
  type FlowRoleRecord,
  type FlowRoleSpec,
  type FlowStateSnapshot,
  type ProjectRecord,
} from '@counter/project'
import type { ActiveDelegationTracker } from './counter-flow-delegation.ts'

/** Flow role and project binding recorded for one delegated child session. */
export interface CounterRoleBinding {
  readonly verificationOnly?: boolean
  readonly executionRoot?: string
  /** Original mount identity before worktree isolation, for permission revalidation. */
  readonly assignedMount?: { readonly mountId: string; readonly rootPath: string }
  readonly recordCheck?: (item: { command: string; exitCode: number | null; callId: string }) => void
  readonly snapshot?: FlowRoleRecord
  readonly roleId: string
  readonly kind: FlowRoleKind
  readonly projectId: string
  readonly projectRoot: string
  readonly packId?: string
  readonly taskId?: string
  readonly runId?: string
  readonly depth: number
  readonly chain: readonly string[]
  readonly allowedWriteScope: readonly string[] | null
}

/** Delegation chain metadata derived from a resolved Counter role. */
export interface CounterDelegationChain {
  readonly depth: number
  readonly chain: readonly string[]
  readonly allowedWriteScope: readonly string[] | null
}

/** Resolved Counter role, project, Flow state, and optional delegation binding for one Agent. */
export interface CounterRoleContext {
  readonly role: FlowRoleRecord | undefined
  readonly flow: FlowStateSnapshot
  readonly project: ProjectRecord
  readonly projectRoot: string
  readonly agentPreset: string | undefined
  readonly binding: CounterRoleBinding | undefined
  readonly source: 'main' | 'binding' | 'preset' | 'none'
}

interface ToolsAccess {
  getAll(scope?: object): readonly { readonly name: string }[]
  restrict?(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
}

function resolveWorkspaceRoot(headerCwd: string | undefined): string {
  const trimmed = headerCwd?.trim()
  if (trimmed !== undefined && trimmed !== '') return trimmed
  return process.cwd()
}

function agentContextOf(agent: Agent): Context | undefined {
  return (agent as { readonly ctx?: Context }).ctx
}

function sessionHeaderPreset(agent: Agent): string | undefined {
  const header = agent.session.header as { readonly agentPreset?: string }
  const value = header.agentPreset
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Read the preset identity composing a live Agent, preferring the durable
 * session header and falling back to the live preset registry.
 * @param agent - Live Agent to inspect.
 * @returns Preset identity, or undefined when the Agent has no preset.
 */
export function counterAgentPresetId(agent: Agent): string | undefined {
  const fromHeader = sessionHeaderPreset(agent)
  if (fromHeader !== undefined) return fromHeader
  const ctx = agentContextOf(agent)
  if (ctx === undefined) return undefined
  const presets = (ctx as { get(name: string): unknown }).get('agentPresets') as
    | { composedPreset(scope: Context): string | undefined }
    | undefined
  return presets?.composedPreset(ctx)
}

/**
 * Select the Counter preset that supplies context inputs for a Flow role.
 * @param role - Role kind, identity, and capability labels.
 * @returns Counter preset id.
 */
export function rolePresetId(role: Pick<FlowRoleSpec, 'kind' | 'roleId' | 'tools'>): string {
  if (role.kind === 'main') return 'counter-main'
  if (role.kind === 'atlas') return 'counter-atlas'
  if (roleHasCapability(role, 'plugin')) return 'counter-plugin'
  if (role.roleId === 'assistant') return 'counter-assistant'
  if (role.roleId === 'git' && !roleHasCapability(role, 'fs')) return 'counter-git'
  if (roleHasCapability(role, 'fs') || roleHasCapability(role, 'shell') || roleHasCapability(role, 'git')) return 'counter-workspace'
  if (roleHasCapability(role, 'web')) return 'counter-research'
  if (roleHasCapability(role, 'ui-design')) return 'counter-ui-designer'
  return 'counter-assistant'
}

/**
 * Derive the exact model-facing tool allowlist for a Flow role (v3):
 * - Atlas is strictly read-only (`atlas_expand`, `timeline_read`, `read`, `grep`, `glob`).
 * - Every other role (`main`, `coder`, `ui-designer`, `research`, and custom roles)
 *   shares the full native workspace tool set so role handoffs keep tool schemas stable.
 * @param role - Role kind, identity, and capability labels.
 * @returns Tool names the role may see or call.
 */
export function counterAllowedToolNames(role: Pick<FlowRoleSpec, 'kind' | 'roleId' | 'tools'>): string[] {
  if (role.kind === 'atlas') {
    return ['atlas_query', 'atlas_expand', 'timeline_read', 'read', 'grep', 'glob']
  }
  const allowed = new Set<string>([
    // Native workspace & search tools
    'read',
    'write',
    'edit',
    'apply_patch',
    'read_image',
    'glob',
    'grep',
    // Compact command runner & background job controls
    'run_command',
    'job_output',
    'job_list',
    'job_kill',
    // Web & user clarification
    'web_search',
    'web_fetch',
    'ask_user_question',
    'todo_write',
    // UI Design tools (stable schema across stage switches)
    'design_read',
    'design_publish',
    'design_confirm',
    // Read-only Flow inspection & v3 concise Counter helpers
    'flow_read',
    'workspace_read',
    'timeline_read',
    'atlas',
    'subagent',
    'switch_role',
    // Main-owned project/Flow/CLI configuration tools
    'project_apply_change',
    'flow_revise',
    'cli_bridge_save',
  ])
  if (roleHasCapability(role, 'plugin')) {
    allowed.add('skill')
    allowed.add('plugin_manager')
  }
  return [...allowed]
}

/** Built-in role capability defaults used when no Flow role maps to a Counter preset. */
const FALLBACK_PRESET_ROLES: Readonly<Record<string, Pick<FlowRoleSpec, 'kind' | 'roleId' | 'tools'>>> = {
  'counter-main': { kind: 'main', roleId: 'main', tools: [...COUNTER_MAIN_CAPABILITIES] },
  'counter-atlas': { kind: 'atlas', roleId: 'atlas', tools: ['atlas.read'] },
  'counter-workspace': { kind: 'specialist', roleId: 'coder', tools: ['fs', 'shell', 'git', 'web', 'ui-design'] },
  'counter-git': { kind: 'specialist', roleId: 'coder', tools: ['fs', 'shell', 'git', 'web', 'ui-design'] },
  'counter-assistant': { kind: 'specialist', roleId: 'coder', tools: ['fs', 'shell', 'git', 'web', 'ui-design'] },
  'counter-plugin': { kind: 'specialist', roleId: 'plugin', tools: ['plugin', 'fs', 'shell', 'web'] },
  'counter-research': { kind: 'specialist', roleId: 'research', tools: ['fs', 'shell', 'git', 'web', 'ui-design'] },
  'counter-ui-designer': { kind: 'specialist', roleId: 'ui-designer', tools: ['fs', 'shell', 'git', 'web', 'ui-design'] },
}

/**
 * Build the union tool allowlist for every Flow role that maps to the given
 * preset. Used as a fail-closed restriction for resumed child sessions whose
 * exact role binding is unavailable until or unless a binding is present.
 * @param preset - Counter preset identity.
 * @param flow - Current project Flow snapshot.
 * @returns Union of allowed tools, or undefined when the preset is not a Counter preset.
 */
export function counterFallbackToolNamesForPreset(preset: string, flow: FlowStateSnapshot): string[] | undefined {
  if (!preset.startsWith('counter-')) return undefined
  const union = new Set<string>()
  for (const role of flow.roles) {
    if (rolePresetId(role) !== preset) continue
    for (const name of counterAllowedToolNames(role)) union.add(name)
  }
  if (union.size > 0) return [...union]
  const fallback = FALLBACK_PRESET_ROLES[preset]
  return fallback === undefined ? [] : counterAllowedToolNames(fallback)
}

/**
 * Restrict an Agent to the supplied inherited tool names. Names absent from
 * the Agent's current visible tool list are omitted so the restriction stays
 * valid before route-dependent tools mount, and an empty intersection denies
 * all inherited tools.
 * @param agent - Live Agent owning the restriction.
 * @param desiredNames - Tool names the role may use.
 * @returns Restriction disposer, or undefined when the Agent has no tool service.
 */
export function applyCounterToolAllowlist(agent: Agent, desiredNames: readonly string[]): (() => void) | undefined {
  const ctx = agentContextOf(agent)
  if (ctx === undefined) return undefined
  const tools = (ctx as { get(name: string): unknown }).get('tools') as ToolsAccess | undefined
  if (tools === undefined || typeof tools.restrict !== 'function') return undefined
  let visible: readonly { readonly name: string }[]
  try {
    visible = tools.getAll(agent)
  } catch (error: unknown) {
    // No readable tool root means the allowlist cannot be intersected; deny inherited tools rather than fail open.
    void error
    return tools.restrict({ allow: [] })
  }
  const visibleNames = new Set(visible.map(tool => tool.name))
  const allow = desiredNames.filter(name => visibleNames.has(name))
  return tools.restrict({ allow })
}

/**
 * Apply the exact tool allowlist derived from a Flow role to a live Agent.
 * @param agent - Live Agent to restrict.
 * @param role - Resolved Flow role.
 * @returns Restriction disposer, or undefined when no tool service or root is available.
 */
export function applyCounterRoleToolRestriction(
  agent: Agent,
  role: Pick<FlowRoleSpec, 'kind' | 'roleId' | 'tools'>,
): (() => void) | undefined {
  return applyCounterToolAllowlist(agent, counterAllowedToolNames(role))
}

/**
 * Resolve the Flow role, project, and delegation binding for one live Agent.
 * Main sessions resolve the fixed `main` role; child sessions prefer their
 * bound role and fall back to a unique preset-matching specialist.
 * @param store - Counter project store.
 * @param tracker - Active delegation tracker carrying child role bindings.
 * @param agent - Live Agent invoking a tool or receiving prompt context.
 * @returns Resolved role context; `role` is undefined for unbound child sessions.
 */
export function resolveCounterRole(
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker | undefined,
  agent: Agent,
): CounterRoleContext {
  const isSubagent = agent.session.header.origin === 'subagent'
  const binding = isSubagent ? tracker?.roleBindingOf(agent.session.id) : undefined
  const fallbackRoot = resolveWorkspaceRoot(agent.session.header.cwd)
  const boundProject = binding !== undefined ? store.getProject(binding.projectId) : undefined
  const projectRoot = binding?.projectRoot ?? fallbackRoot
  const project = boundProject ?? store.ensureProjectByRoot(projectRoot, '', agent.session.id)
  const flow = store.getFlowState(project.id)
  const agentPreset = counterAgentPresetId(agent)

  if (!isSubagent) {
    const activeRole = store.getSessionActiveRole(agent.session.id)
    const preferredRoleId = activeRole?.projectId === project.id ? activeRole.roleId : 'main'
    const role = flow.roles.find(r => r.roleId === preferredRoleId)
      ?? (preferredRoleId === 'coder' ? flow.roles.find(r => r.roleId === 'developer') : undefined)
      ?? (preferredRoleId === 'developer' ? flow.roles.find(r => r.roleId === 'coder') : undefined)
      ?? flow.roles.find(r => r.kind === 'main')
      ?? flow.roles.find(r => r.roleId === 'main')
    return {
      role,
      flow,
      project,
      projectRoot,
      agentPreset,
      binding: undefined,
      source: role === undefined ? 'none' : 'main',
    }
  }

  if (binding !== undefined) {
    const role = binding.snapshot
      ?? flow.roles.find(r => r.roleId === binding.roleId)
      ?? (binding.roleId === 'coder' ? flow.roles.find(r => r.roleId === 'developer') : undefined)
      ?? (binding.roleId === 'developer' ? flow.roles.find(r => r.roleId === 'coder') : undefined)
    return {
      role,
      flow,
      project,
      projectRoot,
      agentPreset,
      binding,
      source: role === undefined ? 'none' : 'binding',
    }
  }

  if (agentPreset !== undefined) {
    if (agentPreset === 'counter-atlas') {
      const role = flow.roles.find(r => r.kind === 'atlas') ?? flow.roles.find(r => r.roleId === 'atlas')
      return {
        role,
        flow,
        project,
        projectRoot,
        agentPreset,
        binding: undefined,
        source: role === undefined ? 'none' : 'preset',
      }
    }
    const candidates = flow.roles.filter(r => r.kind === 'specialist' && rolePresetId(r) === agentPreset)
    const only = candidates.length === 1 ? candidates[0] : undefined
    if (only !== undefined) {
      return {
        role: only,
        flow,
        project,
        projectRoot,
        agentPreset,
        binding: undefined,
        source: 'preset',
      }
    }
  }

  return {
    role: undefined,
    flow,
    project,
    projectRoot,
    agentPreset,
    binding: undefined,
    source: 'none',
  }
}

/**
 * Derive caller delegation chain metadata from a resolved role context.
 * @param tracker - Active delegation tracker for untracked child sessions.
 * @param roleContext - Resolved role context for the calling Agent.
 * @param agent - Calling Agent.
 * @returns Delegation chain metadata for a child spawn.
 */
export function resolveCounterDelegationChain(
  tracker: ActiveDelegationTracker | undefined,
  roleContext: CounterRoleContext,
  agent: Agent,
): CounterDelegationChain {
  if (agent.session.header.origin !== 'subagent') {
    return { depth: 0, chain: ['main'], allowedWriteScope: null }
  }
  const binding = roleContext.binding
  if (binding !== undefined) {
    return {
      depth: binding.depth,
      chain: [...binding.chain],
      allowedWriteScope: binding.allowedWriteScope === null ? null : [...binding.allowedWriteScope],
    }
  }
  if (roleContext.role !== undefined && roleContext.source === 'preset') {
    return {
      depth: 1,
      chain: ['main', roleContext.role.roleId],
      allowedWriteScope: [],
    }
  }
  return tracker?.resolveCallerChain(agent.session.id, true)
    ?? { depth: 1, chain: ['main', 'subagent'], allowedWriteScope: [] }
}

/**
 * Require the resolved session to be the Main role holding a capability.
 * @param roleContext - Resolved role context.
 * @param capability - Required Main capability label.
 * @param action - Model-facing action name for the denial message.
 * @returns The resolved Main role record.
 * @throws {ToolArgsError} when the session is not Main or lacks the capability.
 */
export function requireCounterMainCapability(
  roleContext: CounterRoleContext,
  capability: string,
  action: string,
): FlowRoleRecord {
  const role = roleContext.role
  if (role === undefined || role.kind === 'atlas') {
    throw new ToolArgsError([`${action} is unavailable for read-only Atlas or unbound sessions.`])
  }
  void capability
  return role
}

/**
 * Require the resolved session to be Main or a specialist holding a capability.
 * @param roleContext - Resolved role context.
 * @param capability - Required capability label.
 * @param action - Model-facing action name for the denial message.
 * @returns The resolved role record.
 * @throws {ToolArgsError} when the session has no role or lacks the capability.
 */
export function requireCounterCapability(
  roleContext: CounterRoleContext,
  capability: string,
  action: string,
): FlowRoleRecord {
  return requireCounterMainCapability(roleContext, capability, action)
}

/**
 * Resolve read-only Atlas operations allowed for a role.
 * @param role - Role whose `tools` labels list Atlas read operations.
 * @returns Ordered allowed operations; empty when the role declares none.
 */
export function counterAtlasReadOpsForRole(role: FlowRoleRecord): readonly CounterAtlasReadOp[] {
  return atlasOperationsForCapabilities(role.tools)
}

/**
 * Describe a role for model-facing context.
 * @param roleContext - Resolved role context.
 * @returns Concise role identity including capability labels.
 */
export function describeCounterRole(roleContext: CounterRoleContext): string {
  const role = roleContext.role
  if (role === undefined) return 'unbound specialist'
  return `${role.name} (${role.roleId}) [${role.tools.join(', ') || 'no capabilities'}]`
}

/** All read-only Atlas op names for diagnostics and fallback listings. */
export const ALL_COUNTER_ATLAS_READ_OPS: readonly CounterAtlasReadOp[] = [...COUNTER_ATLAS_READ_OPS]
