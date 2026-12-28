/**
 * Compact built-in shell execution tool (`run_command`) for Counter Flow specialist roles.
 * - Replaces raw verbose `bash` output for Flow roles with `shell` or `git` capabilities.
 * - Auto-classifies commands (`test`, `build`, `lint`, `git_diff`, `search`, `run`) and returns
 *   concise failure-honest summaries via {@link summarizeCommandResult}.
 * - Spills combined raw stdout/stderr over 1,500 chars into `<COUNTER_HOME>/cache/cmd-logs/`
 *   and returns `logPath` so callers can inspect deep stacks only on demand via `read`.
 * @module @deepseek-ai/dsh-web-app/counter-run-command
 */

import { commandTargetParameter, resolveCommandCwd, selectCommandTarget, type ResolveExecution } from './counter-workspace-runtime.ts'
import { guardMounts, stopCommandGroup } from './counter-mount-guard.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  resolveCounterDataFilePath,
  type CounterProjectStore,
} from '@counter/project'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { summarizeCommandResult, type CounterCommandKind } from './counter-command-summary.ts'
import type { ActiveDelegationTracker } from './counter-flow-delegation.ts'
import { resolveCounterRole } from './counter-role-policy.ts'

/** Tool name registered on `ctx.tools` for compact specialist command execution. */
export const COUNTER_RUN_COMMAND_TOOL = 'run_command'

/** Numeric-only telemetry snapshot for `run_command` compact path savings (zero commands/logs). */
export interface CommandPathTelemetrySnapshot {
  readonly totalCalls: number
  readonly compactCalls: number
  readonly rawCalls: number
  readonly successCount: number
  readonly failureCount: number
  readonly spilledLogCount: number
  readonly rawBytesTotal: number
  readonly returnedBytesTotal: number
  readonly savedBytesTotal: number
  readonly byKind: Readonly<Record<string, number>>
}

const commandTelemetry = {
  totalCalls: 0,
  compactCalls: 0,
  rawCalls: 0,
  successCount: 0,
  failureCount: 0,
  spilledLogCount: 0,
  rawBytesTotal: 0,
  returnedBytesTotal: 0,
  savedBytesTotal: 0,
  byKind: new Map<string, number>(),
}

/** Record one numeric `run_command` execution sample without storing command text or stdout. */
export function recordCommandPathMetric(sample: {
  readonly mode: 'compact' | 'raw'
  readonly kind: string
  readonly ok: boolean
  readonly spilled: boolean
  readonly rawBytes: number
  readonly returnedBytes: number
}): void {
  commandTelemetry.totalCalls += 1
  if (sample.mode === 'compact') commandTelemetry.compactCalls += 1
  else commandTelemetry.rawCalls += 1
  if (sample.ok) commandTelemetry.successCount += 1
  else commandTelemetry.failureCount += 1
  if (sample.spilled) commandTelemetry.spilledLogCount += 1
  const safeRaw = Math.max(0, Math.round(sample.rawBytes))
  const safeReturned = Math.max(0, Math.round(sample.returnedBytes))
  commandTelemetry.rawBytesTotal += safeRaw
  commandTelemetry.returnedBytesTotal += safeReturned
  commandTelemetry.savedBytesTotal += Math.max(0, safeRaw - safeReturned)
  commandTelemetry.byKind.set(sample.kind, (commandTelemetry.byKind.get(sample.kind) ?? 0) + 1)
}

/** Return an immutable snapshot of compact `run_command` telemetry counters. */
export function getCommandPathTelemetry(): CommandPathTelemetrySnapshot {
  const byKind: Record<string, number> = {}
  for (const [k, v] of commandTelemetry.byKind) byKind[k] = v
  return {
    totalCalls: commandTelemetry.totalCalls,
    compactCalls: commandTelemetry.compactCalls,
    rawCalls: commandTelemetry.rawCalls,
    successCount: commandTelemetry.successCount,
    failureCount: commandTelemetry.failureCount,
    spilledLogCount: commandTelemetry.spilledLogCount,
    rawBytesTotal: commandTelemetry.rawBytesTotal,
    returnedBytesTotal: commandTelemetry.returnedBytesTotal,
    savedBytesTotal: commandTelemetry.savedBytesTotal,
    byKind,
  }
}

