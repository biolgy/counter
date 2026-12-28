/**
 * Host-side universal endpoints for Counter Model Hub:
 * 1. `GET /api/counter/cli-detect` — detects installed local CLIs across login-shell PATH
 *    (returns only installed tools, with zero hardcoded fake model lists).
 * 2. `POST /api/counter/cli-query` — universal Direct + PTY probe for any CLI's model list
 *    or usage command (supports both subcommands like `models`/`usage` and slash commands like `/model`/`/usage`).
 * 3. `POST /api/counter/quota-test` — executes a generic `{ request, extractor }` quota script
 *    in an isolated `node:vm` context, resolving stored API keys directly from Host `ctx.credentials`.
 * @module @deepseek-ai/dsh-web-app/counter-cli-detect
 */

import templateExample from './cli-templates/TEMPLATE.example.json' with { type: 'json' }
import { createHash } from 'node:crypto'
import { hasRecognizedCliQuotaText, mapCliModels, mapCliUsage, readProbeFile, usagePreview, type CliProbeSpec, type CliUsageWindow, type ModelProbe, type UsageProbe } from './counter-cli-discovery.ts'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import vm from 'node:vm'
import type { Context } from '@deepseek-ai/cordis'
import { resolveCounterDataFilePath } from '@counter/project'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  BUILTIN_CLI_TEMPLATES,
  getCliTemplate,
  loadAllCliTemplates,
  parseCliAdapterTemplate,
  saveUserCliTemplate,
  templateProtocolToDriver,
  type CliAdapterTemplate,
} from './counter-cli-templates.ts'

/** Transport driver kind for a Counter CLI model source. */
export type CliDriverKind = 'acp-http-mcp' | 'claude-agent-sdk' | 'codex-app-server' | 'custom'

/** Origin distinguishing the 3 builtin native CLIs from AI-bridged custom CLIs. */
export type CliSourceOrigin = 'builtin' | 'custom'

/** Structured `fork` capability configuration for builtin and custom CLI sources. */
export interface CliForkSpec {
  readonly mode: 'acp-native' | 'cli-flag' | 'rpc-method' | 'transcript-replay'
  readonly rpcMethod?: string
  readonly argsTemplate?: readonly string[]
}

/** Structured `compact` capability configuration for builtin and custom CLI sources. */
export interface CliCompactSpec {
  readonly mode: 'rpc-method' | 'slash-command' | 'prompt-handoff'
  readonly rpcMethod?: string
  readonly command?: string
}

/** One builtin native CLI specification in Counter's strict whitelist registry. */
export interface CliRegistryEntry {
  readonly origin: CliSourceOrigin
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly driver: Exclude<CliDriverKind, 'custom'>
  readonly verified: boolean
  readonly usageSupported: boolean
  readonly defaultModelQuery: string
  readonly defaultUsageQuery: string
  readonly forkSpec: CliForkSpec
  readonly compactSpec: CliCompactSpec
}

/** One detected local CLI tool returned by `/api/counter/cli-detect`. */
export interface DetectedCliTool {
  readonly origin: CliSourceOrigin
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly executablePath: string
  readonly version: string | null
  readonly driver: Exclude<CliDriverKind, 'custom'>
  readonly verified: boolean
  readonly usageSupported: boolean
  readonly defaultModelQuery: string
  readonly defaultUsageQuery: string
  readonly cachedModels?: readonly CliParsedModel[]
  readonly modelsFetchedAt: number | null
  readonly cachedUsage?: string
  readonly usageFetchedAt: number | null
}

/** One parsed model entry returned by `/api/counter/cli-query`. */
export interface CliParsedModel {
  readonly id: string
  readonly label: string
  readonly efforts?: readonly string[]
  readonly contextWindow?: number
}

/**
 * Authoritative registry generated directly from shipped declarative JSON templates
 * (`src/cli-templates/*.json`) — zero hardcoded per-CLI structs.
 */
export function templateToRegistryEntry(tpl: CliAdapterTemplate): CliRegistryEntry {
  return {
    id: tpl.id,
    origin: tpl.origin,
    name: tpl.name,
    binary: tpl.binary,
    driver: templateProtocolToDriver(tpl.protocol),
    verified: tpl.verified,
    usageSupported: tpl.capabilities.usageSupported,
    defaultModelQuery: tpl.discovery.models.query,
    defaultUsageQuery: tpl.capabilities.usageSupported ? tpl.discovery.usage.query : '',
    forkSpec: {
      mode: tpl.operations.fork.mode,
      ...tpl.operations.fork.rpcMethod ? { rpcMethod: tpl.operations.fork.rpcMethod } : {},
      ...tpl.operations.fork.argsTemplate ? { argsTemplate: tpl.operations.fork.argsTemplate } : {},
    },
    compactSpec: tpl.operations.compact,
  }
}

export const CLI_PROVIDER_REGISTRY: readonly CliRegistryEntry[] = BUILTIN_CLI_TEMPLATES.map(templateToRegistryEntry)

/** Look up a builtin or user-template CLI entry by id or binary name. */
export function getCliRegistryEntry(idOrBinary: string): CliRegistryEntry | undefined {
  const key = idOrBinary.trim()
  if (key === '') return undefined
  const tpl = getCliTemplate(key)
  return tpl === undefined ? undefined : templateToRegistryEntry(tpl)
}

const CLI_MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const CLI_USAGE_CACHE_TTL_MS = 3 * 60 * 1000

interface CliQueryCacheEntry {
  readonly executablePath: string
  readonly version: string | null
  readonly discoveryKey?: string
  readonly models?: readonly CliParsedModel[]
  readonly modelsFetchedAt?: number
  readonly windows?: readonly CliUsageWindow[]
  readonly usage?: string
  readonly usageFetchedAt?: number
}

let loadedCacheFile: string | undefined
const cliQueryCache = new Map<string, CliQueryCacheEntry>()
const inFlightCliQueries = new Map<string, Promise<CliQueryResult>>()

function cliCachePath(): string {
  return resolveCounterDataFilePath('counter-cli-cache.json')
}

function loadCliQueryCache(): void {
  const file = cliCachePath()
  if (file === loadedCacheFile) return
  loadedCacheFile = file
  cliQueryCache.clear()
  try {
    if (!existsSync(file)) return
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue
      const rec = val as Record<string, unknown>
      if (typeof rec['executablePath'] !== 'string') continue
      const models = Array.isArray(rec['models'])
        ? rec['models'].filter((item): item is CliParsedModel => (
          typeof item === 'object' && item !== null
          && typeof (item as Record<string, unknown>)['id'] === 'string'
          && typeof (item as Record<string, unknown>)['label'] === 'string'
        ))
        : undefined
      cliQueryCache.set(id, {
        executablePath: rec['executablePath'],
        version: typeof rec['version'] === 'string' ? rec['version'] : null,
        ...typeof rec['discoveryKey'] === 'string' ? { discoveryKey: rec['discoveryKey'] } : {},
        ...models === undefined ? {} : { models },
        ...typeof rec['modelsFetchedAt'] === 'number' ? { modelsFetchedAt: rec['modelsFetchedAt'] } : {},
        ...Array.isArray(rec['windows']) ? { windows: rec['windows'] as CliUsageWindow[] } : {},
        ...typeof rec['usage'] === 'string' ? { usage: rec['usage'] } : {},
        ...typeof rec['usageFetchedAt'] === 'number' ? { usageFetchedAt: rec['usageFetchedAt'] } : {},
      })
    }
  } catch {
    // Ignore unreadable cache files and rebuild lazily.
  }
}

