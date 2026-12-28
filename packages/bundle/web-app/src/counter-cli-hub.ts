/**
 * Unified template-driven CLI session hub wrapping Counter's three wire pools:
 * - `acp-stdio` (`agy`, compatible third-party ACP CLIs)
 * - `codex-app-server` (`codex`, compatible JSON-RPC app-server CLIs)
 * - `claude-stream-json` (`claude`, compatible stream-json CLIs)
 *
 * Exposes one uniform contract for `acquireExisting`, `fork`, `rewind`, `compact`,
 * `extractHandoffSummary`, and `syncRoute` (Tier 0 effort / Tier 1 model) so
 * `switch_role`, `subagent(fork)`, and session rewind work identically across all CLIs.
 * @module @deepseek-ai/dsh-web-app/counter-cli-hub
 */

import { CounterAcpPool, type AcpAdvertisedCommand, type PooledAcpLease } from './counter-acp-session.ts'
import { CodexAppServerPool, type CodexAppServerSession } from './counter-codex-driver.ts'
import { ClaudeCodePool } from './counter-claude-driver.ts'
import { getCliTemplate, type CliAdapterTemplate, type CliTemplateProtocol } from './counter-cli-templates.ts'

/** Normalized provider prefix used by Counter CLI routes. */
export const CLI_ROUTE_PREFIX = 'cli:'

/** Outcome returned by {@link UnifiedCliSessionHub.forkFromTask}. */
export interface UnifiedCliForkOutcome {
  readonly mode: 'native-fork' | 'fork-on-prompt' | 'truncate-replay'
  readonly parentSessionId?: string
  readonly sessionId?: string
  readonly reason?: string
}

/** Resolve the protocol declared by a CLI's mapping template (defaults to `acp-stdio`). */
export function protocolForCliProvider(provider: string): {
  readonly cliId: string
  readonly protocol: CliTemplateProtocol
  readonly template: CliAdapterTemplate | undefined
} {
  const cliId = provider.startsWith(CLI_ROUTE_PREFIX) ? provider.slice(CLI_ROUTE_PREFIX.length) : provider
  const template = getCliTemplate(cliId)
  return {
    cliId,
    protocol: template?.protocol ?? 'acp-stdio',
    template,
  }
}

/** Single shared hub routing all CLI session operations through declarative templates. */
export class UnifiedCliSessionHub {
  readonly acpPool: CounterAcpPool
  readonly codexPool: CodexAppServerPool
  readonly claudePool: ClaudeCodePool
  private readonly pendingClaudeForks = new Map<string, string>()

  /** Defer --fork-session until the child's actual prompt with its own cwd and MCP grant. */
  stageClaudeFork(childTaskKey: string, parentId: string): void {
    this.pendingClaudeForks.set(childTaskKey, parentId)
  }

  takeClaudeFork(childTaskKey: string): string | undefined {
    const parentId = this.pendingClaudeForks.get(childTaskKey)
    this.pendingClaudeForks.delete(childTaskKey)
    return parentId
  }

  private readonly pendingForkBindings = new Map<string, { readonly provider: string; readonly sessionId: string }>()

  /** Stash a pre-forked native CLI sessionId to be consumed once by the child's first turn. */
  stageForkedBinding(childTaskKey: string, provider: string, sessionId: string): void {
    this.pendingForkBindings.set(childTaskKey, { provider, sessionId })
  }

  /** Consume a staged native fork binding for a newly spawned child session, if any. */
  takeForkedBinding(childTaskKey: string, provider: string): string | undefined {
    const entry = this.pendingForkBindings.get(childTaskKey)
    if (entry === undefined || entry.provider !== provider) return undefined
    this.pendingForkBindings.delete(childTaskKey)
    return entry.sessionId
  }

  constructor(
    acpPool: CounterAcpPool = new CounterAcpPool(),
    codexPool: CodexAppServerPool = new CodexAppServerPool(),
    claudePool: ClaudeCodePool = new ClaudeCodePool(),
  ) {
    this.acpPool = acpPool
    this.codexPool = codexPool
    this.claudePool = claudePool
  }

