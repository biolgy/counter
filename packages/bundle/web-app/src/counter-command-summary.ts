/**
 * Structured command output summarizer for Counter (`develop.md` §09 & R12).
 * Extracts concise actionable diagnostics for `build`, `test`, `lint`, `search`,
 * `git_diff`, and generic `run` commands while strictly preserving failure modes,
 * exit codes, truncation notices, and log references.
 * @module @deepseek-ai/dsh-web-app/counter-command-summary
 */

/** Command family recognized by Counter's output summarizer (§09). */
export type CounterCommandKind = 'build' | 'test' | 'lint' | 'search' | 'git_diff' | 'run'

/** Explicit terminal classification for a command execution (R12). */
export type CounterCommandStatus =
  | 'passed'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'spawn_failed'
  | 'parse_failed'

/** Raw command execution outcome passed into {@link summarizeCommandResult}. */
export interface CommandExecutionInput {
  readonly kind: CounterCommandKind
  readonly command: string
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly timedOut?: boolean
  readonly cancelled?: boolean
  readonly spawnError?: string
  readonly parseError?: string
  readonly logRef?: string
  readonly maxOutputChars?: number
}

/** Optional parsed statistics when structured counters are present in output. */
export interface CommandSummaryStats {
  readonly passed?: number
  readonly failed?: number
  readonly skipped?: number
  readonly filesChanged?: number
}

/** Minimal model-facing summary contract for command execution (§09 & R12). */
export interface CounterCommandSummary {
  /** Strictly `true` ONLY when `exitCode === 0` with no timeout, cancel, spawn, or parse failure. */
  readonly ok: boolean
  readonly kind: CounterCommandKind
  readonly status: CounterCommandStatus
  readonly exitCode: number | null
  readonly durationMs: number
  readonly summary: string
  readonly highlights: readonly string[]
  readonly truncated: boolean
  readonly logRef?: string
  readonly stats?: CommandSummaryStats
}

const DEFAULT_MAX_OUTPUT_CHARS = 2_400
const MAX_FAILURE_HIGHLIGHT_LINES = 48
const MAX_COMPACT_NORMAL_LINES = 24
const DIAGNOSTIC_LINE_RE = new RegExp(
  [
    'error(?:\\s+TS\\d+)?[:\\s]',
    'FAIL\\b',
    'AssertionError',
    'ERR_ASSERTION',
    'TypeError',
    'ReferenceError',
    'SyntaxError',
    'UnhandledPromiseRejection',
    '✗|×|✖|ERR!',
    '^\\s*not ok\\b',
    'warning[:\\s]',
    'exit code [1-9]',
  ].join('|'),
  'imu',
)

// Strict content-level failure markers used to catch masked failures (e.g. piped exit code 0).
const CONTENT_FAILURE_LINE_RE = new RegExp(
  [
    '^\\s*(?:✖|✗|×|not ok\\b|FAIL\\b)',
    '\\bAssertionError\\b',
    '\\bERR_ASSERTION\\b',
    '\\bUnhandledPromiseRejection\\b',
    '(?:^|\\s)(?:TypeError|SyntaxError|ReferenceError):\\s',
  ].join('|'),
  'mu',
)

function hasContentFailureMarker(combined: string, stats: CommandSummaryStats | undefined): boolean {
  if (stats?.failed !== undefined && stats.failed > 0) return true
  return CONTENT_FAILURE_LINE_RE.test(combined)
}