/** Reset compact `run_command` telemetry counters (used by tests and diagnostics). */
export function resetCommandPathTelemetry(): void {
  commandTelemetry.totalCalls = 0
  commandTelemetry.compactCalls = 0
  commandTelemetry.rawCalls = 0
  commandTelemetry.successCount = 0
  commandTelemetry.failureCount = 0
  commandTelemetry.spilledLogCount = 0
  commandTelemetry.rawBytesTotal = 0
  commandTelemetry.returnedBytesTotal = 0
  commandTelemetry.savedBytesTotal = 0
  commandTelemetry.byKind.clear()
}

const RUN_COMMAND_KINDS = ['auto', 'test', 'build', 'lint', 'git', 'run'] as const
type RunCommandKindParam = (typeof RUN_COMMAND_KINDS)[number]

const DEFAULT_TIMEOUT_MS = 120_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 300_000
const MAX_CAPTURE_BYTES = 512 * 1024
const SPILL_THRESHOLD_CHARS = 1_500
const FULL_OUTPUT_MAX_CHARS = 8_000
const OUTPUT_MODES = ['compact', 'raw'] as const
type RunCommandOutputMode = (typeof OUTPUT_MODES)[number]

/** Command boundary: start of string, or after a shell separator. */
const CMD_BOUNDARY = String.raw`(?:^|[;&|]\s*|\s)`
/** Shared package-manager prefix (`npm|pnpm|yarn|bun` + optional `run`). */
const PM = String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?`
const TEST_CMD_RE = new RegExp(
  String.raw`${CMD_BOUNDARY}(?:node\s+--test|${PM}test\b|vitest\b|jest\b|mocha\b|pytest\b|go\s+test\b|cargo\s+test\b)`,
  'iu',
)
const BUILD_CMD_RE = new RegExp(
  String.raw`${CMD_BOUNDARY}(?:tsc\b|${PM}build\b|vite\s+build\b|esbuild\b|cargo\s+build\b|go\s+build\b)`,
  'iu',
)
const LINT_CMD_RE = new RegExp(
  String.raw`${CMD_BOUNDARY}(?:oxlint\b|eslint\b|biome\b|prettier\b|${PM}(?:lint|typecheck|check)\b)`,
  'iu',
)
const GIT_CMD_RE = /^\s*git\b/iu

function detectCommandKind(command: string, requested: RunCommandKindParam): CounterCommandKind {
  if (requested === 'test') return 'test'
  if (requested === 'build') return 'build'
  if (requested === 'lint') return 'lint'
  if (requested === 'git') return 'git_diff'
  if (requested === 'run') return 'run'
  if (TEST_CMD_RE.test(command)) return 'test'
  if (GIT_CMD_RE.test(command)) return 'git_diff'
  if (BUILD_CMD_RE.test(command)) return 'build'
  if (LINT_CMD_RE.test(command)) return 'lint'
  return 'run'
}


function maxCharsForKind(kind: CounterCommandKind, ok: boolean): number {
  if (!ok) return 4_000
  if (kind === 'git_diff') return 1_000
  return 1_200
}

function spillCommandLog(command: string, stdout: string, stderr: string, exitCode: number | null): string | undefined {
  const combined = [stdout, stderr].filter(part => part !== '').join('\n')
  if (combined.length <= SPILL_THRESHOLD_CHARS) return undefined
  try {
    const filePath = join(resolveCounterDataFilePath('cache'), 'cmd-logs', `cmd-${randomUUID()}.log`)
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    const header = `# command: ${command}\n# exitCode: ${exitCode === null ? 'null' : String(exitCode)}\n\n`
    writeFileSync(filePath, `${header}${stdout}${stderr && stdout ? '\n--- stderr ---\n' : ''}${stderr}`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return filePath
  } catch {
    return undefined
  }
}

interface RawExecResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly spawnError?: string
}

