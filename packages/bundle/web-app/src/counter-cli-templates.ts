/**
 * Declarative JSON mapping templates for Counter CLI backends.
 * - Ships 3 built-in templates bundled directly into the app (`antigravity-cli`, `codex-cli`, `claude-code`).
 * - Loads third-party user templates dynamically from `<counter-runtime>/cli-templates/*.json`
 *   so new CLIs can be mapped declaratively without adding custom TypeScript files.
 * @module @deepseek-ai/dsh-web-app/counter-cli-templates
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveCounterDataFilePath } from '@counter/project'
import { parseCliProbe, type ModelProbe, type UsageProbe } from './counter-cli-discovery.ts'
import agyTemplateJson from './cli-templates/antigravity-cli.json' with { type: 'json' }
import codexTemplateJson from './cli-templates/codex-cli.json' with { type: 'json' }
import claudeTemplateJson from './cli-templates/claude-code.json' with { type: 'json' }

/** Supported wire protocols executed by Counter's generic CLI runner hub. */
export type CliTemplateProtocol = 'acp-stdio' | 'codex-app-server' | 'claude-stream-json'

/** Declarative fork strategy for one CLI backend. */
export interface CliTemplateForkOp {
  readonly mode: 'acp-native' | 'rpc-method' | 'cli-flag' | 'transcript-replay'
  readonly rpcMethod?: string
  readonly sessionIdParam?: string
  readonly sessionIdPath?: string
  readonly argsTemplate?: readonly string[]
}

/** Declarative rewind strategy for one CLI backend. */
export interface CliTemplateRewindOp {
  readonly mode: 'rpc-method' | 'fork-at-turn' | 'truncate-replay'
  readonly turnIdParam?: string
  readonly rpcMethod?: string
  readonly sessionIdParam?: string
  readonly sessionIdPath?: string
  readonly argsTemplate?: readonly string[]
}

/** Declarative compact strategy for one CLI backend. */
export interface CliTemplateCompactOp {
  readonly mode: 'rpc-method' | 'slash-command' | 'prompt-handoff'
  readonly rpcMethod?: string
  readonly command?: string
}

/** Declarative model/effort update strategy for one CLI backend. */
export interface CliTemplateRouteOp {
  readonly mode: 'rpc-method' | 'cli-flag' | 'route-state'
  readonly rpcMethod?: string
  readonly flag?: string
}

/** Declarative MCP mounting spec for one CLI backend. */
export interface CliTemplateMcpSpec {
  /** Separate native CLI tool files for main, worker and Atlas, without per-session directories. */
  readonly catalogScope?: 'role' | 'shared'
  readonly mode: 'acp-capability' | 'config-override' | 'cli-flag' | 'none'
  readonly configKey?: string
  readonly flag?: string
  readonly allowedToolsFlag?: string
  readonly allowedToolsPattern?: string
}

/** One declarative slash command entry shipped in a CLI template. */
export interface CliTemplateCommandEntry {
  readonly name: string
  readonly description?: string
}

/** Declarative slash-command discovery and baseline list for one CLI backend. */
export interface CliTemplateCommandsSpec {
  readonly rpcMethod?: string
  readonly initField?: string
  readonly defaults?: readonly CliTemplateCommandEntry[]
}

/** CLI tool files may be indexed by server name across concurrent processes. */
export function cliMcpServerName(template: CliAdapterTemplate | undefined, caller?: {
  readonly roleId: string
  readonly origin: 'main' | 'subagent'
}): string {
  if (template?.mcp.catalogScope !== 'role' || !caller) return 'counter'
  if (caller.roleId === 'atlas') return 'counter_atlas'
  return caller.origin === 'subagent' ? 'counter_worker' : 'counter'
}