function saveCliQueryCache(): void {
  try {
    const file = cliCachePath()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const out: Record<string, CliQueryCacheEntry> = {}
    for (const [id, entry] of cliQueryCache.entries()) out[id] = entry
    const tmp = `${file}.tmp-${String(process.pid)}`
    writeFileSync(tmp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
    try { chmodSync(file, 0o600) } catch { /* ignore */ }
  } catch {
    // Cache persistence failures never block live queries.
  }
}

function readValidCacheEntry(
  cliId: string,
  executablePath: string,
  version: string | null,
): CliQueryCacheEntry | undefined {
  loadCliQueryCache()
  const cached = cliQueryCache.get(cliId)
  if (cached === undefined) return undefined
  if (cached.executablePath !== executablePath) return undefined
  if (cached.version !== version) return undefined
  return cached
}

function updateCliCache(
  cliId: string,
  executablePath: string,
  version: string | null,
  patch: Partial<Pick<CliQueryCacheEntry, 'discoveryKey' | 'models' | 'modelsFetchedAt' | 'usage' | 'windows' | 'usageFetchedAt'>>,
): void {
  loadCliQueryCache()
  const prev = readValidCacheEntry(cliId, executablePath, version)
  const discoveryKey = cacheVersion(null, getCliTemplate(cliId))
  cliQueryCache.set(cliId, {
    executablePath,
    version,
    ...prev === undefined ? {} : {
      ...prev.discoveryKey ? { discoveryKey: prev.discoveryKey } : {},
      ...prev.models === undefined ? {} : { models: prev.models },
      ...prev.modelsFetchedAt === undefined ? {} : { modelsFetchedAt: prev.modelsFetchedAt },
      ...prev.windows === undefined ? {} : { windows: prev.windows },
      ...prev.usage === undefined ? {} : { usage: prev.usage },
      ...prev.usageFetchedAt === undefined ? {} : { usageFetchedAt: prev.usageFetchedAt },
    },
    ...discoveryKey ? { discoveryKey } : {},
    ...patch,
  })
  saveCliQueryCache()
}

let cachedLoginPath: string[] | undefined

function readLoginShellPath(): string[] {
  if (cachedLoginPath !== undefined) return cachedLoginPath
  if (process.platform === 'win32') {
    cachedLoginPath = []
    return cachedLoginPath
  }
  try {
    const shell = process.env.SHELL && process.env.SHELL !== '' ? process.env.SHELL : '/bin/zsh'
    const out = execFileSync(shell, ['-lc', 'printf %s "$PATH"'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    cachedLoginPath = out.split(delimiter).filter(Boolean)
  } catch {
    cachedLoginPath = []
  }
  return cachedLoginPath
}

function searchDirectories(): string[] {
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const loginDirs = readLoginShellPath()
  const home = homedir()
  const extras = process.platform === 'win32'
    ? [join(home, 'AppData', 'Roaming', 'npm'), join(home, '.local', 'bin')]
    : [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, '.local', 'node', 'bin'),
      join(home, '.claude', 'local'),
      join(home, '.claude', 'local', 'node_modules', '.bin'),
      join(home, '.gemini', 'antigravity', 'bin'),
      join(home, 'Library', 'Application Support', 'Antigravity', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.mise', 'shims'),
      join(home, 'Library', 'pnpm'),
    ]
  return [...new Set([...loginDirs, ...pathDirs, ...extras])]
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a CLI command name (e.g. `agy`, `/agy`, `claude`, or an absolute path) to an executable path.
 * @param rawCommand - User-entered command name or path.
 * @returns Resolved executable path, or `null` when not found.
 */
export function resolveCliExecutable(rawCommand: string): string | null {
  const trimmed = rawCommand.trim()
  if (trimmed === '') return null
  if (isAbsolute(trimmed) && isExecutable(trimmed)) return trimmed
  const binary = trimmed.replace(/^\/+/u, '').split(/\s+/u)[0] ?? ''
  if (binary === '') return null
  const candidates = process.platform === 'win32'
    ? [binary, `${binary}.cmd`, `${binary}.exe`]
    : [binary]
  for (const dir of searchDirectories()) {
    for (const candidate of candidates) {
      const full = join(dir, candidate)
      if (isExecutable(full)) return full
    }
  }
  return null
}

function cacheVersion(version: string | null, template?: CliAdapterTemplate): string | null {
  if (!template) return version
  return createHash('sha256').update(JSON.stringify([version, template.discovery, template.capabilities.usageSupported])).digest('hex')
}

function readVersion(executablePath: string, args: readonly string[] = ['--version']): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(executablePath, args, { timeout: 1500, windowsHide: true }, (error, stdout) => {
      if (error !== null) {
        resolve(null)
        return
      }
      const line = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? ''
      resolve(line === '' ? null : line.slice(0, 64))
    })
  })
}

/**
 * Scan the local host for installed registered CLIs (with cached models/usage for instant UI).
 * @returns Installed registered CLI tools.
 */
export async function detectInstalledClis(): Promise<DetectedCliTool[]> {
  const found = await Promise.all(
    loadAllCliTemplates().map(async (template): Promise<DetectedCliTool | null> => {
      const spec = templateToRegistryEntry(template)
      const executablePath = resolveCliExecutable(spec.binary)
      if (executablePath === null) return null
      const version = await readVersion(executablePath, template.versionArgs)
      const cached = readValidCacheEntry(spec.id, executablePath, cacheVersion(version, template))
      return {
        id: spec.id,
        origin: spec.origin,
        name: spec.name,
        binary: spec.binary,
        executablePath,
        version,
        driver: spec.driver,
        verified: spec.verified,
        usageSupported: spec.usageSupported,
        defaultModelQuery: spec.defaultModelQuery,
        defaultUsageQuery: spec.defaultUsageQuery,
        ...cached?.models === undefined ? {} : { cachedModels: cached.models },
        modelsFetchedAt: cached?.modelsFetchedAt ?? null,
        ...cached?.usage === undefined ? {} : { cachedUsage: cached.usage },
        usageFetchedAt: cached?.usageFetchedAt ?? null,
      }
    }),
  )
  return found.filter((item): item is DetectedCliTool => item !== null)
}

function stripAnsi(text: string): string {
  // Strip CSI, OSC, and single-char ANSI escape sequences, then resolve terminal `\r` overwrites (e.g. CLI spinners).
  const noAnsi = text
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/gu, '')
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/gu, '')
    .replace(/\x1B[@-Z\\-_]/gu, '')
    .replace(/\r\n/gu, '\n')
  return noAnsi
    .split('\n')
    .map((line) => {
      const idx = line.lastIndexOf('\r')
      return idx === -1 ? line : line.slice(idx + 1)
    })
    .join('\n')
}

function runDirectSubcommand(executablePath: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executablePath,
      [...args],
      { timeout: 25_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const combined = stripAnsi(stdout.trim() || stderr).trim()
        if (error !== null) {
          reject(new Error('CLI query failed (' + String(error.code ?? error.signal) + ')'))
          return
        }
        resolve(combined)
      },
    )
  })
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name?: string; cols?: number; rows?: number; cwd?: string; env?: Record<string, string> },
  ): {
    onData(listener: (data: string) => void): void
    write(data: string): void
    kill(signal?: string): void
  }
}

function tryLoadNodePty(): NodePtyModule | null {
  try {
    const req = createRequire(import.meta.url)
    return req('node-pty') as NodePtyModule
  } catch {
    return null
  }
}

