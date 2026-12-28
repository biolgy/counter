/**
 * Source-preserving unified slash routing for Counter Host.
 * Keeps CLI-native commands and Counter extension/plugin entries strictly scoped
 * to their owner, current session, and live provider — preventing silent
 * cross-owner fallback or full-catalog `counter_plugin_list` scans.
 * @module @deepseek-ai/dsh-web-app/counter-slash-router
 */

/** Category of one entry in the unified session-scoped slash catalog. */
export type SlashEntryKind = 'cli-command' | 'counter-tool' | 'counter-plugin'

/** Owner namespace responsible for executing a slash catalog entry. */
export type SlashEntryOwner = 'cli' | 'counter'

/** One session-scoped entry returned by `GET /api/counter/cli-commands`. */
export interface SlashCatalogEntry {
  readonly id: string
  readonly kind: SlashEntryKind
  readonly owner: SlashEntryOwner
  readonly scope: 'current-session'
  readonly name: string
  readonly actionId: string
  readonly label: string
  readonly description?: string
  readonly provider?: string
  readonly extensionId?: string
  readonly toolNames?: readonly string[]
}

/** Source-preserving selection payload submitted to `POST /api/counter/cli-commands/resolve`. */
export interface SlashSelectionPayload {
  readonly scope: 'current-session'
  readonly owner: SlashEntryOwner
  readonly kind: SlashEntryKind
  readonly provider?: string
  readonly extensionId?: string
  readonly actionId: string
  readonly catalogRevision?: number
}

/** Result of resolving a selected slash entry against the live session catalog. */
export type SlashResolveResult =
  | {
    readonly ok: true
    readonly mode: 'cli-native' | 'counter-tool' | 'counter-plugin'
    readonly serializedText: string
    readonly entry: SlashCatalogEntry
  }
  | {
    readonly ok: false
    readonly code: 'invalid_scope' | 'provider_changed' | 'not_found' | 'unauthorized'
    readonly error: string
  }

/** CLI command input used to construct the unified slash catalog. */
export interface SlashCliCommandInput {
  readonly name: string
  readonly description?: string
  readonly provider: string
}

/** Counter plugin/extension tool input used to construct the unified slash catalog. */
export interface SlashPluginToolInput {
  readonly name: string
  readonly description?: string
  readonly extensionId?: string
}

/** Default host-owned slash commands filtered out of CLI-native listings to prevent collisions. */
export const DEFAULT_EXCLUDED_CLI_COMMANDS = new Set<string>([
  'compact',
  'clear',
  'new',
  'help',
  'status',
  'stop',
])

/**
 * Derive a deterministic extension/plugin identifier from a Counter tool name.
 * Supports `mcp__<ext>__<action>`, `<ext>:<action>`, and `<ext>_<action>` naming conventions.
 */
export function deriveExtensionIdFromToolName(toolName: string): string {
  const trimmed = toolName.trim()
  if (trimmed === '') return 'counter'
  const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__.+$/u.exec(trimmed)
  if (mcpMatch?.[1] !== undefined && mcpMatch[1] !== '') return mcpMatch[1]
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx > 0) return trimmed.slice(0, colonIdx)
  const underscoreIdx = trimmed.indexOf('_')
  if (underscoreIdx > 0) return trimmed.slice(0, underscoreIdx)
  return 'counter'
}

/**
 * Build a unified, source-preserving slash catalog for one active session.
 */
