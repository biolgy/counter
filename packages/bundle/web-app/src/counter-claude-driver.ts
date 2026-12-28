/**
 * Native Claude Code CLI (`claude -p --output-format stream-json --verbose`) session driver.
 * Adapts Claude's NDJSON stream-json protocol to Counter's uniform `AcpPoolLease` contract:
 * supports `--resume`, `--fork-session`, `--append-system-prompt`, `--mcp-config` (Counter HTTP MCP),
 * `--model`, `--effort`, native `/compact`, and accurate token/cache usage reporting.
 * @module @deepseek-ai/dsh-web-app/counter-claude-driver
 */

import { guardMounts, stopCommandGroup } from './counter-mount-guard.ts'
import { spawn } from 'node:child_process'
import type { AcpAdvertisedCommand, AcpPromptBlock, AcpSessionUpdate, AcpTurnResult, CounterAcpSessionOptions, PooledAcpLease } from './counter-acp-session.ts'
import type { CliCompactSpec } from './counter-cli-detect.ts'

function normalizeSlashCommands(raw: unknown): readonly AcpAdvertisedCommand[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: AcpAdvertisedCommand[] = []
  for (const item of raw) {
    const rawName = typeof item === 'string'
      ? item
      : (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string'
        ? (item as { name: string }).name
        : '')
    const name = rawName.trim().replace(/^\/+/u, '')
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    const description = typeof item === 'object' && item !== null && typeof (item as { description?: unknown }).description === 'string'
      ? (item as { description: string }).description.trim()
      : undefined
    out.push({
      name,
      ...description !== undefined && description !== '' ? { description } : {},
    })
  }
  return out
}

