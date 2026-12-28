/**
 * Unified ACP-backed local CLI {@link LlmAdapter} for Counter.
 * Dynamically registers every Model Hub CLI source onto `ctx.llm` and drives all
 * conversations through Counter's shared {@link CounterAcpPool} / {@link CounterAcpSession}
 * — eliminating per-step subprocess spawns, `server restart` leaks, and duplicate
 * headless stream parsers.
 * @module @deepseek-ai/dsh-web-app/counter-cli-llm-adapter
 */

import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveCounterDataFilePath } from '@counter/project'
import {
  LlmAdapter,
  LlmError,
  type AdapterRegistrationHandle,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type RequestMessage,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import {
  CounterAcpPool,
  type AcpAdvertisedCommand,
  type AcpAdvertisedMode,
  type AcpAdvertisedModel,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpSessionUpdate,
} from './counter-acp-session.ts'
import {
  buildNativeAcpSystemPromptAppend,
  toCliToolEventRecord,
  toDeniedToolEventRecord,
} from './counter-acp-turn-bridge.ts'
import { getCachedCliModels, getCachedCliModelMetadata, getCliRegistryEntry, resolveCliExecutable, type CliCompactSpec, type CliDriverKind } from './counter-cli-detect.ts'
import {
  isInvalidCliSessionError,
  type CliBindingRecord,
  type CliSessionTrack,
  type CliToolEventRecord,
} from './counter-cli-driver.ts'
import { CodexAppServerPool } from './counter-codex-driver.ts'
import { ClaudeCodePool } from './counter-claude-driver.ts'
import { UnifiedCliSessionHub } from './counter-cli-hub.ts'
import { cliMcpServerName, getCliTemplate, getUserCliTemplatesDir, loadAllCliTemplates, saveUserCliTemplate } from './counter-cli-templates.ts'
import { extractLeadingCliSlashCommand } from './counter-slash-router.ts'
import type { CounterMcpRegistry } from './counter-mcp-server.ts'
import type { HostCliModelSourceConfig } from './counter-quota-service.ts'

export { isInvalidCliSessionError as isInvalidAcpSessionError }

function ensureCliFallbackCwd(): string {
  const dir = join(tmpdir(), 'counter-cli-sandbox')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Vendor-neutral driver contract for Counter CLI backends (`acp-http-mcp`,
 * future `claude-agent-sdk`, `codex-app-server`, or custom drivers).
 */
export interface CliSessionDriver {
  readonly kind: CliDriverKind
  readonly supportsNativeTools: boolean
  readonly supportsHttpMcp: boolean
  readonly supportsMultimodalImages: boolean
  readonly compactSpec?: CliCompactSpec
}

/** Session-scoped live Host context enabling Track A (Native ACP + HTTP MCP) in main chat. */
export interface CounterCliSessionContext {
  readonly grantSignal?: AbortSignal | undefined
  readonly sandboxMode?: 'workspace-write' | 'read-only'
  readonly requestCodexApproval?: (name: string, reason: string, signal: AbortSignal) => Promise<boolean>
  readonly readOnlyRoots?: readonly string[]
  readonly workspaceContext?: string
  readonly cwd: string
  readonly projectId: string
  readonly roleId: string
  readonly origin: 'main' | 'subagent'
  readonly modeId?: string
  readonly canEditFiles?: boolean
}

/** Bridge connecting {@link CounterCliLlmAdapter} to Counter's live Host HTTP MCP, session events & approval runtime. */
export interface CounterCliNativeAcpBridge {
  readonly mcpRegistry: CounterMcpRegistry
  readonly getMcpUrl: () => string | undefined
  readonly resolveSession: (sessionId: string) => CounterCliSessionContext | undefined
  readonly resolveRewindSource?: (sessionId: string, provider: string) => {
    readonly parentSessionId: string
    readonly lastTurnId?: string
    readonly parentLastSyncedSeq: number
    readonly inheritedEventCount: number
  } | undefined
  readonly onPermissionRequest?: (
    sessionId: string,
    request: AcpPermissionRequest,
    ctx: { readonly roleId: string; readonly canEditFiles: boolean; readonly modeId: string },
  ) => Promise<string | undefined> | string | undefined
  /** Single-source-of-truth durable CLI binding stored directly on the session log. */
  readonly readCliBinding?: (sessionId: string, provider: string) => CliBindingRecord | undefined
  readonly writeCliBinding?: (sessionId: string, binding: CliBindingRecord) => void
  readonly getSessionHeadSeq?: (sessionId: string) => number
  /** Emit a durable non-surface `acp/tool-event` card rendered live and on replay in `ui-chat`. */
  readonly emitToolEvent?: (sessionId: string, event: CliToolEventRecord) => void
  readonly onWarning?: (message: string) => void
}

/** Minimal structural slice of Harness `AttachmentStore` for multimodal CLI forwarding. */
export interface CliAttachmentStoreLike {
  readImageRequest?(
    ref: unknown,
    target: {
      readonly width: number
      readonly height: number
      readonly maxImageBytes: number
      readonly imageTargetBytes: number
    },
    signal?: AbortSignal,
  ): Promise<{ readonly data: Uint8Array; readonly mediaType: string }>
  readImage?(
    ref: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly data: Uint8Array; readonly ref?: { readonly mediaType?: string } }>
  imageHostPath?(ref: unknown): string | undefined
}

const CLI_IMAGE_REQUEST_TARGET = {
  width: 1600,
  height: 1600,
  maxImageBytes: 2 * 1024 * 1024,
  imageTargetBytes: 1_500_000,
} as const
const MAX_CLI_IMAGES_PER_TURN = 8
const MAX_REPLAY_HISTORY_CHARS = 80_000
const MAX_REPLAY_TURN_CHARS = 6_000

/** Route prefix distinguishing Counter CLI providers from API routes on `ctx.llm`. */
export const COUNTER_CLI_PROVIDER_PREFIX = 'cli:'

/** Default advisory context window advertised for CLI models when not explicitly configured (1M). */
export const DEFAULT_CLI_CONTEXT_WINDOW = 1_000_000

/** Probed flag/subcommand capabilities discovered from `<cli> --help`. */
export interface CliProbedCapabilities {
  readonly hasAcp: boolean
  readonly hasModelFlag: boolean
  readonly hasEffortFlag: boolean
  readonly hasSystemPromptFlag: boolean
  readonly hasToolsFlag: boolean
}

/** Honest capability record advertised for one configured CLI source. */
export interface CliSourceCapabilityReport {
  readonly providerId: string
  readonly name: string
  readonly executablePath: string | null
  readonly transport: 'acp-stdio' | 'codex-app-server' | 'claude-stream-json' | 'unavailable'
  readonly driver: CliDriverKind
  readonly streaming: boolean
  readonly cancellation: boolean
  readonly nativeSystemPromptOverride: boolean
  readonly mcpHttp: boolean
  readonly imagePrompt: boolean
  readonly sessionFork: boolean
  readonly sessionResume: boolean
  readonly compactMode: CliCompactSpec['mode']
  readonly cliToolsDisabled: boolean
  readonly hostManagedTools: boolean
  readonly restrictedModeNote: string
  readonly availableModels?: readonly AcpAdvertisedModel[]
  readonly availableModes?: readonly AcpAdvertisedMode[]
  readonly availableCommands?: readonly AcpAdvertisedCommand[]
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return 'Unknown error'
  }
}

const STOP_FINISH: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const ABORTED_FINISH: StreamChunk = {
  type: 'finish',
  reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } },
}

/** Deterministic ACP pool task key shared between Main chat, `switch_role`, and `subagent(fork)`. */
export function mainCliAcpTaskKey(sessionId: string, provider: string): string {
  return `${sessionId}::${provider}`
}

/** Parse `<cli> --help` text into vendor-agnostic {@link CliProbedCapabilities}. */
export function parseCliHelpCapabilities(helpText: string): CliProbedCapabilities {
  return {
    hasAcp: /(?:^|\n)\s*acp\b/imu.test(helpText),
    hasModelFlag: /(?:^|[\s,])--model\b/imu.test(helpText),
    hasEffortFlag: /(?:^|[\s,])--effort\b/imu.test(helpText),
    hasSystemPromptFlag: /(?:^|[\s,])--system-prompt\b/imu.test(helpText),
    hasToolsFlag: /(?:^|[\s,])--tools\b/imu.test(helpText),
  }
}

const capabilityCache = new Map<string, Promise<CliProbedCapabilities>>()

/** Probe and cache a CLI binary's flags via `--help` without running any model call. */
export function probeCliCapabilities(executablePath: string): Promise<CliProbedCapabilities> {
  const cached = capabilityCache.get(executablePath)
  if (cached !== undefined) return cached
  const probe = new Promise<CliProbedCapabilities>((resolve) => {
    execFile(executablePath, ['--help'], { timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true }, (_err, stdout, stderr) => {
      resolve(parseCliHelpCapabilities(`${stdout}\n${stderr}`))
    })
  })
  capabilityCache.set(executablePath, probe)
  return probe
}