async function execShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  protectedRoots: readonly string[] = [],
): Promise<RawExecResult> {
  const startedAt = Date.now()
  if (signal.aborted) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
      cancelled: true,
    }
  }

  return new Promise<RawExecResult>((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let cancelled = false
    let settled = false

    const bashPath = process.platform !== 'win32'
      ? (existsSync('/bin/bash') ? '/bin/bash' : (existsSync('/usr/bin/bash') ? '/usr/bin/bash' : undefined))
      : undefined
    const [file, args] = bashPath !== undefined
      ? guardMounts(bashPath, ['-o', 'pipefail', '-c', command], protectedRoots)
      : guardMounts(process.platform === 'win32' ? command : '/bin/sh', process.platform === 'win32' ? [] : ['-c', command], protectedRoots)
    const child = spawn(file, args, {
      cwd,
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise({
        exitCode,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        cancelled,
        ...spawnError === undefined ? {} : { spawnError },
      })
    }

    const onAbort = (): void => {
      cancelled = true
      stopCommandGroup(child)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      stopCommandGroup(child)
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString('utf8')
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (error: Error) => {
      finish(null, error.message)
    })
    child.on('close', (code: number | null) => {
      finish(code)
    })
  })
}

function formatCompactTestSuccess(summary: ReturnType<typeof summarizeCommandResult>): string {
  const passed = summary.stats?.passed
  const failed = summary.stats?.failed ?? 0
  const skipped = summary.stats?.skipped
  const ms = `${String(Math.max(0, Math.round(summary.durationMs)))}ms`
  if (passed !== undefined || skipped !== undefined) {
    const parts = [
      ...passed === undefined ? [] : [`${String(passed)} passed`],
      `${String(failed)} failed`,
      ...skipped === undefined || skipped === 0 ? [] : [`${String(skipped)} skipped`],
    ]
    return `PASS (exit 0, ${ms}) — ${parts.join(', ')}`
  }
  return summary.summary
}

/**
 * Register Counter's compact `run_command` tool on `ctx.tools`.
 * Authorized only for specialist roles carrying `shell` or `git` capabilities.
 * @param ctx - Cordis context.
 * @param store - Project SQLite store.
 * @param tracker - Active delegation tracker resolving role bindings and worktree roots.
 */
