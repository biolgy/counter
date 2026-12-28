/**
 * Structured DAG command pipeline executor and model-facing `command_pipeline` tool
 * (`develop.md` §09 & R12).
 * - Executes independent read-only steps concurrently within a concurrency limit while serializing
 *   state-mutating steps or steps sharing a `sharedStateKey` (build dir, lockfile, DB).
 * - Summarizes every command through {@link summarizeCommandResult} so exit codes, timeouts,
 *   cancellations, spawn errors, and truncation are always reported honestly (R12).
 * - Skips downstream dependent steps after a failure while preserving unrelated results,
 *   and never auto-retries commands with unknown side effects.
 * @module @deepseek-ai/dsh-web-app/counter-command-pipeline
 */

import { commandTargetParameter, resolveCommandCwd, selectCommandTarget, type ResolveExecution } from './counter-workspace-runtime.ts'
import { guardMounts, stopCommandGroup } from './counter-mount-guard.ts'
import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import type { CounterProjectStore } from '@counter/project'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ActiveDelegationTracker } from './counter-flow-delegation.ts'
import { requireCounterCapability, resolveCounterRole } from './counter-role-policy.ts'
import {
  summarizeCommandResult,
  type CommandExecutionInput,
  type CounterCommandKind,
  type CounterCommandStatus,
  type CounterCommandSummary,
} from './counter-command-summary.ts'

/** Tool name registered on `ctx.tools` for DAG command pipelines (§09). */
export const COUNTER_COMMAND_PIPELINE_TOOL = 'command_pipeline'

const COMMAND_KINDS = ['build', 'test', 'lint', 'search', 'git_diff', 'run'] as const
const DEFAULT_PIPELINE_CONCURRENCY = 3
const DEFAULT_STEP_TIMEOUT_MS = 60_000
const MAX_STEP_OUTPUT_BYTES = 512 * 1024

/** One step definition inside a Counter command pipeline. */
export interface CommandPipelineStepSpec {
  readonly id: string
  readonly kind: CounterCommandKind
  readonly command: string
  readonly cwd?: string
  readonly dependsOn?: readonly string[]
  /** Set `true` only for pure read-only commands eligible for parallel scheduling. */
  readonly readonly?: boolean
  /** Optional mutex key (e.g. `"build"`, `"db"`, `"lockfile"`) forcing serial execution among matching steps. */
  readonly sharedStateKey?: string
  readonly timeoutMs?: number
}

/** Terminal state of one pipeline step. */
export type PipelineStepStatus = CounterCommandStatus | 'skipped'

/** Result record for one step in a {@link CommandPipelineResult}. */
export interface CommandPipelineStepResult {
  readonly id: string
  readonly kind: CounterCommandKind
  readonly command: string
  readonly dependsOn: readonly string[]
  readonly status: PipelineStepStatus
  readonly ok: boolean
  readonly exitCode: number | null
  readonly durationMs: number
  readonly summary: string
  readonly highlights: readonly string[]
  readonly truncated: boolean
  readonly skippedReason?: string
  readonly logRef?: string
}

/** Complete output returned by {@link runCommandPipeline}. */
export interface CommandPipelineResult {
  readonly ok: boolean
  readonly steps: readonly CommandPipelineStepResult[]
  readonly retryableStepIds: readonly string[]
  readonly skippedStepIds: readonly string[]
  readonly summary: string
}

/** Pluggable command runner signature (shell default in production, deterministic mock in tests). */
export type CommandStepExecutor = (
  step: CommandPipelineStepSpec,
  cwd: string,
  signal: AbortSignal,
) => Promise<CommandExecutionInput>

/**
 * Validate step uniqueness, dependency existence, and DAG acyclicity.
 * @param steps - Pipeline steps in request order.
 * @throws If the graph is empty, has invalid IDs or dependencies, or contains a cycle.
 */