/** Complete declarative mapping template describing one local CLI integration. */
export interface CliAdapterTemplate {
  readonly schemaVersion: 1
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly launchArgs?: readonly string[]
  /** Native arguments for an explicit Counter workspace policy. Unspecified policies add nothing. */
  readonly sandboxArgs?: Partial<Record<'workspace-write' | 'read-only', readonly string[]>>
  readonly versionArgs: readonly string[]
  readonly protocol: CliTemplateProtocol
  readonly verified: boolean
  readonly origin: 'builtin' | 'custom'
  readonly capabilities: {
    readonly usageSupported: boolean
    readonly nativeTools: boolean
    readonly httpMcp: boolean
    readonly systemPromptAppend: boolean
    readonly images: boolean
  }
  readonly discovery: {
    readonly models: ModelProbe
    readonly usage: UsageProbe
    readonly commands?: CliTemplateCommandsSpec
  }
  readonly operations: {
    /** Only opt into servers implementing Codex's turn-scoped, acknowledged input protocol. */
    readonly jobDelivery?: { readonly mode: 'active-turn'; readonly rpcMethod: string } | { readonly mode: 'deferred' }
    readonly fork: CliTemplateForkOp
    readonly rewind: CliTemplateRewindOp
    readonly compact: CliTemplateCompactOp
    readonly setModel: CliTemplateRouteOp
    readonly setEffort: CliTemplateRouteOp
  }
  readonly mcp: CliTemplateMcpSpec
}