  poolForProvider(provider: string): CounterAcpPool | CodexAppServerPool | ClaudeCodePool {
    const { protocol } = protocolForCliProvider(provider)
    if (protocol === 'codex-app-server') return this.codexPool
    if (protocol === 'claude-stream-json') return this.claudePool
    return this.acpPool
  }

  acquireExisting(provider: string, taskKey: string): PooledAcpLease | undefined {
    return this.poolForProvider(provider).acquireExisting(taskKey)
  }

  /**
   * Resolve slash commands for the active CLI provider using live session commands first,
   * then cached executable metadata, then the CLI template's declarative `discovery.commands.defaults`.
   */
  getProviderCommands(
    provider: string,
    taskKey: string,
    executablePath: string,
    templateOverride?: CliAdapterTemplate,
  ): readonly AcpAdvertisedCommand[] {
    const resolved = protocolForCliProvider(provider)
    const template = templateOverride ?? resolved.template
    const protocol = template?.protocol ?? resolved.protocol
    const templateDefaults = template?.discovery.commands?.defaults ?? []
    if (protocol === 'codex-app-server') {
      const scoped = this.codexPool.getTaskCommands(taskKey)
      if (scoped.length > 0) return scoped
      const advertised = this.codexPool.getAdvertisedCommands(executablePath)
      if (advertised.length > 0) return advertised
      return templateDefaults
    }
    if (protocol === 'claude-stream-json') {
      const scoped = this.claudePool.getTaskCommands(taskKey)
      if (scoped.length > 0) return scoped
      const advertised = this.claudePool.getAdvertisedCommands(executablePath)
      if (advertised.length > 0) return advertised
      return templateDefaults
    }
    const scoped = this.acpPool.getTaskCommands(taskKey)
    if (scoped.length > 0) return scoped
    const metaCommands = this.acpPool.getAdvertisedMetadata(executablePath)?.availableCommands
    if (metaCommands !== undefined && metaCommands.length > 0) return metaCommands
    const advertised = this.acpPool.getAdvertisedCommands(executablePath)
    if (advertised.length > 0) return advertised
    return templateDefaults
  }

  /** Apply Tier 0 effort-only or Tier 1 model updates in place without dropping the warm session. */
  async syncRoute(
    provider: string,
    taskKey: string,
    route: { readonly model?: string; readonly effort?: string },
  ): Promise<boolean> {
    const lease = this.acquireExisting(provider, taskKey)
    if (lease === undefined) return false
    try {
      const session = lease.session as unknown as {
        trySetModel?(model: string): Promise<boolean>
        trySetEffort?(effort: string): Promise<boolean>
      }
      const model = route.model?.trim()
      const effort = route.effort?.trim()
      if (model && !await session.trySetModel?.(model)) return false
      if (effort && !await session.trySetEffort?.(effort)) return false
      return !!(model || effort)
    } finally {
      await lease.release().catch(() => {})
    }
  }