export function buildUnifiedSlashCatalog(input: {
  readonly activeProvider?: string
  readonly catalogRevision: number
  readonly cliCommands: readonly SlashCliCommandInput[]
  readonly pluginTools: readonly SlashPluginToolInput[]
  readonly excludedCliCommands?: ReadonlySet<string>
}): {
  readonly provider?: string
  readonly catalogRevision: number
  readonly entries: readonly SlashCatalogEntry[]
} {
  const excluded = input.excludedCliCommands ?? DEFAULT_EXCLUDED_CLI_COMMANDS
  const entries: SlashCatalogEntry[] = []
  const seenCli = new Set<string>()

  for (const cmd of input.cliCommands) {
    const name = cmd.name.trim()
    if (name === '') continue
    if (excluded.has(name.toLowerCase())) continue
    if (input.activeProvider !== undefined && cmd.provider !== input.activeProvider) continue
    const dedupeKey = `${cmd.provider}::${name}`
    if (seenCli.has(dedupeKey)) continue
    seenCli.add(dedupeKey)
    const desc = cmd.description?.trim()
    entries.push({
      id: `cli:${cmd.provider}:${name}`,
      kind: 'cli-command',
      owner: 'cli',
      scope: 'current-session',
      name,
      actionId: name,
      label: `/${name}`,
      provider: cmd.provider,
      ...desc === undefined || desc === '' ? {} : { description: desc },
    })
  }

  const toolsByExtension = new Map<string, string[]>()
  const seenTools = new Set<string>()
  for (const tool of input.pluginTools) {
    const name = tool.name.trim()
    if (name === '' || seenTools.has(name)) continue
    seenTools.add(name)
    const extensionId = tool.extensionId?.trim() || deriveExtensionIdFromToolName(name)
    const list = toolsByExtension.get(extensionId) ?? []
    list.push(name)
    toolsByExtension.set(extensionId, list)
    const desc = tool.description?.trim()
    entries.push({
      id: `counter:tool:${name}`,
      kind: 'counter-tool',
      owner: 'counter',
      scope: 'current-session',
      name,
      actionId: name,
      label: `/${name}`,
      extensionId,
      ...desc === undefined || desc === '' ? {} : { description: desc },
    })
  }

  for (const [extensionId, toolNames] of toolsByExtension) {
    if (toolNames.length < 2) continue
    const preview = toolNames.slice(0, 4).join(', ')
    const suffix = toolNames.length > 4 ? `, +${String(toolNames.length - 4)}` : ''
    entries.push({
      id: `counter:plugin:${extensionId}`,
      kind: 'counter-plugin',
      owner: 'counter',
      scope: 'current-session',
      name: extensionId,
      actionId: extensionId,
      label: `/${extensionId}`,
      extensionId,
      toolNames,
      description: `${String(toolNames.length)} actions (${preview}${suffix})`,
    })
  }

  return {
    ...input.activeProvider === undefined ? {} : { provider: input.activeProvider },
    catalogRevision: input.catalogRevision,
    entries,
  }
}

function formatSchemaHint(schema: Record<string, unknown> | undefined): string {
  if (schema === undefined) return ''
  try {
    const json = JSON.stringify(schema)
    if (json === '{}' || json === '') return ''
    const compact = json.length > 1_200 ? `${json.slice(0, 1_200)}...` : json
    return ` Schema: ${compact}`
  } catch {
    return ''
  }
}

/**
 * Resolve one user-selected slash payload strictly against its owning namespace.
 * Never falls back across CLI and Counter owners when the target is missing or stale.
 */
