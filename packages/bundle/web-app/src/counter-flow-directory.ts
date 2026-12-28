import type { AIBindingRecord, FlowStateSnapshot } from '@counter/project'

/** Model-facing directory. Actual routing and history stay with the host. */
export function flowDirectory(
  flow: FlowStateSnapshot,
  bindingFor: (roleId: string) => AIBindingRecord | undefined = id => flow.bindings[id],
) {
  const roles = flow.roles.map(({ roleId, kind, name, responsibility }) => {
    const binding = bindingFor(roleId)
    const modelSummary = binding?.provider && binding.model
      ? [binding.provider, binding.model, binding.reasoningEffort].filter(Boolean).join(' / ')
      : 'current model'
    return { roleId, kind, name, responsibility, modelSummary }
  })
  return { currentVersion: flow.currentVersion, roles }
}

export const FLOW_READ_DESCRIPTION = 'Look up current Flow role IDs, specialties and models when needed. Request detail for history.'
