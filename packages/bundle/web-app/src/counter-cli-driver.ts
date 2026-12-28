/**
 * Vendor-neutral CLI session driver contract and binding watermark helpers.
 * Decouples Counter's turn projection bridge from any specific CLI wire protocol
 * so ACP (`agy`), Claude Agent SDK (`claude`), Codex app-server (`codex`), and
 * third-party CLIs share one uniform session/command/tool-card abstraction.
 * @module @deepseek-ai/dsh-web-app/counter-cli-driver
 */

import type { AcpAdvertisedCommand, AcpAdvertisedMode, AcpAdvertisedModel, AcpPromptBlock, AcpTurnResult } from './counter-acp-session.ts'
import type { CliCompactSpec, CliDriverKind } from './counter-cli-detect.ts'

/** Track discriminator isolating native session-owned CLIs from legacy pure-model XML bridges. */
export type CliSessionTrack = 'native-acp' | 'xml-bridge'

/** Durable single-source-of-truth binding stored on the Counter session log (`counter/cli-binding`). */
export interface CliBindingRecord {
  readonly provider: string
  readonly cliSessionId: string
  readonly track: CliSessionTrack
  /** Counter session event seq at which the CLI session was last synced. */
  readonly lastSyncedSeq: number
  /** Verified native turn id of the last completed CLI turn (when exposed by the driver). */
  readonly lastTurnId?: string
  /** True live context window occupancy reported by CLI `usage_update.used` (not cumulative billed tokens). */
  readonly contextUsedTokens?: number
  readonly updatedAt: number
}

/** Durable native CLI tool projection event written directly to `acp/tool-event` (outside API surface). */
export interface CliToolEventRecord {
  readonly callId: string
  readonly turn?: number
  readonly step?: number
  readonly kind?: string
  readonly name?: string
  readonly title?: string
  readonly command?: string
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'denied'
  readonly exitCode?: number | null
  readonly locations?: readonly { readonly path: string; readonly line?: number }[]
  readonly contentText?: string
  readonly argsRaw?: string
  readonly meta?: Record<string, unknown>
  readonly timestamp: number
}

/** Honest capability matrix advertised by one CLI driver. */
export interface CliDriverCapabilities {
  readonly kind: CliDriverKind
  readonly fork: 'none' | 'tail' | 'at-message'
  readonly rewind: 'none' | 'native'
  readonly compact: CliCompactSpec['mode']
  readonly mcpHttp: boolean
  readonly images: boolean
  readonly models: readonly AcpAdvertisedModel[]
  readonly modes: readonly AcpAdvertisedMode[]
  readonly commands: readonly AcpAdvertisedCommand[]
}

/** Uniform turn driver contract implemented by ACP and future Claude/Codex native adapters. */
export interface CliSessionDriver {
  readonly sessionId: string
  readonly supportsImagePrompt: boolean
  readonly supportsSystemPromptAppend: boolean
  prompt(input: string | readonly AcpPromptBlock[], signal?: AbortSignal): Promise<AcpTurnResult>
  compactSession(signal?: AbortSignal, compactSpec?: CliCompactSpec, args?: string): Promise<AcpTurnResult>
}

/** Returns true only when an error explicitly means the remote CLI session no longer exists. */
export function isInvalidCliSessionError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return /(?:session not found|unknown session|invalid session|no such session|session closed|session expired)/u.test(message)
}

/**
 * Decide whether the Counter session can send only the new turn delta using its durable
 * `counter/cli-binding` seq watermark. Returns `false` after rewind, edit-and-resend,
 * or mid-history fork so the CLI session never diverges silently.
 */
export function canResumeBySeqWatermark(
  binding: CliBindingRecord | undefined,
  activeSessionId: string,
  currentTrack: CliSessionTrack,
  currentHeadSeq: number,
  hasDivergedBeforeWatermark: boolean,
): boolean {
  if (binding === undefined) return false
  if (binding.track !== currentTrack) return false
  if (binding.cliSessionId !== activeSessionId) return false
  if (hasDivergedBeforeWatermark) return false
  return currentHeadSeq > binding.lastSyncedSeq
}