export function resolveSlashSelection(input: {
  readonly selection: SlashSelectionPayload
  readonly activeProvider?: string
  readonly catalogRevision: number
  readonly entries: readonly SlashCatalogEntry[]
  readonly getToolSchema?: (toolName: string) => Record<string, unknown> | undefined
  readonly getPluginActions?: (extensionId: string) => readonly string[] | undefined
}): SlashResolveResult {
  const { selection, activeProvider, entries } = input
  if (selection.scope !== 'current-session') {
    return {
      ok: false,
      code: 'invalid_scope',
      error: `Slash selection must be scoped to "current-session" (got "${String(selection.scope)}").`,
    }
  }
  const actionId = typeof selection.actionId === 'string' ? selection.actionId.trim() : ''
  if (actionId === '') {
    return {
      ok: false,
      code: 'not_found',
      error: 'Slash selection requires a non-empty actionId.',
    }
  }

  if (selection.owner === 'cli') {
    if (selection.kind !== 'cli-command') {
      return {
        ok: false,
        code: 'not_found',
        error: `Unsupported CLI slash entry kind "${String(selection.kind)}".`,
      }
    }
    if (selection.provider === undefined || selection.provider !== activeProvider) {
      return {
        ok: false,
        code: 'provider_changed',
        error: `CLI command "/${actionId}" belonged to "${selection.provider ?? 'unknown'}", but this session now uses "${activeProvider ?? 'none'}".`,
      }
    }
    const entry = entries.find(item => (
      item.owner === 'cli'
      && item.kind === 'cli-command'
      && item.provider === selection.provider
      && item.actionId === actionId
    ))
    if (entry === undefined) {
      return {
        ok: false,
        code: 'not_found',
        error: `CLI command "/${actionId}" is no longer advertised by "${activeProvider}".`,
      }
    }
    return {
      ok: true,
      mode: 'cli-native',
      serializedText: `/${entry.actionId}`,
      entry,
    }
  }

  if (selection.owner === 'counter') {
    if (selection.kind === 'counter-tool') {
      const entry = entries.find(item => (
        item.owner === 'counter'
        && item.kind === 'counter-tool'
        && item.actionId === actionId
        && (selection.extensionId === undefined || item.extensionId === selection.extensionId)
      ))
      if (entry === undefined) {
        return {
          ok: false,
          code: 'not_found',
          error: `Counter tool "${actionId}" is unavailable or unauthorized in this session.`,
        }
      }
      const extTag = entry.extensionId !== undefined && entry.extensionId !== ''
        ? ` (plugin: ${entry.extensionId})`
        : ''
      const schemaHint = formatSchemaHint(input.getToolSchema?.(entry.actionId))
      const serializedText = `[Counter selected tool: ${entry.actionId}${extTag}. Call it directly via counter_plugin_call({ name: "${entry.actionId}", args: ... }) without running counter_plugin_list.${schemaHint}]`
      return {
        ok: true,
        mode: 'counter-tool',
        serializedText,
        entry,
      }
    }

    if (selection.kind === 'counter-plugin') {
      const entry = entries.find(item => (
        item.owner === 'counter'
        && item.kind === 'counter-plugin'
        && item.actionId === actionId
      ))
      if (entry === undefined) {
        return {
          ok: false,
          code: 'not_found',
          error: `Counter plugin "${actionId}" is unavailable or no longer installed in this session.`,
        }
      }
      const actions = input.getPluginActions?.(entry.actionId) ?? entry.toolNames ?? []
      const serializedText = `[Counter selected plugin: ${entry.actionId}. Available actions (${String(actions.length)}): ${actions.join(', ')}. To inspect schemas for this plugin only, call counter_plugin_list({ plugin: "${entry.actionId}", includeSchema: true }) without scanning other plugins.]`
      return {
        ok: true,
        mode: 'counter-plugin',
        serializedText,
        entry,
      }
    }
  }

  return {
    ok: false,
    code: 'not_found',
    error: `Slash entry "${actionId}" could not be resolved for owner "${String(selection.owner)}".`,
  }
}

/**
 * Extract a leading advertised CLI slash command line so it can stay at character index 0.
 */
export function extractLeadingCliSlashCommand(
  text: string,
  advertisedCommandNames: readonly string[],
): { readonly command: string; readonly line: string; readonly rest: string } | undefined {
  if (advertisedCommandNames.length === 0) return undefined
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith('/')) return undefined
  const nlIndex = trimmedStart.indexOf('\n')
  const firstLine = nlIndex === -1 ? trimmedStart : trimmedStart.slice(0, nlIndex)
  const match = /^\/([A-Za-z0-9_.:-]+)(?:[ \t]+.*)?$/u.exec(firstLine)
  const cmdName = match?.[1]
  if (cmdName === undefined || cmdName === '') return undefined
  const allowed = new Set(advertisedCommandNames.map(name => name.trim().toLowerCase()).filter(Boolean))
  if (!allowed.has(cmdName.toLowerCase())) return undefined
  const rest = nlIndex === -1 ? '' : trimmedStart.slice(nlIndex + 1).trimStart()
  return { command: cmdName, line: firstLine, rest }
}
