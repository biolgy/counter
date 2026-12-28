/**
 * Native Codex App Server (`codex app-server --stdio`) JSON-RPC 2.0 session pool.
 * Implements the same `acquire()` / `acquireExisting()` / `disposeAll()` shape
 * used by {@link CounterCliLlmAdapter} so Codex threads share Counter's durable
 * `counter/cli-binding`, `acp/tool-event` cards, HTTP MCP server, native
 * `thread/compact/start`, and native `thread/fork`.
 * @module @deepseek-ai/dsh-web-app/counter-codex-driver
 */

import type { CliAdapterTemplate, CliTemplateForkOp, CliTemplateRewindOp } from './counter-cli-templates.ts'
import { field } from './counter-cli-discovery.ts'
import { guardMounts, stopCommandGroup, bindProcessGrant } from './counter-mount-guard.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AcpAdvertisedCommand, AcpPromptBlock, AcpSessionUpdate, AcpTurnResult, CounterAcpSessionOptions, PooledAcpLease } from './counter-acp-session.ts'
import type { CliCompactSpec } from './counter-cli-detect.ts'

function extractRpcCommands(
  raw: unknown,
  defaults: readonly AcpAdvertisedCommand[],
): readonly AcpAdvertisedCommand[] {
  const seen = new Set<string>()
  const out: AcpAdvertisedCommand[] = []
  const push = (name: string, description?: string): void => {
    const clean = name.trim().replace(/^\/+/u, '')
    if (clean === '' || seen.has(clean)) return
    seen.add(clean)
    out.push({
      name: clean,
      ...description !== undefined && description.trim() !== '' ? { description: description.trim() } : {},
    })
  }
  for (const cmd of defaults) push(cmd.name, cmd.description)
  const data = (raw as { data?: unknown } | undefined)?.data
  if (Array.isArray(data)) {
    for (const bucket of data) {
      const skills = (bucket as { skills?: unknown } | undefined)?.skills
      if (!Array.isArray(skills)) continue
      for (const skill of skills) {
        if (typeof skill !== 'object' || skill === null) continue
        const rec = skill as { name?: unknown; description?: unknown }
        if (typeof rec.name === 'string') {
          push(rec.name, typeof rec.description === 'string' ? rec.description : undefined)
        }
      }
    }
  }
  return out
}

const CODEX_IDLE_TTL_MS = 10 * 60 * 1000
const CODEX_RPC_TIMEOUT_MS = 30_000

interface RpcPending {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActiveTurn {
  readonly baseline?: Record<string, unknown> | undefined
  readonly approvals: AbortController
  readonly items: Map<string, string>
  id?: string
  readonly early: { method: string; params: Record<string, unknown> }[]
  readonly cleanup: () => void
  readonly resolve: (value: AcpTurnResult) => void
  readonly reject: (reason: Error) => void
  text: string
  reasoning: string
  usage: Record<string, unknown> | undefined
  onUpdate: ((update: AcpSessionUpdate) => void) | undefined
}

/** One warm `codex app-server --stdio` session bound to a single Codex `threadId`. */
export class CodexAppServerSession {
  readonly supportsImagePrompt = false
  readonly supportsSystemPromptAppend = true
  sessionId = ''
  latestContextUsedTokens: number | undefined
  latestTurnId: string | undefined

  private threadUsage: Record<string, unknown> | undefined
  private child: ChildProcessWithoutNullStreams | undefined
  private stdoutBuf = ''
  private nextId = 1
  private readonly pending = new Map<number, RpcPending>()
  private activeTurn: ActiveTurn | undefined
  private disposed = false
  private currentModel: string | undefined
  private currentEffort: string | undefined
  requestApproval: CounterAcpSessionOptions['requestCodexApproval']
  private activeOnUpdate: ((update: AcpSessionUpdate) => void) | undefined
  private availableCommands: readonly AcpAdvertisedCommand[]

  constructor(
    private readonly executablePath: string,
    private readonly cwd: string,
    private readonly onWarning?: (msg: string) => void,
    private readonly launchArgs: readonly string[] = ['app-server', '--stdio'],
    private readonly template?: CliAdapterTemplate,
    private readonly onCommandsUpdated?: (commands: readonly AcpAdvertisedCommand[]) => void,
    readonly readOnlyRoots: readonly string[] = [],
    readonly sandbox?: CounterAcpSessionOptions['sandboxMode'],
    readonly hasWorkspaceMounts = false,
    private readonly grantSignal?: AbortSignal,
  ) {
    this.availableCommands = template?.discovery.commands?.defaults ?? []
  }