// Stream-json result.usage sums all model requests, including repeated prefixes.
// Only an individual assistant message describes the latest model input.
function messageInputTokens(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const usage = raw as Record<string, unknown>
  let total = 0
  for (const key of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = usage[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value
  }
  return total || undefined
}

/** One Claude Code session handle carrying its persistent `session_id` across turns. */
export class ClaudeCodeSession {
  readonly supportsImagePrompt = false
  readonly supportsSystemPromptAppend = true
  sessionId: string
  latestContextUsedTokens: number | undefined

  private readonly template: CounterAcpSessionOptions['template']
  private forkParentId: string | undefined
  private model: string | undefined
  private effort: string | undefined
  private onUpdate: ((update: AcpSessionUpdate) => void) | undefined
  readOnlyRoots: readonly string[] = []
  grantSignal: AbortSignal | undefined
  sandboxMode: CounterAcpSessionOptions['sandboxMode']
  private readonly systemPromptAppend: string | undefined
  private readonly mcpUrl: string | undefined
  private readonly mcpToken: string | undefined
  private readonly onWarning: ((msg: string) => void) | undefined
  private readonly onCommandsUpdated: ((commands: readonly AcpAdvertisedCommand[]) => void) | undefined
  private availableCommands: readonly AcpAdvertisedCommand[] = []

  constructor(
    private readonly executablePath: string,
    private readonly cwd: string,
    options: {
      readonly template?: CounterAcpSessionOptions['template']
      readonly sessionId?: string
      readonly forkParentId?: string
      readonly model?: string
      readonly effort?: string
      readonly systemPromptAppend?: string
      readonly mcpUrl?: string
      readonly mcpToken?: string
      readonly onUpdate?: (update: AcpSessionUpdate) => void
      readonly onWarning?: (msg: string) => void
      readonly onCommandsUpdated?: (commands: readonly AcpAdvertisedCommand[]) => void
    },
  ) {
    this.template = options.template
    this.forkParentId = options.forkParentId
    this.sessionId = options.sessionId ?? ''
    this.model = options.model
    this.effort = options.effort
    this.systemPromptAppend = options.systemPromptAppend
    this.mcpUrl = options.mcpUrl
    this.mcpToken = options.mcpToken
    this.onUpdate = options.onUpdate
    this.onWarning = options.onWarning
    this.onCommandsUpdated = options.onCommandsUpdated
  }

  getCommands(): readonly AcpAdvertisedCommand[] {
    return this.availableCommands
  }

  setRoute(model?: string, effort?: string): void {
    if (model !== undefined && model.trim() !== '') this.model = model.trim()
    if (effort !== undefined && effort.trim() !== '') this.effort = effort.trim()
  }

  setUpdateListener(onUpdate?: (update: AcpSessionUpdate) => void): void {
    this.onUpdate = onUpdate
  }

  trySetModel(modelId: string): Promise<boolean> {
    this.setRoute(modelId, undefined)
    return Promise.resolve(true)
  }

  trySetEffort(effort: string): Promise<boolean> {
    this.setRoute(undefined, effort)
    return Promise.resolve(true)
  }

  async extractHandoffSummary(note?: string, signal?: AbortSignal): Promise<string> {
    if (this.sessionId === '') return ''
    const prompt = [
      'Summarize the current work concisely for a stage handoff to another model.',
      'Include: (1) completed work & verified state, (2) modified files, (3) unfinished Timeline task IDs & constraint IDs, (4) immediate next step.',
      ...note && note.trim() !== '' ? [`Handoff focus: ${note.trim()}`] : [],
    ].join('\n')
    const res = await this.prompt(prompt, signal)
    return res.text.trim()
  }

  private buildArgs(): string[] {
    const args = [...(this.template?.launchArgs ?? ['-p', '--output-format', 'stream-json', '--verbose'])]
    if (this.sandboxMode) args.push(...this.template?.sandboxArgs?.[this.sandboxMode] ?? [])
    const ops = this.template?.operations
    if (this.forkParentId !== undefined) {
      const id = this.forkParentId
      const fork = ops?.fork.argsTemplate ?? ['--resume', '{{sessionId}}', '--fork-session']
      args.push(...fork.map(arg => arg === '{{sessionId}}' ? id : arg))
    } else if (this.sessionId !== '') args.push('--resume', this.sessionId)
    if (this.model !== undefined && this.model !== '' && (ops === undefined || ops.setModel.mode === 'cli-flag')) {
      args.push(ops?.setModel.flag ?? '--model', this.model)
    }
    if (this.effort !== undefined && this.effort !== '' && (ops === undefined || ops.setEffort.mode === 'cli-flag')) {
      args.push(ops?.setEffort.flag ?? '--effort', this.effort)
    }
    if (
      this.template?.capabilities.systemPromptAppend !== false
      && this.systemPromptAppend !== undefined
      && this.systemPromptAppend.trim() !== ''
    ) {
      args.push('--append-system-prompt', this.systemPromptAppend)
    }
    if (
      (this.template === undefined || this.template.mcp.mode === 'cli-flag')
      && this.mcpUrl !== undefined
      && this.mcpToken !== undefined
    ) {
      args.push(this.template?.mcp.flag ?? '--mcp-config', JSON.stringify({
        mcpServers: {
          counter: {
            type: 'http',
            url: this.mcpUrl,
            headers: { Authorization: `Bearer ${this.mcpToken}` },
          },
        },
      }))
      const allowedFlag = this.template?.mcp.allowedToolsFlag
      const allowedPattern = this.template?.mcp.allowedToolsPattern
      if (allowedFlag !== undefined && allowedPattern !== undefined) {
        args.push(allowedFlag, allowedPattern)
      }
    }
    return args
  }

  prompt(input: string | readonly AcpPromptBlock[], signal?: AbortSignal): Promise<AcpTurnResult> {
    const promptText = typeof input === 'string'
      ? input
      : input.filter((b): b is Extract<AcpPromptBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n\n')
    return this.runClaude(promptText || 'Hello', this.buildArgs(), signal)
  }

  compactSession(signal?: AbortSignal, _compactSpec?: CliCompactSpec, args?: string): Promise<AcpTurnResult> {
    if (this.sessionId === '') {
      return Promise.reject(new Error('No active Claude Code session to compact.'))
    }
    if (_compactSpec?.mode === 'prompt-handoff') return this.prompt('Summarize the current work for a concise handoff.', signal)
    const compactCmd = [_compactSpec?.command ?? '/compact', args?.trim()].filter(Boolean).join(' ')
    return this.runClaude(compactCmd, this.buildArgs(), signal)
  }

  private async runClaude(promptText: string, args: readonly string[], signal?: AbortSignal): Promise<AcpTurnResult> {
    if (this.grantSignal) signal = signal ? AbortSignal.any([signal, this.grantSignal]) : this.grantSignal
    signal?.throwIfAborted()
    this.latestContextUsedTokens = undefined
    return new Promise((resolve, reject) => {
      let resultSeen = false
      let resultFailed = false
      let returnedId = ''
      const child = spawn(...guardMounts(this.executablePath, args, this.readOnlyRoots), {
        detached: process.platform !== 'win32',
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdoutBuf = ''
      let stderrBuf = ''
      let finalText = ''
      let finalReasoning = ''
      let finalUsage: Record<string, unknown> | undefined
      let settled = false

      const onAbort = (): void => {
        stopCommandGroup(child)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const finish = (err: Error | null, res?: AcpTurnResult): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (err !== null) reject(err)
        else resolve(res ?? { text: finalText, reasoning: finalReasoning, stopReason: 'end_turn' })
      }

      const consume = (chunk: string): void => {
        stdoutBuf += chunk
        let idx = stdoutBuf.indexOf('\n')
        while (idx !== -1) {
          const line = stdoutBuf.slice(0, idx).trim()
          stdoutBuf = stdoutBuf.slice(idx + 1)
          idx = stdoutBuf.indexOf('\n')
          if (line === '') continue
          try {
            const ev = JSON.parse(line) as Record<string, unknown>
            const type = ev['type']
            if (typeof ev['session_id'] === 'string' && ev['session_id'] !== '') {
              returnedId = ev['session_id']
            }
            if (type === 'system' && ev['subtype'] === 'init') {
              const initField = this.template?.discovery.commands?.initField ?? 'slash_commands'
              const commands = normalizeSlashCommands(ev[initField])
              if (commands.length > 0) {
                this.availableCommands = commands
                this.onCommandsUpdated?.(commands)
              }
            } else if (type === 'assistant') {
              const message = ev['message'] as { content?: unknown; usage?: unknown } | undefined
              if (!ev['parent_tool_use_id']) this.latestContextUsedTokens = messageInputTokens(message?.usage)
              if (Array.isArray(message?.content)) {
                for (const block of message.content) {
                  if (typeof block !== 'object' || block === null) continue
                  const b = block as Record<string, unknown>
                  if (b['type'] === 'thinking' && typeof b['thinking'] === 'string' && b['thinking'] !== '') {
                    finalReasoning += b['thinking']
                    this.onUpdate?.({ kind: 'agent_thought_chunk', reasoningDelta: b['thinking'] })
                  } else if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text'] !== '') {
                    finalText += b['text']
                    this.onUpdate?.({ kind: 'agent_message_chunk', textDelta: b['text'] })
                  } else if (b['type'] === 'tool_use') {
                    this.onUpdate?.({
                      kind: 'tool_call',
                      toolCallId: typeof b['id'] === 'string' ? b['id'] : `claude-${String(Date.now())}`,
                      toolName: typeof b['name'] === 'string' ? b['name'] : 'claude_tool',
                      toolTitle: typeof b['name'] === 'string' ? b['name'] : 'Claude tool',
                      toolStatus: 'in_progress',
                    })
                  }
                }
              }
            } else if (type === 'user') {
              const message = ev['message'] as { content?: unknown } | undefined
              if (Array.isArray(message?.content)) {
                for (const block of message.content) {
                  if (typeof block !== 'object' || block === null) continue
                  const b = block as Record<string, unknown>
                  if (b['type'] === 'tool_result' && typeof b['tool_use_id'] === 'string') {
                    this.onUpdate?.({
                      kind: 'tool_call_update',
                      toolCallId: b['tool_use_id'],
                      toolStatus: b['is_error'] === true ? 'failed' : 'completed',
                    })
                  }
                }
              }
            } else if (type === 'result') {
              resultSeen = true
              resultFailed ||= ev['is_error'] === true || (typeof ev['subtype'] === 'string' && ev['subtype'] !== 'success')
              if (typeof ev['result'] === 'string' && finalText === '') {
                finalText = ev['result']
                this.onUpdate?.({ kind: 'agent_message_chunk', textDelta: finalText })
              }
              const usage = ev['usage'] as Record<string, unknown> | undefined
              if (usage !== undefined) {
                finalUsage = usage
                if (ev['num_turns'] === 1) this.latestContextUsedTokens ??= messageInputTokens(usage)
                const inputTok = this.latestContextUsedTokens
                this.onUpdate?.({
                  kind: 'usage_update',
                  usage: {
                    ...usage,
                    ...inputTok !== undefined ? { used: inputTok } : {},
                  },
                })
              }
            }
          } catch {
            // Ignore non-JSON lines.
          }
        }
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', consume)
      child.stdout.on('end', () => { if (stdoutBuf.trim() !== '') consume('\n') })
      child.stdin.on('error', (err) => { finish(err) })
      child.stderr.on('data', (chunk: Buffer) => { stderrBuf += chunk.toString('utf8') })
      child.on('error', (err) => { finish(err) })
      child.on('close', (code) => {
        if (signal?.aborted === true) {
          finish(null, { text: finalText, reasoning: finalReasoning, stopReason: 'cancelled', ...finalUsage === undefined ? {} : { usage: finalUsage } })
          return
        }
        if (code !== 0 || !resultSeen || resultFailed) {
          const errText = stderrBuf.trim() || finalText.trim() || `Claude Code failed or missing result (exit ${String(code)})`
          this.onWarning?.(errText.slice(0, 300))
          finish(new Error(errText.slice(0, 400)))
          return
        }
        if (this.forkParentId !== undefined && (returnedId.trim() === '' || returnedId === this.forkParentId)) {
          finish(new Error('Claude fork did not return a distinct child session'))
          return
        }
        if (returnedId !== '') this.sessionId = returnedId
        this.forkParentId = undefined
        finish(null, { text: finalText, reasoning: finalReasoning, stopReason: 'end_turn', ...finalUsage === undefined ? {} : { usage: finalUsage } })
      })

      child.stdin.write(promptText)
      child.stdin.end()
    })
  }
}

/** Session registry caching `ClaudeCodeSession` handles keyed by `taskKey`. */
export class ClaudeCodePool {
  private readonly busy = new Set<string>()
  private readonly sessions = new Map<string, { readonly session: ClaudeCodeSession; readonly onDispose?: () => void }>()
  private readonly commandsByExecutable = new Map<string, readonly AcpAdvertisedCommand[]>()
  private onCommandsUpdated: ((commands: readonly AcpAdvertisedCommand[]) => void) | undefined

  setCommandsUpdatedListener(listener: ((commands: readonly AcpAdvertisedCommand[]) => void) | undefined): void {
    this.onCommandsUpdated = listener
  }

  getTaskCommands(taskKey: string): readonly AcpAdvertisedCommand[] {
    return this.sessions.get(taskKey)?.session.getCommands() ?? []
  }

  getAdvertisedCommands(executablePath: string): readonly AcpAdvertisedCommand[] {
    return this.commandsByExecutable.get(executablePath) ?? []
  }

  acquireExisting(taskKey: string): PooledAcpLease | undefined {
    const entry = this.sessions.get(taskKey)
    if (entry === undefined || entry.session.grantSignal?.aborted || this.busy.has(taskKey)) return undefined
    return this.createLease(taskKey, entry.session, true, false, entry.onDispose)
  }

  acquire(options: CounterAcpSessionOptions & {
    readonly taskKey?: string
    readonly forkParentId?: string
    readonly resumeSessionId?: string
    readonly onDisposeSession?: () => void
    readonly effort?: string
  }): Promise<PooledAcpLease> {
    const key = options.taskKey ?? `claude:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
    if (this.busy.has(key)) return Promise.reject(new Error('Claude session already in use'))
    options.grantSignal?.throwIfAborted()
    const existing = this.sessions.get(key)
    if (existing?.session.grantSignal?.aborted) {
      this.sessions.delete(key)
      existing.onDispose?.()
    } else if (existing !== undefined) {
      existing.session.sandboxMode = options.sandboxMode
      existing.session.readOnlyRoots = options.readOnlyRoots ?? []
      existing.session.setRoute(options.model, options.effort)
      existing.session.setUpdateListener(options.onUpdate)
      return Promise.resolve(this.createLease(key, existing.session, true, false, existing.onDispose))
    }
    const session = new ClaudeCodeSession(options.executablePath, options.cwd, {
      ...options.template ? { template: options.template } : {},
      ...options.forkParentId === undefined ? {} : { forkParentId: options.forkParentId },
      ...options.resumeSessionId === undefined ? {} : { sessionId: options.resumeSessionId },
      ...options.model === undefined ? {} : { model: options.model },
      ...options.effort === undefined ? {} : { effort: options.effort },
      ...options.systemPromptAppend === undefined ? {} : { systemPromptAppend: options.systemPromptAppend },
      ...options.mcpUrl === undefined ? {} : { mcpUrl: options.mcpUrl },
      ...options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken },
      ...options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate },
      ...options.onWarning === undefined ? {} : { onWarning: options.onWarning },
      onCommandsUpdated: (commands) => {
        this.commandsByExecutable.set(options.executablePath, commands)
        this.onCommandsUpdated?.(commands)
      },
    })
    session.grantSignal = options.grantSignal
    session.sandboxMode = options.sandboxMode
    session.readOnlyRoots = options.readOnlyRoots ?? []
    this.sessions.set(key, {
      session,
      ...options.onDisposeSession === undefined ? {} : { onDispose: options.onDisposeSession },
    })
    return Promise.resolve(this.createLease(key, session, false, options.resumeSessionId !== undefined, options.onDisposeSession))
  }

  private createLease(
    key: string,
    session: ClaudeCodeSession,
    reusedSession: boolean,
    resumedFromDisk: boolean,
    onDispose?: () => void,
  ): PooledAcpLease {
    this.busy.add(key)
    let released = false
    return {
      session: session as unknown as PooledAcpLease['session'],
      reusedProcess: reusedSession,
      reusedSession,
      resumedFromDisk,
      release: (opts?: { readonly destroy?: boolean }): Promise<void> => {
        if (released) return Promise.resolve()
        released = true
        if (this.sessions.get(key)?.session !== session) return Promise.resolve()
        this.busy.delete(key)
        session.setUpdateListener(undefined)
        if (opts?.destroy === true) {
          this.sessions.delete(key)
          onDispose?.()
        }
        return Promise.resolve()
      },
    }
  }

  disposeAll(): Promise<void> {
    for (const entry of this.sessions.values()) {
      entry.onDispose?.()
    }
    this.sessions.clear()
    this.busy.clear()
    return Promise.resolve()
  }
}