export function validatePipelineDag(steps: readonly CommandPipelineStepSpec[]): void {
  if (steps.length === 0) {
    throw new Error('command_pipeline requires at least one step.')
  }
  const byId = new Map<string, CommandPipelineStepSpec>()
  for (const step of steps) {
    const id = step.id.trim()
    if (id === '') throw new Error('Pipeline step id must be non-empty.')
    if (byId.has(id)) throw new Error(`Duplicate pipeline step id "${id}".`)
    if (step.command.trim() === '') throw new Error(`Pipeline step "${id}" requires a non-empty command.`)
    byId.set(id, step)
  }

  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) throw new Error(`Pipeline step "${step.id}" cannot depend on itself.`)
      if (!byId.has(dep)) throw new Error(`Pipeline step "${step.id}" depends on unknown step "${dep}".`)
    }
  }

  // Kahn / 3-color DFS cycle check.
  const state = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): void => {
    const cur = state.get(id) ?? 0
    if (cur === 1) throw new Error(`Cycle detected in command_pipeline involving step "${id}".`)
    if (cur === 2) return
    state.set(id, 1)
    const spec = byId.get(id)
    for (const dep of spec?.dependsOn ?? []) visit(dep)
    state.set(id, 2)
  }
  for (const step of steps) visit(step.id)
}


/**
 * Execute one shell command with bounded capture, timeout, and AbortSignal cancellation.
 * @param step - Command and capture limits for this attempt.
 * @param cwd - Working directory of the child shell.
 * @param signal - Cancellation signal, checked before launch and during execution.
 * @returns Captured output, timing and exit or cancellation status.
 */
export async function executeShellPipelineStep(
  step: CommandPipelineStepSpec,
  cwd: string,
  signal: AbortSignal,
  protectedRoots: readonly string[] = [],
): Promise<CommandExecutionInput> {
  const startedAt = Date.now()
  if (signal.aborted) {
    return {
      kind: step.kind,
      command: step.command,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      cancelled: true,
    }
  }

  return new Promise<CommandExecutionInput>((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let cancelled = false
    let settled = false

    const [file, args] = protectedRoots.length
      ? guardMounts('/bin/sh', ['-c', step.command], protectedRoots)
      : [step.command, []]
    const child = spawn(file, args, {
      cwd,
      detached: process.platform !== 'win32',
      shell: !protectedRoots.length,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    })

    const finish = (extra: Partial<CommandExecutionInput> & { readonly exitCode: number | null }): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise({
        kind: step.kind,
        command: step.command,
        exitCode: extra.exitCode,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...timedOut ? { timedOut: true } : {},
        ...cancelled ? { cancelled: true } : {},
        ...extra.spawnError === undefined ? {} : { spawnError: extra.spawnError },
      })
    }

    const onAbort = (): void => {
      cancelled = true
      stopCommandGroup(child)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const timeoutMs = Math.max(500, Math.min(300_000, step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS))
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      stopCommandGroup(child)
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STEP_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8')
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STEP_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8')
      }
    })
    child.on('error', (error: Error) => {
      finish({ exitCode: null, spawnError: error.message })
    })
    child.on('close', (code: number | null) => {
      finish({ exitCode: code })
    })
  })
}

/**
 * Run a DAG of command steps with safe concurrency for independent read-only steps,
 * serialization for mutating or shared-state steps, transitive skip-on-failure, and R12 summaries.
 * @param params - Workspace root, DAG step specs, optional concurrency limit, executor, and signal.
 * @returns Per-step structured summaries, retryable/skipped lists, and overall pass/fail verdict.
 */