const VALID_PROTOCOLS = new Set<CliTemplateProtocol>(['acp-stdio', 'codex-app-server', 'claude-stream-json'])
const VALID_FORK_MODES = new Set(['acp-native', 'rpc-method', 'cli-flag', 'transcript-replay'])
const VALID_REWIND_MODES = new Set(['rpc-method', 'fork-at-turn', 'truncate-replay'])
const VALID_COMPACT_MODES = new Set(['rpc-method', 'slash-command', 'prompt-handoff'])
const VALID_ROUTE_MODES = new Set(['rpc-method', 'cli-flag', 'route-state'])
const VALID_MCP_MODES = new Set(['acp-capability', 'config-override', 'cli-flag', 'none'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return out.length > 0 ? out : undefined
}

/** Validate and normalize one declarative CLI mapping template JSON object. */
export function parseCliAdapterTemplate(
  raw: unknown,
  origin: 'builtin' | 'custom',
): CliAdapterTemplate {
  if (!isRecord(raw)) throw new Error('CLI template must be a JSON object')
  if (raw['schemaVersion'] !== 1) throw new Error('CLI template schemaVersion must be 1')
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  const name = typeof raw['name'] === 'string' ? raw['name'].trim() : ''
  const binary = typeof raw['binary'] === 'string' ? raw['binary'].trim() : ''
  const protocol = raw['protocol']
  if (id === '' || !/^[a-z0-9][a-z0-9._-]*$/iu.test(id)) {
    throw new Error(`Invalid CLI template id: "${id}"`)
  }
  if (name === '' || binary === '') {
    throw new Error(`CLI template "${id}" requires non-empty name and binary`)
  }
  if (typeof protocol !== 'string' || !VALID_PROTOCOLS.has(protocol as CliTemplateProtocol)) {
    throw new Error(`CLI template "${id}" has unsupported protocol "${String(protocol)}"`)
  }
  const caps = isRecord(raw['capabilities']) ? raw['capabilities'] : {}
  const discovery = isRecord(raw['discovery']) ? raw['discovery'] : {}
  const dModels = isRecord(discovery['models']) ? discovery['models'] : {}
  const dUsage = isRecord(discovery['usage']) ? discovery['usage'] : {}
  const dCommands = isRecord(discovery['commands']) ? discovery['commands'] : undefined
  const ops = isRecord(raw['operations']) ? raw['operations'] : {}
  const delivery = ops['jobDelivery']
  let jobDelivery: CliAdapterTemplate['operations']['jobDelivery']
  if (delivery !== undefined) {
    if (!isRecord(delivery)) throw new Error('Invalid jobDelivery')
    const method = delivery['rpcMethod']
    if (delivery['mode'] === 'deferred') jobDelivery = { mode: 'deferred' }
    else if (protocol === 'codex-app-server' && delivery['mode'] === 'active-turn' && typeof method === 'string' && method.trim()) {
      jobDelivery = { mode: 'active-turn', rpcMethod: method.trim() }
    } else throw new Error('active-turn jobDelivery requires codex-app-server and rpcMethod')
  }
  const oFork = isRecord(ops['fork']) ? ops['fork'] : {}
  const oRewind = isRecord(ops['rewind']) ? ops['rewind'] : {}
  const oCompact = isRecord(ops['compact']) ? ops['compact'] : {}
  const oModel = isRecord(ops['setModel']) ? ops['setModel'] : {}
  const oEffort = isRecord(ops['setEffort']) ? ops['setEffort'] : {}
  const mcp = isRecord(raw['mcp']) ? raw['mcp'] : {}

  function checkMode(op: Record<string, unknown>, modes: Set<string>, key: string): void {
    const mode = op['mode']
    if (mode === undefined) return
    if (typeof mode !== 'string' || !modes.has(mode)) throw new Error('Invalid CLI mode for ' + key)
    const field = mode === 'rpc-method' || mode === 'fork-at-turn' ? 'rpcMethod'
      : mode === 'slash-command' ? 'command'
        : mode === 'config-override' ? 'configKey'
          : mode === 'cli-flag' && key !== 'fork' ? 'flag' : undefined
    if (field && (typeof op[field] !== 'string' || !op[field].trim())) throw new Error(key + ' requires ' + field)
    if (key === 'mcp' && mode === 'config-override') {
      const configKey = (op['configKey'] as string).trim()
      if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u.test(configKey)) {
        throw new Error('Invalid configKey')
      }
    }
    for (const name of ['sessionIdPath', 'sessionIdParam', 'turnIdParam']) {
      if (op[name] !== undefined && (typeof op[name] !== 'string' || !op[name].trim())) throw new Error('Invalid ' + name)
    }
  }
  checkMode(oFork, VALID_FORK_MODES, 'fork')
  checkMode(oRewind, VALID_REWIND_MODES, 'rewind')
  checkMode(oCompact, VALID_COMPACT_MODES, 'compact')
  checkMode(oModel, VALID_ROUTE_MODES, 'setModel')
  checkMode(oEffort, VALID_ROUTE_MODES, 'setEffort')
  checkMode(mcp, VALID_MCP_MODES, 'mcp')
  if (mcp['catalogScope'] !== undefined && mcp['catalogScope'] !== 'role' && mcp['catalogScope'] !== 'shared') {
    throw new Error('Invalid mcp.catalogScope (expected role or shared)')
  }
  const sandbox = raw['sandboxArgs']
  const sandboxArgs: NonNullable<CliAdapterTemplate['sandboxArgs']> = {}
  if (sandbox !== undefined) {
    if (!isRecord(sandbox)) throw new Error('Invalid sandboxArgs')
    for (const [mode, args] of Object.entries(sandbox)) {
      if ((mode !== 'workspace-write' && mode !== 'read-only') || !Array.isArray(args)
        || args.some(arg => typeof arg !== 'string' || !arg.trim() || arg.includes('\0'))) {
        throw new Error('Invalid sandboxArgs for ' + mode)
      }
      sandboxArgs[mode] = args as string[]
    }
  }
  const launchArgs = raw['launchArgs']
  if (launchArgs !== undefined && (!Array.isArray(launchArgs) || launchArgs.some(arg => typeof arg !== 'string'))) {
    throw new Error('Invalid launchArgs')
  }
  const forkMode = typeof oFork['mode'] === 'string' && VALID_FORK_MODES.has(oFork['mode'])
    ? oFork['mode'] as CliTemplateForkOp['mode']
    : 'transcript-replay'
  const rewindMode = typeof oRewind['mode'] === 'string' && VALID_REWIND_MODES.has(oRewind['mode'])
    ? oRewind['mode'] as CliTemplateRewindOp['mode']
    : 'truncate-replay'
  const compactMode = typeof oCompact['mode'] === 'string' && VALID_COMPACT_MODES.has(oCompact['mode'])
    ? oCompact['mode'] as CliTemplateCompactOp['mode']
    : 'prompt-handoff'
  const setModelMode = typeof oModel['mode'] === 'string' && VALID_ROUTE_MODES.has(oModel['mode'])
    ? oModel['mode'] as CliTemplateRouteOp['mode']
    : 'route-state'
  const setEffortMode = typeof oEffort['mode'] === 'string' && VALID_ROUTE_MODES.has(oEffort['mode'])
    ? oEffort['mode'] as CliTemplateRouteOp['mode']
    : 'route-state'
  const mcpMode = typeof mcp['mode'] === 'string' && VALID_MCP_MODES.has(mcp['mode'])
    ? mcp['mode'] as CliTemplateMcpSpec['mode']
    : 'none'

  const forkArgs = asStringArray(oFork['argsTemplate'])
  if (forkMode === 'cli-flag' && !forkArgs?.includes('{{sessionId}}')) throw new Error('fork requires {{sessionId}} in argsTemplate')
  if (forkMode === 'cli-flag' && protocol !== 'claude-stream-json') throw new Error('CLI flag fork needs stream-json')
  if (forkMode === 'acp-native' && protocol !== 'acp-stdio') throw new Error('ACP fork requires acp-stdio')
  if (forkMode === 'rpc-method' && protocol === 'claude-stream-json') throw new Error('Stream JSON has no fork RPC')
  if (rewindMode !== 'truncate-replay' && protocol !== 'codex-app-server') throw new Error('This driver requires truncate-replay')
  if (compactMode === 'rpc-method' && protocol === 'claude-stream-json') throw new Error('Stream JSON has no compact RPC')
  if (compactMode === 'slash-command' && protocol === 'codex-app-server') throw new Error('App server requires RPC or handoff')
  if (setModelMode === 'cli-flag' && protocol !== 'claude-stream-json') throw new Error('Model flag needs stream JSON')
  if (setModelMode === 'rpc-method' && protocol !== 'acp-stdio') throw new Error('Model RPC needs ACP')
  if (setEffortMode === 'cli-flag' && protocol !== 'claude-stream-json') throw new Error('Effort flag needs stream JSON')
  if (setEffortMode === 'rpc-method' && protocol !== 'acp-stdio') throw new Error('Effort RPC needs ACP')
  if (mcpMode !== 'none' && mcpMode !== (protocol === 'acp-stdio' ? 'acp-capability'
    : protocol === 'codex-app-server' ? 'config-override' : 'cli-flag')) throw new Error('MCP mode does not match protocol')
  if (caps['images'] === true && protocol !== 'acp-stdio') throw new Error('Image prompts are only supported by acp-stdio')
  const rewindArgs = asStringArray(oRewind['argsTemplate'])
  const models = parseCliProbe(dModels, 'models')
  const usage = parseCliProbe(dUsage, 'usage')
  if (caps['usageSupported'] === true && !usage.query) throw new Error('usageSupported requires a usage probe')

  let parsedCommands: CliTemplateCommandsSpec | undefined
  if (dCommands !== undefined) {
    const rpcMethod = typeof dCommands['rpcMethod'] === 'string' && dCommands['rpcMethod'].trim() !== ''
      ? dCommands['rpcMethod'].trim()
      : undefined
    const initField = typeof dCommands['initField'] === 'string' && dCommands['initField'].trim() !== ''
      ? dCommands['initField'].trim()
      : undefined
    let defaults: CliTemplateCommandEntry[] | undefined
    if (Array.isArray(dCommands['defaults'])) {
      const seen = new Set<string>()
      defaults = []
      for (const item of dCommands['defaults']) {
        if (typeof item === 'string') {
          const clean = item.trim().replace(/^\/+/u, '')
          if (clean !== '' && !seen.has(clean)) {
            seen.add(clean)
            defaults.push({ name: clean })
          }
        } else if (isRecord(item) && typeof item['name'] === 'string') {
          const clean = item['name'].trim().replace(/^\/+/u, '')
          if (clean !== '' && !seen.has(clean)) {
            seen.add(clean)
            const desc = typeof item['description'] === 'string' && item['description'].trim() !== ''
              ? item['description'].trim()
              : undefined
            defaults.push({ name: clean, ...desc === undefined ? {} : { description: desc } })
          }
        }
      }
      if (defaults.length === 0) defaults = undefined
    }
    if (rpcMethod !== undefined || initField !== undefined || defaults !== undefined) {
      parsedCommands = {
        ...rpcMethod === undefined ? {} : { rpcMethod },
        ...initField === undefined ? {} : { initField },
        ...defaults === undefined ? {} : { defaults },
      }
    }
  }

  return {
    schemaVersion: 1,
    id,
    name,
    binary,
    ...sandbox === undefined ? {} : { sandboxArgs },
    ...launchArgs === undefined ? {} : { launchArgs: launchArgs as string[] },
    versionArgs: asStringArray(raw['versionArgs']) ?? ['--version'],
    protocol: protocol as CliTemplateProtocol,
    verified: raw['verified'] === true,
    origin,
    capabilities: {
      usageSupported: caps['usageSupported'] !== false && usage.query !== '',
      nativeTools: caps['nativeTools'] !== false,
      httpMcp: caps['httpMcp'] === true,
      systemPromptAppend: caps['systemPromptAppend'] !== false,
      images: caps['images'] === true,
    },
    discovery: {
      models,
      usage,
      ...parsedCommands === undefined ? {} : { commands: parsedCommands },
    },
    operations: {
      ...jobDelivery ? { jobDelivery } : {},
      fork: {
        mode: forkMode,
        ...typeof oFork['sessionIdPath'] === 'string' ? { sessionIdPath: oFork['sessionIdPath'] } : {},
        ...typeof oFork['sessionIdParam'] === 'string' ? { sessionIdParam: oFork['sessionIdParam'] } : {},
        ...typeof oFork['rpcMethod'] === 'string' ? { rpcMethod: oFork['rpcMethod'] } : {},
        ...forkArgs === undefined ? {} : { argsTemplate: forkArgs },
      },
      rewind: {
        mode: rewindMode,
        ...typeof oRewind['sessionIdPath'] === 'string' ? { sessionIdPath: oRewind['sessionIdPath'] } : {},
        ...typeof oRewind['sessionIdParam'] === 'string' ? { sessionIdParam: oRewind['sessionIdParam'] } : {},
        ...typeof oRewind['turnIdParam'] === 'string' ? { turnIdParam: oRewind['turnIdParam'] } : {},
        ...typeof oRewind['rpcMethod'] === 'string' ? { rpcMethod: oRewind['rpcMethod'] } : {},
        ...rewindArgs === undefined ? {} : { argsTemplate: rewindArgs },
      },
      compact: {
        mode: compactMode,
        ...typeof oCompact['rpcMethod'] === 'string' ? { rpcMethod: oCompact['rpcMethod'] } : {},
        ...typeof oCompact['command'] === 'string' ? { command: oCompact['command'] } : {},
      },
      setModel: {
        mode: setModelMode,
        ...typeof oModel['rpcMethod'] === 'string' ? { rpcMethod: oModel['rpcMethod'] } : {},
        ...typeof oModel['flag'] === 'string' ? { flag: oModel['flag'] } : {},
      },
      setEffort: {
        mode: setEffortMode,
        ...typeof oEffort['rpcMethod'] === 'string' ? { rpcMethod: oEffort['rpcMethod'] } : {},
        ...typeof oEffort['flag'] === 'string' ? { flag: oEffort['flag'] } : {},
      },
    },
    mcp: {
      mode: mcpMode,
      ...mcp['catalogScope'] === 'role' ? { catalogScope: 'role' as const } : {},
      ...typeof mcp['configKey'] === 'string' ? { configKey: mcp['configKey'] } : {},
      ...typeof mcp['flag'] === 'string' ? { flag: mcp['flag'] } : {},
      ...typeof mcp['allowedToolsFlag'] === 'string' && mcp['allowedToolsFlag'].trim() !== ''
        ? { allowedToolsFlag: mcp['allowedToolsFlag'].trim() }
        : {},
      ...typeof mcp['allowedToolsPattern'] === 'string' && mcp['allowedToolsPattern'].trim() !== ''
        ? { allowedToolsPattern: mcp['allowedToolsPattern'].trim() }
        : {},
    },
  }
}