function runSlashCommandInPty(executablePath: string, slashCommand: string): Promise<string> {
  const pty = tryLoadNodePty()
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  env['TERM'] = 'xterm-256color'
  env['PATH'] = searchDirectories().join(delimiter)

  if (pty !== null) {
    return new Promise((resolve) => {
      let buffer = ''
      let sent = false
      let finished = false
      let quietTimer: ReturnType<typeof setTimeout> | undefined
      const term = pty.spawn(executablePath, [], { cols: 120, rows: 40, cwd: homedir(), env })

      const finish = (): void => {
        if (finished) return
        finished = true
        if (quietTimer !== undefined) clearTimeout(quietTimer)
        clearTimeout(hardTimer)
        try { term.write('\x03') } catch { /* ignore */ }
        try { term.kill() } catch { /* ignore */ }
        resolve(stripAnsi(buffer).trim())
      }

      const sendCommand = (): void => {
        if (sent || finished) return
        sent = true
        buffer = ''
        term.write(`${slashCommand}\r`)
        quietTimer = setTimeout(finish, 2500)
      }

      const bootTimer = setTimeout(sendCommand, 1400)
      const hardTimer = setTimeout(finish, 7500)

      term.onData((chunk) => {
        buffer += chunk
        if (!sent) {
          clearTimeout(bootTimer)
          if (quietTimer !== undefined) clearTimeout(quietTimer)
          quietTimer = setTimeout(sendCommand, 700)
        } else {
          if (quietTimer !== undefined) clearTimeout(quietTimer)
          quietTimer = setTimeout(finish, 1200)
        }
      })
    })
  }

  // Fallback on macOS/Linux when node-pty is not resolved: use `/usr/bin/script` as a lightweight PTY wrapper.
  return new Promise((resolve) => {
    const args = process.platform === 'darwin'
      ? ['-q', '/dev/null', executablePath]
      : ['-q', '-c', executablePath, '/dev/null']
    const child = spawn('/usr/bin/script', args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = ''
    let sent = false
    let finished = false
    let quietTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (): void => {
      if (finished) return
      finished = true
      if (quietTimer !== undefined) clearTimeout(quietTimer)
      clearTimeout(hardTimer)
      try { child.stdin.write('\x03') } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      resolve(stripAnsi(buffer).trim())
    }

    const sendCommand = (): void => {
      if (sent || finished) return
      sent = true
      buffer = ''
      child.stdin.write(`${slashCommand}\r`)
      quietTimer = setTimeout(finish, 2500)
    }

    const bootTimer = setTimeout(sendCommand, 1400)
    const hardTimer = setTimeout(finish, 7500)

    const onChunk = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8')
      if (!sent) {
        clearTimeout(bootTimer)
        if (quietTimer !== undefined) clearTimeout(quietTimer)
        quietTimer = setTimeout(sendCommand, 700)
      } else {
        if (quietTimer !== undefined) clearTimeout(quietTimer)
        quietTimer = setTimeout(finish, 1200)
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.on('exit', finish)
  })
}

/**
 * Parse real model entries from generic CLI output (TSV, JSON, or list lines).
 * Never invents fake models when output cannot be parsed.
 * @param raw - ANSI-stripped CLI output.
 * @returns Deduplicated parsed model list.
 */
export function parseCliModelsOutput(raw: string): CliParsedModel[] {
  const trimmed = raw.trim()
  if (trimmed === '') return []

  // 1. Try JSON array or `{ models / data: [...] }`
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      let list: unknown[] = []
      if (Array.isArray(parsed)) {
        list = parsed
      } else if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>
        if (Array.isArray(rec['models'])) list = rec['models'] as unknown[]
        else if (Array.isArray(rec['data'])) list = rec['data'] as unknown[]
      }
      const models: CliParsedModel[] = []
      for (const item of list) {
        if (typeof item === 'string' && item.trim() !== '') {
          models.push({ id: item.trim(), label: item.trim() })
        } else if (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>)['id'] === 'string') {
          const id = ((item as Record<string, unknown>)['id'] as string).trim()
          const name = typeof (item as Record<string, unknown>)['name'] === 'string'
            ? ((item as Record<string, unknown>)['name'] as string).trim()
            : id
          if (id !== '') models.push({ id, label: name })
        }
      }
      if (models.length > 0) return models
    } catch {
      // Not valid JSON; continue to line parser.
    }
  }

  // 2. Parse TSV (`<id>\t<displayName>`) or bullet/plain model-id lines.
  const seen = new Set<string>()
  const models: CliParsedModel[] = []
  const MODEL_ID_RE = /^[a-z0-9][a-z0-9._:/-]{2,}$/iu

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || /^fetching\b|^loading\b|^available\b|^select\b|^press\b|^use\b/iu.test(line)) continue

    if (line.includes('\t')) {
      const [first, ...rest] = line.split('\t')
      const id = (first ?? '').trim()
      const label = rest.join(' ').trim() || id
      if (MODEL_ID_RE.test(id) && !seen.has(id)) {
        seen.add(id)
        models.push({ id, label })
      }
      continue
    }

    const cleaned = line.replace(/^(?:[•●○▸▹►❯>*✓✔\s-]|\[[xX ]\]|\d+[.)]\s)+/u, '').trim()
    const [firstToken, ...restTokens] = cleaned.split(/\s{2,}|\s+[-—–]\s+/u)
    const id = (firstToken ?? '').split(/\s+/u)[0]?.trim() ?? ''
    if (MODEL_ID_RE.test(id) && /[a-z]/iu.test(id) && (id.includes('-') || id.includes('/') || id.includes('.')) && !seen.has(id)) {
      seen.add(id)
      const label = restTokens.join(' ').trim() || cleaned
      models.push({ id, label })
    }
  }
  return models
}

/** CLI output and parsed models on success, or a diagnostic when the query fails. */
export type CliQueryResult =
  | {
    readonly ok: true
    readonly executablePath: string
    readonly models: readonly CliParsedModel[]
    readonly raw: string
    readonly windows?: readonly CliUsageWindow[]
    readonly cached?: boolean
    readonly stale?: boolean
    readonly fetchedAt?: number
  }
  | { readonly ok: false; readonly error: string }

/** Saved CLI source contract needed by registry/custom lookup without circular imports. */
export interface CliSourceLookupItem {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly executablePath: string
  readonly version: string | null
  readonly modelQuery: string
  readonly usageQuery: string
  readonly models: readonly string[]
  readonly origin?: CliSourceOrigin
  readonly driver?: CliDriverKind
  readonly transport?: string
  readonly notes?: string
  readonly contextWindow?: number
  readonly forkSpec?: CliForkSpec
  readonly compactSpec?: CliCompactSpec
}

/** Minimal Host Model Hub extras store contract injected into CLI routes/tools. */
export interface CliModelHubExtrasStoreLike {
  getExtras(): {
    readonly cliSources: readonly CliSourceLookupItem[]
    readonly apiQuotaByProvider: Readonly<Record<string, unknown>>
  }
  setExtras(raw: unknown): {
    readonly cliSources: readonly CliSourceLookupItem[]
    readonly apiQuotaByProvider: Readonly<Record<string, unknown>>
  }
}

export function getCachedCliModels(cliId: string): readonly CliParsedModel[] {
  loadCliQueryCache()
  const entry = cliQueryCache.get(cliId)
  if (!entry?.models) return []
  const template = getCliTemplate(cliId)
  if (template && entry.discoveryKey !== cacheVersion(null, template)) return []
  return entry.models
}

export function getCachedCliModelMetadata(cliId: string, modelId: string): CliParsedModel | undefined {
  return getCachedCliModels(cliId).find(item => item.id === modelId)
}

/** Execute a line-delimited JSON-RPC probe with optional initialization. */
function queryRpc(executablePath: string, probe: CliProbeSpec): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, probe.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    let settled = false
    let expected = probe.initialize === false ? 2 : 1
    let buffer = ''
    const finish = (error?: Error, value?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGTERM')
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => { finish(new Error(`CLI RPC ${probe.rpcMethod} timed out`)) }, 8_000)
    const send = (): void => {
      const request = expected === 1
        ? { method: 'initialize', params: { clientInfo: { name: 'counter', version: '0.1.0' } } }
        : { method: probe.rpcMethod, params: probe.params ?? {} }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: expected, ...request }) + '\n')
    }
    child.on('error', (err) => { finish(err) })
    child.stdin.on('error', (err) => { finish(err) })
    child.stderr.resume()
    child.on('close', (code) => { finish(new Error(`CLI RPC closed without result (exit ${String(code)})`)) })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > 4 * 1024 * 1024) {
        finish(new Error('CLI RPC output exceeds 4 MiB'))
        return
      }
      let newline: number
      while (!settled && (newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let msg: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string } } | null
        try { msg = JSON.parse(line) as typeof msg } catch { continue }
        if (typeof msg !== 'object' || msg === null || msg.method !== undefined || msg.id !== expected) continue
        if (msg.error) {
          finish(new Error(msg.error.message ?? 'CLI RPC probe failed'))
          return
        }
        if (expected === 1) {
          expected = 2
          send()
        } else finish(undefined, msg.result)
      }
    })
    send()
  })
}

async function executeProbe(executablePath: string, probe: CliProbeSpec): Promise<unknown> {
  switch (probe.mode) {
    case 'rpc': return queryRpc(executablePath, probe)
    case 'json-file': return readProbeFile(probe.cacheFile ?? '')
    case 'pty-slash': return sanitizeCliRawOutput(await runSlashCommandInPty(executablePath, probe.query))
    case 'print-command':
    case 'subcommand': {
      const args = probe.args ?? probe.query.split(/\s+/u).filter(Boolean)
      return sanitizeCliRawOutput(await runDirectSubcommand(executablePath, args))
    }
  }
}

function parseProbeData(output: unknown, spec: CliProbeSpec): unknown {
  if (typeof output !== 'string') return output
  if (spec.format === 'jsonl') return output.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line) as unknown)
  if (spec.format === 'tsv') return output.split(/\r?\n/u).map(row => row.split('\t'))
  if (spec.mode === 'json-file' || spec.mode === 'rpc') return output
  try { return JSON.parse(output) as unknown } catch { throw new Error('CLI probe returned invalid JSON') }
}