export async function runCommandPipeline(params: {
  readonly workspaceRoot: string
  readonly steps: readonly CommandPipelineStepSpec[]
  readonly maxConcurrency?: number
  readonly executor?: CommandStepExecutor
  readonly signal?: AbortSignal
}): Promise<CommandPipelineResult> {
  validatePipelineDag(params.steps)
  const maxConcurrency = Math.max(1, Math.min(6, params.maxConcurrency ?? DEFAULT_PIPELINE_CONCURRENCY))
  const executor = params.executor ?? executeShellPipelineStep
  const signal = params.signal ?? new AbortController().signal

  const results = new Map<string, CommandPipelineStepResult>()
  const running = new Set<string>()
  const activeMutexKeys = new Set<string>()
  let exclusiveWriteRunning = false

  const stepMutexKey = (step: CommandPipelineStepSpec): string | null => {
    if (step.sharedStateKey !== undefined && step.sharedStateKey.trim() !== '') {
      return `shared:${step.sharedStateKey.trim()}`
    }
    return step.readonly === true ? null : '__mutating__'
  }

  const markUnrunnableSkips = (): void => {
    let changed = true
    while (changed) {
      changed = false
      for (const step of params.steps) {
        if (results.has(step.id) || running.has(step.id)) continue
        const deps = step.dependsOn ?? []
        const failedDep = deps.find((depId) => {
          const depRes = results.get(depId)
          return depRes !== undefined && !depRes.ok
        })
        if (failedDep !== undefined) {
          const reason = `Skipped because dependency "${failedDep}" did not pass.`
          results.set(step.id, {
            id: step.id,
            kind: step.kind,
            command: step.command,
            dependsOn: [...deps],
            status: 'skipped',
            ok: false,
            exitCode: null,
            durationMs: 0,
            summary: `[${step.kind}] skipped — ${reason}`,
            highlights: [],
            truncated: false,
            skippedReason: reason,
          })
          changed = true
        } else if (signal.aborted) {
          const reason = 'Skipped because pipeline was cancelled.'
          results.set(step.id, {
            id: step.id,
            kind: step.kind,
            command: step.command,
            dependsOn: [...deps],
            status: 'skipped',
            ok: false,
            exitCode: null,
            durationMs: 0,
            summary: `[${step.kind}] skipped — ${reason}`,
            highlights: [],
            truncated: false,
            skippedReason: reason,
          })
          changed = true
        }
      }
    }
  }

  const inFlight = new Set<Promise<void>>()

  while (results.size < params.steps.length) {
    markUnrunnableSkips()
    if (results.size >= params.steps.length) break

    let launchedAny = false
    for (const step of params.steps) {
      if (running.size >= maxConcurrency) break
      if (results.has(step.id) || running.has(step.id)) continue
      const deps = step.dependsOn ?? []
      const allDepsPassed = deps.every(depId => results.get(depId)?.ok === true)
      if (!allDepsPassed) continue

      const mutex = stepMutexKey(step)
      if (mutex === '__mutating__' && (exclusiveWriteRunning || activeMutexKeys.size > 0)) continue
      if (mutex !== null && mutex !== '__mutating__' && (exclusiveWriteRunning || activeMutexKeys.has(mutex))) continue
      if (mutex === null && exclusiveWriteRunning) continue

      running.add(step.id)
      if (mutex === '__mutating__') {
        exclusiveWriteRunning = true
      } else if (mutex !== null) {
        activeMutexKeys.add(mutex)
      }
      launchedAny = true

      const promise = (async (): Promise<void> => {
        try {
          const cwd = resolveCommandCwd(params.workspaceRoot, step.cwd)
          const raw = await executor(step, cwd, signal)
          const summarized: CounterCommandSummary = summarizeCommandResult(raw)
          results.set(step.id, {
            id: step.id,
            kind: step.kind,
            command: step.command,
            dependsOn: [...deps],
            status: summarized.status,
            ok: summarized.ok,
            exitCode: summarized.exitCode,
            durationMs: summarized.durationMs,
            summary: summarized.summary,
            highlights: [...summarized.highlights],
            truncated: summarized.truncated,
            ...summarized.logRef === undefined ? {} : { logRef: summarized.logRef },
          })
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error)
          const summarized = summarizeCommandResult({
            kind: step.kind,
            command: step.command,
            exitCode: null,
            stdout: '',
            stderr: msg,
            durationMs: 0,
            spawnError: msg,
          })
          results.set(step.id, {
            id: step.id,
            kind: step.kind,
            command: step.command,
            dependsOn: [...deps],
            status: summarized.status,
            ok: false,
            exitCode: null,
            durationMs: summarized.durationMs,
            summary: summarized.summary,
            highlights: [...summarized.highlights],
            truncated: summarized.truncated,
          })
        } finally {
          running.delete(step.id)
          if (mutex === '__mutating__') {
            exclusiveWriteRunning = false
          } else if (mutex !== null) {
            activeMutexKeys.delete(mutex)
          }
        }
      })()
      inFlight.add(promise)
      void promise.finally(() => { inFlight.delete(promise) })
    }

    if (inFlight.size > 0) {
      await Promise.race(inFlight)
    } else if (!launchedAny) {
      markUnrunnableSkips()
      if (results.size >= params.steps.length) break
      throw new Error('command_pipeline deadlocked while scheduling steps.')
    }
  }

  const orderedSteps = params.steps.map((step) => {
    const res = results.get(step.id)
    if (res !== undefined) return res
    return {
      id: step.id,
      kind: step.kind,
      command: step.command,
      dependsOn: [...(step.dependsOn ?? [])],
      status: 'skipped' as const,
      ok: false,
      exitCode: null,
      durationMs: 0,
      summary: `[${step.kind}] skipped`,
      highlights: [],
      truncated: false,
      skippedReason: 'Step did not run.',
    }
  })

  const passedCount = orderedSteps.filter(s => s.ok).length
  const failedSteps = orderedSteps.filter(s => !s.ok && s.status !== 'skipped')
  const skippedStepIds = orderedSteps.filter(s => s.status === 'skipped').map(s => s.id)
  const retryableStepIds = failedSteps.map(s => s.id)
  const ok = passedCount === orderedSteps.length && failedSteps.length === 0 && skippedStepIds.length === 0

  let summary: string
  if (ok) {
    summary = `Pipeline passed (${String(passedCount)}/${String(orderedSteps.length)} steps).`
  } else {
    const skippedSuffix = skippedStepIds.length > 0 ? `, ${String(skippedStepIds.length)} skipped` : ''
    summary = `Pipeline failed: ${String(passedCount)} passed, ${String(failedSteps.length)} failed${skippedSuffix}.`
  }

  return {
    ok,
    steps: orderedSteps,
    retryableStepIds,
    skippedStepIds,
    summary,
  }
}