export function registerCounterRunCommandTool(
  ctx: Context,
  store: CounterProjectStore,
  tracker?: ActiveDelegationTracker,
  resolveWorkspace?: ResolveExecution,
): void {
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_RUN_COMMAND_TOOL,
      host: 'independent',
      isConcurrencySafe: () => false,
      description:
        'Execute a shell command inside the workspace with POSIX `pipefail` and content-level failure detection '
        + '(masked errors or failed tests are never reported as passed). '
        + 'Default `outputMode: "compact"` is best for tests, builds, and checks — run the command directly without adding `| head`/`| tail`; '
        + 'verified passing tests collapse to 1 line, while failures preserve assertion context and write full logs to `logPath`. '
        + 'Omit outputMode. Short output is preserved automatically; raw is only for an explicit verbatim request.',
      parameters: {
        targetMount: commandTargetParameter,
        command: {
          type: 'string',
          description: 'Shell command to execute.',
          required: true,
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory relative to the workspace/worktree root.',
        },
        kind: {
          type: 'string',
          description: 'Optional command category for smarter compaction (default "auto").',
          enum: [...RUN_COMMAND_KINDS],
        },
        outputMode: {
          type: 'string',
          description: 'Optional. Default compact preserves short output and failure details. Use raw only for explicit verbatim requests.',
          enum: [...OUTPUT_MODES],
        },
        timeoutMs: {
          type: 'number',
          description: 'Optional timeout in milliseconds (1000..300000, default 120000).',
        },
        fullOutput: {
          type: 'boolean',
          description: 'Legacy alias for `outputMode: "raw"`.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            kind: { type: 'string', required: true },
            status: { type: 'string', required: true },
            exitCode: { type: 'integer' },
            durationMs: { type: 'number', required: true },
            summary: { type: 'string', required: true },
            output: { type: 'string', required: true },
            truncated: { type: 'boolean', required: true },
            logPath: { type: 'string' },
          },
        },
        render(_args, value) {
          const lines = [value.summary]
          if (value.output.trim() !== '') lines.push(value.output)
          if (value.logPath !== undefined) lines.push(`logPath: ${value.logPath}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('run_command requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        const role = roleContext.role
        if (role === undefined || role.kind === 'atlas') {
          throw new ToolArgsError(['run_command is unavailable for read-only Atlas or unbound sessions.'])
        }
        const command = args.command.trim()
        if (command === '') {
          throw new ToolArgsError(['run_command requires a non-empty command.'])
        }
        const target = selectCommandTarget(exec.agent.session, roleContext, resolveWorkspace, args.targetMount)
        const cwd = resolveCommandCwd(target.executionRoot, args.cwd)
        const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, args.timeoutMs ?? DEFAULT_TIMEOUT_MS))
        const requestedKind: RunCommandKindParam = args.kind ?? 'auto'
        const kind = detectCommandKind(command, requestedKind)
        const signal = target.grantSignal ? AbortSignal.any([exec.signal, target.grantSignal]) : exec.signal
        const raw = await execShellCommand(command, cwd, timeoutMs, signal, target.readOnlyRoots)

        const callId = (exec as { readonly callId?: string }).callId ?? `run-${randomUUID().slice(0, 8)}`
        roleContext.binding?.recordCheck?.({ command, exitCode: raw.exitCode, callId })

        const logPath = spillCommandLog(command, raw.stdout, raw.stderr, raw.exitCode)
        const provisionalOk = raw.exitCode === 0 && !raw.timedOut && !raw.cancelled && raw.spawnError === undefined
        const maxChars = maxCharsForKind(kind, provisionalOk)
        const summaryInput = {
          kind,
          command,
          exitCode: raw.exitCode,
          stdout: raw.stdout,
          stderr: raw.stderr,
          durationMs: raw.durationMs,
          timedOut: raw.timedOut,
          cancelled: raw.cancelled,
          ...raw.spawnError === undefined ? {} : { spawnError: raw.spawnError },
          ...logPath === undefined ? {} : { logRef: logPath },
        }
        const initialSummary = summarizeCommandResult({
          ...summaryInput,
          maxOutputChars: maxChars,
        })
        // Re-summarize with full failure budget when content-level failure markers flipped exit 0 -> failed.
        const summarized = provisionalOk && !initialSummary.ok
          ? summarizeCommandResult({
            ...summaryInput,
            maxOutputChars: maxCharsForKind(kind, false),
          })
          : initialSummary

        const mode: RunCommandOutputMode = args.outputMode === 'raw' || args.fullOutput === true ? 'raw' : 'compact'
        const combined = [raw.stdout, raw.stderr].filter(part => part.trim() !== '').join('\n')
        let outputText = ''
        let summaryLine = summarized.summary
        let truncated = summarized.truncated
        const hasVerifiedTestPass = kind === 'test'
          && summarized.ok
          && (summarized.stats?.passed ?? 0) > 0
          && (summarized.stats?.failed ?? 0) === 0
        if (mode === 'raw') {
          if (combined.length > FULL_OUTPUT_MAX_CHARS) {
            outputText = `${combined.slice(0, FULL_OUTPUT_MAX_CHARS)}\n[... truncated at ${String(FULL_OUTPUT_MAX_CHARS)} chars ...]`
            truncated = true
          } else {
            outputText = combined
            truncated = false
          }
        } else if (hasVerifiedTestPass) {
          summaryLine = formatCompactTestSuccess(summarized)
          outputText = ''
        } else if (combined.length <= maxChars && combined.length <= 1_500) {
          outputText = combined
          truncated = false
        } else {
          outputText = summarized.highlights.join('\n')
        }

        const renderedForSize = [
          summaryLine,
          ...outputText.trim() !== '' ? [outputText] : [],
          ...logPath !== undefined ? [`logPath: ${logPath}`] : [],
        ].join('\n')
        recordCommandPathMetric({
          mode,
          kind: summarized.kind,
          ok: summarized.ok,
          spilled: logPath !== undefined,
          rawBytes: Buffer.byteLength(combined, 'utf8'),
          returnedBytes: Buffer.byteLength(renderedForSize, 'utf8'),
        })

        return {
          ok: summarized.ok,
          kind: summarized.kind,
          status: summarized.status,
          ...summarized.exitCode === null ? {} : { exitCode: summarized.exitCode },
          durationMs: summarized.durationMs,
          summary: summaryLine,
          output: outputText,
          truncated,
          ...logPath === undefined ? {} : { logPath },
        }
      },
    })), 'counter: register compact run_command tool')
  })
}