/** Check whether a CLI model ID already bakes in its reasoning effort tier suffix. */
export function hasBuiltInEffortSuffix(model: string): boolean {
  return /-(?:none|minimal|low|medium|high|xhigh|max)$/iu.test(model.trim())
}

function formatImagePlaceholder(
  block: Extract<Exclude<RequestMessage['content'], string>[number], { type: 'image' }>,
  attachments?: CliAttachmentStoreLike,
  includeHostPath = false,
): string {
  const att = block.attachment as {
    readonly attachmentId?: string
    readonly name?: string
    readonly width?: number
    readonly height?: number
  } | undefined
  const name = att?.name?.trim() || att?.attachmentId || 'image'
  const dims = att !== undefined && att.width !== undefined && att.height !== undefined
    ? ` ${String(att.width)}x${String(att.height)}`
    : ''
  const hostPath = includeHostPath && att !== undefined ? attachments?.imageHostPath?.(att) : undefined
  const pathHint = hostPath !== undefined && hostPath !== ''
    ? `, path: ${hostPath} — call read_image to inspect`
    : ''
  return `[Image attachment: ${name}${dims}${pathHint}]`
}

function extractMessageText(
  message: RequestMessage,
  attachments?: CliAttachmentStoreLike,
  includeImageHostPaths = false,
): string {
  const { content } = message
  if (typeof content === 'string') return content
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(`[Tool call ${block.name}: ${block.arguments}]`)
    else if (block.type === 'image') parts.push(formatImagePlaceholder(block, attachments, includeImageHostPaths))
    else if (block.type === 'file') parts.push('[File attachment]')
  }
  return parts.join('\n').trim()
}

function formatTranscript(
  messages: readonly RequestMessage[],
  attachments?: CliAttachmentStoreLike,
  includeImageHostPaths = false,
): string {
  const turns: string[] = []
  for (const message of messages) {
    const text = extractMessageText(message, attachments, includeImageHostPaths)
    if (text === '') continue
    if (message.role === 'user') turns.push(`User:\n${text}`)
    else if (message.role === 'assistant') turns.push(`Assistant:\n${text}`)
    else if (message.role === 'tool') turns.push(`Tool Result (${message.toolCallId}):\n${text}`)
  }
  return turns.length === 1 && turns[0]?.startsWith('User:\n') === true
    ? turns[0].slice('User:\n'.length)
    : turns.join('\n\n')
}

/**
 * Assemble the text sent to a CLI session while keeping an advertised leading `/<cmd>`
 * at character index 0 so native CLI slash parsers recognize it even during replay.
 */
export function assembleCliPromptText(input: {
  readonly rawTranscript: string
  readonly workspaceContext?: string
  readonly latestUserText: string
  readonly canSendDelta: boolean
  readonly prependSystemInstructions?: string
  readonly advertisedCommands: readonly string[]
}): string {
  const { latestUserText, canSendDelta, prependSystemInstructions, advertisedCommands, workspaceContext } = input
  // Forks may send only the latest user message. Restore omitted workspace facts
  // outside the completed transcript without moving a native slash command.
  const reminder = workspaceContext && !input.rawTranscript.includes(workspaceContext)
    ? `<system-reminder>\n${workspaceContext}\n</system-reminder>`
    : undefined
  const rawTranscript = reminder ? `${reminder}\n\n${input.rawTranscript}` : input.rawTranscript
  const leading = extractLeadingCliSlashCommand(latestUserText, advertisedCommands)
  if (leading !== undefined) {
    const sections: string[] = [leading.line]
    if (!canSendDelta && prependSystemInstructions !== undefined && prependSystemInstructions !== '') {
      sections.push([
        '<counter_system_instructions>',
        prependSystemInstructions,
        '</counter_system_instructions>',
      ].join('\n'))
    }
    if (leading.rest !== '') sections.push(leading.rest)
    if (reminder) sections.push(reminder)
    const trimmedTranscript = input.rawTranscript.trim()
    const trimmedLatest = latestUserText.trim()
    if (trimmedTranscript !== '' && trimmedTranscript !== trimmedLatest && trimmedTranscript !== leading.line) {
      sections.push(trimmedTranscript)
    }
    return sections.join('\n\n')
  }
  if (!canSendDelta && prependSystemInstructions !== undefined && prependSystemInstructions !== '') {
    return [
      '<counter_system_instructions>',
      prependSystemInstructions,
      '</counter_system_instructions>',
      '',
      rawTranscript || 'Hello',
    ].join('\n')
  }
  return rawTranscript || 'Hello'
}

/**
 * Resolve non-offloaded image blocks from messages being sent on this turn into native
 * ACP `{ type: "image", data, mimeType }` blocks when the CLI supports image prompts.
 */
export async function resolveAcpImageBlocks(
  messages: readonly RequestMessage[],
  attachments: CliAttachmentStoreLike | undefined,
  signal?: AbortSignal,
  onWarn?: (message: string) => void,
): Promise<AcpPromptBlock[]> {
  if (attachments === undefined) return []
  const out: AcpPromptBlock[] = []
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    for (const block of message.content) {
      if (out.length >= MAX_CLI_IMAGES_PER_TURN) return out
      if (block.type !== 'image' || block.offloaded === true) continue
      try {
        if (attachments.readImageRequest !== undefined) {
          try {
            const req = await attachments.readImageRequest(block.attachment, CLI_IMAGE_REQUEST_TARGET, signal)
            out.push({
              type: 'image',
              data: Buffer.from(req.data).toString('base64'),
              mimeType: req.mediaType,
            })
            continue
          } catch (error) {
            onWarn?.(`counter-cli: readImageRequest failed (${formatUnknownError(error)}); trying readImage fallback`)
          }
        }
        if (attachments.readImage !== undefined) {
          const stored = await attachments.readImage(block.attachment, signal)
          const mimeType = stored.ref?.mediaType
            ?? (block.attachment as { readonly mediaType?: string }).mediaType
            ?? 'image/png'
          out.push({
            type: 'image',
            data: Buffer.from(stored.data).toString('base64'),
            mimeType,
          })
        }
      } catch (error) {
        onWarn?.(`counter-cli: failed to load image attachment for ACP (${formatUnknownError(error)}); using text placeholder`)
      }
    }
  }
  return out
}

function buildNativeAcpSystemPrompt(
  options: Pick<GenerateOptions, 'system' | 'messages'>,
  mcpAttached = true,
  caller?: CounterCliSessionContext,
  mcpServerName = 'counter',
): string {
  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    systemParts.push(options.system.trim())
  }
  for (const message of options.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = extractMessageText(message)
      if (text !== '') systemParts.push(text)
    }
  }
  return buildNativeAcpSystemPromptAppend(systemParts, {
    mcpAttached, mcpServerName, worker: caller?.origin === 'subagent', atlas: caller?.roleId === 'atlas',
  })
}

function hashString(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function hashMessage(message: RequestMessage): string {
  const roleTag = message.role === 'tool' ? `tool:${message.toolCallId}` : message.role
  const content = message.content
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(`[Tool call ${block.name}: ${block.arguments}]`)
    else if (block.type === 'image') {
      const id = (block.attachment as { readonly attachmentId?: string } | undefined)?.attachmentId ?? 'unknown'
      parts.push(`[Image:${id}:${block.offloaded === true ? 'offloaded' : 'inline'}]`)
    } else if (block.type === 'file') {
      const id = (block.attachment as { readonly attachmentId?: string } | undefined)?.attachmentId ?? 'unknown'
      parts.push(`[File:${id}]`)
    }
  }
  return hashString(`${roleTag}\0${parts.join('\n').trim()}`)
}

function firstNumber(rec: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/**
 * Convert an ACP `usage_update` / `turn.usage` payload into Harness {@link TokenUsage}.
 * Uses real single-turn usage reported directly by the ACP server.
 */
export function extractAcpTokenUsage(raw: Record<string, unknown> | undefined): TokenUsage | undefined {
  if (raw === undefined) return undefined
  // Unwrap `usage_update._meta.antigravity.turnUsage` when present.
  const meta = raw['_meta']
  const agyTurn = (typeof meta === 'object' && meta !== null)
    ? ((meta as Record<string, unknown>)['antigravity'] as Record<string, unknown> | undefined)?.['turnUsage']
    : undefined
  const rec = (typeof agyTurn === 'object' && agyTurn !== null && !Array.isArray(agyTurn))
    ? agyTurn as Record<string, unknown>
    : raw
  const input = firstNumber(rec, ['inputTokens', 'input_tokens', 'prompt_tokens'])
  const output = firstNumber(rec, ['outputTokens', 'output_tokens', 'completion_tokens'])
  if (input === undefined && output === undefined) return undefined
  const cacheRead = firstNumber(rec, ['cachedReadTokens', 'cacheReadTokens', 'cache_read_tokens', 'cache_read_input_tokens'])
  const cacheWrite = firstNumber(rec, ['cachedWriteTokens', 'cacheWriteTokens', 'cache_write_tokens', 'cache_creation_input_tokens'])
  const reasoning = firstNumber(rec, ['thoughtTokens', 'reasoningTokens', 'thinking_tokens', 'reasoning_tokens'])
  const total = firstNumber(rec, ['totalTokens', 'total_tokens'])
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...cacheRead === undefined ? {} : { cacheReadTokens: cacheRead },
    ...cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite },
    ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
    ...total === undefined ? {} : { totalTokens: total },
  }
}

