/**
 * Persistent native ACP (Agent Client Protocol) CLI session driver for Counter.
 * Connects any ACP-capable CLI (e.g. `agy acp`) as a long-lived session wired to Counter's
 * loopback HTTP MCP endpoint (`/api/counter/mcp`), avoiding XML tool bridges and per-step restarts.
 * @module @deepseek-ai/dsh-web-app/counter-acp-session
 */

import type { CliAdapterTemplate, CliTemplateForkOp } from './counter-cli-templates.ts'
import { field } from './counter-cli-discovery.ts'
import { guardMounts, stopCommandGroup, bindProcessGrant } from './counter-mount-guard.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import type { CliCompactSpec } from './counter-cli-detect.ts'

/** One structured permission option sent by an ACP agent during `session/request_permission`. */
export interface AcpPermissionOption {
  readonly optionId: string
  readonly name?: string
  readonly kind?: string
}

/** Incoming ACP permission request passed to the Host approval bridge. */
export interface AcpPermissionRequest {
  readonly sessionId: string
  readonly toolName: string
  readonly toolKind?: string
  readonly toolTitle?: string
  readonly toolCallId?: string
  readonly rawArgs: unknown
  readonly options: readonly AcpPermissionOption[]
}

/** One file location hint emitted with an ACP `tool_call` update. */
export interface AcpToolLocation {
  readonly path: string
  readonly line?: number
}

/** One advertised ACP model option returned by `session/new`. */
export interface AcpAdvertisedModel {
  readonly modelId: string
  readonly name: string
}

/** One advertised ACP permission/execution mode returned by `session/new`. */
export interface AcpAdvertisedMode {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** One advertised ACP slash command pushed via `available_commands_update`. */
export interface AcpAdvertisedCommand {
  readonly name: string
  readonly description?: string
}

/** Incremental streaming update emitted during an ACP turn. */
export interface AcpSessionUpdate {
  readonly kind: string
  readonly textDelta?: string
  readonly reasoningDelta?: string
  readonly toolCallId?: string
  readonly toolKind?: string
  readonly toolName?: string
  readonly toolStatus?: string
  readonly toolTitle?: string
  readonly toolCommand?: string
  readonly toolExitCode?: number | null
  readonly toolRawInput?: unknown
  readonly toolRawOutput?: unknown
  readonly toolLocations?: readonly AcpToolLocation[]
  readonly toolContentText?: string
  readonly usage?: Record<string, unknown>
}

/** Result returned when one persistent ACP prompt turn completes. */
export interface AcpTurnResult {
  readonly stopReason: string
  readonly text: string
  readonly reasoning: string
  readonly usage?: Record<string, unknown>
}

/** Multimodal content block accepted by ACP `session/prompt`. */
export type AcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }

/** Startup configuration for one persistent native ACP CLI session. */
export interface CounterAcpSessionOptions {
  readonly grantSignal?: AbortSignal | undefined
  readonly sandboxMode?: 'workspace-write' | 'read-only' | undefined
  readonly requestCodexApproval?: ((name: string, reason: string, signal: AbortSignal) => Promise<boolean>) | undefined
  readonly readOnlyRoots?: readonly string[] | undefined
  readonly hasWorkspaceMounts?: boolean
  readonly executablePath: string
  readonly template?: CliAdapterTemplate
  readonly args?: readonly string[]
  readonly cwd: string
  readonly model?: string
  readonly modeId?: string
  readonly mcpServerName?: string
  readonly mcpUrl?: string
  readonly mcpToken?: string
  readonly systemPromptAppend?: string
  /** Optional persisted ACP sessionId to restore via `session/resume` or `session/load` on cold start. */
  readonly resumeSessionId?: string
  readonly onUpdate?: (update: AcpSessionUpdate) => void
  /** Defaults safely to denying (`undefined`) when omitted. */
  readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
  /** Per-turn cleanup callback (invoked when a turn lease releases). */
  readonly onDisposeToken?: () => void
  /** Session-lifetime cleanup callback (invoked only when the logical session is closed/evicted). */
  readonly onDisposeSession?: (sessionId: string) => void
  /** Invoked whenever `available_commands_update` refreshes a logical session's advertised slash commands. */
  readonly onCommandsUpdated?: (sessionId: string, commands: readonly AcpAdvertisedCommand[]) => void
  /** Optional diagnostic logger for non-fatal protocol warnings (e.g. `set_model` / `set_mode` rejections). */
  readonly onWarning?: (message: string) => void
  readonly requestTimeoutMs?: number
}

interface PendingRpc {
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly method: string
  timer: NodeJS.Timeout
  readonly resetTimer?: () => void
}

interface AcpSessionMetadata {
  readonly availableModels: readonly AcpAdvertisedModel[]
  readonly availableModes: readonly AcpAdvertisedMode[]
  readonly availableEfforts: readonly string[]
  readonly currentModeId: string | undefined
  readonly modelConfigId: string | undefined
  readonly effortConfigId: string | undefined
  readonly modeConfigId: string | undefined
}

const EMPTY_ACP_METADATA: AcpSessionMetadata = {
  availableModels: [],
  availableModes: [],
  availableEfforts: [],
  currentModeId: undefined,
  modelConfigId: undefined,
  effortConfigId: undefined,
  modeConfigId: undefined,
}

function parseAcpSessionMetadata(res: Record<string, unknown>): AcpSessionMetadata {
  const modelsObj = res['models'] as { availableModels?: unknown } | undefined
  let availableModels: AcpAdvertisedModel[] = Array.isArray(modelsObj?.availableModels)
    ? modelsObj.availableModels
      .filter((m): m is { modelId: string; name?: string } => (
        typeof m === 'object' && m !== null && typeof (m as { modelId?: unknown }).modelId === 'string'
      ))
      .map(m => ({ modelId: m.modelId, name: typeof m.name === 'string' ? m.name : m.modelId }))
    : []
  const modesObj = res['modes'] as { availableModes?: unknown; currentModeId?: unknown } | undefined
  let availableModes: AcpAdvertisedMode[] = Array.isArray(modesObj?.availableModes)
    ? modesObj.availableModes
      .filter((m): m is { id: string; name?: string; description?: string } => (
        typeof m === 'object' && m !== null && typeof (m as { id?: unknown }).id === 'string'
      ))
      .map(m => ({
        id: m.id,
        name: typeof m.name === 'string' ? m.name : m.id,
        ...typeof m.description === 'string' ? { description: m.description } : {},
      }))
    : []
  let currentModeId = typeof modesObj?.currentModeId === 'string' ? modesObj.currentModeId : undefined
  let availableEfforts: string[] = []
  let modelConfigId: string | undefined
  let effortConfigId: string | undefined
  let modeConfigId: string | undefined

  const configOptions = res['configOptions']
  if (Array.isArray(configOptions)) {
    for (const rawOpt of configOptions) {
      if (typeof rawOpt !== 'object' || rawOpt === null) continue
      const opt = rawOpt as {
        readonly id?: unknown
        readonly category?: unknown
        readonly currentValue?: unknown
        readonly options?: unknown
      }
      const id = typeof opt.id === 'string' && opt.id.trim() !== '' ? opt.id.trim() : undefined
      const category = typeof opt.category === 'string' ? opt.category : undefined
      const opts = Array.isArray(opt.options)
        ? opt.options.filter((o): o is { value: string; name?: string; description?: string } => (
          typeof o === 'object' && o !== null && typeof (o as { value?: unknown }).value === 'string'
        ))
        : []
      if (id === undefined) continue
      if (category === 'model') {
        modelConfigId = id
        if (availableModels.length === 0 && opts.length > 0) {
          availableModels = opts.map(o => ({
            modelId: o.value,
            name: typeof o.name === 'string' && o.name.trim() !== '' ? o.name.trim() : o.value,
          }))
        }
      } else if (category === 'mode') {
        modeConfigId = id
        if (availableModes.length === 0 && opts.length > 0) {
          availableModes = opts.map(o => ({
            id: o.value,
            name: typeof o.name === 'string' && o.name.trim() !== '' ? o.name.trim() : o.value,
            ...typeof o.description === 'string' && o.description.trim() !== '' ? { description: o.description.trim() } : {},
          }))
        }
        if (currentModeId === undefined && typeof opt.currentValue === 'string' && opt.currentValue.trim() !== '') {
          currentModeId = opt.currentValue.trim()
        }
      } else if (category === 'thought_level') {
        effortConfigId = id
        availableEfforts = [...new Set(opts.map(o => o.value.trim()).filter(v => v !== '' && v !== 'default'))]
      }
    }
  }

  return {
    availableModels,
    availableModes,
    availableEfforts,
    currentModeId,
    modelConfigId,
    effortConfigId,
    modeConfigId,
  }
}