  getCommands(): readonly AcpAdvertisedCommand[] {
    return this.availableCommands
  }

  private ensureSpawned(): void {
    if (this.child !== undefined || this.disposed) return
    const flags = this.sandbox && this.template?.sandboxArgs?.[this.sandbox]
    const child = spawn(...guardMounts(this.executablePath, [...this.launchArgs, ...flags ?? []], this.readOnlyRoots), {
      detached: process.platform !== 'win32',
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    bindProcessGrant(child, this.grantSignal)
    this.child = child
    child.stdin.on('error', (err) => { this.failAll(err) })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { this.handleStdout(chunk) })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text !== '') this.onWarning?.(`codex app-server stderr: ${text.slice(0, 300)}`)
    })
    child.on('error', (err) => { this.failAll(err) })
    child.on('exit', (code) => {
      this.child = undefined
      this.failAll(new Error(`Codex app-server exited (code ${String(code)})`))
    })
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
    if (this.activeTurn !== undefined) {
      const turn = this.activeTurn
      this.activeTurn = undefined
      turn.cleanup()
      turn.reject(error)
    }
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs = CODEX_RPC_TIMEOUT_MS): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error('Codex session is disposed'))
    this.ensureSpawned()
    const child = this.child
    if (child === undefined) return Promise.reject(new Error('Codex app-server failed to start'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex RPC ${method} timed out after ${String(timeoutMs)}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  /** Capture the actual issuing turn, never a later turn reusing this warm process. */
  captureJobDelivery(): ((text: string) => Promise<boolean>) | undefined {
    const op = this.template?.operations.jobDelivery
    const turn = this.activeTurn
    if (op?.mode !== 'active-turn' || !turn?.id || turn.approvals.signal.aborted) return undefined
    const threadId = this.sessionId
    const expectedTurnId = turn.id
    return async (text) => {
      if (this.activeTurn !== turn || this.sessionId !== threadId || turn.approvals.signal.aborted || !this.isAlive) return false
      try {
        const ack = await this.sendRpc(op.rpcMethod, {
          threadId, expectedTurnId, input: [{ type: 'text', text }],
        }, 3_000) as { turnId?: unknown } | undefined
        return ack?.turnId === expectedTurnId
      } catch {
        this.onWarning?.('Codex did not acknowledge the task result. Using deferred delivery.')
        return false
      }
    }
  }

  private async answerRequest(id: unknown, method: string, params: Record<string, unknown>, turn?: ActiveTurn): Promise<void> {
    const reply = (result: unknown): void => {
      const stdin = this.child?.stdin
      if (stdin?.writable) stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    }
    const command = method === 'item/commandExecution/requestApproval'
    const file = method === 'item/fileChange/requestApproval'
    const mcp = method === 'mcpServer/elicitation/request'
    if (!command && !file && !mcp) {
      this.onWarning?.(`Unsupported Codex request: ${method}`)
      if (method === 'item/permissions/requestApproval') {
        reply({ permissions: {}, scope: 'turn' })
        return
      }
      const error = { code: -32601, message: 'Unsupported Codex server request' }
      this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n')
      return
    }
    const schema = params['requestedSchema'] as { type?: string; properties?: object; required?: unknown[] } | undefined
    const confirmation = mcp && params['mode'] === 'form' && schema?.type === 'object'
      && !Object.keys(schema.properties ?? {}).length && !schema.required?.length
    const itemId = typeof params['itemId'] === 'string' ? params['itemId'] : ''
    const details = command ? params['command'] : file ? turn?.items.get(itemId) || params['grantRoot'] : params['message']
    const name = command ? 'Codex · command' : file ? 'Codex · files' : 'Codex · MCP'
    const reason = [mcp ? params['serverName'] : params['cwd'], details, params['reason'], params['grantRoot']]
      .filter((line): line is string => typeof line === 'string' && line !== '').join('\n')
    let accepted = false
    const request = this.requestApproval
    if (turn && turn === this.activeTurn && turn.id && params['threadId'] === this.sessionId
      && (params['turnId'] === turn.id || (mcp && params['turnId'] == null))
      && (!mcp || confirmation) && typeof details === 'string' && details.trim() && request && !turn.approvals.signal.aborted) {
      try {
        accepted = await request(name, reason, turn.approvals.signal)
          && this.activeTurn === turn && !turn.approvals.signal.aborted
      } catch { this.onWarning?.('Codex approval channel unavailable') }
    }
    if (!accepted) this.onWarning?.(`Codex request not approved: ${method}`)
    reply(mcp ? (accepted ? { action: 'accept', content: {} } : { action: 'decline' })
      : { decision: accepted ? 'accept' : 'decline' })
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk
    let idx = this.stdoutBuf.indexOf('\n')
    while (idx !== -1) {
      const line = this.stdoutBuf.slice(0, idx).trim()
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1)
      idx = this.stdoutBuf.indexOf('\n')
      if (line === '') continue
      try {
        const msg = JSON.parse(line) as {
          id?: unknown
          method?: unknown
          params?: Record<string, unknown>
          result?: unknown
          error?: { message?: unknown }
        }
        // Requests from the server have their own id space. Never resolve a client RPC with one.
        if (msg.id !== undefined && typeof msg.method === 'string') {
          const { method, id, params = {} } = msg
          const turn = this.activeTurn
          const handle = () => { void this.answerRequest(id, method, params, turn) }
          // Let a preceding turn/start response settle. A request sent before that response must be declined promptly.
          if (turn && !turn.id) queueMicrotask(handle)
          else handle()
          continue
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (entry === undefined) continue
          clearTimeout(entry.timer)
          this.pending.delete(msg.id)
          if (msg.error !== undefined) {
            entry.reject(new Error(typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error)))
          } else {
            entry.resolve(msg.result)
          }
          continue
        }
        if (typeof msg.method === 'string') {
          this.handleNotification(msg.method, msg.params ?? {})
        }
      } catch {
        // Ignore non-JSON log lines.
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (params['threadId'] !== undefined && params['threadId'] !== this.sessionId) return
    const active = this.activeTurn
    if (active === undefined) return
    // A single stdout chunk can contain the start response AND its first notifications.
    if (active.id === undefined) {
      active.early.push({ method, params })
      return
    }
    const turnId = params['turnId'] ?? (params['turn'] as { id?: unknown } | undefined)?.id
    if (turnId !== undefined && turnId !== active.id) return
    const emit = active.onUpdate
    if (method === 'item/agentMessage/delta' || method === 'agentMessageDelta') {
      const delta = typeof params['delta'] === 'string' ? params['delta'] : ''
      if (delta !== '' && this.activeTurn !== undefined) {
        this.activeTurn.text += delta
        emit?.({ kind: 'agent_message_chunk', textDelta: delta })
      }
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params['delta'] === 'string' ? params['delta'] : ''
      if (delta !== '') {
        if (this.activeTurn !== undefined) this.activeTurn.reasoning += delta
        emit?.({ kind: 'agent_thought_chunk', reasoningDelta: delta })
      }
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = params['item'] as Record<string, unknown> | undefined
      if (item === undefined) return
      const type = typeof item['type'] === 'string' ? item['type'] : ''
      if (type === 'agentMessage' || type === 'reasoning' || type === 'userMessage') return
      if (typeof item['id'] === 'string' && type === 'fileChange' && Array.isArray(item['changes'])) {
        const paths = (item['changes'] as { path?: string }[]).map(change => change.path).filter(Boolean)
        active.items.set(item['id'], paths.join('\n'))
      }
      const id = typeof item['id'] === 'string' ? item['id'] : `codex-item-${String(Date.now())}`
      const status = method === 'item/started'
        ? 'in_progress'
        : (item['status'] === 'failed' ? 'failed' : 'completed')
      emit?.({
        kind: method === 'item/started' ? 'tool_call' : 'tool_call_update',
        toolCallId: id,
        toolKind: type === 'commandExecution' ? 'execute' : type === 'fileChange' ? 'edit' : 'other',
        toolName: typeof item['tool'] === 'string' ? item['tool'] : type || 'codex_tool',
        toolTitle: typeof item['command'] === 'string'
          ? item['command'].slice(0, 120)
          : typeof item['name'] === 'string'
            ? item['name']
            : typeof item['tool'] === 'string' ? item['tool'] : type || 'Codex tool',
        toolStatus: status,
      })
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage = params['tokenUsage'] as Record<string, unknown> | undefined
      if (usage !== undefined) {
        const last = (usage['last'] as Record<string, unknown> | undefined) ?? usage
        const total = usage['total'] as Record<string, unknown> | undefined
        // Compare every cumulative snapshot to the same pre-turn baseline, including repeated notifications.
        const delta: Record<string, number> = {}
        for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens', 'totalTokens']) {
          const current = total?.[key]
          const previous = active.baseline?.[key]
          const value = typeof current === 'number' && typeof previous === 'number' && current >= previous
            ? current - previous : last[key]
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) delta[key] = value
        }
        if (total) this.threadUsage = total
        if (delta['cachedInputTokens'] !== undefined && delta['inputTokens'] !== undefined) {
          delta['cacheReadTokens'] = Math.min(delta['inputTokens'], delta['cachedInputTokens'])
          delta['inputTokens'] -= delta['cacheReadTokens']
        }
        if (delta['reasoningOutputTokens'] !== undefined) delta['reasoningTokens'] = delta['reasoningOutputTokens']
        const used = typeof last['totalTokens'] === 'number'
          ? last['totalTokens']
          : typeof last['inputTokens'] === 'number'
            ? last['inputTokens']
            : undefined
        if (used !== undefined && used >= 0) this.latestContextUsedTokens = used
        active.usage = delta
        emit?.({
          kind: 'usage_update',
          usage: {
            ...delta,
            ...used === undefined ? {} : { used },
          },
        })
      }
      return
    }
    if (method === 'turn/completed' && this.activeTurn !== undefined) {
      const turn = this.activeTurn
      this.activeTurn = undefined
      turn.cleanup()
      const turnObj = params['turn'] as Record<string, unknown> | undefined
      const status = turnObj?.['status']
      if (status !== 'completed' && status !== 'interrupted') {
        const turnError = turnObj?.['error'] as { readonly message?: unknown } | undefined
        const errMsg = typeof turnError?.message === 'string'
          ? turnError.message
          : 'Codex turn failed'
        turn.reject(new Error(errMsg))
      } else {
        if (status === 'completed' && turn.id !== undefined && turn.id !== '') {
          this.latestTurnId = turn.id
        }
        turn.resolve({
          text: turn.text,
          reasoning: turn.reasoning,
          stopReason: status === 'interrupted' ? 'cancelled' : 'end_turn',
          ...turn.usage === undefined ? {} : { usage: turn.usage },
        })
      }
    }
  }

  async initialize(options: {
    readonly model?: string
    readonly effort?: string
    readonly resumeThreadId?: string
    readonly systemPromptAppend?: string
    readonly mcpUrl?: string
    readonly mcpToken?: string
    readonly onUpdate?: (update: AcpSessionUpdate) => void
  }): Promise<{ readonly resumed: boolean }> {
    this.activeOnUpdate = options.onUpdate
    if (options.model !== undefined && options.model !== '') this.currentModel = options.model
    if (options.effort !== undefined && options.effort !== '') this.currentEffort = options.effort

    await this.sendRpc('initialize', {
      clientInfo: { name: 'counter', version: '0.1.0' },
    })

    // Non-fatal probe for CLI commands/skills when declared by the template.
    const commandRpc = this.template?.discovery.commands?.rpcMethod
    const templateDefaults = this.template?.discovery.commands?.defaults ?? []
    if (commandRpc !== undefined && commandRpc !== '') {
      void this.sendRpc(commandRpc, { cwds: [this.cwd] }, 5_000)
        .then((res) => {
          const merged = extractRpcCommands(res, templateDefaults)
          this.availableCommands = merged
          this.onCommandsUpdated?.(merged)
        })
        .catch(() => {
          this.availableCommands = templateDefaults
          this.onCommandsUpdated?.(templateDefaults)
        })
    }

    const config: Record<string, unknown> = {}
    if (options.mcpUrl !== undefined && options.mcpToken !== undefined && this.template?.mcp.mode !== 'none') {
      const segments = (this.template?.mcp.configKey?.trim() || 'mcp_servers.counter').split('.').filter(Boolean)
      const mcpEntry = {
        url: options.mcpUrl,
        http_headers: { Authorization: `Bearer ${options.mcpToken}` },
      }
      let cursor = config
      for (let i = 0; i < segments.length - 1; i += 1) {
        const key = segments[i]
        if (key === undefined) continue
        const existing = cursor[key]
        if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)) {
          cursor = existing as Record<string, unknown>
        } else {
          const next: Record<string, unknown> = {}
          cursor[key] = next
          cursor = next
        }
      }
      const leaf = segments[segments.length - 1]
      if (leaf !== undefined) cursor[leaf] = mcpEntry
    }

    const common: Record<string, unknown> = {
      cwd: this.cwd,
      ...this.sandbox ? { sandbox: this.sandbox } : {},
      ...this.currentModel === undefined ? {} : { model: this.currentModel },
      ...options.systemPromptAppend === undefined || options.systemPromptAppend === ''
        ? {}
        : { developerInstructions: options.systemPromptAppend },
      ...Object.keys(config).length === 0 ? {} : { config },
    }

    if (options.resumeThreadId !== undefined && options.resumeThreadId.trim() !== '') {
      try {
        const res = await this.sendRpc('thread/resume', {
          threadId: options.resumeThreadId.trim(),
          ...common,
        }) as { thread?: { id?: string } } | undefined
        if (typeof res?.thread?.id === 'string' && res.thread.id !== '') {
          this.sessionId = res.thread.id
          return { resumed: true }
        }
      } catch (err) {
        this.onWarning?.(`codex thread/resume failed (${String(err)}); starting fresh thread`)
      }
    }

    const started = await this.sendRpc('thread/start', common) as { thread?: { id?: string } } | undefined
    if (typeof started?.thread?.id !== 'string' || started.thread.id === '') {
      throw new Error('Codex thread/start did not return a thread id')
    }
    this.sessionId = started.thread.id
    this.threadUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }
    return { resumed: false }
  }

  setRoute(model?: string, effort?: string): void {
    if (model !== undefined && model.trim() !== '') this.currentModel = model.trim()
    if (effort !== undefined && effort.trim() !== '') this.currentEffort = effort.trim()
  }

  setUpdateListener(onUpdate?: (update: AcpSessionUpdate) => void): void {
    this.activeOnUpdate = onUpdate
  }

  prompt(input: string | readonly AcpPromptBlock[], signal?: AbortSignal): Promise<AcpTurnResult> {
    const text = typeof input === 'string'
      ? input
      : input.filter((b): b is Extract<AcpPromptBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n\n')
    if (this.sessionId === '') return Promise.reject(new Error('Codex thread is not initialized'))
    if (this.activeTurn !== undefined) return Promise.reject(new Error('Codex turn already in flight'))

    if (signal?.aborted === true) return Promise.reject(new Error('Codex turn already cancelled'))
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let interruptSent = false
      const approvals = new AbortController()
      const turn: ActiveTurn = {
        baseline: this.threadUsage, approvals, items: new Map(),
        early: [],
        cleanup: () => {
          approvals.abort()
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        },
        resolve,
        reject,
        text: '',
        reasoning: '',
        usage: undefined,
        onUpdate: this.activeOnUpdate,
      }
      this.latestContextUsedTokens = undefined
      this.activeTurn = turn
      const onAbort = (): void => {
        if (this.activeTurn !== turn) return
        approvals.abort()
        timer ??= setTimeout(() => {
          if (this.activeTurn === turn) this.dispose()
        }, 5_000)
        if (turn.id === undefined || interruptSent) return
        interruptSent = true
        void this.sendRpc('turn/interrupt', { threadId: this.sessionId, turnId: turn.id }, 5_000)
          .catch(() => { if (this.activeTurn === turn) this.dispose() })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void this.sendRpc('turn/start', {
        threadId: this.sessionId,
        input: [{ type: 'text', text: text || 'Hello' }],
        ...this.currentModel === undefined ? {} : { model: this.currentModel },
        ...this.currentEffort === undefined ? {} : { effort: this.currentEffort },
      }).then((response) => {
        if (this.activeTurn !== turn) return
        const id = (response as { turn?: { id?: string } } | undefined)?.turn?.id
        if (typeof id !== 'string' || id === '') throw new Error('Codex turn/start did not return a turn id')
        turn.id = id
        if (signal?.aborted === true) onAbort()
        for (const event of turn.early.splice(0)) this.handleNotification(event.method, event.params)
      }).catch((err: unknown) => {
        turn.cleanup()
        if (this.activeTurn === turn) {
          this.activeTurn = undefined
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }

  async compactSession(_signal?: AbortSignal, _compactSpec?: CliCompactSpec, _args?: string): Promise<AcpTurnResult> {
    if (this.sessionId === '') throw new Error('Codex thread is not initialized')
    if (_compactSpec?.mode === 'prompt-handoff') return this.prompt('Summarize the current work for a concise handoff.', _signal)
    await this.sendRpc(_compactSpec?.rpcMethod ?? 'thread/compact/start', { threadId: this.sessionId }, 60_000)
    return { text: 'Native Codex thread compacted.', reasoning: '', stopReason: 'end_turn' }
  }

  async forkThread(lastTurnId?: string, operation?: CliTemplateForkOp | CliTemplateRewindOp): Promise<string> {
    if (this.sessionId === '') throw new Error('Codex thread is not initialized')
    const params: Record<string, unknown> = { [operation?.sessionIdParam ?? 'threadId']: this.sessionId }
    if (lastTurnId?.trim()) {
      const turnKey = operation && 'turnIdParam' in operation ? operation.turnIdParam : undefined
      params[turnKey ?? 'lastTurnId'] = lastTurnId.trim()
    }
    const res = await this.sendRpc(operation?.rpcMethod ?? 'thread/fork', params)
    const id = field(res, operation?.sessionIdPath ?? 'thread.id')
    if (typeof id !== 'string' || !id.trim() || id === this.sessionId) {
      throw new Error('Fork RPC did not return a distinct child thread id')
    }
    return id
  }

  async extractHandoffSummary(note?: string, signal?: AbortSignal): Promise<string> {
    const prompt = [
      'Summarize the current work concisely for a stage handoff to another model.',
      'Include: (1) completed work & verified state, (2) modified files, (3) unfinished Timeline task IDs & constraint IDs, (4) immediate next step.',
      ...note && note.trim() !== '' ? [`Handoff focus: ${note.trim()}`] : [],
    ].join('\n')
    const res = await this.prompt(prompt, signal)
    return res.text.trim()
  }

  trySetModel(modelId: string): Promise<boolean> {
    this.setRoute(modelId, undefined)
    return Promise.resolve(true)
  }

  trySetEffort(effort: string): Promise<boolean> {
    this.setRoute(undefined, effort)
    return Promise.resolve(true)
  }

  get isAlive(): boolean { return !this.disposed && !this.grantSignal?.aborted && this.child !== undefined }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.failAll(new Error('Codex session disposed'))
    try { if (this.child) stopCommandGroup(this.child) } catch { /* ignore */ }
    this.child = undefined
  }
}

interface PoolEntry {
  readonly session: CodexAppServerSession
  readonly key: string
  readonly onDispose?: () => void
  inUse: boolean
  idleTimer?: ReturnType<typeof setTimeout> | undefined
}

/** Shared warm session pool for `codex-app-server` CLI sessions. */
export class CodexAppServerPool {
  private readonly entries = new Map<string, PoolEntry>()
  private readonly opening = new Map<string, CodexAppServerSession>()
  private readonly commandsByExecutable = new Map<string, readonly AcpAdvertisedCommand[]>()
  private onCommandsUpdated: ((commands: readonly AcpAdvertisedCommand[]) => void) | undefined

  setCommandsUpdatedListener(listener: ((commands: readonly AcpAdvertisedCommand[]) => void) | undefined): void {
    this.onCommandsUpdated = listener
  }

  /** Bind delivery to an already leased session. Never launch or resume a CLI to notify it. */
  captureJobDelivery(taskKey: string): ((text: string) => Promise<boolean>) | undefined {
    const entry = this.entries.get(taskKey)
    return entry?.inUse ? entry.session.captureJobDelivery() : undefined
  }

  getTaskCommands(taskKey: string): readonly AcpAdvertisedCommand[] {
    return this.entries.get(taskKey)?.session.getCommands() ?? []
  }

  getAdvertisedCommands(executablePath: string): readonly AcpAdvertisedCommand[] {
    return this.commandsByExecutable.get(executablePath) ?? []
  }

  acquireExisting(taskKey: string): PooledAcpLease | undefined {
    const entry = this.entries.get(taskKey)
    if (entry === undefined || entry.inUse || !entry.session.isAlive) return undefined
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    entry.inUse = true
    return this.createLease(entry, true, false)
  }

  async acquire(options: CounterAcpSessionOptions & {
    readonly taskKey?: string
    readonly resumeSessionId?: string
    readonly onDisposeSession?: () => void
    readonly effort?: string
  }): Promise<PooledAcpLease> {
    options.grantSignal?.throwIfAborted()
    const key = options.taskKey ?? `codex:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
    const existing = this.entries.get(key)
    if (this.opening.has(key) || existing?.inUse === true) throw new Error('Codex session already in use')
    if (existing !== undefined && (!existing.session.isAlive || existing.session.sandbox !== options.sandboxMode
      || existing.session.hasWorkspaceMounts !== !!options.hasWorkspaceMounts
      || JSON.stringify(existing.session.readOnlyRoots) !== JSON.stringify(options.readOnlyRoots ?? []))) {
      clearTimeout(existing.idleTimer)
      this.entries.delete(key)
      existing.session.dispose()
    } else if (existing !== undefined) {
      if (existing.idleTimer !== undefined) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = undefined
      }
      existing.inUse = true
      existing.session.requestApproval = options.requestCodexApproval
      existing.session.setRoute(options.model, options.effort)
      existing.session.setUpdateListener(options.onUpdate)
      return this.createLease(existing, true, false)
    }
    const session = new CodexAppServerSession(
      options.executablePath,
      options.cwd,
      options.onWarning,
      options.args,
      options.template,
      (commands) => {
        this.commandsByExecutable.set(options.executablePath, commands)
        this.onCommandsUpdated?.(commands)
      },
      options.readOnlyRoots,
      options.sandboxMode,
      options.hasWorkspaceMounts,
      options.grantSignal,
    )
    session.requestApproval = options.requestCodexApproval
    this.opening.set(key, session)
    const init = await session.initialize({
      ...options.model === undefined ? {} : { model: options.model },
      ...options.effort === undefined ? {} : { effort: options.effort },
      ...options.resumeSessionId === undefined ? {} : { resumeThreadId: options.resumeSessionId },
      ...options.systemPromptAppend === undefined ? {} : { systemPromptAppend: options.systemPromptAppend },
      ...options.mcpUrl === undefined ? {} : { mcpUrl: options.mcpUrl },
      ...options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken },
      ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
    }).catch((error: unknown) => {
      session.dispose()
      throw error
    }).finally(() => { this.opening.delete(key) })
    const entry: PoolEntry = {
      session,
      key,
      ...options.onDisposeSession === undefined ? {} : { onDispose: options.onDisposeSession },
      inUse: true,
    }
    this.entries.set(key, entry)
    return this.createLease(entry, false, init.resumed)
  }

  private createLease(entry: PoolEntry, reusedSession: boolean, resumedFromDisk: boolean): PooledAcpLease {
    let released = false
    return {
      session: entry.session as unknown as PooledAcpLease['session'],
      reusedProcess: reusedSession,
      reusedSession,
      resumedFromDisk,
      release: (opts?: { readonly destroy?: boolean }): Promise<void> => {
        if (released) return Promise.resolve()
        released = true
        if (this.entries.get(entry.key) !== entry) return Promise.resolve()
        entry.inUse = false
        entry.session.setUpdateListener(undefined)
        entry.session.requestApproval = undefined
        if (opts?.destroy === true || !entry.session.isAlive) {
          this.entries.delete(entry.key)
          entry.session.dispose()
          entry.onDispose?.()
          return Promise.resolve()
        }
        entry.idleTimer = setTimeout(() => {
          if (!entry.inUse) {
            this.entries.delete(entry.key)
            entry.session.dispose()
            entry.onDispose?.()
          }
        }, CODEX_IDLE_TTL_MS)
        entry.idleTimer.unref()
        return Promise.resolve()
      },
    }
  }

  disposeAll(): Promise<void> {
    for (const session of this.opening.values()) session.dispose()
    for (const entry of this.entries.values()) {
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
      entry.session.dispose()
      entry.onDispose?.()
    }
    this.entries.clear()
    return Promise.resolve()
  }
}