/**
 * Register the `command_pipeline` DAG command tool on `ctx.tools`.
 * @param ctx - Cordis context.
 * @param store - Project SQLite store used to resolve the calling role.
 * @param tracker - Active delegation tracker used to resolve child role bindings.
 */
export function registerCounterCommandPipelineTool(
  ctx: Context,
  store: CounterProjectStore,
  tracker: ActiveDelegationTracker,
  resolveWorkspace?: ResolveExecution,
): void {
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(defineTool({
      name: COUNTER_COMMAND_PIPELINE_TOOL,
      host: 'independent',
      description:
        'Execute a DAG of project commands (build/test/lint/search/git_diff/run) with concise R12 summaries. '
        + 'Independent `readonly: true` steps run in parallel; mutating or shared-state steps serialize automatically. '
        + 'On failure, dependent steps are skipped while unrelated step results are preserved.',
      parameters: {
        targetMount: commandTargetParameter,
        steps: {
          type: 'array',
          required: true,
          description: 'Ordered DAG of command steps.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: 'Unique step id inside this pipeline.' },
              kind: { type: 'string', required: true, enum: [...COMMAND_KINDS], description: 'Command category for R12 summarization.' },
              command: { type: 'string', required: true, description: 'Shell command to execute.' },
              cwd: { type: 'string', description: 'Optional workspace-relative subdirectory.' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Upstream step IDs that must pass first.' },
              readonly: { type: 'boolean', description: 'Set true only for read-only commands safe to run concurrently.' },
              sharedStateKey: { type: 'string', description: 'Optional lock key (e.g. "build", "db") to serialize conflicting steps.' },
              timeoutMs: { type: 'integer', description: 'Optional step timeout in milliseconds (default 60000).' },
            },
          },
        },
        maxConcurrency: {
          type: 'integer',
          description: 'Optional concurrency cap for parallel read-only steps (1-6, default 3).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            summary: { type: 'string', required: true },
            retryableStepIds: { type: 'array', required: true, items: { type: 'string' } },
            skippedStepIds: { type: 'array', required: true, items: { type: 'string' } },
            steps: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  kind: { type: 'string', required: true, enum: [...COMMAND_KINDS] },
                  status: { type: 'string', required: true },
                  ok: { type: 'boolean', required: true },
                  exitCode: { type: 'integer' },
                  durationMs: { type: 'integer', required: true },
                  summary: { type: 'string', required: true },
                  highlights: { type: 'array', required: true, items: { type: 'string' } },
                  truncated: { type: 'boolean', required: true },
                  skippedReason: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: [
            value.summary,
            ...value.steps.map(s => `- [${s.status}] ${s.id}: ${s.summary}`),
            ...value.retryableStepIds.length > 0 ? [`Retryable steps: ${value.retryableStepIds.join(', ')}`] : [],
          ].join('\n'),
        }],
      },
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new ToolContextUnavailableError('command_pipeline requires an owning agent session')
        }
        const roleContext = resolveCounterRole(store, tracker, exec.agent)
        requireCounterCapability(roleContext, 'shell', COUNTER_COMMAND_PIPELINE_TOOL)
        const target = selectCommandTarget(exec.agent.session, roleContext, resolveWorkspace, args.targetMount)
        const steps: CommandPipelineStepSpec[] = args.steps.map(s => ({
          id: s.id.trim(),
          kind: s.kind,
          command: s.command.trim(),
          ...s.cwd === undefined ? {} : { cwd: s.cwd },
          ...s.dependsOn === undefined ? {} : { dependsOn: s.dependsOn },
          ...s.readonly === undefined ? {} : { readonly: s.readonly },
          ...s.sharedStateKey === undefined ? {} : { sharedStateKey: s.sharedStateKey },
          ...s.timeoutMs === undefined ? {} : { timeoutMs: s.timeoutMs },
        }))
        if (roleContext.binding?.verificationOnly) {
          const allowed = /^(?:(?:pnpm|npm|yarn|bun)(?: run)? (?:test|lint|build|typecheck|check)(?::[\w-]+)*|pytest|cargo test|go test)$/u
          if (steps.some(step => step.cwd || !['test', 'lint', 'build'].includes(step.kind) || !allowed.test(step.command))) {
            throw new ToolArgsError(['Supplement accepts only standalone project test, lint and build scripts at the workspace root.'])
          }
        }
        try {
          const result = await runCommandPipeline({
            workspaceRoot: target.executionRoot,
            executor: (step, cwd, signal) => executeShellPipelineStep(step, cwd, signal, target.revalidate().readOnlyRoots),
            steps,
            ...args.maxConcurrency === undefined ? {} : { maxConcurrency: args.maxConcurrency },
            signal: target.grantSignal ? AbortSignal.any([exec.signal, target.grantSignal]) : exec.signal,
          })
          for (const step of result.steps) {
            roleContext.binding?.recordCheck?.({
              command: step.command, callId: exec.callId + '/' + step.id, exitCode: !step.ok && step.exitCode === 0 ? null : step.exitCode,
            })
          }
          return {
            ok: result.ok,
            summary: result.summary,
            retryableStepIds: [...result.retryableStepIds],
            skippedStepIds: [...result.skippedStepIds],
            steps: result.steps.map(s => ({
              id: s.id,
              kind: s.kind,
              status: s.status,
              ok: s.ok,
              ...s.exitCode === null ? {} : { exitCode: s.exitCode },
              durationMs: s.durationMs,
              summary: s.summary,
              highlights: [...s.highlights],
              truncated: s.truncated,
              ...s.skippedReason === undefined ? {} : { skippedReason: s.skippedReason },
            })),
          }
        } catch (error: unknown) {
          throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
        }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Pipeline · ${String(args.steps.length)} steps`,
        kind: 'execute',
        rawInput: args,
      }),
    })), 'counter: register command_pipeline tool')
  })
}
