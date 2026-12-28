/**
 * Closed capability catalog for Counter Flow roles. A role's `tools` entries name
 * capabilities from this catalog; the Host derives each agent's tool whitelist,
 * preset family, and context injections from them.
 * @module @counter/project/flow-capabilities
 */

import type { FlowRoleKind } from './types.ts'
import type { FlowRoleSpec } from './store.ts'

/** Read-only Atlas operations that inspect project files without an LLM subagent. */
export const COUNTER_ATLAS_READ_OPS = [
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

/** One read-only Atlas operation name. */
export type CounterAtlasReadOp = (typeof COUNTER_ATLAS_READ_OPS)[number]

/** Capabilities available to the Main orchestrator role. */
export const COUNTER_MAIN_CAPABILITIES = [
  'fs',
  'shell',
  'git',
  'ui-design',
  'web',
  'project.applyChange',
  'flow.revise',
  'flow.delegate',
  'flow.parallel',
  'atlas.query',
] as const

/** Capabilities available to specialist roles. */
export const COUNTER_SPECIALIST_CAPABILITIES = [
  'flow.delegate',
  'flow.parallel',
  'atlas.query',
  'fs',
  'shell',
  'git',
  'ui-design',
  'plugin',
  'web',
] as const

/** Capabilities available to the Atlas role. */
export const COUNTER_ATLAS_CAPABILITIES = [
  ...COUNTER_ATLAS_READ_OPS,
  'atlas.read',
] as const

/** Every capability name accepted in Flow role tool lists. */
export const COUNTER_FLOW_CAPABILITIES = [
  ...new Set<string>([
    ...COUNTER_MAIN_CAPABILITIES,
    ...COUNTER_SPECIALIST_CAPABILITIES,
    ...COUNTER_ATLAS_CAPABILITIES,
  ]),
] as const

const MAIN_SET = new Set<string>(COUNTER_MAIN_CAPABILITIES)
const SPECIALIST_SET = new Set<string>(COUNTER_SPECIALIST_CAPABILITIES)
const ATLAS_SET = new Set<string>(COUNTER_ATLAS_CAPABILITIES)
const ATLAS_READ_SET = new Set<string>(COUNTER_ATLAS_READ_OPS)

/** Main-only capabilities a specialist or Atlas role may never declare. */
export const COUNTER_MAIN_ONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  'project.applyChange',
  'flow.revise',
])

/**
 * Normalize and validate one role's capability list.
 * @param role - Role kind and declared tool capability labels.
 * @returns Trimmed, de-duplicated capability labels in declared order.
 * @throws Error when a capability is unknown or not allowed for the role kind.
 */
export function normalizeFlowRoleCapabilities(role: Pick<FlowRoleSpec, 'kind' | 'roleId' | 'tools'>): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of role.tools) {
    const capability = raw.trim()
    if (capability === '') {
      throw new Error(`Role "${role.roleId}" declares an empty capability label`)
    }
    if (seen.has(capability)) continue
    seen.add(capability)
    if (!isDeclaredCapability(capability)) {
      throw new Error(
        `Role "${role.roleId}" declares unknown capability "${capability}". `
        + `Allowed capabilities: ${allowedCapabilitiesForKind(role.kind).join(', ')}.`,
      )
    }
    if (!isCapabilityAllowedForKind(role.kind, capability)) {
      throw new Error(
        `Role "${role.roleId}" (${role.kind}) cannot declare capability "${capability}". `
        + `Allowed capabilities for ${role.kind}: ${allowedCapabilitiesForKind(role.kind).join(', ')}.`,
      )
    }
    normalized.push(capability)
  }
  return normalized
}

function isDeclaredCapability(capability: string): boolean {
  return MAIN_SET.has(capability) || SPECIALIST_SET.has(capability) || ATLAS_SET.has(capability)
}

function isCapabilityAllowedForKind(kind: FlowRoleKind, capability: string): boolean {
  if (kind === 'main') return MAIN_SET.has(capability)
  if (kind === 'atlas') return ATLAS_SET.has(capability)
  return SPECIALIST_SET.has(capability)
}

/**
 * Capability labels accepted for a role kind.
 * @param kind - Flow role kind.
 * @returns Closed list of accepted capability labels.
 */
export function allowedCapabilitiesForKind(kind: FlowRoleKind): readonly string[] {
  if (kind === 'main') return COUNTER_MAIN_CAPABILITIES
  if (kind === 'atlas') return COUNTER_ATLAS_CAPABILITIES
  return COUNTER_SPECIALIST_CAPABILITIES
}

/**
 * Test whether a role declares a capability label.
 * @param role - Role whose tools list is checked.
 * @param capability - Capability label to find.
 * @returns True when the role declares the capability.
 */
export function roleHasCapability(
  role: Pick<FlowRoleSpec, 'tools'>,
  capability: string,
): boolean {
  return role.tools.includes(capability)
}

/**
 * Derive the read-only operations an Atlas role may call.
 * @param tools - Atlas role capability labels.
 * @returns Allowed operations in catalog order; `atlas.read` admits every read-only operation.
 */
export function atlasOperationsForCapabilities(tools: readonly string[]): CounterAtlasReadOp[] {
  if (tools.includes('atlas.read')) return [...COUNTER_ATLAS_READ_OPS]
  const allowed = new Set(tools)
  return COUNTER_ATLAS_READ_OPS.filter(op => allowed.has(op))
}

/**
 * Test whether a capability label names an Atlas atomic read operation.
 * @param capability - Raw capability label.
 * @returns True for one of the read-only Atlas operation names.
 */
export function isAtlasReadCapability(capability: string): capability is CounterAtlasReadOp {
  return ATLAS_READ_SET.has(capability)
}