async function discoverModels(executablePath: string, spec: ModelProbe): Promise<readonly CliParsedModel[]> {
  let output: unknown
  try {
    output = await executeProbe(executablePath, spec)
  } catch (error) {
    if (spec.mode !== 'json-file' || !spec.mapping?.fallbackAliases?.length || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    output = {}
  }
  const models = spec.mapping || spec.format === 'json' || spec.format === 'jsonl' || typeof output !== 'string'
    ? mapCliModels(parseProbeData(output, spec), spec.mapping ?? {})
    : parseCliModelsOutput(output)
  if (!models.length) throw new Error('CLI model discovery matched no model IDs')
  if (spec.cacheMapping && spec.cacheFile) {
    try {
      const cached = mapCliModels(readProbeFile(spec.cacheFile), spec.cacheMapping)
      const byId = new Map(cached.map(item => [item.id, item]))
      return models.map((item) => {
        const meta = byId.get(item.id)
        return meta ? { ...meta, ...item } : item
      })
    } catch { /* Optional local enrichment must not suppress live model discovery. */ }
  }
  return models
}

async function discoverUsage(executablePath: string, spec: UsageProbe): Promise<{ raw: string; windows?: readonly CliUsageWindow[] }> {
  const output = await executeProbe(executablePath, spec)
  if (!spec.mapping && spec.format !== 'json' && spec.format !== 'jsonl' && spec.format !== 'rate-limits' && typeof output === 'string') {
    if (!output.trim()) throw new Error('CLI usage returned empty output')
    if (!hasRecognizedCliQuotaText(output)) throw new Error('Unrecognized CLI quota output')
    return { raw: output }
  }
  const windows = mapCliUsage(parseProbeData(output, spec), spec.mapping ?? {})
  return { raw: usagePreview(windows), windows }
}


function sanitizeCliRawOutput(raw: string): string {
  // Collapse pure box-drawing TUI chrome lines so interactive prompts never flood error panels.
  return raw
    .split('\n')
    .filter(line => !/^[─━═│┃┌┐└┘├┤┬┴┼\s]+$/u.test(line))
    .join('\n')
    .trim()
}

/**
 * Run a Direct, RPC, settings, or PTY query against an executable
 * (shared by builtin registry, custom bridge, and quota polling).
 * @param command - CLI command name or path.
 * @param query - Subcommand, semantic probe key (`rpc:*`, `claude:*`), or interactive slash command.
 * @param kind - Whether to parse a model list or return usage text.
 * @param template - Active registration, including the wire format and field mapping.
 * @returns Structured query result with raw output.
 */
export async function runCliQuery(
  command: string,
  query: string,
  kind: 'models' | 'usage',
  template?: CliAdapterTemplate,
): Promise<CliQueryResult> {
  const executablePath = resolveCliExecutable(command)
  if (executablePath === null) {
    return { ok: false, error: `CLI not found in PATH: ${command}` }
  }
  const key = query.trim()
  try {
    const registered = template ?? getCliTemplate(command)
    // Legacy callers supply a semantic query and an absolute executable path.
    const active = registered ?? BUILTIN_CLI_TEMPLATES.find(t =>
      t.discovery[kind].mode !== 'subcommand' && t.discovery[kind].query === key)
    const discovery = template?.discovery ?? (active?.discovery[kind].query === key ? active.discovery : undefined)
    if (kind === 'usage' && discovery && !active?.capabilities.usageSupported) throw new Error('Usage query disabled')
    if (!discovery && !key) throw new Error('Query command is required')
    const fallback: CliProbeSpec = { mode: key.startsWith('/') ? 'pty-slash' : 'subcommand', query: key }
    if (kind === 'usage') {
      const result = await discoverUsage(executablePath, discovery?.usage ?? fallback)
      return { ok: true, executablePath, models: [], ...result, fetchedAt: Date.now() }
    }
    const models = await discoverModels(executablePath, discovery?.models ?? fallback)
    const raw = models.map(m => [m.id, m.label].join('\t')).join('\n')
    return { ok: true, executablePath, models, raw, fetchedAt: Date.now() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Query models or usage for a registered builtin CLI or a saved custom CLI source,
 * using persistent SWR caching and single-flight deduplication.
 */
export async function runRegisteredCliQuery(params: {
  readonly cliId: string
  readonly kind: 'models' | 'usage'
  readonly force?: boolean
  readonly allowStale?: boolean
  readonly customSources?: readonly CliSourceLookupItem[]
}): Promise<CliQueryResult> {
  const custom = params.customSources?.find(item => item.id === params.cliId)
  const direct = getCliTemplate(params.cliId)
  const template = direct ?? (custom && getCliTemplate(custom.command))
  const builtin = template && templateToRegistryEntry(template)
  if (builtin === undefined && custom === undefined) {
    return { ok: false, error: `CLI "${params.cliId}" is not in the native whitelist or saved custom CLIs.` }
  }
  const cliId = custom?.id ?? builtin?.id ?? params.cliId
  const command = direct?.binary ?? custom?.executablePath ?? custom?.command ?? ''
  const query = params.kind === 'models'
    ? (builtin?.defaultModelQuery ?? custom?.modelQuery ?? '')
    : (builtin?.defaultUsageQuery ?? custom?.usageQuery ?? '')
  if (params.kind === 'usage' && builtin !== undefined && !builtin.usageSupported) {
    return { ok: false, error: `${builtin.name} does not expose a native usage query.` }
  }
  if (query.trim() === '') {
    return { ok: false, error: `No ${params.kind} probe configured for "${cliId}".` }
  }
  const executablePath = resolveCliExecutable(command)
  if (executablePath === null) {
    return { ok: false, error: `CLI executable not found: ${command}` }
  }
  const version = cacheVersion(await readVersion(executablePath, template?.versionArgs), template)
  const ttlMs = params.kind === 'models' ? CLI_MODELS_CACHE_TTL_MS : CLI_USAGE_CACHE_TTL_MS
  const cached = readValidCacheEntry(cliId, executablePath, version)
  const fetchedAt = params.kind === 'models' ? cached?.modelsFetchedAt : cached?.usageFetchedAt
  const hasCachedPayload = params.kind === 'models'
    ? (cached?.models !== undefined && cached.models.length > 0)
    : (cached?.usage !== undefined && cached.usage.trim() !== '')
  const isFresh = hasCachedPayload && fetchedAt !== undefined && (Date.now() - fetchedAt) < ttlMs

  const executeAndCache = (): Promise<CliQueryResult> => {
    const flightKey = `${cliId}:${params.kind}:${executablePath}:${version}`
    const existing = inFlightCliQueries.get(flightKey)
    if (existing !== undefined) return existing
    const promise = (async (): Promise<CliQueryResult> => {
      const live = await runCliQuery(executablePath, query, params.kind, template)
      if (live.ok) {
        const ts = live.fetchedAt ?? Date.now()
        if (params.kind === 'models' && live.models.length > 0) {
          updateCliCache(cliId, executablePath, version, { models: live.models, modelsFetchedAt: ts })
        } else if (params.kind === 'usage' && live.raw.trim() !== '') {
          updateCliCache(cliId, executablePath, version, {
            usage: live.raw, usageFetchedAt: ts, ...live.windows ? { windows: live.windows } : {},
          })
        }
      }
      return live
    })().finally(() => {
      inFlightCliQueries.delete(flightKey)
    })
    inFlightCliQueries.set(flightKey, promise)
    return promise
  }

  if (!params.force && isFresh) {
    return {
      ok: true,
      executablePath,
      models: params.kind === 'models' ? (cached?.models ?? []) : [],
      raw: params.kind === 'usage' ? (cached?.usage ?? '') : '',
      ...params.kind === 'usage' && cached?.windows ? { windows: cached.windows } : {},
      cached: true,
      stale: false,
      fetchedAt,
    }
  }
  if (!params.force && params.allowStale && hasCachedPayload && fetchedAt !== undefined) {
    void executeAndCache()
    return {
      ok: true,
      executablePath,
      models: params.kind === 'models' ? (cached?.models ?? []) : [],
      raw: params.kind === 'usage' ? (cached?.usage ?? '') : '',
      ...params.kind === 'usage' && cached?.windows ? { windows: cached.windows } : {},
      cached: true,
      stale: true,
      fetchedAt,
    }
  }
  return executeAndCache()
}

interface QuotaTestRequest {
  readonly script?: string
  readonly provider?: string
  readonly apiKeyEnv?: string
  readonly variables?: Readonly<Record<string, string>>
}

/** HTTP request template for a configured quota provider. */
export interface QuotaRequestSpec {
  readonly url: string
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
}

/** Response field paths for a window, balance or percentage quota. */
export interface QuotaFieldMapping {
  readonly mode: 'windows' | 'balance' | 'ratio'
  readonly itemsPath?: string
  readonly label?: string
  readonly remainingPercent?: string
  readonly usedPercent?: string
  readonly remaining?: string
  readonly total?: string
  readonly unit?: string
  readonly resetAt?: string
  readonly planName?: string
}

/** One named balance mapping with an optional total and reset time. */
export interface QuotaBalanceItem {
  readonly id: string
  readonly kind: 'balance'
  readonly label: string
  readonly remaining: string
  readonly total?: string
  readonly unit?: string
  readonly resetAt?: string
}

/** One named percentage mapping for remaining and optional used quota. */
export interface QuotaRatioItem {
  readonly id: string
  readonly kind: 'ratio'
  readonly label: string
  readonly remainingPercent: string
  readonly usedPercent?: string
  readonly resetAt?: string
}

/** Supported output mappings for a declarative quota request. */
export type QuotaMappingItem = QuotaBalanceItem | QuotaRatioItem

/** Provider request and response mappings persisted by the model hub. */
export interface QuotaDeclarativeSpec {
  readonly requestText?: string
  readonly request: QuotaRequestSpec
  readonly mapping?: QuotaFieldMapping
  readonly items?: readonly QuotaMappingItem[]
}

interface QuotaScriptSpec {
  readonly request?: QuotaRequestSpec
  readonly extractor?: (response: unknown) => unknown
}

function splitJsonPath(path: string): string[] {
  const cleaned = path.trim().replace(/^\$\.?/u, '')
  if (cleaned === '') return []
  const parts: string[] = []
  const re = /([^.[\]]+)|\[(\*|\d+)\]/gu
  let match: RegExpExecArray | null
  while ((match = re.exec(cleaned)) !== null) {
    parts.push(match[1] ?? match[2] ?? '')
  }
  return parts
}

function readJsonPath(source: unknown, path: string | undefined): unknown {
  if (!path || path.trim() === '') return undefined
  const segments = splitJsonPath(path)
  let current: unknown = source
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      const idx = segment === '*' ? 0 : Number.parseInt(segment, 10)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else {
      current = (current as Record<string, unknown>)[segment]
    }
  }
  return current
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value.trim())
    if (Number.isFinite(num)) return num
  }
  return undefined
}

function normalizePercentNumber(value: unknown): number | undefined {
  const num = toFiniteNumber(value)
  if (num === undefined) return undefined
  return num > 0 && num <= 1 ? Math.round(num * 1000) / 10 : num
}

/**
 * Extract normalized quota payload using declarative JSON paths without executing user scripts.
 * @param raw - Parsed HTTP response body.
 * @param mapping - Field path mapping selected by the user.
 * @returns Structured payload compatible with `normalizeApiQuotaPayload`.
 */
export function extractQuotaByMapping(raw: unknown, mapping: QuotaFieldMapping): Record<string, unknown> {
  if (mapping.mode === 'windows') {
    const sourceItems = mapping.itemsPath ? readJsonPath(raw, mapping.itemsPath) : raw
    const items = Array.isArray(sourceItems) ? sourceItems : []
    const windows = items.map((item, index) => {
      const remPct = normalizePercentNumber(readJsonPath(item, mapping.remainingPercent))
      const usedPct = normalizePercentNumber(readJsonPath(item, mapping.usedPercent))
      const rem = toFiniteNumber(readJsonPath(item, mapping.remaining))
      const total = toFiniteNumber(readJsonPath(item, mapping.total))
      const rawLabel = readJsonPath(item, mapping.label)
      const rawUnit = readJsonPath(item, mapping.unit)
      const resetAt = readJsonPath(item, mapping.resetAt)
      return {
        label: typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel.trim() : `window ${String(index + 1)}`,
        ...remPct === undefined ? {} : { remainingPercent: remPct },
        ...usedPct === undefined ? {} : { usedPercent: usedPct },
        ...rem === undefined ? {} : { remaining: rem },
        ...total === undefined ? {} : { total },
        ...typeof rawUnit === 'string' && rawUnit.trim() !== '' ? { unit: rawUnit.trim() } : {},
        ...resetAt === undefined ? {} : { resetAt },
      }
    })
    return { windows }
  }
  const planName = readJsonPath(raw, mapping.planName)
  const resetAt = readJsonPath(raw, mapping.resetAt)
  if (mapping.mode === 'ratio') {
    const remPct = normalizePercentNumber(readJsonPath(raw, mapping.remainingPercent))
    const usedPct = normalizePercentNumber(readJsonPath(raw, mapping.usedPercent))
    return {
      ...typeof planName === 'string' && planName.trim() !== '' ? { planName: planName.trim() } : {},
      ...remPct === undefined ? {} : { remainingPercent: remPct },
      ...usedPct === undefined ? {} : { usedPercent: usedPct },
      ...resetAt === undefined ? {} : { resetAt },
    }
  }
  const remaining = toFiniteNumber(readJsonPath(raw, mapping.remaining))
  const total = toFiniteNumber(readJsonPath(raw, mapping.total))
  const unit = readJsonPath(raw, mapping.unit)
  return {
    ...typeof planName === 'string' && planName.trim() !== '' ? { planName: planName.trim() } : {},
    ...remaining === undefined ? {} : { remaining },
    ...total === undefined ? {} : { total },
    ...typeof unit === 'string' && unit.trim() !== '' ? { unit: unit.trim() } : {},
    ...resetAt === undefined ? {} : { resetAt },
  }
}

/**
 * Execute a declarative HTTP quota request on the Host with safe secret substitution.
 * @param request - HTTP URL, method, headers, and optional body.
 * @param variables - Host-resolved template variables (`apiKey`, `baseUrl`, etc.).
 * @returns HTTP status and parsed JSON (or raw text) response body.
 */
export async function executeQuotaRequest(
  request: QuotaRequestSpec,
  variables: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly raw: unknown }> {
  const resolvedUrl = substituteVars(request.url, variables).trim()
  if (!/^https?:\/\//u.test(resolvedUrl)) {
    throw new Error(`Invalid request URL: ${resolvedUrl}`)
  }
  const method = (request.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.trim() !== '') headers[key.trim()] = substituteVars(value, variables)
  }
  const body = request.body === undefined || method === 'GET' || method === 'HEAD'
    ? undefined
    : substituteVars(request.body, variables)
  const response = await fetch(resolvedUrl, {
    method,
    headers,
    ...body === undefined ? {} : { body },
    signal: AbortSignal.timeout(8000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}: ${text.slice(0, 240)}`)
  }
  try {
    return { status: response.status, raw: JSON.parse(text) }
  } catch {
    return { status: response.status, raw: text }
  }
}

function evaluateArithmetic(expr: string): number | undefined {
  let pos = 0
  const skipWs = (): void => { while (pos < expr.length && /\s/u.test(expr[pos] ?? '')) pos += 1 }
  const parseExpr = (): number => {
    let left = parseTerm()
    while (true) {
      skipWs()
      const ch = expr[pos]
      if (ch === '+') { pos += 1; left += parseTerm() }
      else if (ch === '-') { pos += 1; left -= parseTerm() }
      else break
    }
    return left
  }
  const parseTerm = (): number => {
    let left = parseFactor()
    while (true) {
      skipWs()
      const ch = expr[pos]
      if (ch === '*') { pos += 1; left *= parseFactor() }
      else if (ch === '/') { pos += 1; left /= parseFactor() }
      else break
    }
    return left
  }
  const parseFactor = (): number => {
    skipWs()
    const ch = expr[pos]
    if (ch === '+') { pos += 1; return parseFactor() }
    if (ch === '-') { pos += 1; return -parseFactor() }
    if (ch === '(') {
      pos += 1
      const val = parseExpr()
      skipWs()
      if (expr[pos] !== ')') return NaN
      pos += 1
      return val
    }
    const start = pos
    while (pos < expr.length && /[0-9.eE]/u.test(expr[pos] ?? '')) pos += 1
    if (pos === start) return NaN
    return Number(expr.slice(start, pos))
  }
  if (expr.trim() === '') return undefined
  const value = parseExpr()
  skipWs()
  if (pos !== expr.length || !Number.isFinite(value)) return undefined
  return value
}

/**
 * Interpolate `${path}` placeholders as text against a parsed response object.
 * @param template - Free-text string possibly containing `${path}` tokens.
 * @param raw - Parsed HTTP JSON response.
 * @returns Interpolated display text.
 */
export function interpolateQuotaText(template: string | undefined, raw: unknown): string {
  if (!template) return ''
  return template.replace(/\$\{([^}]+)\}/gu, (_m, expr: string) => {
    const val = readJsonPath(raw, expr.trim())
    return val === undefined || val === null ? '' : typeof val === 'string' ? val : JSON.stringify(val)
  }).trim()
}

/**
 * Evaluate a free-text numeric formula supporting `${path}` tokens and safe `+ - * / ( )`.
 * @param template - Numeric literal or formula such as `${data.balance}/1000` or `100-${used}`.
 * @param raw - Parsed HTTP JSON response.
 * @returns Evaluated finite number, or `undefined` if incomplete or invalid.
 */
export function evaluateQuotaFormula(template: string | undefined, raw: unknown): number | undefined {
  if (!template || template.trim() === '') return undefined
  const substituted = template.replace(/\$\{([^}]+)\}/gu, (_m, expr: string) => {
    const val = toFiniteNumber(readJsonPath(raw, expr.trim()))
    if (val === undefined) {
      return 'NaN'
    }
    return `(${String(val)})`
  })
  if (substituted.includes('NaN')) return undefined
  return evaluateArithmetic(substituted)
}

/**
 * Extract multiple user-defined balance/ratio quota items using free-text templates and formulas.
 * @param raw - Parsed HTTP JSON response.
 * @param items - User-added balance/ratio item configs.
 * @returns Normalized payload compatible with `normalizeApiQuotaPayload`.
 */
export function extractQuotaByItems(raw: unknown, items: readonly QuotaMappingItem[]): Record<string, unknown> {
  const windows: Record<string, unknown>[] = []
  for (const [index, item] of items.entries()) {
    const label = interpolateQuotaText(item.label, raw) || (item.kind === 'balance' ? `Balance ${String(index + 1)}` : `Ratio ${String(index + 1)}`)
    const resetText = item.resetAt ? interpolateQuotaText(item.resetAt, raw) : ''
    const resetRaw = item.resetAt && /^\$\{([^}]+)\}$/u.test(item.resetAt.trim())
      ? readJsonPath(raw, /^\$\{([^}]+)\}$/u.exec(item.resetAt.trim())?.[1]?.trim())
      : resetText || undefined
    if (item.kind === 'ratio') {
      const remPct = evaluateQuotaFormula(item.remainingPercent, raw)
      const usedPct = evaluateQuotaFormula(item.usedPercent, raw)
      windows.push({
        label,
        ...remPct === undefined ? {} : { remainingPercent: Math.round(remPct * 10) / 10 },
        ...remPct === undefined && usedPct !== undefined ? { usedPercent: Math.round(usedPct * 10) / 10 } : {},
        ...resetRaw === undefined || resetRaw === '' ? {} : { resetAt: resetRaw },
      })
      continue
    }
    const rem = evaluateQuotaFormula(item.remaining, raw)
    const total = evaluateQuotaFormula(item.total, raw)
    const unit = interpolateQuotaText(item.unit, raw)
    windows.push({
      label,
      ...rem === undefined ? {} : { remaining: Math.round(rem * 100) / 100 },
      ...total === undefined ? {} : { total: Math.round(total * 100) / 100 },
      ...unit === '' ? {} : { unit },
      ...resetRaw === undefined || resetRaw === '' ? {} : { resetAt: resetRaw },
    })
  }
  return { windows }
}

/**
 * Parse a user-entered request configuration block (`{ url, method, headers, body }` or `{ request: { ... } }`).
 * Never executes an extractor function.
 * @param requestText - JSON or JS object literal specifying request parameters.
 * @returns Validated {@link QuotaRequestSpec}.
 */
export function parseQuotaRequestText(requestText: string): QuotaRequestSpec {
  const trimmed = requestText.trim()
  if (trimmed === '') throw new Error('Missing request configuration')
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const sandbox = vm.createContext(Object.create(null) as Record<string, unknown>)
    parsed = vm.runInContext(`(${trimmed})`, sandbox, { timeout: 500 })
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Request config must be an object with url, method, headers')
  }
  const obj = parsed as Record<string, unknown>
  const inner = (typeof obj['request'] === 'object' && obj['request'] !== null ? obj['request'] : obj) as Record<string, unknown>
  if (typeof inner['url'] !== 'string' || inner['url'].trim() === '') {
    throw new Error('Request config must include a valid url')
  }
  const headers: Record<string, string> = {}
  if (typeof inner['headers'] === 'object' && inner['headers'] !== null && !Array.isArray(inner['headers'])) {
    for (const [k, v] of Object.entries(inner['headers'] as Record<string, unknown>)) {
      if (k.trim() !== '' && v !== undefined && v !== null) headers[k.trim()] = typeof v === 'string' ? v : JSON.stringify(v)
    }
  }
  const body = inner['body'] === undefined ? undefined
    : typeof inner['body'] === 'string' ? inner['body'] : JSON.stringify(inner['body'])
  return {
    url: inner['url'].trim(),
    method: typeof inner['method'] === 'string' ? inner['method'].trim().toUpperCase() : 'GET',
    headers,
    ...body === undefined ? {} : { body },
  }
}

/**
 * Execute a declarative quota query (`request` + `items` or legacy `mapping`) without `node:vm` extractors.
 * @param spec - Declarative request and field mapping or items.
 * @param variables - Host-resolved template variables.
 * @returns Normalized quota payload.
 */
export async function executeDeclarativeQuota(
  spec: QuotaDeclarativeSpec,
  variables: Readonly<Record<string, string>>,
): Promise<Record<string, unknown>> {
  const req = spec.requestText && spec.requestText.trim() !== ''
    ? parseQuotaRequestText(spec.requestText)
    : spec.request
  const { raw } = await executeQuotaRequest(req, variables)
  if (spec.items !== undefined && spec.items.length > 0) {
    return extractQuotaByItems(raw, spec.items)
  }
  if (spec.mapping !== undefined) {
    return extractQuotaByMapping(raw, spec.mapping)
  }
  return { raw }
}

function substituteVars(input: string, vars: Readonly<Record<string, string>>): string {
  return input.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/gu, (_match, key: string) => vars[key] ?? '')
}

/**
 * Read and parse a bounded JSON request body (max 128 KiB).
 * @param request - Incoming HTTP request.
 * @returns Parsed JSON value.
 */
export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buf.length
    if (total > 128 * 1024) throw new Error('Request body too large')
    chunks.push(buf)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Execute a generic `{ request, extractor }` quota script in an isolated `node:vm` context.
 * @param script - User-provided JavaScript object literal defining `request` and `extractor`.
 * @param variables - Template substitution variables (including Host-resolved `apiKey`).
 * @returns Extracted structured quota object.
 */
export async function executeQuotaScript(script: string, variables: Readonly<Record<string, string>>): Promise<Record<string, unknown>> {
  const sandbox = vm.createContext(Object.create(null) as Record<string, unknown>)
  const evaluated = vm.runInContext(`(${script})`, sandbox, { timeout: 1500 }) as QuotaScriptSpec | null
  if (typeof evaluated !== 'object' || evaluated === null || typeof evaluated.request?.url !== 'string') {
    throw new Error('Script must return { request: { url, method, headers }, extractor(response) }')
  }
  const resolvedUrl = substituteVars(evaluated.request.url, variables).trim()
  if (!/^https?:\/\//u.test(resolvedUrl)) {
    throw new Error(`Invalid request URL: ${resolvedUrl}`)
  }
  const method = (evaluated.request.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(evaluated.request.headers ?? {})) {
    headers[key] = substituteVars(value, variables)
  }
  const body = evaluated.request.body === undefined ? undefined : substituteVars(evaluated.request.body, variables)
  const response = await fetch(resolvedUrl, {
    method,
    headers,
    ...body === undefined ? {} : { body },
    signal: AbortSignal.timeout(8000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}: ${text.slice(0, 200)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  if (typeof evaluated.extractor !== 'function') {
    return { raw: parsed }
  }
  const extracted = evaluated.extractor(parsed)
  if (typeof extracted !== 'object' || extracted === null) {
    throw new Error('extractor(response) must return an object')
  }
  return extracted as Record<string, unknown>
}

interface HostCredentialsLike {
  resolve(ref: string): Promise<{ readonly value: string } | undefined>
}

/**
 * Derive the standard managed credential reference name for a provider route slug.
 * @param provider - Provider route identifier.
 * @returns Uppercase `<ROUTE>_API_KEY` credential reference.
 */
export function deriveHostKeyRef(provider: string): string {
  return `${provider.replace(/[^a-zA-Z0-9]+/gu, '_').toUpperCase()}_API_KEY`
}

/** JSON schema description returned by `GET /api/counter/cli-custom/schema` for the bridge skill. */
export const CUSTOM_CLI_SCHEMA = {
  version: 1,
  templateExample,
  storage: 'counter-model-hub.json (cliSources with origin: "custom")',
  fields: {
    templateJson: 'Complete serialized TEMPLATE.example.json with verified discovery and operations',
    id: 'string (lowercase slug, e.g. "opencode", "zcode"; must not collide with builtin ids unless updating custom)',
    name: 'string (human display name, e.g. "OpenCode")',
    command: 'string (binary name or absolute executable path)',
    modelQuery: 'string (optional non-interactive subcommand or /slash command to list real models)',
    usageQuery: 'string (optional non-interactive subcommand or /slash command for quota/usage)',
    models: 'string[] (verified real model IDs; if omitted, Host probes modelQuery live)',
    transport: '"acp-http-mcp" | "headless-stream-json" | "headless-text" (optional)',
    notes: 'string (optional capability limits discovered during probing)',
    contextWindow: 'number (optional max context window tokens >= 1000; defaults to 1000000)',
    forkSpec: '{ mode: "acp-native" | "cli-flag" | "rpc-method" | "transcript-replay", rpcMethod?: string, argsTemplate?: string[] } (optional)',
    compactSpec: '{ mode: "rpc-method" | "slash-command" | "prompt-handoff", rpcMethod?: string, command?: string } (optional)',
  },
} as const

/** Validate, probe, and persist one AI-bridged custom CLI entry into `counter-model-hub.json`. */
export async function validateAndSaveCustomCli(
  store: CliModelHubExtrasStoreLike,
  input: Record<string, unknown>,
): Promise<
  | { readonly ok: true; readonly source: CliSourceLookupItem; readonly probedModels: readonly CliParsedModel[] }
  | { readonly ok: false; readonly error: string }
> {
  let candidate: CliAdapterTemplate | undefined
  if (input['templateJson'] !== undefined) {
    try {
      if (typeof input['templateJson'] !== 'string') throw new Error('Expected serialized template JSON')
      candidate = parseCliAdapterTemplate(JSON.parse(input['templateJson']), 'custom')
    } catch (error) {
      return { ok: false, error: String(error) }
    }
    if (candidate.binary !== input['command'] || candidate.name !== input['name'] || (input['id'] && candidate.id !== input['id'])) {
      return { ok: false, error: 'Template id, name and binary must match the CLI source' }
    }
  }
  const rawName = typeof input['name'] === 'string' ? input['name'].trim() : ''
  const rawCommand = typeof input['command'] === 'string' ? input['command'].trim() : ''
  const rawId = candidate?.id ?? (typeof input['id'] === 'string' && input['id'].trim() !== ''
    ? input['id'].trim().toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '')
    : rawCommand.replace(/^\/+/u, '').split(/\s+/u)[0]?.toLowerCase().replace(/[^a-z0-9-]+/gu, '-') ?? '')
  if (rawId === '' || rawName === '' || rawCommand === '') {
    return { ok: false, error: 'Fields "id" (or derivable command), "name", and "command" are required.' }
  }
  const existing = getCliTemplate(rawId)
  const template = candidate ?? existing
  if (existing?.origin === 'builtin' || (candidate && getCliTemplate(rawCommand)?.origin === 'builtin')) {
    return { ok: false, error: `"${rawId}" is a builtin natively supported CLI and does not need a custom bridge entry.` }
  }
  if (template && template.binary !== rawCommand) return { ok: false, error: 'Command does not match registered template' }
  const executablePath = resolveCliExecutable(rawCommand)
  if (executablePath === null) {
    return { ok: false, error: `Executable not found in PATH: ${rawCommand}` }
  }
  const version = await readVersion(executablePath, template?.versionArgs)
  const modelQuery = template ? templateToRegistryEntry(template).defaultModelQuery : (typeof input['modelQuery'] === 'string' ? input['modelQuery'].trim() : '')
  const usageQuery = template ? templateToRegistryEntry(template).defaultUsageQuery : (typeof input['usageQuery'] === 'string' ? input['usageQuery'].trim() : '')
  const transport = typeof input['transport'] === 'string' ? input['transport'].trim() : undefined
  const notes = typeof input['notes'] === 'string' ? input['notes'].trim() : undefined
  const rawContextWindow = input['contextWindow']
  const contextWindow = typeof rawContextWindow === 'number' && Number.isSafeInteger(rawContextWindow) && rawContextWindow >= 1000
    ? rawContextWindow
    : undefined
  const rawFork = input['forkSpec']
  let forkSpec: CliForkSpec | undefined
  if (typeof rawFork === 'object' && rawFork !== null && !Array.isArray(rawFork)) {
    const f = rawFork as Record<string, unknown>
    const mode = f['mode']
    if (mode === 'acp-native' || mode === 'cli-flag' || mode === 'rpc-method' || mode === 'transcript-replay') {
      const rpcMethod = typeof f['rpcMethod'] === 'string' && f['rpcMethod'].trim() !== '' ? f['rpcMethod'].trim() : undefined
      const argsTemplate = Array.isArray(f['argsTemplate'])
        ? f['argsTemplate'].filter((a): a is string => typeof a === 'string' && a.trim() !== '')
        : undefined
      forkSpec = {
        mode,
        ...rpcMethod === undefined ? {} : { rpcMethod },
        ...argsTemplate === undefined || argsTemplate.length === 0 ? {} : { argsTemplate },
      }
    }
  }
  const rawCompact = input['compactSpec']
  let compactSpec: CliCompactSpec | undefined
  if (typeof rawCompact === 'object' && rawCompact !== null && !Array.isArray(rawCompact)) {
    const c = rawCompact as Record<string, unknown>
    const mode = c['mode']
    if (mode === 'rpc-method' || mode === 'slash-command' || mode === 'prompt-handoff') {
      const rpcMethod = typeof c['rpcMethod'] === 'string' && c['rpcMethod'].trim() !== '' ? c['rpcMethod'].trim() : undefined
      const command = typeof c['command'] === 'string' && c['command'].trim() !== '' ? c['command'].trim() : undefined
      compactSpec = {
        mode,
        ...rpcMethod === undefined ? {} : { rpcMethod },
        ...command === undefined ? {} : { command },
      }
    }
  }

  let probedModels: readonly CliParsedModel[] = []
  let models = Array.isArray(input['models'])
    ? [...new Set(input['models'].filter((m): m is string => typeof m === 'string' && m.trim() !== '').map(m => m.trim()))]
    : []

  if (candidate && input['models'] === undefined) {
    const previous = store.getExtras().cliSources.find(source => source.id === rawId)
    if (previous) models = [...previous.models]
  }
  if (modelQuery !== '') {
    const probed = await runCliQuery(executablePath, modelQuery, 'models', template)
    if (candidate && !probed.ok) return probed
    if (probed.ok) {
      if (candidate && models.some(id => !probed.models.some(m => m.id === id))) return { ok: false, error: 'Selected model missing from live discovery' }
      if (candidate?.capabilities.usageSupported) {
        const usage = await runCliQuery(executablePath, usageQuery, 'usage', candidate)
        if (!usage.ok) return usage
      }
      if (candidate) saveUserCliTemplate(candidate)
      probedModels = probed.models
      if (probed.models.length > 0) {
        updateCliCache(rawId, executablePath, cacheVersion(version, template), {
          models: probed.models,
          modelsFetchedAt: probed.fetchedAt ?? Date.now(),
        })
      }
      if (models.length === 0) {
        models = probed.models.map(m => m.id)
      }
    } else if (models.length === 0) {
      return { ok: false, error: `Model probe failed (${modelQuery}): ${probed.error}` }
    }
  }
  if (models.length === 0) {
    return { ok: false, error: 'No real models were provided or returned by modelQuery. Probe the CLI first.' }
  }

  const current = store.getExtras()
  const prior = current.cliSources.find(item => item.id === rawId)
  const entry: CliSourceLookupItem = {
    ...candidate && prior ? prior : {},
    id: rawId,
    name: rawName,
    command: rawCommand,
    executablePath,
    version,
    modelQuery,
    usageQuery,
    models,
    origin: 'custom',
    driver: template ? templateProtocolToDriver(template.protocol) : 'custom',
    ...transport === undefined || transport === '' ? {} : { transport },
    ...notes === undefined || notes === '' ? {} : { notes },
    ...contextWindow === undefined ? {} : { contextWindow },
    forkSpec: template?.operations.fork ?? forkSpec ?? { mode: 'transcript-replay' },
    compactSpec: template?.operations.compact ?? compactSpec ?? { mode: 'prompt-handoff' },
  }
  const remaining = current.cliSources.filter(item => item.id !== rawId)
  store.setExtras({
    ...current,
    cliSources: [...remaining, entry],
  })
  return { ok: true, source: entry, probedModels }
}

/**
 * Register Counter Model Hub routes (`/api/counter/cli-detect`, `/api/counter/cli-query`,
 * `/api/counter/cli-custom`, `/api/counter/cli-custom/schema`, and `/api/counter/quota-test`)
 * plus the Main-only `cli_bridge_save` tool on `ctx.tools`.
 * @param ctx - Cordis context providing `webServer`.
 * @param options - Optional shared Model Hub extras store for custom CLI persistence and lookup.
 */
export function registerCounterCliDetectRoute(
  ctx: Context,
  options?: { readonly extrasStore?: CliModelHubExtrasStoreLike },
): void {
  const extrasStore = options?.extrasStore

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-detect',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      const tools = await detectInstalledClis()
      const whitelist = loadAllCliTemplates().map(templateToRegistryEntry).map(item => ({
        id: item.id,
        name: item.name,
        binary: item.binary,
        driver: item.driver,
        verified: item.verified,
      }))
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ tools, whitelist }))
    },
  }), 'counter: cli-detect route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-query',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as {
          cliId?: string
          kind?: string
          force?: boolean
          allowStale?: boolean
        }
        const kind = body.kind === 'usage' ? 'usage' : 'models'
        const cliId = typeof body.cliId === 'string' ? body.cliId.trim() : ''
        if (cliId === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Field "cliId" is required. Arbitrary commands are not allowed.' }))
          return
        }
        const result = await runRegisteredCliQuery({
          cliId,
          kind,
          ...body.force === undefined ? {} : { force: body.force },
          ...body.allowStale === undefined ? {} : { allowStale: body.allowStale },
          ...extrasStore === undefined ? {} : { customSources: extrasStore.getExtras().cliSources },
        })
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify(result))
      } catch (error) {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: cli-query route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-custom/schema',
    handler: (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(CUSTOM_CLI_SCHEMA))
    },
  }), 'counter: cli-custom schema route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-custom',
    handler: async (request, response) => {
      if (extrasStore === undefined) {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Model Hub store is unavailable' }))
        return
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as Record<string, unknown>
        const result = await validateAndSaveCustomCli(extrasStore, body)
        response.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify(result))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: cli-custom route')

  if (extrasStore !== undefined) {
    ctx.inject(['tools'], (toolCtx) => {
      toolCtx.effect(() => toolCtx.tools.register(defineTool({
        name: 'cli_bridge_save',
        host: 'independent',
        description:
          'Save or update a non-whitelisted custom local CLI (e.g. OpenCode, zcode, or other CLI tools) '
          + 'in Counter Model Hub (`counter-model-hub.json`). Builtin CLIs (agy, claude, codex) are rejected. '
          + 'Always probe the real binary first (`--help`, version, ACP support, non-interactive model/usage commands) '
          + 'and only pass real verified models.',
        parameters: {
          templateJson: { type: 'string', description: 'Complete serialized CLI adapter template (TEMPLATE.example.json). Models and enabled usage probes run before installation. Use only trusted read-only probes.' },
          id: { type: 'string', description: 'Optional lowercase slug (e.g. "opencode"). Defaults to command name.' },
          name: { type: 'string', required: true, description: 'Display name shown in Settings -> CLI.' },
          command: { type: 'string', required: true, description: 'CLI binary name or absolute path.' },
          modelQuery: { type: 'string', description: 'Optional subcommand or /slash command to list real models.' },
          usageQuery: { type: 'string', description: 'Optional subcommand or /slash command for usage/quota.' },
          models: {
            type: 'array',
            items: { type: 'string' },
            description: 'Verified real model IDs. If omitted, Counter probes modelQuery live.',
          },
          transport: {
            type: 'string',
            enum: ['acp-http-mcp', 'headless-stream-json', 'headless-text'],
            description: 'Detected transport capability reported honestly to the user.',
          },
          notes: { type: 'string', description: 'Optional honest capability summary/limits.' },
          forkSpec: {
            type: 'object',
            additionalProperties: false,
            description: 'Optional probed session fork capability (`acp-native`, `cli-flag`, `rpc-method`, or `transcript-replay`).',
            properties: {
              mode: { type: 'string', enum: ['acp-native', 'cli-flag', 'rpc-method', 'transcript-replay'], required: true },
              rpcMethod: { type: 'string' },
              argsTemplate: { type: 'array', items: { type: 'string' } },
            },
          },
          compactSpec: {
            type: 'object',
            additionalProperties: false,
            description: 'Optional probed session compaction capability (`rpc-method`, `slash-command`, or `prompt-handoff`).',
            properties: {
              mode: { type: 'string', enum: ['rpc-method', 'slash-command', 'prompt-handoff'], required: true },
              rpcMethod: { type: 'string' },
              command: { type: 'string' },
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              saved: { type: 'boolean', required: true },
              id: { type: 'string', required: true },
              name: { type: 'string', required: true },
              command: { type: 'string', required: true },
              modelCount: { type: 'integer', required: true },
              probedModelCount: { type: 'integer', required: true },
            },
          },
          render: (_args, value) => [{
            type: 'text',
            text: `Saved custom CLI "${value.name}" (${value.id}, ${value.command}) with ${String(value.modelCount)} model(s) to Counter Model Hub.`,
          }],
        },
        execute: async (args, exec) => {
          const origin = exec.agent?.session.header.origin
          if (origin === 'subagent') {
            throw new ToolArgsError(['cli_bridge_save may only be called from the Main conversation.'])
          }
          const result = await validateAndSaveCustomCli(extrasStore, args)
          if (!result.ok) {
            throw new ToolArgsError([result.error])
          }
          return {
            saved: true,
            id: result.source.id,
            name: result.source.name,
            command: result.source.command,
            modelCount: result.source.models.length,
            probedModelCount: result.probedModels.length,
          }
        },
        presentCall: args => ({
          card: 'generic',
          title: `Bridge CLI · ${args.name}`,
          kind: 'other',
          rawInput: args,
        }),
      })), 'counter: cli_bridge_save tool')
    })
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/quota-test',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      try {
        const body = (await readJsonBody(request)) as QuotaTestRequest & {
          readonly requestText?: string
          readonly request?: QuotaRequestSpec
          readonly mapping?: QuotaFieldMapping
          readonly items?: readonly QuotaMappingItem[]
        }
        const vars: Record<string, string> = { ...(body.variables ?? {}) }
        if ((vars['apiKey'] ?? '').trim() === '') {
          const creds = (ctx as { get(name: string): unknown }).get('credentials') as HostCredentialsLike | undefined
          const ref = body.apiKeyEnv?.trim() || (body.provider ? deriveHostKeyRef(body.provider) : '')
          if (creds !== undefined && ref !== '') {
            const resolved = await creds.resolve(ref).catch(() => undefined)
            if (resolved?.value !== undefined) {
              vars['apiKey'] = resolved.value
              if ((vars['accessToken'] ?? '').trim() === '') vars['accessToken'] = resolved.value
            }
          }
        }
        const reqSpec = typeof body.requestText === 'string' && body.requestText.trim() !== ''
          ? parseQuotaRequestText(body.requestText)
          : body.request
        if (reqSpec !== undefined && typeof reqSpec.url === 'string' && reqSpec.url.trim() !== '') {
          const { status, raw } = await executeQuotaRequest(reqSpec, vars)
          const data = body.items !== undefined && body.items.length > 0
            ? extractQuotaByItems(raw, body.items)
            : body.mapping !== undefined ? extractQuotaByMapping(raw, body.mapping) : undefined
          response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, status, raw, ...data === undefined ? {} : { data } }))
          return
        }
        if (typeof body.script !== 'string' || body.script.trim() === '') {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: 'Missing quota request or script' }))
          return
        }
        const data = await executeQuotaScript(body.script, vars)
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, data }))
      } catch (error) {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'counter: quota-test route')
}