interface ChunkChannel {
  readonly queue: StreamChunk[]
  done: boolean
  push(chunk: StreamChunk): void
  finish(): void
  wait(): Promise<void>
}

function createChunkChannel(): ChunkChannel {
  const queue: StreamChunk[] = []
  let wake: (() => void) | null = null
  const channel: ChunkChannel = {
    queue,
    done: false,
    push(chunk) {
      queue.push(chunk)
      wake?.()
      wake = null
    },
    finish() {
      channel.done = true
      wake?.()
      wake = null
    },
    wait() {
      return new Promise<void>((resolve) => { wake = resolve })
    },
  }
  return channel
}

function formatBoundedHistory(
  messages: readonly RequestMessage[],
  attachments?: CliAttachmentStoreLike,
  includeImageHostPaths = false,
): string {
  const turns: string[] = []
  for (const message of messages) {
    const raw = extractMessageText(message, attachments, includeImageHostPaths)
    if (raw === '') continue
    const text = raw.length > MAX_REPLAY_TURN_CHARS
      ? `${raw.slice(0, MAX_REPLAY_TURN_CHARS)}\n…[truncated ${String(raw.length - MAX_REPLAY_TURN_CHARS)} chars]`
      : raw
    if (message.role === 'user') turns.push(`User:\n${text}`)
    else if (message.role === 'assistant') turns.push(`Assistant:\n${text}`)
    else if (message.role === 'tool') turns.push(`Tool Result (${message.toolCallId}):\n${text}`)
  }
  if (turns.length === 0) return ''
  const kept: string[] = []
  let total = 0
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const entry = turns[i]
    if (entry === undefined) continue
    const cost = entry.length + (kept.length > 0 ? 2 : 0)
    if (kept.length > 0 && total + cost > MAX_REPLAY_HISTORY_CHARS) break
    kept.push(entry)
    total += cost
  }
  kept.reverse()
  if (kept.length < turns.length) {
    kept.unshift(`[…earlier ${String(turns.length - kept.length)} turn(s) omitted to stay within replay budget…]`)
  }
  return kept.join('\n\n')
}

function isSyntheticSystemReminderText(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  // True only when every non-whitespace segment is inside `<system-reminder>...</system-reminder>`.
  return trimmed.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, '').trim() === ''
}

/**
 * Find the last genuine user turn index, skipping trailing synthetic `role: 'user'`
 * messages that contain only `<system-reminder>...</system-reminder>` runtime context.
 */
export function findLastRealUserIndex(
  messages: readonly RequestMessage[],
  attachments?: CliAttachmentStoreLike,
): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg === undefined || msg.role !== 'user') continue
    const text = extractMessageText(msg, attachments, false)
    if (isSyntheticSystemReminderText(text)) continue
    return i
  }
  return messages.findLastIndex(m => m.role === 'user')
}

export function formatReplayWithBoundary(
  messages: readonly RequestMessage[],
  attachments?: CliAttachmentStoreLike,
  includeImageHostPaths = false,
): string {
  const lastUserIdx = findLastRealUserIndex(messages, attachments)
  if (lastUserIdx <= 0) return formatTranscript(messages, attachments, includeImageHostPaths)
  const historyText = formatBoundedHistory(messages.slice(0, lastUserIdx), attachments, includeImageHostPaths)
  const currentText = formatTranscript(messages.slice(lastUserIdx), attachments, includeImageHostPaths)
  if (historyText === '' || currentText === '') return formatTranscript(messages, attachments, includeImageHostPaths)
  return [
    '<completed_conversation_history>',
    historyText,
    '</completed_conversation_history>',
    '',
    'IMPORTANT: The history above is already completed. Do NOT re-execute earlier tasks. Respond ONLY to the latest request below:',
    '<current_user_request>',
    currentText,
    '</current_user_request>',
  ].join('\n')
}

const MAX_PERSISTED_CURSORS = 200
const CURSOR_SCHEMA_VERSION = 2

function defaultCursorStorePath(): string {
  return resolveCounterDataFilePath('counter-acp-sessions.json')
}

function loadPersistedCursors(filePath: string): Map<string, SessionCursor> {
  const map = new Map<string, SessionCursor>()
  try {
    if (!existsSync(filePath)) return map
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return map
    const root = raw as Record<string, unknown>
    const entriesObj = root['version'] === CURSOR_SCHEMA_VERSION && typeof root['sessions'] === 'object' && root['sessions'] !== null && !Array.isArray(root['sessions'])
      ? root['sessions'] as Record<string, unknown>
      : root
    for (const [key, value] of Object.entries(entriesObj)) {
      if (typeof value !== 'object' || value === null) continue
      const rec = value as Record<string, unknown>
      if (typeof rec['sessionId'] !== 'string' || !Array.isArray(rec['hashes'])) continue
      const hashes = rec['hashes'].filter((h): h is string => typeof h === 'string')
      // Legacy cursors without `track` predate Track A and belong to `xml-bridge`.
      const track: CliSessionTrack = rec['track'] === 'native-acp' ? 'native-acp' : 'xml-bridge'
      map.set(key, {
        sessionId: rec['sessionId'], hashes, track,
        ...typeof rec['workspaceHash'] === 'string' ? { workspaceHash: rec['workspaceHash'] } : {},
      })
    }
  } catch {
    // Ignore unreadable/corrupt cursor cache; sessions will safely re-initialize.
  }
  return map
}