function extractTestStats(combined: string): CommandSummaryStats | undefined {
  const passedMatch = /(\d+)\s+passed\b/iu.exec(combined) ?? /^(?:#|ℹ)\s+pass\s+(\d+)\b/imu.exec(combined)
  const failedMatch = /(\d+)\s+failed\b/iu.exec(combined) ?? /^(?:#|ℹ)\s+fail\s+(\d+)\b/imu.exec(combined)
  const skippedMatch = /(\d+)\s+(?:skipped|todo)\b/iu.exec(combined) ?? /^(?:#|ℹ)\s+skipped\s+(\d+)\b/imu.exec(combined)
  if (passedMatch === null && failedMatch === null && skippedMatch === null) return undefined
  return {
    ...passedMatch?.[1] === undefined ? {} : { passed: Number(passedMatch[1]) },
    ...failedMatch?.[1] === undefined ? {} : { failed: Number(failedMatch[1]) },
    ...skippedMatch?.[1] === undefined ? {} : { skipped: Number(skippedMatch[1]) },
  }
}

function extractDiffStats(combined: string): CommandSummaryStats | undefined {
  const match = /(\d+)\s+files?\s+changed/iu.exec(combined)
  if (match?.[1] === undefined) return undefined
  return { filesChanged: Number(match[1]) }
}

function selectHighlights(lines: readonly string[], isFailure: boolean, maxChars: number): {
  readonly highlights: readonly string[]
  readonly truncated: boolean
} {
  const nonEmpty = lines.map(line => line.trimEnd()).filter(line => line.trim() !== '')
  if (nonEmpty.length === 0) return { highlights: [], truncated: false }

  const totalNonEmptyChars = nonEmpty.reduce((acc, line) => acc + line.length + 1, 0)
  const pickedIndices = new Set<number>()
  if (isFailure) {
    // Capture diagnostic lines plus +/-2 lines of surrounding context so assertions stay readable.
    for (let i = 0; i < nonEmpty.length && pickedIndices.size < MAX_FAILURE_HIGHLIGHT_LINES - 6; i += 1) {
      if (DIAGNOSTIC_LINE_RE.test(nonEmpty[i] ?? '')) {
        for (let d = -2; d <= 2; d += 1) {
          const j = i + d
          if (j >= 0 && j < nonEmpty.length) pickedIndices.add(j)
        }
      }
    }
    // Always preserve head and tail lines when output is long.
    pickedIndices.add(0)
    for (let i = Math.max(0, nonEmpty.length - 6); i < nonEmpty.length; i += 1) {
      pickedIndices.add(i)
    }
  } else if (totalNonEmptyChars <= maxChars && nonEmpty.length <= MAX_COMPACT_NORMAL_LINES) {
    // Fits cleanly inside compact budget: preserve all lines instead of chopping to the last 8.
    for (let i = 0; i < nonEmpty.length; i += 1) pickedIndices.add(i)
  } else {
    // Over compact budget: keep balanced head + tail lines for orientation.
    const headCount = Math.min(8, nonEmpty.length)
    const tailCount = Math.min(10, Math.max(0, nonEmpty.length - headCount))
    for (let i = 0; i < headCount; i += 1) pickedIndices.add(i)
    for (let i = nonEmpty.length - tailCount; i < nonEmpty.length; i += 1) pickedIndices.add(i)
  }

  const ordered = [...pickedIndices].sort((a, b) => a - b)
  const highlights: string[] = []
  let totalChars = 0
  let truncated = ordered.length < nonEmpty.length

  for (const idx of ordered) {
    const original = nonEmpty[idx] ?? ''
    if (original.length > 240) truncated = true
    const line = original.slice(0, 240)
    if (totalChars + line.length + 1 > maxChars) {
      truncated = true
      break
    }
    highlights.push(line)
    totalChars += line.length + 1
  }

  return { highlights, truncated }
}

/**
 * Produce a concise, failure-honest summary of a command execution (R12).
 * Never marks a non-zero exit, timeout, cancellation, spawn failure, or parse error as passed.
 * @param input - Raw command outcome and output streams.
 * @returns Structured summary with explicit status, truncation flag, and optional log reference.
 */
export function summarizeCommandResult(input: CommandExecutionInput): CounterCommandSummary {
  const maxChars = Math.max(400, input.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)
  const combined = [input.stdout, input.stderr].filter(part => part.trim() !== '').join('\n')
  const rawTruncated = combined.length > maxChars

  let status: CounterCommandStatus
  if (input.spawnError !== undefined && input.spawnError.trim() !== '') {
    status = 'spawn_failed'
  } else if (input.cancelled === true) {
    status = 'cancelled'
  } else if (input.timedOut === true) {
    status = 'timed_out'
  } else if (input.parseError !== undefined && input.parseError.trim() !== '') {
    status = 'parse_failed'
  } else if (input.exitCode === 0) {
    status = 'passed'
  } else {
    status = 'failed'
  }

  let stats: CommandSummaryStats | undefined
  if (input.kind === 'test') {
    stats = extractTestStats(combined)
  } else if (input.kind === 'git_diff') {
    stats = extractDiffStats(combined)
  }

  // Catch masked failures (e.g. piped commands returning exit 0 with failed tests or assertion stacks).
  if (status === 'passed' && hasContentFailureMarker(combined, stats)) {
    status = 'failed'
  }

  const ok = status === 'passed'

  const { highlights, truncated: linesTruncated } = selectHighlights(
    combined.split(/\r?\n/u),
    !ok,
    maxChars,
  )
  const truncated = rawTruncated || linesTruncated

  const durationText = `${String(Math.max(0, Math.round(input.durationMs)))}ms`
  let summary: string
  if (status === 'spawn_failed') {
    summary = `[${input.kind}] spawn failed (${durationText}): ${input.spawnError ?? 'unable to start process'}`
  } else if (status === 'cancelled') {
    summary = `[${input.kind}] cancelled after ${durationText} (exit ${input.exitCode === null ? 'none' : String(input.exitCode)})`
  } else if (status === 'timed_out') {
    summary = `[${input.kind}] timed out after ${durationText} (exit ${input.exitCode === null ? 'none' : String(input.exitCode)})`
  } else if (status === 'parse_failed') {
    summary = `[${input.kind}] parse failed (${durationText}): ${input.parseError ?? 'invalid structured output'}`
  } else if (status === 'failed') {
    const codeText = input.exitCode === null ? 'unknown' : String(input.exitCode)
    const statPart = stats?.failed !== undefined ? `, ${String(stats.failed)} failed` : ''
    summary = `[${input.kind}] failed with exit code ${codeText} (${durationText}${statPart})${truncated ? ' [truncated]' : ''}`
  } else {
    const statParts: string[] = []
    if (stats?.passed !== undefined) statParts.push(`${String(stats.passed)} passed`)
    if (stats?.skipped !== undefined && stats.skipped > 0) statParts.push(`${String(stats.skipped)} skipped`)
    if (stats?.filesChanged !== undefined) statParts.push(`${String(stats.filesChanged)} file(s) changed`)
    const extra = statParts.length > 0 ? ` — ${statParts.join(', ')}` : ''
    summary = `[${input.kind}] passed (${durationText})${extra}${truncated ? ' [truncated]' : ''}`
  }

  return {
    ok,
    kind: input.kind,
    status,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    summary,
    highlights,
    truncated,
    ...input.logRef === undefined ? {} : { logRef: input.logRef },
    ...stats === undefined ? {} : { stats },
  }
}
