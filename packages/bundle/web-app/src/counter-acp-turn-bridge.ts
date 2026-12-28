/**
 * Dedicated Track A native CLI projection bridge (`AcpTurnBridge`).
 * Treats the CLI as the owner of its own session/context/tools/compaction while Counter
 * projects inputs, native tool cards (`acp/tool-event`), and durable session bindings
 * (`counter/cli-binding`) directly onto the Counter session log — zero XML tool bridge,
 * zero text pollution inside `reasoning`, and zero split-brain session state.
 * @module @deepseek-ai/dsh-web-app/counter-acp-turn-bridge
 */

import { randomUUID } from 'node:crypto'
import type { AcpPermissionRequest, AcpSessionUpdate } from './counter-acp-session.ts'
import type { CliBindingRecord, CliToolEventRecord } from './counter-cli-driver.ts'

/** Map an ACP `tool_call` / `tool_call_update` payload into a durable `acp/tool-event` record. */
export function toCliToolEventRecord(
  update: AcpSessionUpdate,
  fallbackId = `acp-${randomUUID().slice(0, 10)}`,
): CliToolEventRecord {
  const status: CliToolEventRecord['status'] = update.toolStatus === 'completed'
    ? 'completed'
    : update.toolStatus === 'failed'
      ? 'failed'
      : update.toolStatus === 'in_progress'
        ? 'in_progress'
        : 'pending'
  const callId = update.toolCallId !== undefined && update.toolCallId.trim() !== ''
    ? update.toolCallId.trim()
    : fallbackId
  return {
    callId,
    ...update.toolKind === undefined ? {} : { kind: update.toolKind },
    ...update.toolName === undefined ? {} : { name: update.toolName },
    ...update.toolTitle === undefined ? {} : { title: update.toolTitle },
    ...update.toolCommand === undefined ? {} : { command: update.toolCommand },
    status,
    ...update.toolExitCode === undefined ? {} : { exitCode: update.toolExitCode },
    ...update.toolLocations !== undefined && update.toolLocations.length > 0
      ? { locations: update.toolLocations.map(l => ({ path: l.path, ...l.line === undefined ? {} : { line: l.line } })) }
      : {},
    ...update.toolContentText !== undefined && update.toolContentText.trim() !== ''
      ? { contentText: update.toolContentText.slice(0, 4_000) }
      : {},
    timestamp: Date.now(),
  }
}

/** Map a denied ACP `session/request_permission` into a durable `denied` tool card record. */
export function toDeniedToolEventRecord(
  request: AcpPermissionRequest,
  roleId: string,
  modeId: string,
): CliToolEventRecord {
  const callId = request.toolCallId !== undefined && request.toolCallId.trim() !== ''
    ? request.toolCallId.trim()
    : `acp-denied-${randomUUID().slice(0, 10)}`
  return {
    callId,
    ...request.toolKind === undefined ? {} : { kind: request.toolKind },
    name: request.toolName,
    ...request.toolTitle === undefined ? {} : { title: request.toolTitle },
    status: 'denied',
    contentText: `Permission denied by Counter policy (role=${roleId}, mode=${modeId}).`,
    timestamp: Date.now(),
  }
}

const CLI_OVERLAPPING_PROMPT_PATTERNS: readonly RegExp[] = [
  /^Use the read tool\b/iu,
  /^Read an existing file before overwriting it with write\b/iu,
  /^Read a file before editing it unless you just created or edited it\b/iu,
  /^Prefer apply_patch over separate edit calls\b/iu,
  /^Use the glob tool\b/iu,
  /^Use the grep tool\b/iu,
]

/**
 * Strip DSH tool guidance paragraphs that duplicate a native CLI's own built-in
 * file/search/edit tools. Applied strictly on native ACP CLI turns (never API turns).
 */
export function stripCliOverlappingSystemSections(text: string): string {
  return text
    .split(/\n{2,}/u)
    .filter((block) => {
      const firstLine = block.trim()
      return !CLI_OVERLAPPING_PROMPT_PATTERNS.some(re => re.test(firstLine))
    })
    .join('\n\n')
    .trim()
}