function savePersistedCursors(filePath: string, cursors: ReadonlyMap<string, SessionCursor>): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const sessions: Record<string, SessionCursor> = {}
    const entries = [...cursors.entries()].slice(-MAX_PERSISTED_CURSORS)
    for (const [k, v] of entries) sessions[k] = v
    const tmpPath = `${filePath}.${String(process.pid)}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmpPath, JSON.stringify({ version: CURSOR_SCHEMA_VERSION, sessions }), 'utf8')
    renameSync(tmpPath, filePath)
  } catch {
    // Non-fatal in read-only environments.
  }
}

/**
 * Determine the delta slice start index for resuming a persisted CLI session without
 * unnecessarily replaying the entire conversation when an older turn was normalized
 * (e.g. an old screenshot transitioned from inline to offloaded).
 * Still returns `undefined` on rewind, edit-and-resend, or fork so history never diverges.
 */
export function computeDeltaStartIndex(
  prevHashes: readonly string[],
  nonSystemMessages: readonly { readonly role: string }[],
  incomingHashes: readonly string[],
): number | undefined {
  const prevLen = prevHashes.length
  if (prevLen === 0 || incomingHashes.length <= prevLen + 1) return undefined
  if (nonSystemMessages[prevLen]?.role !== 'assistant') return undefined
  // Fast path: exact full-prefix match.
  if (prevHashes.every((h, idx) => incomingHashes[idx] === h)) return prevLen + 1
  // Resilient tail-anchor path: older messages may have been offloaded without changing the tail.
  const tailMatches = incomingHashes[prevLen - 1] === prevHashes[prevLen - 1]
    && (prevLen < 2 || incomingHashes[prevLen - 2] === prevHashes[prevLen - 2])
  return tailMatches ? prevLen + 1 : undefined
}

interface SessionCursor {
  readonly workspaceHash?: string
  readonly sessionId: string
  readonly hashes: readonly string[]
  readonly track?: CliSessionTrack
}

/**
 * First-class Harness {@link LlmAdapter} serving all configured Counter CLI sources
 * over the shared {@link CounterAcpPool} persistent session pool with disk-persisted
 * `session/resume` continuity across idle TTLs and Host restarts.
 */
export class CounterCliLlmAdapter extends LlmAdapter {
  private readonly getSources: () => readonly HostCliModelSourceConfig[]
  private readonly acpPool: CounterAcpPool
  readonly cliHub: UnifiedCliSessionHub
  private readonly cursorFilePath: string | undefined
  private readonly cursors: Map<string, SessionCursor>
  private readonly resolveAttachments: (() => CliAttachmentStoreLike | undefined) | undefined
  private readonly sessionTokens = new Map<string, string>()
  private nativeAcpBridge: CounterCliNativeAcpBridge | undefined

  private rememberToken(key: string, token: string, registry: CounterMcpRegistry, grant?: AbortSignal): void {
    const revoke = () => {
      if (this.sessionTokens.get(key) === token) this.sessionTokens.delete(key)
      registry.revokeToken(token)
    }
    this.sessionTokens.set(key, token)
    if (grant?.aborted) revoke()
    else grant?.addEventListener('abort', revoke, { once: true })
  }

  private poolForDriver(driver: CliDriverKind | undefined): CounterAcpPool | CodexAppServerPool | ClaudeCodePool {
    if (driver === 'codex-app-server') return this.cliHub.codexPool
    if (driver === 'claude-agent-sdk') return this.cliHub.claudePool
    return this.cliHub.acpPool
  }

  async disposeAllPools(): Promise<void> {
    await Promise.all([
      this.cliHub.codexPool.disposeAll(),
      this.cliHub.claudePool.disposeAll(),
    ])
  }

  constructor(
    getSources: () => readonly HostCliModelSourceConfig[],
    acpPool: CounterAcpPool = new CounterAcpPool(),
    options: {
      readonly cliHub?: UnifiedCliSessionHub
      readonly cursorFilePath?: string | null
      readonly resolveAttachments?: () => CliAttachmentStoreLike | undefined
      readonly nativeAcpBridge?: CounterCliNativeAcpBridge
    } = {},
  ) {
    super()
    this.getSources = getSources
    this.acpPool = acpPool
    this.cliHub = options.cliHub ?? new UnifiedCliSessionHub(acpPool, new CodexAppServerPool(), new ClaudeCodePool())
    this.cursorFilePath = options.cursorFilePath === null
      ? undefined
      : (options.cursorFilePath ?? defaultCursorStorePath())
    this.cursors = this.cursorFilePath === undefined ? new Map<string, SessionCursor>() : loadPersistedCursors(this.cursorFilePath)
    this.resolveAttachments = options.resolveAttachments
    this.nativeAcpBridge = options.nativeAcpBridge
  }

  /** Attach or replace the live Host Native ACP + HTTP MCP bridge (Track A). */
  setNativeAcpBridge(bridge: CounterCliNativeAcpBridge | undefined): void {
    this.nativeAcpBridge = bridge
  }

  /** Revoke every session-lifetime MCP token owned by this adapter (called on Host dispose). */
  disposeSessionTokens(): void {
    const bridge = this.nativeAcpBridge
    if (bridge !== undefined) {
      for (const token of this.sessionTokens.values()) {
        bridge.mcpRegistry.revokeToken(token)
      }
    }
    this.sessionTokens.clear()
  }

  private findSource(provider: string): HostCliModelSourceConfig | undefined {
    const cliId = provider.startsWith(COUNTER_CLI_PROVIDER_PREFIX)
      ? provider.slice(COUNTER_CLI_PROVIDER_PREFIX.length)
      : provider
    return this.getSources().find(item => item.id === cliId)
  }

  providerIds(): string[] {
    return this.getSources()
      .filter(item => item.models.length > 0)
      .map(item => `${COUNTER_CLI_PROVIDER_PREFIX}${item.id}`)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const source = this.findSource(provider)
    return { id: provider, name: source?.name ?? provider }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const source = this.findSource(provider)
    if (source === undefined) return Promise.resolve([])
    const template = getCliTemplate(source.id)
    const metadata = new Map(getCachedCliModels(source.id).map(m => [m.id, m]))
    return Promise.resolve(source.models.map(id => ({
      provider,
      id,
      name: metadata.get(id)?.label ?? id,
      inputModalities: template?.capabilities.images === false ? ['text'] as const : ['text', 'image'] as const,
      context: { contextWindow: source.contextWindow ?? metadata.get(id)?.contextWindow ?? DEFAULT_CLI_CONTEXT_WINDOW },
    })))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const source = this.findSource(provider)
    const cachedMeta = source && getCachedCliModelMetadata(source.id, model)
    const contextWindow = source?.contextWindow ?? cachedMeta?.contextWindow ?? DEFAULT_CLI_CONTEXT_WINDOW
    const base: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: cachedMeta?.label ?? model,
      inputModalities: source && getCliTemplate(source.id)?.capabilities.images === false ? ['text'] : ['text', 'image'],
      context: { contextWindow },
      defaultMaxTokens: 8192,
    }
    if (source === undefined) return base
    const executablePath = resolveCliExecutable(source.command) ?? resolveCliExecutable(source.executablePath)
    if (executablePath === null) return base
    const advertised = this.acpPool.getAdvertisedMetadata(executablePath)
    const matchedModel = advertised?.availableModels.find(entry => entry.modelId === model)
    const enriched: LlmResolvedModelInfo = matchedModel?.name === undefined || matchedModel.name === ''
      ? base
      : { ...base, name: matchedModel.name }
    if (hasBuiltInEffortSuffix(model)) return enriched
    if (cachedMeta?.efforts !== undefined && cachedMeta.efforts.length > 0) {
      return {
        ...enriched,
        reasoning: {
          efforts: cachedMeta.efforts.map(id => ({
            id: id as ReasoningEffortId,
            name: id.charAt(0).toUpperCase() + id.slice(1),
          })),
        },
      }
    }
    if (advertised?.availableEfforts !== undefined && advertised.availableEfforts.length > 0) {
      return {
        ...enriched,
        reasoning: {
          efforts: advertised.availableEfforts.map(id => ({
            id: id as ReasoningEffortId,
            name: id.charAt(0).toUpperCase() + id.slice(1),
          })),
        },
      }
    }
    const caps = await probeCliCapabilities(executablePath)
    if (!caps.hasEffortFlag) return enriched
    return {
      ...enriched,
      reasoning: {
        efforts: [
          { id: 'low' as ReasoningEffortId, name: 'Low' },
          { id: 'medium' as ReasoningEffortId, name: 'Medium' },
          { id: 'high' as ReasoningEffortId, name: 'High' },
        ],
      },
    }
  }

  async listCapabilities(): Promise<readonly CliSourceCapabilityReport[]> {
    return Promise.all(this.getSources().map(async (source): Promise<CliSourceCapabilityReport> => {
      const executablePath = resolveCliExecutable(source.command) ?? resolveCliExecutable(source.executablePath)
      const registry = getCliRegistryEntry(source.id) ?? getCliRegistryEntry(source.command)
      const template = getCliTemplate(source.id) ?? getCliTemplate(source.command)
      const allowMcp = !template || (template.capabilities.httpMcp && template.mcp.mode !== 'none')
      const driver: CliDriverKind = registry?.driver ?? 'custom'
      const compactMode: CliCompactSpec['mode'] = registry?.compactSpec.mode ?? 'prompt-handoff'
      if (executablePath === null) {
        return {
          providerId: `${COUNTER_CLI_PROVIDER_PREFIX}${source.id}`,
          name: source.name,
          executablePath: null,
          transport: 'unavailable',
          driver,
          streaming: false,
          cancellation: false,
          nativeSystemPromptOverride: false,
          mcpHttp: false,
          imagePrompt: false,
          sessionFork: false,
          sessionResume: false,
          compactMode,
          cliToolsDisabled: false,
          hostManagedTools: false,
          restrictedModeNote: 'CLI executable not found on PATH.',
        }
      }
      const isDedicatedDriver = driver === 'codex-app-server' || driver === 'claude-agent-sdk'
      const caps = await probeCliCapabilities(executablePath)
      if (!isDedicatedDriver && !template?.launchArgs && !caps.hasAcp) {
        return {
          providerId: `${COUNTER_CLI_PROVIDER_PREFIX}${source.id}`,
          name: source.name,
          executablePath,
          transport: 'unavailable',
          driver,
          streaming: false,
          cancellation: false,
          nativeSystemPromptOverride: false,
          mcpHttp: false,
          imagePrompt: false,
          sessionFork: false,
          sessionResume: false,
          compactMode,
          cliToolsDisabled: false,
          hostManagedTools: false,
          restrictedModeNote: 'CLI does not advertise an `acp` stdio server subcommand.',
        }
      }
      if (isDedicatedDriver) {
        const nativeSessionTrack = this.nativeAcpBridge !== undefined
        const attachMcp = allowMcp && nativeSessionTrack && this.nativeAcpBridge?.getMcpUrl() !== undefined
        return {
          providerId: `${COUNTER_CLI_PROVIDER_PREFIX}${source.id}`,
          name: source.name,
          executablePath,
          transport: driver === 'codex-app-server' ? 'codex-app-server' : 'claude-stream-json',
          driver,
          streaming: true,
          cancellation: true,
          nativeSystemPromptOverride: template?.capabilities.systemPromptAppend !== false,
          mcpHttp: attachMcp,
          imagePrompt: false,
          sessionFork: template?.operations.fork.mode !== 'transcript-replay',
          sessionResume: true,
          compactMode,
          cliToolsDisabled: !nativeSessionTrack,
          hostManagedTools: !nativeSessionTrack,
          restrictedModeNote: driver === 'codex-app-server'
            ? (attachMcp
              ? 'Native Codex app-server JSON-RPC driver active (real cwd, native tools, Counter HTTP MCP).'
              : 'Native Codex app-server JSON-RPC driver active (real cwd, native tools, Counter HTTP MCP disabled).')
            : (attachMcp
              ? 'Native Claude Code stream-json driver active (real cwd, native tools, Counter HTTP MCP).'
              : 'Native Claude Code stream-json driver active (real cwd, native tools, Counter HTTP MCP disabled).'),
        }
      }
      const advertised = this.acpPool.getAdvertisedMetadata(executablePath)
      const nativeSessionTrack = this.nativeAcpBridge !== undefined
      const attachMcp = allowMcp && nativeSessionTrack && this.nativeAcpBridge?.getMcpUrl() !== undefined
      return {
        providerId: `${COUNTER_CLI_PROVIDER_PREFIX}${source.id}`,
        name: source.name,
        executablePath,
        transport: 'acp-stdio',
        driver,
        streaming: true,
        cancellation: true,
        nativeSystemPromptOverride: template?.capabilities.systemPromptAppend ?? caps.hasSystemPromptFlag,
        mcpHttp: attachMcp,
        imagePrompt: template?.capabilities.images === false
          ? false
          : (advertised?.supportsImagePrompt ?? (template?.capabilities.images ?? true)),
        sessionFork: registry?.forkSpec.mode === 'rpc-method' || (registry?.forkSpec.mode !== 'transcript-replay'
          && (advertised?.supportsSessionFork ?? registry?.forkSpec.mode === 'acp-native')),
        sessionResume: advertised?.supportsSessionResume ?? true,
        compactMode,
        cliToolsDisabled: !nativeSessionTrack,
        hostManagedTools: !nativeSessionTrack,
        restrictedModeNote: attachMcp
          ? 'Native ACP + HTTP MCP dual-track active (real cwd, native tools, Counter MCP governance).'
          : nativeSessionTrack
            ? 'Native ACP session active (real cwd, native tools, Counter HTTP MCP disabled).'
            : 'Fallback pure-model XML bridge (Counter native session bridge not attached).',
        ...advertised?.availableModels.length ? { availableModels: advertised.availableModels } : {},
        ...advertised?.availableModes.length ? { availableModes: advertised.availableModes } : {},
        ...advertised?.availableCommands.length ? { availableCommands: advertised.availableCommands } : {},
      }
    }))
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const source = this.findSource(options.provider)
    if (source === undefined) {
      throw new LlmError(`Counter CLI provider not found: ${options.provider}`, 'NO_ADAPTER')
    }
    const executablePath = resolveCliExecutable(source.command) ?? resolveCliExecutable(source.executablePath)
    if (executablePath === null) {
      throw new LlmError(`CLI executable not found for ${source.name}: ${source.command}`, 'TRANSPORT')
    }
    const template = getCliTemplate(source.id) ?? getCliTemplate(source.command)
    const allowMcp = !template || (template.capabilities.httpMcp && template.mcp.mode !== 'none')
    const launch = { ...template ? { template } : {}, ...template?.launchArgs ? { args: template.launchArgs } : {} }
    const registryForGate = getCliRegistryEntry(source.id) ?? getCliRegistryEntry(source.command)
    const isDedicatedDriver = registryForGate?.driver === 'codex-app-server'
      || registryForGate?.driver === 'claude-agent-sdk'
    if (!isDedicatedDriver && !template?.launchArgs) {
      const caps = await probeCliCapabilities(executablePath)
      if (!caps.hasAcp) {
        throw new LlmError(
          `CLI "${source.name}" does not support ACP (\`${source.command} acp\`), which Counter requires for persistent sessions.`,
          'TRANSPORT',
        )
      }
    }
    if (options.signal?.aborted === true) {
      yield ABORTED_FINISH
      return
    }

    const purpose = options.purpose as string | undefined
    const isAuxiliaryPurpose = purpose !== undefined && purpose !== 'compaction' && purpose !== 'chat'
    // Auxiliary calls (e.g. `session-title` auto-titling) must NEVER hijack the main session's
    // warm ACP session, MCP token, `counter/cli-binding`, or `acp/tool-event` stream.
    const sessionKey = (!isAuxiliaryPurpose && options.sessionId !== undefined)
      ? String(options.sessionId)
      : undefined
    // Exclude `model` and `systemHash` from `taskKey` so in-CLI model switches reuse the
    // warm session via `session/set_model` instead of wiping KV cache with `session/new`.
    const taskKey = sessionKey === undefined ? undefined : mainCliAcpTaskKey(sessionKey, options.provider)

    // Native CLI compaction path: never send Counter's `COMPACTION_INSTRUCTION` or
    // `<counter_tool_call>` bridge into the main CLI session.
    if ((options.purpose as string | undefined) === 'compaction') {
      const registry = getCliRegistryEntry(source.id) ?? getCliRegistryEntry(source.command)
      const bridge = this.nativeAcpBridge
      const liveSession = (sessionKey !== undefined && bridge !== undefined)
        ? bridge.resolveSession(sessionKey)
        : undefined
      const turnSignal = liveSession?.grantSignal && options.signal
        ? AbortSignal.any([options.signal, liveSession.grantSignal]) : liveSession?.grantSignal ?? options.signal
      const useNativeAcpTrack = bridge !== undefined && liveSession !== undefined
      const mcpUrl = allowMcp ? bridge?.getMcpUrl() : undefined
      const attachMcp = useNativeAcpTrack && mcpUrl !== undefined
      const currentTrack: CliSessionTrack = useNativeAcpTrack ? 'native-acp' : 'xml-bridge'
      const rawPrevCursor = taskKey === undefined ? undefined : this.cursors.get(taskKey)
      const prevCursor = rawPrevCursor !== undefined && (rawPrevCursor.track ?? 'xml-bridge') === currentTrack
        ? rawPrevCursor
        : undefined
      const rawUserText = options.messages
        .filter(m => m.role === 'user')
        .map(m => extractMessageText(m))
        .join(' ')
        .trim()
      const compactArgs = rawUserText !== '' && rawUserText.toLowerCase() !== 'compact' && rawUserText.toLowerCase() !== '/compact'
        ? rawUserText
        : undefined

      const activePool = this.poolForDriver(registry?.driver)
      const refreshPolicy = liveSession?.sandboxMode !== undefined || !!liveSession?.readOnlyRoots?.length
      let lease = taskKey === undefined || refreshPolicy ? undefined : activePool.acquireExisting(taskKey)
      let resumedOnly = false
      if (lease === undefined && taskKey !== undefined && prevCursor !== undefined) {
        // Warm CLI process was evicted by idle TTL or restart — resume the persisted CLI session directly.
        try {
          const targetCwd = useNativeAcpTrack ? liveSession.cwd : ensureCliFallbackCwd()
          let resumeToken: string | undefined
          if (attachMcp) {
            resumeToken = this.sessionTokens.get(taskKey)
            if (resumeToken === undefined) {
              resumeToken = bridge.mcpRegistry.issueToken({
                projectId: liveSession.projectId,
                roleId: liveSession.roleId,
                ...sessionKey === undefined ? {} : { sessionId: sessionKey },
                origin: liveSession.origin,
              })
              this.rememberToken(taskKey, resumeToken, bridge.mcpRegistry, liveSession.grantSignal)
            }
          }
          const candidate = await activePool.acquire({
            grantSignal: liveSession?.grantSignal,
            sandboxMode: liveSession?.sandboxMode,
            readOnlyRoots: liveSession?.readOnlyRoots,
            hasWorkspaceMounts: !!liveSession?.workspaceContext,
            ...launch,
            executablePath,
            cwd: targetCwd,
            taskKey,
            resumeSessionId: prevCursor.sessionId,
            ...options.model.trim() === '' ? {} : { model: options.model.trim() },
            ...options.reasoningEffort === undefined ? {} : { effort: String(options.reasoningEffort) },
            ...useNativeAcpTrack && liveSession.modeId !== undefined ? { modeId: liveSession.modeId } : {},
            ...attachMcp && resumeToken !== undefined
              ? { mcpUrl, mcpServerName: cliMcpServerName(template, liveSession), mcpToken: resumeToken }
              : {},
            ...attachMcp && resumeToken !== undefined
              ? {
                onDisposeSession: () => {
                  const tok = this.sessionTokens.get(taskKey)
                  if (tok !== undefined && tok === resumeToken) {
                    this.sessionTokens.delete(taskKey)
                    bridge.mcpRegistry.revokeToken(tok)
                  }
                },
              }
              : {},
            ...bridge?.onWarning === undefined ? {} : { onWarning: bridge.onWarning },
          })
          if (candidate.reusedSession || candidate.resumedFromDisk) {
            lease = candidate
            resumedOnly = true
          } else {
            await candidate.release({ destroy: false }).catch(() => {})
          }
        } catch {
          lease = undefined
        }
      }
      if (lease === undefined) {
        const message = prevCursor !== undefined
          ? 'No active CLI session to compact (persisted CLI session could not be resumed).'
          : 'No active CLI session to compact.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: message }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: message } }
        yield STOP_FINISH
        return
      }
      let compactError: unknown
      let compactText = 'Native CLI session compacted.'
      let compactUsage: TokenUsage | undefined
      const isAborted = (): boolean => turnSignal?.aborted === true
      try {
        const res = compactArgs !== undefined
          ? await lease.session.compactSession(turnSignal, registry?.compactSpec, compactArgs)
          : await lease.session.compactSession(turnSignal, registry?.compactSpec)
        if (res.text.trim() !== '') compactText = res.text.trim()
        compactUsage = extractAcpTokenUsage(res.usage)
      } catch (error) {
        compactError = error
      } finally {
        const destroy = liveSession?.grantSignal?.aborted === true || (compactError !== undefined && !isAborted())
        await lease.release({ destroy }).catch(() => {})
      }
      if (isAborted()) {
        yield ABORTED_FINISH
        return
      }
      if (compactError !== undefined) {
        throw new LlmError(formatUnknownError(compactError), 'TRANSPORT')
      }
      // Keep the session cursor pointing at the compacted ACP session so the next turn
      // sends only the new user delta instead of replaying the full transcript back in.
      const compactContextUsed = (typeof (lease.session as { latestContextUsedTokens?: unknown }).latestContextUsedTokens === 'number'
        ? (lease.session as { latestContextUsedTokens: number }).latestContextUsedTokens
        : undefined) ?? compactUsage?.inputTokens
      if (useNativeAcpTrack && sessionKey !== undefined && bridge.writeCliBinding !== undefined) {
        bridge.writeCliBinding(sessionKey, {
          provider: options.provider,
          cliSessionId: lease.session.sessionId,
          track: currentTrack,
          lastSyncedSeq: bridge.getSessionHeadSeq?.(sessionKey) ?? -1,
          ...compactContextUsed !== undefined && compactContextUsed >= 0 ? { contextUsedTokens: compactContextUsed } : {},
          updatedAt: Date.now(),
        })
      }
      if (taskKey !== undefined && (prevCursor !== undefined || resumedOnly)) {
        this.cursors.set(taskKey, {
          sessionId: lease.session.sessionId,
          hashes: prevCursor?.hashes ?? [],
          track: currentTrack,
        })
        if (this.cursorFilePath !== undefined) savePersistedCursors(this.cursorFilePath, this.cursors)
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: compactText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: compactText } }
      if (compactUsage !== undefined) yield { type: 'usage', usage: compactUsage }
      yield STOP_FINISH
      return
    }

    const bridge = this.nativeAcpBridge
    const liveSession = (sessionKey !== undefined && bridge !== undefined)
      ? bridge.resolveSession(sessionKey)
      : undefined
    const turnSignal = liveSession?.grantSignal && options.signal
      ? AbortSignal.any([options.signal, liveSession.grantSignal]) : liveSession?.grantSignal ?? options.signal
    const useNativeAcpTrack = bridge !== undefined && liveSession !== undefined
    const mcpUrl = allowMcp ? bridge?.getMcpUrl() : undefined
    const attachMcp = useNativeAcpTrack && mcpUrl !== undefined
    const currentTrack: CliSessionTrack = useNativeAcpTrack ? 'native-acp' : 'xml-bridge'
    const mcpServerName = cliMcpServerName(template, liveSession)
    const unifiedSystem = buildNativeAcpSystemPrompt(options, attachMcp, liveSession, mcpServerName)
    const nonSystemMessages = options.messages.filter(m => m.role !== 'system' && m.role !== 'developer')
    const incomingHashes = nonSystemMessages.map(hashMessage)

    const channel = createChunkChannel()
    const streamState = {
      nextBlockIdx: 0,
      reasoningOpen: false,
      reasoningBlockIdx: -1,
      reasoningBuffer: '',
      textOpen: false,
      textBlockIdx: -1,
      textBuffer: '',
      latestUsage: undefined as TokenUsage | undefined,
      latestContextUsed: undefined as number | undefined,
      activeCliSessionId: undefined as string | undefined,
    }
    const deniedTools: string[] = []
    const failedTools: string[] = []
    const reportedToolStates = new Set<string>()

    const closeTextBlock = (): void => {
      if (!streamState.textOpen) return
      streamState.textOpen = false
      channel.push({ type: 'block-end', index: streamState.textBlockIdx, block: { type: 'text', text: streamState.textBuffer } })
    }
    const closeReasoningBlock = (): void => {
      if (!streamState.reasoningOpen) return
      streamState.reasoningOpen = false
      channel.push({ type: 'block-end', index: streamState.reasoningBlockIdx, block: { type: 'reasoning', text: streamState.reasoningBuffer } })
    }
    const pushReasoningNote = (note: string): void => {
      if (note === '') return
      closeTextBlock()
      if (!streamState.reasoningOpen) {
        streamState.reasoningOpen = true
        streamState.reasoningBlockIdx = streamState.nextBlockIdx++
        channel.push({ type: 'block-start', index: streamState.reasoningBlockIdx, blockType: 'reasoning' })
      }
      streamState.reasoningBuffer += note
      channel.push({ type: 'reasoning-delta', index: streamState.reasoningBlockIdx, text: note })
    }

    const onUpdate = (update: AcpSessionUpdate): void => {
      if (useNativeAcpTrack && (update.kind === 'tool_call' || update.kind === 'tool_call_update')) {
        if (sessionKey !== undefined && bridge.emitToolEvent !== undefined) {
          // Option B: project native CLI tool lifecycle directly onto durable `acp/tool-event` cards
          // in `ui-chat` (never polluting `reasoning` or API `surface`).
          bridge.emitToolEvent(sessionKey, toCliToolEventRecord(update))
        }
        const statusKey = update.toolStatus ?? update.kind
        const callKey = `${update.toolCallId ?? update.toolName ?? update.toolTitle ?? 'tool'}:${statusKey}`
        if (!reportedToolStates.has(callKey)) {
          reportedToolStates.add(callKey)
          const label = update.toolTitle ?? update.toolName ?? update.toolKind ?? 'tool'
          const kindTag = update.toolKind !== undefined ? `[${update.toolKind}] ` : ''
          if (update.toolStatus === 'failed') {
            const detail = update.toolExitCode !== undefined && update.toolExitCode !== null
              ? ` (exit ${String(update.toolExitCode)})`
              : (update.toolContentText !== undefined && update.toolContentText.trim() !== ''
                ? `: ${update.toolContentText.replace(/\s+/gu, ' ').trim().slice(0, 160)}`
                : '')
            failedTools.push(`${kindTag}${label}${detail}`)
            if (bridge.emitToolEvent === undefined) {
              pushReasoningNote(`✗ 工具失败 ${kindTag}${label}${detail}\n`)
            }
          } else if (update.toolStatus === 'completed' && bridge.emitToolEvent === undefined) {
            const exitTag = update.toolExitCode !== undefined && update.toolExitCode !== null
              ? ` (exit ${String(update.toolExitCode)})`
              : ''
            pushReasoningNote(`✓ 工具完成 ${kindTag}${label}${exitTag}\n`)
          } else if (update.kind === 'tool_call' && bridge.emitToolEvent === undefined) {
            pushReasoningNote(`→ 调用工具 ${kindTag}${label}\n`)
          }
        }
        return
      }
      if (update.kind === 'usage_update' && update.usage !== undefined) {
        if (typeof update.usage['used'] === 'number' && Number.isFinite(update.usage['used']) && update.usage['used'] >= 0) {
          const used = Math.round(update.usage['used'])
          if (used !== streamState.latestContextUsed) {
            streamState.latestContextUsed = used
            // Push live context occupancy mid-turn so the bottom ring stays accurate while running.
            if (useNativeAcpTrack && sessionKey !== undefined && bridge.writeCliBinding !== undefined && used > 0) {
              const currentId = streamState.activeCliSessionId
              // Usage is telemetry, not a commit. Never publish an unconfirmed fork or advance on abort.
              if (currentId && sessionBinding?.cliSessionId === currentId && sessionBinding.track === currentTrack) {
                bridge.writeCliBinding(sessionKey, {
                  provider: options.provider,
                  cliSessionId: currentId,
                  track: currentTrack,
                  lastSyncedSeq: sessionBinding.lastSyncedSeq,
                  contextUsedTokens: used,
                  updatedAt: Date.now(),
                })
              }
            }
          }
        }
        const parsed = extractAcpTokenUsage(update.usage)
        if (parsed !== undefined) {
          streamState.latestUsage = parsed
          // Stream live usage updates so throughput & token counters advance before turn end.
          channel.push({ type: 'usage', usage: parsed })
        }
        return
      }
      if (update.kind === 'agent_thought_chunk' && update.reasoningDelta !== undefined && update.reasoningDelta !== '') {
        pushReasoningNote(update.reasoningDelta)
        return
      }
      if (update.kind === 'agent_message_chunk' && update.textDelta !== undefined && update.textDelta !== '') {
        closeReasoningBlock()
        if (!streamState.textOpen) {
          streamState.textOpen = true
          streamState.textBlockIdx = streamState.nextBlockIdx++
          channel.push({ type: 'block-start', index: streamState.textBlockIdx, blockType: 'text' })
        }
        streamState.textBuffer += update.textDelta
        channel.push({ type: 'text-delta', index: streamState.textBlockIdx, text: update.textDelta })
      }
    }

    // Single source of truth: prefer `counter/cli-binding` from the live session log;
    // fall back to legacy `counter-acp-sessions.json` only when no binding event exists yet.
    const sessionBinding = (useNativeAcpTrack && sessionKey !== undefined)
      ? bridge.readCliBinding?.(sessionKey, options.provider)
      : undefined
    const rawPrevCursor = taskKey === undefined ? undefined : this.cursors.get(taskKey)
    const prevCursor = rawPrevCursor !== undefined && (rawPrevCursor.track ?? 'xml-bridge') === currentTrack
      ? rawPrevCursor
      : undefined
    const targetCwd = useNativeAcpTrack ? liveSession.cwd : ensureCliFallbackCwd()
    const forkParentId = taskKey === undefined ? undefined : this.cliHub.takeClaudeFork(taskKey)
    const stagedForkId = taskKey === undefined ? undefined : this.cliHub.takeForkedBinding(taskKey, options.provider)
    let rewoundForkId: string | undefined
    if (
      useNativeAcpTrack
      && sessionKey !== undefined
      && sessionBinding === undefined
      && forkParentId === undefined
      && stagedForkId === undefined
    ) {
      const rewindSource = bridge.resolveRewindSource?.(sessionKey, options.provider)
      const lastTurnId = rewindSource?.lastTurnId?.trim()
      if (
        rewindSource !== undefined
        && lastTurnId !== undefined
        && lastTurnId !== ''
        && template?.operations.rewind.mode === 'fork-at-turn'
      ) {
        const outcome = await this.cliHub.forkFromTask(
          options.provider,
          mainCliAcpTaskKey(rewindSource.parentSessionId, options.provider),
          {
            cwd: targetCwd,
            lastTurnId,
            ...turnSignal === undefined ? {} : { signal: turnSignal },
          },
        ).catch(() => undefined)
        if (outcome?.mode === 'native-fork' && outcome.sessionId !== undefined && outcome.sessionId.trim() !== '') {
          rewoundForkId = outcome.sessionId.trim()
        }
      }
    }
    const resumeSessionId = forkParentId !== undefined ? undefined : stagedForkId ?? rewoundForkId
      ?? ((sessionBinding !== undefined && sessionBinding.track === currentTrack)
        ? sessionBinding.cliSessionId
        : (rewoundForkId === undefined ? prevCursor?.sessionId : undefined))
    let sessionMcpToken: string | undefined
    if (attachMcp && taskKey !== undefined) {
      sessionMcpToken = this.sessionTokens.get(taskKey)
      if (sessionMcpToken === undefined) {
        sessionMcpToken = bridge.mcpRegistry.issueToken({
          projectId: liveSession.projectId,
          roleId: liveSession.roleId,
          ...sessionKey === undefined ? {} : { sessionId: sessionKey },
          origin: liveSession.origin,
        })
        this.rememberToken(taskKey, sessionMcpToken, bridge.mcpRegistry, liveSession.grantSignal)
      }
    }
    const onWarn = bridge?.onWarning
    const driverKind = (getCliRegistryEntry(source.id) ?? getCliRegistryEntry(source.command))?.driver
    const activePool = this.poolForDriver(driverKind)
    const lease = await activePool.acquire({
      grantSignal: liveSession?.grantSignal,
      readOnlyRoots: liveSession?.readOnlyRoots,
      hasWorkspaceMounts: !!liveSession?.workspaceContext,
      sandboxMode: liveSession?.sandboxMode,
      requestCodexApproval: liveSession?.requestCodexApproval,
      ...launch,
      executablePath,
      cwd: targetCwd,
      ...forkParentId === undefined ? {} : { forkParentId },
      ...taskKey === undefined ? {} : { taskKey },
      ...resumeSessionId === undefined ? {} : { resumeSessionId },
      ...options.model.trim() === '' ? {} : { model: options.model.trim() },
      ...options.reasoningEffort === undefined ? {} : { effort: String(options.reasoningEffort) },
      ...useNativeAcpTrack && liveSession.modeId !== undefined ? { modeId: liveSession.modeId } : {},
      ...attachMcp && sessionMcpToken !== undefined ? { mcpUrl, mcpServerName, mcpToken: sessionMcpToken } : {},
      ...template?.capabilities.systemPromptAppend === false ? {} : { systemPromptAppend: unifiedSystem },
      onUpdate,
      onPermissionRequest: useNativeAcpTrack && sessionKey !== undefined
        ? async (req) => {
          const decision = bridge.onPermissionRequest !== undefined
            ? await bridge.onPermissionRequest(sessionKey, req, {
              roleId: liveSession.roleId,
              canEditFiles: liveSession.canEditFiles ?? true,
              modeId: liveSession.modeId ?? 'auto',
            })
            : undefined
          if (decision === undefined) {
            const label = [
              req.toolName,
              req.toolKind !== undefined && req.toolKind !== req.toolName ? `kind=${req.toolKind}` : '',
              req.toolTitle !== undefined && req.toolTitle !== req.toolName ? `"${req.toolTitle}"` : '',
            ].filter(Boolean).join(' ')
            const summary = label !== '' ? label : 'unknown'
            deniedTools.push(summary)
            if (bridge.emitToolEvent !== undefined) {
              bridge.emitToolEvent(sessionKey, toDeniedToolEventRecord(req, liveSession.roleId, liveSession.modeId ?? 'auto'))
            } else {
              pushReasoningNote(`⚠ ACP 权限已拒绝：${summary}（role=${liveSession.roleId}, mode=${liveSession.modeId ?? 'auto'}）\n`)
            }
          }
          return decision
        }
        : () => undefined,
      ...attachMcp && taskKey !== undefined && sessionMcpToken !== undefined
        ? {
          onDisposeSession: () => {
            const tok = this.sessionTokens.get(taskKey)
            if (tok !== undefined && tok === sessionMcpToken) {
              this.sessionTokens.delete(taskKey)
              bridge.mcpRegistry.revokeToken(tok)
            }
          },
        }
        : {},
      ...onWarn === undefined ? {} : { onWarning: onWarn },
    })
    if (template?.operations.setEffort.mode === 'rpc-method' && options.reasoningEffort !== undefined
      && 'trySetEffort' in lease.session && typeof lease.session.trySetEffort === 'function') {
      await lease.session.trySetEffort(String(options.reasoningEffort))
    }
    streamState.activeCliSessionId = lease.session.sessionId

    const deltaStartIdx = (lease.reusedSession || lease.resumedFromDisk)
      && prevCursor !== undefined
      && prevCursor.sessionId === lease.session.sessionId
      ? computeDeltaStartIndex(prevCursor.hashes, nonSystemMessages, incomingHashes)
      : undefined
    // Native forks inherit the baseline. Send only the child's own request.
    const targetForkId = stagedForkId ?? rewoundForkId
    const inherited = forkParentId !== undefined || (targetForkId !== undefined
      && lease.session.sessionId === targetForkId && (lease.reusedSession || lease.resumedFromDisk))
    const canSendDelta = deltaStartIdx !== undefined || inherited

    const attachments = this.resolveAttachments?.()
    const start = inherited ? Math.max(0, findLastRealUserIndex(nonSystemMessages, attachments)) : deltaStartIdx
    const messagesToSend = start === undefined ? nonSystemMessages : nonSystemMessages.slice(start)
    // On full replay, only inline images from the latest real user turn onward so old screenshots aren't re-uploaded.
    const lastUserIdx = findLastRealUserIndex(messagesToSend, attachments)
    const imageSourceMessages = (!canSendDelta && lastUserIdx > 0)
      ? messagesToSend.slice(lastUserIdx)
      : messagesToSend
    const imageBlocks = lease.session.supportsImagePrompt && template?.capabilities.images !== false
      ? await resolveAcpImageBlocks(imageSourceMessages, attachments, turnSignal, onWarn)
      : []
    const includeImageHostPaths = !lease.session.supportsImagePrompt || imageBlocks.length === 0
    const rawTranscript = canSendDelta
      ? formatTranscript(messagesToSend, attachments, includeImageHostPaths)
      : formatReplayWithBoundary(messagesToSend, attachments, includeImageHostPaths)

    const latestUserIdx = findLastRealUserIndex(messagesToSend, attachments)
    const latestUserText = latestUserIdx >= 0 && messagesToSend[latestUserIdx] !== undefined
      ? extractMessageText(messagesToSend[latestUserIdx], attachments, includeImageHostPaths)
      : ''
    const needsInlineSystem = !lease.session.supportsSystemPromptAppend || template?.capabilities.systemPromptAppend === false
    // Partial CLI drivers may not advertise a command list at all.
    const advertisedCommands = (lease.session.availableCommands as readonly AcpAdvertisedCommand[] | undefined)?.map(cmd => cmd.name) ?? []
    const workspaceHash = liveSession?.workspaceContext
      ? createHash('sha256').update(liveSession.workspaceContext).digest('hex') : ''
    const workspaceChanged = canSendDelta && workspaceHash !== (prevCursor?.workspaceHash ?? '')
    const workspaceContext = liveSession?.workspaceContext || (workspaceChanged
      ? 'Workspace updated. No attached folders remain. Discard earlier folder grants.' : '')
    const promptText = assembleCliPromptText({
      rawTranscript,
      ...workspaceContext && (workspaceChanged || inherited || !canSendDelta || latestUserText.includes('@'))
        ? { workspaceContext } : {},
      latestUserText,
      canSendDelta,
      ...needsInlineSystem ? { prependSystemInstructions: unifiedSystem } : {},
      advertisedCommands,
    })
    const promptPayload: string | readonly AcpPromptBlock[] = imageBlocks.length > 0
      ? [{ type: 'text', text: promptText }, ...imageBlocks]
      : promptText

    let cancelled = false
    const wasCancelled = (): boolean => cancelled || turnSignal?.aborted === true
    let promptError: unknown
    let turnUsage: TokenUsage | undefined
    const revoke = () => { void lease.release({ destroy: true }).catch(() => {}) }
    liveSession?.grantSignal?.addEventListener('abort', revoke, { once: true })
    const promptTask = lease.session.prompt(promptPayload, turnSignal)
      .then((res) => {
        cancelled = res.stopReason === 'cancelled'
        turnUsage = extractAcpTokenUsage(res.usage) ?? streamState.latestUsage
      })
      .catch((error: unknown) => {
        promptError = error
      })
      .finally(() => {
        liveSession?.grantSignal?.removeEventListener('abort', revoke)
        channel.finish()
      })

    const cursors = this.cursors
    const emitCore = async function* (): AsyncIterable<StreamChunk> {
      try {
        while (!channel.done || channel.queue.length > 0) {
          if (channel.queue.length === 0) await channel.wait()
          while (channel.queue.length > 0) {
            const next = channel.queue.shift()
            if (next !== undefined) yield next
          }
        }
        await promptTask
      } finally {
        // A user stop may retain the warm CLI. A revoked grant must retire the lease.
        const destroy = liveSession?.grantSignal?.aborted === true || (promptError !== undefined && turnSignal?.aborted !== true)
        await lease.release({ destroy }).catch(() => {})
      }

      if (streamState.reasoningOpen) {
        yield { type: 'block-end', index: streamState.reasoningBlockIdx, block: { type: 'reasoning', text: streamState.reasoningBuffer } }
      }
      if (streamState.textOpen) {
        yield { type: 'block-end', index: streamState.textBlockIdx, block: { type: 'text', text: streamState.textBuffer } }
      }
      if (wasCancelled()) {
        yield ABORTED_FINISH
        return
      }
      if (promptError !== undefined) {
        // Keep persisted `sessionId` across transient timeouts/RPC errors; only drop it
        // when the remote CLI explicitly reports the session no longer exists.
        if (taskKey !== undefined && isInvalidCliSessionError(promptError)) {
          cursors.delete(taskKey)
        }
        throw new LlmError(formatUnknownError(promptError), 'TRANSPORT')
      }
      if (useNativeAcpTrack && streamState.textBuffer.trim() === '' && (deniedTools.length > 0 || failedTools.length > 0)) {
        const lines: string[] = []
        if (deniedTools.length > 0) {
          lines.push(`本次回合中的工具调用被权限策略拒绝并取消：${deniedTools.join('、')}。`)
        }
        if (failedTools.length > 0) {
          lines.push(`本次回合中的工具执行失败：${failedTools.join('；')}。`)
        }
        const note = lines.join('\n')
        const noteIdx = streamState.nextBlockIdx++
        yield { type: 'block-start', index: noteIdx, blockType: 'text' }
        yield { type: 'text-delta', index: noteIdx, text: note }
        yield { type: 'block-end', index: noteIdx, block: { type: 'text', text: note } }
      }
      if (turnUsage !== undefined) yield { type: 'usage', usage: turnUsage }
      yield STOP_FINISH
    }

    try {
      yield* emitCore()
      if (wasCancelled()) return
      if (useNativeAcpTrack && sessionKey !== undefined && bridge.writeCliBinding !== undefined) {
        const usedTokens = streamState.latestContextUsed
          ?? (typeof (lease.session as { latestContextUsedTokens?: unknown }).latestContextUsedTokens === 'number'
            ? (lease.session as { latestContextUsedTokens: number }).latestContextUsedTokens
            : undefined)
        const rawLastTurnId = (lease.session as { latestTurnId?: unknown }).latestTurnId
        const lastTurnId = typeof rawLastTurnId === 'string' && rawLastTurnId.trim() !== ''
          ? rawLastTurnId.trim()
          : undefined
        bridge.writeCliBinding(sessionKey, {
          provider: options.provider,
          cliSessionId: lease.session.sessionId,
          track: currentTrack,
          lastSyncedSeq: bridge.getSessionHeadSeq?.(sessionKey) ?? -1,
          ...lastTurnId === undefined ? {} : { lastTurnId },
          ...usedTokens !== undefined && usedTokens >= 0 ? { contextUsedTokens: usedTokens } : {},
          updatedAt: Date.now(),
        })
      }
      if (taskKey !== undefined) {
        this.cursors.delete(taskKey)
        this.cursors.set(taskKey, { sessionId: lease.session.sessionId, hashes: incomingHashes, track: currentTrack, workspaceHash })
        if (this.cursors.size > MAX_PERSISTED_CURSORS) {
          const oldestKey = this.cursors.keys().next().value
          if (oldestKey !== undefined) this.cursors.delete(oldestKey)
        }
        if (this.cursorFilePath !== undefined) savePersistedCursors(this.cursorFilePath, this.cursors)
      }
    } catch (error) {
      if (taskKey !== undefined && isInvalidCliSessionError(error)) {
        this.cursors.delete(taskKey)
        if (this.cursorFilePath !== undefined) savePersistedCursors(this.cursorFilePath, this.cursors)
      }
      throw error
    }
  }
}