/** Shipped native CLI mapping templates bundled into every Counter build. */
export const BUILTIN_CLI_TEMPLATES: readonly CliAdapterTemplate[] = [
  parseCliAdapterTemplate(agyTemplateJson, 'builtin'),
  parseCliAdapterTemplate(codexTemplateJson, 'builtin'),
  parseCliAdapterTemplate(claudeTemplateJson, 'builtin'),
]

/** Directory where users or plugins can drop custom third-party CLI mapping JSON files. */
export function getUserCliTemplatesDir(): string {
  return resolveCounterDataFilePath('cli-templates')
}

/** Load built-in shipped templates plus any valid user templates from `cli-templates/`. */
export function loadAllCliTemplates(customDir?: string): readonly CliAdapterTemplate[] {
  const byId = new Map<string, CliAdapterTemplate>()
  for (const tpl of BUILTIN_CLI_TEMPLATES) byId.set(tpl.id, tpl)
  const dir = customDir ?? getUserCliTemplatesDir()
  if (!existsSync(dir)) return [...byId.values()]
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json') || file.endsWith('.example.json')) continue
      try {
        const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown
        const parsed = parseCliAdapterTemplate(raw, 'custom')
        // Never allow third-party JSON to silently hijack a built-in native CLI ID.
        if (BUILTIN_CLI_TEMPLATES.some(t => t.binary === parsed.id || t.binary === parsed.binary)) continue
        if (!byId.has(parsed.id) || byId.get(parsed.id)?.origin === 'custom') {
          byId.set(parsed.id, parsed)
        }
      } catch {
        // Ignore malformed third-party template files without blocking healthy CLIs.
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return [...byId.values()]
}

/** Look up any built-in or third-party CLI mapping template by id or binary name. */
export function getCliTemplate(idOrBinary: string, customDir?: string): CliAdapterTemplate | undefined {
  const key = idOrBinary.trim()
  if (key === '') return undefined
  const templates = loadAllCliTemplates(customDir)
  return templates.find(tpl => tpl.id === key) ?? templates.find(tpl => tpl.binary === key)
}

/** Validate and save a third-party CLI mapping template into `<counter-runtime>/cli-templates/`. */
export function saveUserCliTemplate(raw: unknown, customDir?: string): CliAdapterTemplate {
  const parsed = parseCliAdapterTemplate(raw, 'custom')
  if (BUILTIN_CLI_TEMPLATES.some(tpl => tpl.id === parsed.id || tpl.binary === parsed.id || tpl.binary === parsed.binary)) {
    throw new Error(`Cannot overwrite built-in CLI template "${parsed.id}"`)
  }
  const dir = customDir ?? getUserCliTemplatesDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, `${parsed.id}.json`), `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return parsed
}

/** Convert a declarative protocol string into Counter's legacy `driver` tag for compatibility. */
export function templateProtocolToDriver(
  protocol: CliTemplateProtocol,
): 'acp-http-mcp' | 'claude-agent-sdk' | 'codex-app-server' {
  if (protocol === 'codex-app-server') return 'codex-app-server'
  if (protocol === 'claude-stream-json') return 'claude-agent-sdk'
  return 'acp-http-mcp'
}