/** Build a compact, non-intrusive system instruction append for native ACP/CLI turns. */
export function buildNativeAcpSystemPromptAppend(
  systemParts: readonly string[],
  options: { readonly mcpAttached?: boolean; readonly mcpServerName?: string; readonly worker?: boolean; readonly atlas?: boolean } = {},
): string {
  const cleaned = systemParts
    .map(part => stripCliOverlappingSystemSections(part))
    .filter(part => part !== '')
  const mcpAttached = options.mcpAttached !== false
  if (mcpAttached && (options.atlas || options.worker)) {
    return [...cleaned, options.atlas
      ? `Read-only Atlas. Prefer native file reads for known paths. Use ${options.mcpServerName ?? 'counter'} atlas_query for discovery or cross-folder facts. Return evidence directly. Never delegate or edit.`
      : `Complete your assigned scope directly. Counter tools are on ${options.mcpServerName ?? 'counter'}. Do not delegate or switch roles. Respect the assigned folder permissions.`,
    ].join('\n\n')
  }
  const runtimeLines = mcpAttached
    ? [
      'Counter Native ACP + HTTP MCP runtime:',
      '- You are executing directly inside the real project workspace with your native file/search/shell tools.',
      '- Counter core governance, Timeline, UI Design, Atlas, Flow, subagent, switch_role, and ask_user_question tools are mounted directly via the `counter` HTTP MCP server (invoke them directly or via `call_mcp_tool` when lazy-loaded by your CLI).',
      '- Use native tools for known files. For broad code searches and cross-module tracing, ask Counter atlas first. Answer from its evidence. Read only missing details or files you will edit.',
      '- Run tests/builds via Counter run_command from the start, without outputMode. Use native tools for edits. Do not retry denied operations via other tools.',
      '- A running job delivers once automatically. Continue independent work or end the turn. Do not poll, resubmit, or claim success early.',
      '- Extension and installed plugin tools are lazy-loaded to save context: call `counter_plugin_list` (with `includeSchema: true` for matched names) and then `counter_plugin_call`.',
      '- All Counter Timeline gates (including reading `design-language-*` via `timeline_read` before editing UI files) apply equally when editing with your native CLI tools.',
      '- Do NOT emit `<counter_tool_call>` XML tags; invoke your native tools and `counter` MCP tools directly.',
    ]
    : [
      'Counter Native CLI runtime (MCP disabled for this backend):',
      '- You are executing directly inside the real project workspace with your native file/search/shell tools.',
      '- Counter HTTP MCP tools are not attached to this CLI session; do NOT call Counter MCP tools or emit `<counter_tool_call>` XML tags.',
    ]
  return [
    ...cleaned,
    runtimeLines.join('\n'),
  ].join('\n\n')
}

function parseCliBindingEvent(
  ev: { readonly type: string; readonly data?: unknown } | undefined,
  provider: string,
): CliBindingRecord | undefined {
  if (ev?.type !== 'counter/cli-binding') return undefined
  const rec = ev.data as Partial<CliBindingRecord> | undefined
  if (rec === undefined || rec.provider !== provider || typeof rec.cliSessionId !== 'string') return undefined
  const lastTurnId = typeof rec.lastTurnId === 'string' && rec.lastTurnId.trim() !== '' ? rec.lastTurnId.trim() : undefined
  return {
    provider: rec.provider,
    cliSessionId: rec.cliSessionId,
    track: rec.track === 'native-acp' ? 'native-acp' : 'xml-bridge',
    lastSyncedSeq: typeof rec.lastSyncedSeq === 'number' ? rec.lastSyncedSeq : -1,
    ...lastTurnId === undefined ? {} : { lastTurnId },
    ...typeof rec.contextUsedTokens === 'number' ? { contextUsedTokens: rec.contextUsedTokens } : {},
    updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
  }
}

/**
 * Read the latest `counter/cli-binding` event owned by the current session (at index >= `inheritedEventCount`).
 * Skipping the fork-inherited prefix prevents forked child sessions from hijacking their parent's live `cliSessionId`.
 */
export function findLatestCliBinding(
  events: readonly { readonly type: string; readonly data?: unknown }[],
  provider: string,
  inheritedEventCount = 0,
): CliBindingRecord | undefined {
  const floor = Math.max(0, inheritedEventCount)
  for (let i = events.length - 1; i >= floor; i -= 1) {
    const parsed = parseCliBindingEvent(events[i], provider)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * Read the latest `counter/cli-binding` inside a rewind child's inherited prefix `[0, inheritedEventCount)`.
 * Used solely for safe cut-point verification (never for resuming the parent's live session directly).
 */
export function findInheritedCliBinding(
  events: readonly { readonly type: string; readonly data?: unknown }[],
  provider: string,
  inheritedEventCount = 0,
): CliBindingRecord | undefined {
  const ceiling = Math.min(events.length, Math.max(0, inheritedEventCount))
  for (let i = ceiling - 1; i >= 0; i -= 1) {
    const parsed = parseCliBindingEvent(events[i], provider)
    if (parsed !== undefined) return parsed
  }
  return undefined
}