/**
 * Register {@link CounterCliLlmAdapter} onto `ctx.llm` using the shared {@link CounterAcpPool}
 * and expose `/api/counter/capabilities`.
 */
export function registerCounterCliLlmAdapter(
  ctx: Context,
  getSources: () => readonly HostCliModelSourceConfig[],
  subscribeSources: (listener: () => void) => () => void,
  acpPool?: CounterAcpPool,
  cliHub?: UnifiedCliSessionHub,
): {
  readonly setNativeAcpBridge: (bridge: CounterCliNativeAcpBridge | undefined) => void
  readonly cliHub: UnifiedCliSessionHub
} {
  const ownsPool = acpPool === undefined
  const pool = acpPool ?? new CounterAcpPool()
  const hub = cliHub ?? new UnifiedCliSessionHub(pool)
  const adapter = new CounterCliLlmAdapter(getSources, pool, {
    cliHub: hub,
    resolveAttachments: () => (ctx as { get(name: string): unknown }).get('attachments') as CliAttachmentStoreLike | undefined,
  })

  if (ownsPool) {
    ctx.effect(() => () => { void pool.disposeAll() }, 'counter: cli adapter acp pool')
  }
  ctx.effect(() => () => {
    adapter.disposeSessionTokens()
    void adapter.disposeAllPools()
  }, 'counter: cli adapter session mcp tokens')

  ctx.inject(['llm'], (llmCtx) => {
    let handle: AdapterRegistrationHandle | undefined
    const syncRoutes = (): void => {
      const ids = adapter.providerIds()
      if (handle === undefined) {
        if (ids.length === 0) return
        handle = llmCtx.llm.registerAdapter(ids, adapter)
        return
      }
      handle.replace(ids)
    }
    syncRoutes()
    const unsubscribe = subscribeSources(syncRoutes)
    llmCtx.effect(() => () => {
      unsubscribe()
      handle?.()
      handle = undefined
    }, 'counter: cli llm adapter registration')
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/capabilities',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      const cli = await adapter.listCapabilities()
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ cli }))
    },
  }), 'counter: capabilities matrix route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/counter/cli-templates',
    handler: async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          templatesDir: getUserCliTemplatesDir(),
          templates: loadAllCliTemplates(),
        }))
        return
      }
      if (request.method === 'POST') {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(chunk as Buffer)
          const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
          const saved = saveUserCliTemplate(raw)
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: true, template: saved }))
        } catch (err) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        }
        return
      }
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'Method not allowed' }))
    },
  }), 'counter: cli mapping templates route')

  return {
    setNativeAcpBridge: (bridge) => { adapter.setNativeAcpBridge(bridge) },
    cliHub: hub,
  }
}