class AcpModelSelectionError extends Error {}

function acpMcpServers(enabled: boolean, name: string, options: {
  readonly mcpUrl?: string
  readonly mcpToken?: string
}) {
  if (!enabled || options.mcpUrl === undefined || options.mcpToken === undefined) return []
  return [{
    type: 'http',
    name,
    url: options.mcpUrl,
    headers: [{ name: 'Authorization', value: `Bearer ${options.mcpToken}` }],
  }]
}

/**
 * Reusable long-lived ACP CLI session with native HTTP MCP attachment, model switching,
 * streaming callbacks, permission bridging, cancellation, and clean teardown.
 */
export class CounterAcpSession {
  sessionId: string
  readonly supportsSystemPromptAppend: boolean
  readonly supportsSessionClose: boolean
  readonly supportsSessionFork: boolean
  readonly supportsSessionResume: boolean
  readonly supportsSessionLoad: boolean
  readonly supportsImagePrompt: boolean
  readonly wasResumed: boolean
  availableModels: readonly AcpAdvertisedModel[]
  availableModes: readonly AcpAdvertisedMode[]
  availableEfforts: readonly string[]
  private modelConfigId: string | undefined
  private effortConfigId: string | undefined
  private modeConfigId: string | undefined
  private readonly commandsBySession = new Map<string, readonly AcpAdvertisedCommand[]>()

  get availableCommands(): readonly AcpAdvertisedCommand[] {
    return this.commandsFor(this.sessionId)
  }

  commandsFor(sessionId: string): readonly AcpAdvertisedCommand[] {
    return this.commandsBySession.get(sessionId) ?? []
  }

  currentModeId: string | undefined
  private readonly proc: ChildProcessWithoutNullStreams
  private readonly rl: Interface
  private readonly pending = new Map<number, PendingRpc>()
  private onUpdate: ((update: AcpSessionUpdate) => void) | undefined
  private onPermissionRequest: ((request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined) | undefined
  private onDisposeToken: (() => void) | undefined
  private onCommandsUpdated: ((sessionId: string, commands: readonly AcpAdvertisedCommand[]) => void) | undefined
  private onWarning: ((message: string) => void) | undefined
  private readonly sessionDisposers = new Map<string, () => void>()
  private readonly requestTimeoutMs: number
  private nextId = 1
  private disposed = false
  private currentText = ''
  private currentReasoning = ''
  private currentUsage: Record<string, unknown> | undefined
  latestContextUsedTokens: number | undefined

  private readonly requireModelRpc: boolean
  private readonly modelMethod: string | undefined
  private readonly effortMethod: string | undefined
  private readonly mcpServerName: string
  private readonly allowMcp: boolean

  private processGrant: AbortSignal | undefined

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    rl: Interface,
    sessionId: string,
    supportsSystemPromptAppend: boolean,
    supportsSessionClose: boolean,
    supportsSessionFork: boolean,
    supportsSessionResume: boolean,
    supportsSessionLoad: boolean,
    supportsImagePrompt: boolean,
    wasResumed: boolean,
    options: CounterAcpSessionOptions,
    metadata: AcpSessionMetadata = EMPTY_ACP_METADATA,
  ) {
    this.effortMethod = options.template?.operations.setEffort.mode === 'rpc-method'
      ? options.template.operations.setEffort.rpcMethod
      : undefined
    this.requireModelRpc = options.template?.operations.setModel.mode === 'rpc-method'
    this.modelMethod = options.template === undefined
      ? 'session/set_model'
      : options.template.operations.setModel.mode === 'rpc-method'
        ? (options.template.operations.setModel.rpcMethod ?? 'session/set_model')
        : undefined
    this.mcpServerName = options.mcpServerName ?? 'counter'
    this.allowMcp = options.template?.mcp.mode !== 'none'
    this.proc = proc
    this.rl = rl
    this.sessionId = sessionId
    this.supportsSystemPromptAppend = supportsSystemPromptAppend
    this.supportsSessionClose = supportsSessionClose
    this.supportsSessionFork = supportsSessionFork
    this.supportsSessionResume = supportsSessionResume
    this.supportsSessionLoad = supportsSessionLoad
    this.supportsImagePrompt = supportsImagePrompt
    this.wasResumed = wasResumed
    this.availableModels = metadata.availableModels
    this.availableModes = metadata.availableModes
    this.availableEfforts = metadata.availableEfforts
    this.currentModeId = metadata.currentModeId
    this.modelConfigId = metadata.modelConfigId
    this.effortConfigId = metadata.effortConfigId
    this.modeConfigId = metadata.modeConfigId
    this.onUpdate = options.onUpdate
    this.onPermissionRequest = options.onPermissionRequest
    this.onDisposeToken = options.onDisposeToken
    this.onCommandsUpdated = options.onCommandsUpdated
    this.onWarning = options.onWarning
    if (options.onDisposeSession !== undefined) {
      const cb = options.onDisposeSession
      this.sessionDisposers.set(sessionId, () => { cb(sessionId) })
    }
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000

    this.rl.on('line', (line) => { this.handleLine(line) })
    this.processGrant = options.grantSignal
    this.proc.on('exit', () => { this.failAllPending(new Error('ACP process exited')) })
    this.proc.on('error', (err) => { this.failAllPending(err) })
  }