  /**
   * Native fork across `agy` (`session/fork`), `codex` (`thread/fork`), and `claude` (`--fork-session`).
   * Falls back cleanly to `truncate-replay` when the template specifies it or no warm session exists.
   */
  async forkFromTask(
    provider: string,
    parentTaskKey: string,
    options: { readonly cwd?: string; readonly childTaskKey?: string; readonly lastTurnId?: string; readonly signal?: AbortSignal } = {},
  ): Promise<UnifiedCliForkOutcome> {
    const { protocol, template } = protocolForCliProvider(provider)
    const forkMode = template?.operations.fork.mode ?? 'transcript-replay'
    if (options.lastTurnId !== undefined && (!options.lastTurnId.trim() || protocol !== 'codex-app-server'
      || !template || template.operations.rewind.mode === 'truncate-replay')) {
      return { mode: 'truncate-replay', reason: 'no safe native rewind for this cut' }
    }
    if (forkMode === 'transcript-replay' && options.lastTurnId === undefined) {
      return { mode: 'truncate-replay', reason: 'template specifies transcript-replay' }
    }

    if (protocol === 'acp-stdio') {
      try {
        const forked = await this.acpPool.forkFromTask(parentTaskKey, {
          ...template ? { operation: template.operations.fork } : {},
          cwd: options.cwd ?? process.cwd(),
          childTaskKey: options.childTaskKey ?? `${parentTaskKey}:fork:${String(Date.now())}`,
        })
        if (forked !== undefined) {
          const sid = forked.session.sessionId
          await forked.release({ destroy: false }).catch(() => {})
          return { mode: 'native-fork', sessionId: sid }
        }
      } catch (err) {
        return { mode: 'truncate-replay', reason: String(err) }
      }
      return { mode: 'truncate-replay', reason: 'no warm ACP session' }
    }

    const lease = this.acquireExisting(provider, parentTaskKey)
    if (lease === undefined) return { mode: 'truncate-replay', reason: 'no warm CLI session' }
    try {
      if (protocol === 'codex-app-server') {
        const codex = lease.session as unknown as CodexAppServerSession
        const operation = options.lastTurnId === undefined ? template?.operations.fork : template?.operations.rewind
        const newThreadId = await codex.forkThread(options.lastTurnId, operation)
        return { mode: 'native-fork', sessionId: newThreadId }
      }
      const parentSessionId = lease.session.sessionId
      if (parentSessionId !== '') return { mode: 'fork-on-prompt', parentSessionId }
      return { mode: 'truncate-replay', reason: 'unsupported fork result' }
    } catch (err) {
      return { mode: 'truncate-replay', reason: String(err) }
    } finally {
      await lease.release().catch(() => {})
    }
  }

  /** Extract a concise stage handoff summary on the active warm CLI session (Tier 2). */
  async extractHandoffSummary(
    provider: string,
    taskKey: string,
    note: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const lease = this.acquireExisting(provider, taskKey)
    if (lease === undefined) return ''
    try {
      const session = lease.session as unknown as {
        extractHandoffSummary?(note?: string, signal?: AbortSignal): Promise<string>
      }
      if (session.extractHandoffSummary === undefined) return ''
      return (await session.extractHandoffSummary(note, signal)).trim()
    } finally {
      await lease.release().catch(() => {})
    }
  }

  /** Run native compaction using the CLI's declarative template `compact` spec. */
  async compactSession(
    provider: string,
    taskKey: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { template } = protocolForCliProvider(provider)
    const lease = this.acquireExisting(provider, taskKey)
    if (lease === undefined) return false
    try {
      await lease.session.compactSession(signal, template?.operations.compact)
      return true
    } finally {
      await lease.release().catch(() => {})
    }
  }

  /**
   * Plan how a `rewind` child session should attach to its CLI backend:
   * - If the rewind cut is strictly before the parent's `lastSyncedSeq`, force `truncate-replay`
   *   so the CLI session never keeps stale future turns.
   * - If rewinding at the tail and the template supports `fork-at-turn` / native fork, attempt native fork.
   */
  decideRewindStrategy(
    provider: string,
    parentLastSyncedSeq: number | undefined,
    inheritedEventCount: number,
  ): 'native-fork' | 'truncate-replay' {
    const { template } = protocolForCliProvider(provider)
    const rewindMode = template?.operations.rewind.mode ?? 'truncate-replay'
    if (rewindMode !== 'truncate-replay' && parentLastSyncedSeq !== undefined && parentLastSyncedSeq >= 0
      && inheritedEventCount >= parentLastSyncedSeq) {
      return 'native-fork'
    }
    return 'truncate-replay'
  }

  async disposeAll(): Promise<void> {
    this.pendingForkBindings.clear()
    this.pendingClaudeForks.clear()
    await Promise.all([
      this.acpPool.disposeAll(),
      this.codexPool.disposeAll(),
      this.claudePool.disposeAll(),
    ])
  }
}