  /**
   * Spawn a persistent warm ACP process that can host multiple sequential sessions
   * via `session/new` without paying the process-startup and `initialize` handshake again.
   * @param options - Executable, workspace root, optional initial HTTP MCP credentials, and callbacks.
   * @returns Ready-to-prompt persistent ACP session handle.
   */
  static async open(options: CounterAcpSessionOptions): Promise<CounterAcpSession> {
    options.grantSignal?.throwIfAborted()
    const flags = options.sandboxMode && options.template?.sandboxArgs?.[options.sandboxMode]
    const proc = spawn(...guardMounts(options.executablePath, [...options.args ?? ['acp'], ...flags ?? []], options.readOnlyRoots), {
      detached: process.platform !== 'win32',
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    bindProcessGrant(proc, options.grantSignal)
    const rl = createInterface({ input: proc.stdout })

    // Use a temporary listener only until `initialize` and `session/new` complete.
    const bootstrapPending = new Map<number, PendingRpc>()
    let bootstrapId = 1
    let initialCommands: Record<string, unknown> | undefined
    const sendRaw = (payload: Record<string, unknown>): void => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
    }
    const callRaw = (method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = bootstrapId++
        const timer = setTimeout(() => {
          bootstrapPending.delete(id)
          reject(new Error(`ACP ${method} timed out after ${String(timeoutMs)}ms`))
        }, timeoutMs)
        bootstrapPending.set(id, { resolve, reject, method, timer })
        sendRaw({ id, method, params })
      })

    const onBootstrapLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        return
      }
      // A response and the initial command list can arrive in the same stdout chunk.
      // Preserve the latest snapshot until the permanent session listener is attached.
      if (msg['method'] === 'session/update') {
        const params = msg['params'] as Record<string, unknown> | undefined
        const update = params?.['update'] as Record<string, unknown> | undefined
        if (update?.['sessionUpdate'] === 'available_commands_update') initialCommands = params
        return
      }
      if (msg['method'] === 'session/request_permission') {
        sendRaw({ id: msg['id'], result: { outcome: { outcome: 'cancelled' } } })
        return
      }
      const id = msg['id']
      if (typeof id !== 'number' || msg['method'] !== undefined) return
      const waiter = bootstrapPending.get(id)
      if (waiter === undefined) return
      bootstrapPending.delete(id)
      clearTimeout(waiter.timer)
      const err = msg['error']
      if (typeof err === 'object' && err !== null) {
        const message = typeof (err as Record<string, unknown>)['message'] === 'string'
          ? (err as Record<string, unknown>)['message'] as string
          : JSON.stringify(err)
        waiter.reject(new Error(message))
        return
      }
      waiter.resolve((msg['result'] as Record<string, unknown> | undefined) ?? {})
    }

    const onBootstrapExit = (): void => {
      for (const waiter of bootstrapPending.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('ACP process exited during startup'))
      }
      bootstrapPending.clear()
    }

    rl.on('line', onBootstrapLine)
    proc.once('exit', onBootstrapExit)

    try {
      const initRes = await callRaw('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'counter-host', version: '0.3.0-rc.1' },
      })
      const agentCaps = (initRes['agentCapabilities'] as Record<string, unknown> | undefined) ?? {}
      const meta = (agentCaps['_meta'] as Record<string, unknown> | undefined) ?? {}
      const antigravity = (meta['antigravity'] as Record<string, unknown> | undefined) ?? {}
      const systemPromptCaps = (antigravity['systemPrompt'] as Record<string, unknown> | undefined) ?? {}
      const supportsAppend = systemPromptCaps['append'] === true
      const sessionCaps = (agentCaps['sessionCapabilities'] as Record<string, unknown> | undefined) ?? {}
      const promptCaps = (agentCaps['promptCapabilities'] as Record<string, unknown> | undefined) ?? {}
      const supportsClose = 'close' in sessionCaps
      const supportsFork = 'fork' in sessionCaps
      const supportsResume = 'resume' in sessionCaps
      const supportsLoad = agentCaps['loadSession'] === true || agentCaps['load_session'] === true || 'load' in sessionCaps
      const supportsImagePrompt = promptCaps['image'] === true

      const allowMcp = options.template?.mcp.mode !== 'none'
      const mcpServers = acpMcpServers(allowMcp, options.mcpServerName ?? 'counter', options)

      let sessionId = ''
      let wasResumed = false
      let metadata: AcpSessionMetadata = EMPTY_ACP_METADATA
      const resumeId = options.resumeSessionId?.trim()
      if (resumeId !== undefined && resumeId !== '' && (supportsResume || supportsLoad)) {
        const resumeParams: Record<string, unknown> = { sessionId: resumeId, cwd: options.cwd, mcpServers }
        if (supportsResume) {
          try {
            const res = await callRaw('session/resume', resumeParams)
            sessionId = typeof res['sessionId'] === 'string' && res['sessionId'] !== '' ? res['sessionId'] : resumeId
            metadata = parseAcpSessionMetadata(res)
            wasResumed = true
          } catch {
            // Fall through to session/load or session/new.
          }
        }
        if (!wasResumed && supportsLoad) {
          try {
            const res = await callRaw('session/load', resumeParams)
            sessionId = typeof res['sessionId'] === 'string' && res['sessionId'] !== '' ? res['sessionId'] : resumeId
            metadata = parseAcpSessionMetadata(res)
            wasResumed = true
          } catch {
            // Fall through to session/new.
          }
        }
      }

      if (!wasResumed) {
        const sessionParams: Record<string, unknown> = {
          cwd: options.cwd,
          mcpServers,
          ...supportsAppend && options.systemPromptAppend !== undefined && options.systemPromptAppend.trim() !== ''
            ? { _meta: { antigravity: { systemPrompt: { append: options.systemPromptAppend } } } }
            : {},
        }
        const sessRes = await callRaw('session/new', sessionParams)
        sessionId = typeof sessRes['sessionId'] === 'string' ? sessRes['sessionId'] : ''
        if (sessionId === '') throw new Error('ACP session/new returned empty sessionId')
        metadata = parseAcpSessionMetadata(sessRes)
      }

      rl.off('line', onBootstrapLine)
      proc.off('exit', onBootstrapExit)

      const session = new CounterAcpSession(
        proc,
        rl,
        sessionId,
        supportsAppend,
        supportsClose,
        supportsFork,
        supportsResume,
        supportsLoad,
        supportsImagePrompt,
        wasResumed,
        options,
        metadata,
      )
      session.nextId = bootstrapId
      if (initialCommands && (initialCommands['sessionId'] === undefined || initialCommands['sessionId'] === sessionId)) {
        session.handleSessionUpdate(initialCommands)
      }
      if (options.modeId !== undefined && options.modeId.trim() !== '') {
        await session.trySetMode(options.modeId.trim())
      }
      if (options.model !== undefined && options.model.trim() !== '') {
        await session.selectModel(options.model.trim())
      }
      return session
    } catch (error) {
      rl.off('line', onBootstrapLine)
      proc.off('exit', onBootstrapExit)
      rl.close()
      try { stopCommandGroup(proc) } catch { /* ignore */ }
      options.onDisposeToken?.()
      if (options.onDisposeSession !== undefined) options.onDisposeSession('')
      throw error
    }
  }

  /** Whether the underlying ACP child process is still alive and writable. */
  get isAlive(): boolean {
    return !this.disposed && !this.processGrant?.aborted && this.proc.exitCode === null && !this.proc.killed
  }

  /**
   * Rebind per-turn callbacks and optional HTTP MCP token cleanup for a reused pooled session.
   * @param callbacks - Fresh turn-scoped callbacks.
   */
  rebindTurn(callbacks: {
    readonly onUpdate?: (update: AcpSessionUpdate) => void
    readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
    readonly onDisposeToken?: () => void
    readonly onWarning?: (message: string) => void
  }): void {
    this.onUpdate = callbacks.onUpdate
    this.onPermissionRequest = callbacks.onPermissionRequest
    this.onDisposeToken = callbacks.onDisposeToken
    if (callbacks.onWarning !== undefined) this.onWarning = callbacks.onWarning
  }

  /** Register a cleanup hook executed only when this logical session is closed/evicted (not per turn). */
  registerSessionDisposer(sessionId: string, disposer: () => void): void {
    this.sessionDisposers.set(sessionId, disposer)
  }

  private applyMetadata(meta: AcpSessionMetadata): void {
    this.availableModels = meta.availableModels
    this.availableModes = meta.availableModes
    this.availableEfforts = meta.availableEfforts
    this.currentModeId = meta.currentModeId
    this.modelConfigId = meta.modelConfigId
    this.effortConfigId = meta.effortConfigId
    this.modeConfigId = meta.modeConfigId
  }

  /** Switch the active ACP execution/approval mode (`default` | `accept-edits` | `auto` | `plan` or `configOptions` mode). */
  async setMode(modeId: string): Promise<void> {
    if (this.modeConfigId !== undefined) {
      const res = await this.rpc('session/set_config_option', {
        sessionId: this.sessionId,
        configId: this.modeConfigId,
        value: modeId,
      })
      if (Array.isArray(res['configOptions'])) this.applyMetadata(parseAcpSessionMetadata(res))
      this.currentModeId = modeId
      return
    }
    await this.rpc('session/set_mode', { sessionId: this.sessionId, modeId })
    this.currentModeId = modeId
  }

  /** Attempt `session/set_mode` (or `session/set_config_option`), skipping unknown modes declared via `configOptions`. */
  async trySetMode(modeId: string): Promise<boolean> {
    if (this.modeConfigId !== undefined && this.availableModes.length > 0 && !this.availableModes.some(m => m.id === modeId)) {
      return false
    }
    try {
      await this.setMode(modeId)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.onWarning?.(`ACP session/set_mode("${modeId}") failed: ${message}`)
      return false
    }
  }

  async trySetEffort(effort: string): Promise<boolean> {
    if (!this.effortMethod) return false
    try {
      if (this.effortMethod === 'session/set_config_option' || this.effortConfigId !== undefined) {
        const res = await this.rpc('session/set_config_option', {
          sessionId: this.sessionId,
          configId: this.effortConfigId ?? 'effort',
          value: effort,
        })
        if (Array.isArray(res['configOptions'])) this.applyMetadata(parseAcpSessionMetadata(res))
      } else {
        await this.rpc(this.effortMethod, { sessionId: this.sessionId, effort })
      }
      return true
    } catch {
      this.onWarning?.('ACP effort update failed')
      return false
    }
  }

  /** A declared model RPC is part of the route contract. Never prompt a fallback model on rejection. */
  async selectModel(modelId: string): Promise<boolean> {
    if (!this.requireModelRpc) return this.trySetModel(modelId)
    try {
      await this.setModel(modelId)
      return true
    } catch (cause) {
      throw new AcpModelSelectionError(`ACP could not select model "${modelId}": ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    }
  }

  /** Attempt `session/set_model`, surfacing failures through `onWarning` instead of swallowing silently. */
  async trySetModel(modelId: string): Promise<boolean> {
    if (this.modelMethod === undefined) return false
    try {
      await this.setModel(modelId)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.onWarning?.(`ACP ${this.modelMethod}("${modelId}") failed: ${message}`)
      return false
    }
  }

  /** Clear turn callbacks and revoke the turn's scoped MCP token without terminating the warm process. */
  releaseTurn(): void {
    const disposeToken = this.onDisposeToken
    this.onUpdate = undefined
    this.onPermissionRequest = undefined
    this.onDisposeToken = undefined
    disposeToken?.()
  }

  /**
   * Switch the active logical session ID on this live ACP process and rebind turn callbacks
   * without closing the previous session or invalidating its KV cache.
   */
  switchSession(
    sessionId: string,
    callbacks: {
      readonly onUpdate?: (update: AcpSessionUpdate) => void
      readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
      readonly onDisposeToken?: () => void
      readonly onWarning?: (message: string) => void
    },
  ): void {
    this.sessionId = sessionId
    this.rebindTurn(callbacks)
  }

  /**
   * Restore a persisted logical session on this already-initialized ACP process via
   * `session/resume` (or `session/load`), preserving full multi-turn structure and KV cache.
   */
  async resumeExistingSession(options: {
    readonly sessionId: string
    readonly cwd: string
    readonly model?: string
    readonly mcpUrl?: string
    readonly mcpToken?: string
    readonly onUpdate?: (update: AcpSessionUpdate) => void
    readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
    readonly onDisposeToken?: () => void
    readonly onWarning?: (message: string) => void
  }): Promise<boolean> {
    if (!this.isAlive || (!this.supportsSessionResume && !this.supportsSessionLoad)) return false
    const mcpServers = acpMcpServers(this.allowMcp, this.mcpServerName, options)
    const params: Record<string, unknown> = { sessionId: options.sessionId, cwd: options.cwd, mcpServers }
    let restoredId: string | undefined
    let restoredRes: Record<string, unknown> | undefined
    if (this.supportsSessionResume) {
      try {
        const res = await this.rpc('session/resume', params)
        restoredId = typeof res['sessionId'] === 'string' && res['sessionId'] !== '' ? res['sessionId'] : options.sessionId
        restoredRes = res
      } catch {
        // Try session/load fallback.
      }
    }
    if (restoredId === undefined && this.supportsSessionLoad) {
      try {
        const res = await this.rpc('session/load', params)
        restoredId = typeof res['sessionId'] === 'string' && res['sessionId'] !== '' ? res['sessionId'] : options.sessionId
        restoredRes = res
      } catch {
        return false
      }
    }
    if (restoredId === undefined) return false
    this.sessionId = restoredId
    if (restoredRes !== undefined) this.applyMetadata(parseAcpSessionMetadata(restoredRes))
    this.rebindTurn({
      ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
      ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
      ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
      ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
    })
    if (options.model !== undefined && options.model.trim() !== '') {
      await this.selectModel(options.model.trim())
    }
    return true
  }

  /**
   * Create a fresh logical session (`session/new`) inside this already-initialized ACP process,
   * avoiding the ~7.4s process boot and `initialize` handshake while keeping cross-task context clean.
   * @param options - Workspace cwd, model, HTTP MCP credentials, system prompt append, and turn callbacks.
   * @returns New logical session ID once selected.
   */
  async openNewSession(options: {
    readonly cwd: string
    readonly model?: string
    readonly mcpUrl?: string
    readonly mcpToken?: string
    readonly systemPromptAppend?: string
    readonly closePrevious?: boolean
    readonly onUpdate?: (update: AcpSessionUpdate) => void
    readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
    readonly onDisposeToken?: () => void
    readonly onWarning?: (message: string) => void
  }): Promise<string> {
    if (!this.isAlive) throw new Error('Warm ACP process is no longer alive')
    if (options.closePrevious !== false && this.supportsSessionClose && this.sessionId !== '') {
      this.send({ method: 'session/close', params: { sessionId: this.sessionId } })
    }
    this.releaseTurn()
    const mcpServers = acpMcpServers(this.allowMcp, this.mcpServerName, options)
    const sessionParams: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers,
      ...this.supportsSystemPromptAppend && options.systemPromptAppend !== undefined && options.systemPromptAppend.trim() !== ''
        ? { _meta: { antigravity: { systemPrompt: { append: options.systemPromptAppend } } } }
        : {},
    }
    const sessRes = await this.rpc('session/new', sessionParams)
    const nextSessionId = typeof sessRes['sessionId'] === 'string' ? sessRes['sessionId'] : ''
    if (nextSessionId === '') throw new Error('ACP session/new returned empty sessionId')
    this.sessionId = nextSessionId
    this.applyMetadata(parseAcpSessionMetadata(sessRes))
    this.rebindTurn({
      ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
      ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
      ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
      ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
    })
    if (options.model !== undefined && options.model.trim() !== '') {
      await this.selectModel(options.model.trim())
    }
    return nextSessionId
  }

  /** Close a specific logical session inside this warm ACP process when evicted from LRU. */
  closeLogicalSession(sessionId: string): void {
    this.commandsBySession.delete(sessionId)
    const disposer = this.sessionDisposers.get(sessionId)
    if (disposer !== undefined) {
      this.sessionDisposers.delete(sessionId)
      try { disposer() } catch { /* ignore */ }
    }
    if (!this.isAlive || !this.supportsSessionClose || sessionId === '') return
    this.send({ method: 'session/close', params: { sessionId } })
  }

  /** Switch the active model on this live ACP session without restarting the process. */
  async setModel(modelId: string): Promise<void> {
    if (this.modelMethod === undefined) return
    if (this.modelMethod === 'session/set_config_option' || this.modelConfigId !== undefined) {
      const res = await this.rpc('session/set_config_option', {
        sessionId: this.sessionId,
        configId: this.modelConfigId ?? 'model',
        value: modelId,
      })
      if (Array.isArray(res['configOptions'])) this.applyMetadata(parseAcpSessionMetadata(res))
      return
    }
    await this.rpc(this.modelMethod, { sessionId: this.sessionId, modelId })
  }

  /**
   * Fork this live ACP session natively (`session/fork`), optionally pointing the forked
   * branch at an isolated Git worktree `cwd`.
   * @param options - Optional target cwd and HTTP MCP credentials for the forked session.
   * @returns The newly forked ACP session id.
   */
  async forkSession(options: {
    readonly operation?: CliTemplateForkOp
    readonly cwd: string
    readonly mcpUrl?: string
    readonly mcpToken?: string
  }): Promise<string> {
    if (this.disposed) throw new Error('ACP session is already disposed')
    if (!this.supportsSessionFork && options.operation?.mode !== 'rpc-method') {
      throw new Error('This ACP server does not advertise sessionCapabilities.fork')
    }
    const mcpServers = acpMcpServers(this.allowMcp, this.mcpServerName, options)
    const res = await this.rpc(options.operation?.rpcMethod ?? 'session/fork', {
      [options.operation?.sessionIdParam ?? 'sessionId']: this.sessionId,
      cwd: options.cwd,
      mcpServers,
    })
    const forkedId = field(res, options.operation?.sessionIdPath ?? 'sessionId')
    if (typeof forkedId !== 'string' || !forkedId.trim() || forkedId === this.sessionId) {
      throw new Error('ACP session/fork returned empty sessionId')
    }
    return forkedId
  }

  /**
   * Trigger native in-session compaction on this warm ACP session (for same-CLI continuity).
   * @param signal - Optional abort signal.
   * @param compactSpec - Optional CLI-specific compaction configuration.
   * @param args - Optional trailing focus arguments supplied after `/compact`.
   * @returns The ACP turn result reported by `/compact`.
   */
  async compactSession(signal?: AbortSignal, compactSpec?: CliCompactSpec, args?: string): Promise<AcpTurnResult> {
    if (compactSpec?.mode === 'rpc-method' && compactSpec.rpcMethod !== undefined && compactSpec.rpcMethod.trim() !== '') {
      try {
        const res = await this.rpc(compactSpec.rpcMethod.trim(), { sessionId: this.sessionId })
        const text = typeof res['summary'] === 'string' ? res['summary'] : 'Native CLI session compacted.'
        return { stopReason: 'end_turn', text, reasoning: '' }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.onWarning?.(`ACP ${compactSpec.rpcMethod} compaction failed (${message}); falling back to summary prompt`)
      }
    }
    if (compactSpec?.mode === 'prompt-handoff') {
      const summary = await this.extractHandoffSummary(args, signal)
      return { stopReason: 'end_turn', text: summary, reasoning: '' }
    }
    const baseCmd = compactSpec?.mode === 'slash-command' && compactSpec.command?.trim()
      ? compactSpec.command.trim()
      : '/compact'
    const trimmedArgs = args?.trim() ?? ''
    const cmd = trimmedArgs !== '' ? `${baseCmd} ${trimmedArgs}` : baseCmd
    return this.prompt(cmd, signal)
  }

  /**
   * Ask the warm CLI session for a plain-text handoff summary (reusing its hot prefix cache)
   * so Counter can transfer progress cleanly to a different API or CLI runtime.
   * @param note - Optional focus note for the upcoming stage.
   * @param signal - Optional abort signal.
   * @returns Plain-text handoff summary produced by the model.
   */
  async extractHandoffSummary(note?: string, signal?: AbortSignal): Promise<string> {
    const focus = note?.trim() ? `\nUpcoming stage focus: ${note.trim()}` : ''
    const instruction = [
      'Write a concise plain-text handoff summary so another model can seamlessly continue this task.',
      'Include: (1) current progress & decisions, (2) constraints/preferences, (3) exact modified or key files, (4) next steps.',
      'Output only the summary text; do not call any tools.',
      focus,
    ].filter(Boolean).join('\n')
    const res = await this.prompt(instruction, signal)
    return res.text.trim()
  }

  /** Send one text or multimodal prompt turn over the warm ACP session and stream incremental updates. */
  async prompt(input: string | readonly AcpPromptBlock[], signal?: AbortSignal): Promise<AcpTurnResult> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('ACP session is already disposed')
    this.currentText = ''
    this.currentReasoning = ''
    this.currentUsage = undefined

    const onAbort = (): void => {
      this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const promptBlocks: readonly AcpPromptBlock[] = typeof input === 'string'
        ? [{ type: 'text', text: input }]
        : input.length > 0
          ? input
          : [{ type: 'text', text: 'Hello' }]
      const result = await this.rpc('session/prompt', {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      })
      const stopReason = typeof result['stopReason'] === 'string' ? result['stopReason'] : 'end_turn'
      const usage = (typeof result['usage'] === 'object' && result['usage'] !== null)
        ? result['usage'] as Record<string, unknown>
        : this.currentUsage
      return {
        stopReason,
        text: this.currentText,
        reasoning: this.currentReasoning,
        ...usage === undefined ? {} : { usage },
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Gracefully close the ACP session, revoke its HTTP MCP token, and terminate the child process. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.onDisposeToken?.()
    for (const disposer of this.sessionDisposers.values()) {
      try { disposer() } catch { /* ignore */ }
    }
    this.sessionDisposers.clear()
    if (this.supportsSessionClose) {
      this.send({ method: 'session/close', params: { sessionId: this.sessionId } })
    }
    this.failAllPending(new Error('ACP session disposed'))
    this.rl.close()
    try { this.proc.stdin.end() } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve()
        return
      }
      const killTimer = setTimeout(() => {
        try { stopCommandGroup(this.proc) } catch { /* ignore */ }
        resolve()
      }, 2_000)
      this.proc.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try { this.proc.kill('SIGTERM') } catch { /* ignore */ }
    })
  }

  private send(payload: Record<string, unknown>): void {
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
    } catch {
      // Process stdin may already be closed during teardown.
    }
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const armTimer = (): NodeJS.Timeout => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`ACP ${method} timed out after ${String(this.requestTimeoutMs)}ms of inactivity`))
        }, this.requestTimeoutMs)
        return timer
      }
      const entry: PendingRpc = {
        resolve,
        reject,
        method,
        timer: armTimer(),
        resetTimer: () => {
          clearTimeout(entry.timer)
          entry.timer = armTimer()
        },
      }
      this.pending.set(id, entry)
      this.send({ id, method, params })
    })
  }

  private failAllPending(error: Error): void {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }

    const method = typeof msg['method'] === 'string' ? msg['method'] : ''
    if (method === 'session/request_permission') {
      const params = (msg['params'] as Record<string, unknown> | undefined) ?? {}
      if (params['sessionId'] !== undefined && params['sessionId'] !== this.sessionId) {
        this.send({ id: msg['id'], result: { outcome: { outcome: 'cancelled' } } })
        return
      }
      void this.handlePermissionRequest(msg['id'], params)
      return
    }
    if (method === 'session/update') {
      const params = (msg['params'] as Record<string, unknown> | undefined) ?? {}
      if (params['sessionId'] !== undefined && params['sessionId'] !== this.sessionId) {
        // A new logical session may advertise commands before its creation RPC resolves.
        const update = params['update'] as Record<string, unknown> | undefined
        if (update?.['sessionUpdate'] === 'available_commands_update') this.handleSessionUpdate(params)
        return
      }
      // Streaming progress proves the server is alive: refresh active `session/prompt` idle timers
      // so long-running turns never get killed mid-reply and discarded by retry.
      for (const waiter of this.pending.values()) {
        if (waiter.method === 'session/prompt') waiter.resetTimer?.()
      }
      this.handleSessionUpdate(params)
      return
    }

    const id = msg['id']
    if (typeof id !== 'number') return
    const waiter = this.pending.get(id)
    if (waiter === undefined) return
    this.pending.delete(id)
    clearTimeout(waiter.timer)
    const err = msg['error']
    if (typeof err === 'object' && err !== null) {
      const message = typeof (err as Record<string, unknown>)['message'] === 'string'
        ? (err as Record<string, unknown>)['message'] as string
        : JSON.stringify(err)
      waiter.reject(new Error(message))
      return
    }
    waiter.resolve((msg['result'] as Record<string, unknown> | undefined) ?? {})
  }

  private async handlePermissionRequest(id: unknown, params: Record<string, unknown>): Promise<void> {
    const toolCall = (params['toolCall'] as Record<string, unknown> | undefined) ?? {}
    const options = Array.isArray(params['options'])
      ? params['options'] as readonly AcpPermissionOption[]
      : []
    const toolCallId = typeof toolCall['toolCallId'] === 'string' && toolCall['toolCallId'].trim() !== ''
      ? toolCall['toolCallId'].trim()
      : undefined
    const toolKind = typeof toolCall['kind'] === 'string' && toolCall['kind'].trim() !== ''
      ? toolCall['kind'].trim()
      : undefined
    const toolTitle = typeof toolCall['title'] === 'string' && toolCall['title'].trim() !== ''
      ? toolCall['title'].trim()
      : undefined
    const explicitName = typeof toolCall['name'] === 'string' && toolCall['name'].trim() !== ''
      ? toolCall['name'].trim()
      : undefined
    // Standard ACP payloads often omit `toolCall.name` and identify tools via `kind`/`title`.
    const toolName = explicitName ?? toolKind ?? toolTitle ?? 'unknown'
    const rawArgs = toolCall['rawInput'] ?? toolCall['args']
    let selectedOptionId: string | undefined
    if (this.onPermissionRequest !== undefined) {
      try {
        selectedOptionId = await this.onPermissionRequest({
          sessionId: this.sessionId,
          toolName,
          ...toolKind === undefined ? {} : { toolKind },
          ...toolTitle === undefined ? {} : { toolTitle },
          ...toolCallId === undefined ? {} : { toolCallId },
          rawArgs,
          options,
        })
      } catch {
        selectedOptionId = undefined
      }
    }
    if (selectedOptionId !== undefined) {
      this.send({ id, result: { outcome: { outcome: 'selected', optionId: selectedOptionId } } })
    } else {
      this.send({ id, result: { outcome: { outcome: 'cancelled' } } })
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const update = (params['update'] as Record<string, unknown> | undefined) ?? {}
    const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : ''
    if (kind === 'usage_update') {
      this.currentUsage = update
      if (typeof update['used'] === 'number' && Number.isFinite(update['used']) && update['used'] >= 0) {
        this.latestContextUsedTokens = Math.round(update['used'])
      }
      this.onUpdate?.({ kind, usage: update })
      return
    }
    if (kind === 'available_commands_update' && Array.isArray(update['availableCommands'])) {
      const parsed: AcpAdvertisedCommand[] = []
      for (const item of update['availableCommands']) {
        if (typeof item === 'string' && item.trim() !== '') {
          parsed.push({ name: item.trim() })
        } else if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>
          if (typeof rec['name'] === 'string' && rec['name'].trim() !== '') {
            parsed.push({
              name: rec['name'].trim(),
              ...typeof rec['description'] === 'string' && rec['description'].trim() !== ''
                ? { description: rec['description'].trim() }
                : {},
            })
          }
        }
      }
      const id = typeof params['sessionId'] === 'string' ? params['sessionId'] : this.sessionId
      this.commandsBySession.set(id, parsed)
      this.onCommandsUpdated?.(id, parsed)
      if (id === this.sessionId) this.onUpdate?.({ kind })
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : undefined
      const toolKind = typeof update['kind'] === 'string' ? update['kind'] : undefined
      const toolName = typeof update['name'] === 'string' ? update['name'] : undefined
      const toolStatus = typeof update['status'] === 'string' ? update['status'] : undefined
      const title = typeof update['title'] === 'string' ? update['title'] : undefined
      const rawInput = (typeof update['rawInput'] === 'object' && update['rawInput'] !== null)
        ? update['rawInput'] as Record<string, unknown>
        : undefined
      const rawArgs = (typeof update['args'] === 'object' && update['args'] !== null)
        ? update['args'] as Record<string, unknown>
        : undefined
      const commandCandidate = rawInput?.['CommandLine'] ?? rawInput?.['command']
        ?? rawArgs?.['CommandLine'] ?? rawArgs?.['command']
        ?? title
      const toolCommand = typeof commandCandidate === 'string' && commandCandidate.trim() !== ''
        ? commandCandidate.trim()
        : undefined
      let toolExitCode: number | null | undefined
      if (toolStatus === 'completed' || toolStatus === 'failed') {
        const rawOutput = (typeof update['rawOutput'] === 'object' && update['rawOutput'] !== null)
          ? update['rawOutput'] as Record<string, unknown>
          : undefined
        const numericExit = rawOutput?.['exit_code'] ?? rawOutput?.['exitCode']
        if (typeof numericExit === 'number' && Number.isInteger(numericExit)) {
          toolExitCode = numericExit
        } else {
          const outputChunks: string[] = []
          if (typeof rawOutput?.['output'] === 'string') outputChunks.push(rawOutput['output'])
          if (Array.isArray(update['content'])) {
            for (const entry of update['content']) {
              if (typeof entry !== 'object' || entry === null) continue
              const inner = (entry as Record<string, unknown>)['content']
              if (typeof inner === 'object' && inner !== null && typeof (inner as Record<string, unknown>)['text'] === 'string') {
                outputChunks.push((inner as Record<string, unknown>)['text'] as string)
              }
            }
          }
          const matched = /(?:Command exited with code |\[exit code:\s*)(-?\d+)/iu.exec(outputChunks.join('\n'))?.[1]
          toolExitCode = matched === undefined ? null : Number.parseInt(matched, 10)
        }
      }
      const toolLocations: AcpToolLocation[] = Array.isArray(update['locations'])
        ? (update['locations'] as unknown[])
          .filter((item): item is { path: string; line?: number } => (
            typeof item === 'object' && item !== null && typeof (item as { path?: unknown }).path === 'string'
          ))
          .map(item => ({
            path: item.path,
            ...typeof item.line === 'number' ? { line: item.line } : {},
          }))
        : []
      const contentParts: string[] = []
      if (Array.isArray(update['content'])) {
        for (const entry of update['content']) {
          if (typeof entry !== 'object' || entry === null) continue
          const inner = (entry as Record<string, unknown>)['content']
          if (typeof inner === 'object' && inner !== null && typeof (inner as Record<string, unknown>)['text'] === 'string') {
            contentParts.push((inner as Record<string, unknown>)['text'] as string)
          }
        }
      }
      const toolContentText = contentParts.length > 0 ? contentParts.join('\n').slice(0, 4_000) : undefined
      this.onUpdate?.({
        kind,
        ...toolCallId === undefined ? {} : { toolCallId },
        ...toolKind === undefined ? {} : { toolKind },
        ...toolName === undefined ? {} : { toolName },
        ...toolStatus === undefined ? {} : { toolStatus },
        ...title === undefined ? {} : { toolTitle: title },
        ...toolCommand === undefined ? {} : { toolCommand },
        ...toolExitCode === undefined ? {} : { toolExitCode },
        ...rawInput !== undefined ? { toolRawInput: rawInput } : (rawArgs !== undefined ? { toolRawInput: rawArgs } : {}),
        ...update['rawOutput'] === undefined ? {} : { toolRawOutput: update['rawOutput'] },
        ...toolLocations.length === 0 ? {} : { toolLocations },
        ...toolContentText === undefined ? {} : { toolContentText },
      })
      return
    }
    const content = update['content']
    const text = typeof content === 'object' && content !== null && typeof (content as Record<string, unknown>)['text'] === 'string'
      ? (content as Record<string, unknown>)['text'] as string
      : ''
    if (text === '') return
    if (kind === 'agent_thought_chunk') {
      this.currentReasoning += text
      this.onUpdate?.({ kind, reasoningDelta: text })
    } else if (kind === 'agent_message_chunk') {
      this.currentText += text
      this.onUpdate?.({ kind, textDelta: text })
    }
  }
}

interface KnownAcpSession {
  readonly sessionId: string
  model: string | undefined
  lastUsedAt: number
}

interface PooledAcpEntry {
  readonly key: string
  readonly session: CounterAcpSession
  readonly knownSessions: Map<string, KnownAcpSession>
  busy: boolean
  lastUsedAt: number
  idleTimer: NodeJS.Timeout | undefined
}

const MAX_KNOWN_SESSIONS_PER_PROCESS = 16

/** Lease returned by {@link CounterAcpPool.acquire}; always call `release()` when the turn finishes. */
export interface PooledAcpLease {
  readonly session: CounterAcpSession
  readonly reusedProcess: boolean
  readonly reusedSession: boolean
  /** True when a cold process or warm process restored the exact persisted `resumeSessionId` from disk. */
  readonly resumedFromDisk: boolean
  release(options?: { readonly destroy?: boolean }): Promise<void>
}

const DEFAULT_ACP_IDLE_TTL_MS = 10 * 60_000

/**
 * Multi-session warm ACP process pool:
 * - Keeps one initialized ACP child process warm per `(executablePath, cwd)` to eliminate cold handshakes.
 * - Retains up to `MAX_KNOWN_SESSIONS_PER_PROCESS` logical sessions per process (`taskKey -> sessionId`)
 *   so switching between Main/roles/tasks preserves EVERY session's live KV cache without closing peers.
 * - Supports native `session/fork` (`forkFromTaskKey`) directly inside the warm process with custom `cwd`.
 * - Falls back cleanly to spawning a fresh process if a pooled process rejects `session/new` or exits.
 */
export class CounterAcpPool {
  private readonly entries = new Map<string, PooledAcpEntry>()
  private readonly idleTtlMs: number
  private readonly lastCommandsByExecutable = new Map<string, readonly AcpAdvertisedCommand[]>()
  private onCommandsUpdated: ((sessionId: string, commands: readonly AcpAdvertisedCommand[]) => void) | undefined

  constructor(idleTtlMs = DEFAULT_ACP_IDLE_TTL_MS) {
    this.idleTtlMs = idleTtlMs
  }

  /** Register a listener fired whenever any pooled ACP session receives `available_commands_update`. */
  setCommandsUpdatedListener(
    listener: ((sessionId: string, commands: readonly AcpAdvertisedCommand[]) => void) | undefined,
  ): void {
    this.onCommandsUpdated = listener
  }

  private rememberSession(entry: PooledAcpEntry, taskKey: string | undefined, sessionId: string, model: string | undefined): void {
    if (taskKey === undefined) return
    entry.knownSessions.delete(taskKey)
    entry.knownSessions.set(taskKey, { sessionId, model, lastUsedAt: Date.now() })
    while (entry.knownSessions.size > MAX_KNOWN_SESSIONS_PER_PROCESS) {
      const oldest = entry.knownSessions.entries().next().value
      if (oldest === undefined) break
      entry.knownSessions.delete(oldest[0])
      if (oldest[1].sessionId !== sessionId) {
        entry.session.closeLogicalSession(oldest[1].sessionId)
      }
    }
  }

  /** Check whether a live warm logical session is currently tracked for `taskKey`. */
  hasWarmSession(taskKey: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.session.isAlive && entry.knownSessions.has(taskKey)) return true
    }
    return false
  }

  /** Commands are session-specific even when the executable and process are shared. */
  getTaskCommands(taskKey: string): readonly AcpAdvertisedCommand[] {
    for (const entry of this.entries.values()) {
      const known = entry.knownSessions.get(taskKey)
      if (known !== undefined && entry.session.isAlive) return entry.session.commandsFor(known.sessionId)
    }
    return []
  }

  /** Return the most recently advertised slash commands for an executable, even before a new task turns once. */
  getAdvertisedCommands(executablePath: string): readonly AcpAdvertisedCommand[] {
    return this.lastCommandsByExecutable.get(executablePath) ?? []
  }

  /** Return real negotiated ACP capabilities/models/modes for a live warm executable, if present. */
  getAdvertisedMetadata(executablePath: string): {
    readonly supportsImagePrompt: boolean
    readonly supportsSessionFork: boolean
    readonly supportsSessionResume: boolean
    readonly availableModels: readonly AcpAdvertisedModel[]
    readonly availableModes: readonly AcpAdvertisedMode[]
    readonly availableEfforts: readonly string[]
    readonly availableCommands: readonly AcpAdvertisedCommand[]
  } | undefined {
    for (const entry of this.entries.values()) {
      if (!entry.session.isAlive) continue
      if (entry.key === executablePath || entry.key.startsWith(`${executablePath}::`)) {
        return {
          supportsImagePrompt: entry.session.supportsImagePrompt,
          supportsSessionFork: entry.session.supportsSessionFork,
          supportsSessionResume: entry.session.supportsSessionResume,
          availableModels: entry.session.availableModels,
          availableModes: entry.session.availableModes,
          availableEfforts: entry.session.availableEfforts,
          availableCommands: entry.session.availableCommands,
        }
      }
    }
    return undefined
  }

  /**
   * Acquire an existing idle warm session by `taskKey` without creating a new process or session.
   * Used by `switch_role` to invoke native `compactSession()` or `extractHandoffSummary()` on the hot prefix.
   */
  acquireExisting(
    taskKey: string,
    callbacks: {
      readonly onUpdate?: (update: AcpSessionUpdate) => void
      readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
      readonly onDisposeToken?: () => void
      readonly onWarning?: (message: string) => void
    } = {},
  ): PooledAcpLease | undefined {
    for (const entry of this.entries.values()) {
      const known = entry.knownSessions.get(taskKey)
      if (known === undefined || entry.busy || !entry.session.isAlive) continue
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = undefined
      }
      entry.busy = true
      known.lastUsedAt = Date.now()
      entry.lastUsedAt = Date.now()
      entry.session.switchSession(known.sessionId, callbacks)
      return this.makeLease(entry, true, true)
    }
    return undefined
  }

  /**
   * Fork an existing warm logical session natively (`session/fork`) onto a target `cwd` (e.g. Git worktree)
   * without cold-spawning a new CLI process or replaying a downgraded text transcript.
   */
  async forkFromTask(
    parentTaskKey: string,
    options: {
      readonly cwd: string
      readonly operation?: CliTemplateForkOp
      readonly childTaskKey: string
      readonly model?: string
      readonly mcpUrl?: string
      readonly mcpToken?: string
      readonly onUpdate?: (update: AcpSessionUpdate) => void
      readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
      readonly onDisposeToken?: () => void
      readonly onDisposeSession?: (sessionId: string) => void
      readonly onWarning?: (message: string) => void
    },
  ): Promise<PooledAcpLease | undefined> {
    for (const entry of this.entries.values()) {
      const parentKnown = entry.knownSessions.get(parentTaskKey)
      if (parentKnown === undefined || entry.busy || !entry.session.isAlive || (!entry.session.supportsSessionFork && options.operation?.mode !== 'rpc-method')) {
        continue
      }
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = undefined
      }
      entry.busy = true
      try {
        entry.session.switchSession(parentKnown.sessionId, {})
        const forkedId = await entry.session.forkSession({
          ...options.operation ? { operation: options.operation } : {},
          cwd: options.cwd,
          ...options.mcpUrl === undefined ? {} : { mcpUrl: options.mcpUrl },
          ...options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken },
        })
        entry.session.switchSession(forkedId, {
          ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
          ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
          ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
          ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
        })
        if (options.onDisposeSession !== undefined) {
          const cb = options.onDisposeSession
          entry.session.registerSessionDisposer(forkedId, () => { cb(forkedId) })
        }
        const effectiveModel = options.model?.trim() || parentKnown.model
        if (options.model !== undefined && options.model.trim() !== '' && options.model.trim() !== parentKnown.model) {
          await entry.session.selectModel(options.model.trim())
        }
        this.rememberSession(entry, options.childTaskKey, forkedId, effectiveModel)
        entry.lastUsedAt = Date.now()
        return this.makeLease(entry, true, true)
      } catch (error) {
        await this.makeLease(entry, true, false).release()
        if (error instanceof AcpModelSelectionError) throw error
        return undefined
      }
    }
    return undefined
  }

  /**
   * Acquire a warm ACP session for a Main chat turn or delegated task run.
   * @param options - Executable, workspace, task identity, model, MCP endpoint/token, and callbacks.
   * @returns Lease whose `release()` returns the warm process to the pool and revokes the turn's MCP token.
   */
  async acquire(options: CounterAcpSessionOptions & { readonly taskKey?: string }): Promise<PooledAcpLease> {
    options.grantSignal?.throwIfAborted()
    const poolKey = options.executablePath + '::' + JSON.stringify([options.grantSignal ? options.taskKey : undefined, options.cwd, options.args, options.template?.id, options.mcpServerName, options.readOnlyRoots, options.hasWorkspaceMounts, options.sandboxMode])
    const existing = this.entries.get(poolKey)
    const now = Date.now()
    const freshEnough = existing !== undefined && now - existing.lastUsedAt < this.idleTtlMs

    if (existing !== undefined && !existing.busy && existing.session.isAlive && freshEnough) {
      if (existing.idleTimer !== undefined) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = undefined
      }
      existing.busy = true
      const discard = async (error: unknown): Promise<never> => {
        await this.makeLease(existing, true, false).release({ destroy: true })
        throw error
      }
      const known = options.taskKey === undefined ? undefined : existing.knownSessions.get(options.taskKey)
      if (known !== undefined) {
        existing.session.switchSession(known.sessionId, {
          ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
          ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
          ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
          ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
        })
        if (options.onDisposeSession !== undefined) {
          const cb = options.onDisposeSession
          existing.session.registerSessionDisposer(known.sessionId, () => { cb(known.sessionId) })
        }
        const requestedMode = options.modeId?.trim()
        if (requestedMode !== undefined && requestedMode !== '' && existing.session.currentModeId !== requestedMode) {
          await existing.session.trySetMode(requestedMode)
        }
        const requestedModel = options.model?.trim()
        if (requestedModel !== undefined && requestedModel !== '' && known.model !== requestedModel) {
          const changed = await existing.session.selectModel(requestedModel).catch(discard)
          if (changed) known.model = requestedModel
        }
        known.lastUsedAt = now
        existing.lastUsedAt = now
        return this.makeLease(existing, true, true, false)
      }
      const resumeId = options.resumeSessionId?.trim()
      if (resumeId !== undefined && resumeId !== '') {
        const restored = await existing.session.resumeExistingSession({
          sessionId: resumeId,
          cwd: options.cwd,
          ...options.model === undefined ? {} : { model: options.model },
          ...options.mcpUrl === undefined ? {} : { mcpUrl: options.mcpUrl },
          ...options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken },
          ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
          ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
          ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
          ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
        }).catch(discard)
        if (restored) {
          if (options.onDisposeSession !== undefined) {
            const cb = options.onDisposeSession
            existing.session.registerSessionDisposer(existing.session.sessionId, () => { cb(existing.session.sessionId) })
          }
          if (options.modeId !== undefined && options.modeId.trim() !== '') {
            await existing.session.trySetMode(options.modeId.trim())
          }
          this.rememberSession(existing, options.taskKey, existing.session.sessionId, options.model?.trim())
          existing.lastUsedAt = Date.now()
          return this.makeLease(existing, true, false, true)
        }
      }
      try {
        const nextId = await existing.session.openNewSession({
          cwd: options.cwd,
          closePrevious: false,
          ...options.model === undefined ? {} : { model: options.model },
          ...options.mcpUrl === undefined ? {} : { mcpUrl: options.mcpUrl },
          ...options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken },
          ...options.systemPromptAppend === undefined ? {} : { systemPromptAppend: options.systemPromptAppend },
          ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
          ...options.onPermissionRequest === undefined ? {} : { onPermissionRequest: options.onPermissionRequest },
          ...options.onDisposeToken === undefined ? {} : { onDisposeToken: options.onDisposeToken },
          ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
        })
        if (options.onDisposeSession !== undefined) {
          const cb = options.onDisposeSession
          existing.session.registerSessionDisposer(nextId, () => { cb(nextId) })
        }
        if (options.modeId !== undefined && options.modeId.trim() !== '') {
          await existing.session.trySetMode(options.modeId.trim())
        }
        this.rememberSession(existing, options.taskKey, nextId, options.model?.trim())
        existing.lastUsedAt = Date.now()
        return this.makeLease(existing, true, false, false)
      } catch (error) {
        if (error instanceof AcpModelSelectionError) return discard(error)
        // Fallback: if this CLI rejects a second `session/new`, evict and spawn a fresh process.
        this.entries.delete(poolKey)
        await existing.session.dispose().catch(() => {})
      }
    }

    const session = await CounterAcpSession.open({
      ...options,
      onCommandsUpdated: (sid, cmds) => {
        if (cmds.length > 0) {
          this.lastCommandsByExecutable.set(options.executablePath, cmds)
        }
        options.onCommandsUpdated?.(sid, cmds)
        this.onCommandsUpdated?.(sid, cmds)
      },
    })
    const entry: PooledAcpEntry = {
      key: poolKey,
      session,
      knownSessions: new Map(),
      busy: true,
      lastUsedAt: Date.now(),
      idleTimer: undefined,
    }
    this.rememberSession(entry, options.taskKey, session.sessionId, options.model?.trim())
    const canTrackInPool = existing === undefined || (!existing.busy && !existing.session.isAlive) || !freshEnough
    if (canTrackInPool) {
      if (existing !== undefined && !existing.busy) {
        await existing.session.dispose().catch(() => {})
      }
      this.entries.set(poolKey, entry)
    }
    return this.makeLease(entry, false, false, session.wasResumed, canTrackInPool)
  }

  private makeLease(
    entry: PooledAcpEntry,
    reusedProcess: boolean,
    reusedSession: boolean,
    resumedFromDisk = false,
    tracked = true,
  ): PooledAcpLease {
    let released = false
    return {
      session: entry.session,
      reusedProcess,
      reusedSession,
      resumedFromDisk,
      release: async (opts) => {
        if (released) return
        released = true
        entry.busy = false
        entry.lastUsedAt = Date.now()
        entry.session.releaseTurn()
        if (opts?.destroy === true || !entry.session.isAlive || !tracked) {
          if (this.entries.get(entry.key) === entry) {
            this.entries.delete(entry.key)
          }
          await entry.session.dispose().catch(() => {})
          return
        }
        if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
        entry.idleTimer = setTimeout(() => {
          if (entry.busy) return
          if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
          void entry.session.dispose().catch(() => {})
        }, this.idleTtlMs)
        entry.idleTimer.unref()
      },
    }
  }

  /** Gracefully close and kill every warm ACP process held by this pool. */
  async disposeAll(): Promise<void> {
    const active = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(active.map(async (entry) => {
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
      await entry.session.dispose().catch(() => {})
    }))
  }
}
