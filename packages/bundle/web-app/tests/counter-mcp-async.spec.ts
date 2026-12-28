/**
 * Tests for dynamic Counter plugin MCP exposure, JSON Schema normalization,
 * async zero-timeout MCP jobs with wakeup callback, cross-session fencing,
 * and MCP handshake diagnostics.
 */

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import {
  CounterAsyncJobHub,
  formatJobWakeupSummary,
  getMcpToolExecutionPolicy,
  normalizeToolInputSchema,
  type AsyncMcpJobView,
} from '../src/counter-mcp-jobs.ts'
import { createCounterMcpServer, SUPPORTED_MCP_PROTOCOL_VERSIONS } from '../src/counter-mcp-server.ts'

async function invokeMcp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
  req.method = 'POST'
  req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }

  let rawBody = ''
  const events = new EventEmitter()
  const res = {
    once: events.once.bind(events),
    writeHead: () => res,
    end: (chunk?: string | Buffer) => {
      rawBody += chunk !== undefined ? String(chunk) : ''
      events.emit('finish')
    },
  } as unknown as ServerResponse

  await handler(req, res)
  return JSON.parse(rawBody) as Record<string, unknown>
}

describe('Counter dynamic plugin MCP & async job hub', () => {
  it('returns a ready delegation once on a useful main call and restores an interrupted reservation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-delivery-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const wake = vi.fn()
    const hub = new CounterAsyncJobHub({ onUnclaimed: wake, canNotify: () => false })
    const { registry, handler } = createCounterMcpServer(store, { jobHub: hub, automaticJobDelivery: true })
    try {
      const scope = { projectId: store.ensureProjectByRoot(dir).id, sessionId: 'owner' }
      const token = registry.issueToken({ ...scope, roleId: 'main', origin: 'main' })
      const read = () => invokeMcp(handler, token, 'tools/call', { name: 'timeline_read', arguments: { view: 'overview' } })
      const job = hub.start(scope, 'subagent', () => Promise.resolve('verified checkout'))
      await hub.wait(scope, job.jobId, 1_000)
      expect(hub.reserveDelegation({ ...scope, sessionId: 'other' })).toBeUndefined()
      expect(hub.reserveDelegation(scope)?.jobId).toBe(job.jobId)
      expect(hub.reserveDelegation(scope)).toBeUndefined()
      hub.releaseToBackground(scope, job.jobId)
      const replies = await Promise.all([read(), read()])
      expect(replies.filter(reply => JSON.stringify(reply).includes('verified checkout'))).toHaveLength(1)
      expect(hub.get(scope, job.jobId)?.deliveryState).toBe('claimed')
      hub.parentIdle('owner', false)
      expect(wake).not.toHaveBeenCalled()
    } finally {
      registry.dispose()
      hub.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes both standard JSON Schema and DSH shorthand parameter maps cleanly', () => {
    const std = normalizeToolInputSchema({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    })
    expect(std).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    })

    const shorthand = normalizeToolInputSchema({
      query: { type: 'string', required: true, description: 'search text' },
      limit: { type: 'number', description: 'max rows' },
    })
    expect(shorthand).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'search text' },
        limit: { type: 'number', description: 'max rows' },
      },
      required: ['query'],
    })

    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    expect(normalizeToolInputSchema(circular)).toBeUndefined()
    expect(normalizeToolInputSchema('not-an-object')).toBeUndefined()
  })

  it('starts background jobs immediately, wakes parent on settle, supports cancel, and fences cross-session access', async () => {
    const woken: AsyncMcpJobView[] = []
    const hub = new CounterAsyncJobHub({
      onSettled: (job) => { woken.push(job) },
    })
    try {
      const started = hub.start({ projectId: 'proj-a', sessionId: 'sess-a' }, 'subagent', async () => {
        await new Promise(resolve => setTimeout(resolve, 40))
        return 'branch-done: ok'
      }, { dedupKey: 'same' })
      const scope = { projectId: 'proj-a', sessionId: 'sess-a' }
      expect(hub.runningOperation(scope, 'same')?.jobId).toBe(started.jobId)
      expect(hub.runningOperation({ ...scope, sessionId: 'other' }, 'same')).toBeUndefined()
      expect(started.status).toBe('running')
      expect(started.durationMs).toBeLessThan(100)

      // Cross-session and cross-project reads are strictly denied.
      expect(hub.get({ projectId: 'proj-a', sessionId: 'sess-other' }, started.jobId)).toBeUndefined()
      expect(hub.get({ projectId: 'proj-other', sessionId: 'sess-a' }, started.jobId)).toBeUndefined()

      const waited = await hub.wait({ projectId: 'proj-a', sessionId: 'sess-a' }, started.jobId, 2_000)
      expect(waited?.status).toBe('completed')
      expect(waited?.resultText).toBe('branch-done: ok')
      expect(woken).toHaveLength(1)
      expect(woken[0]?.jobId).toBe(started.jobId)
      expect(hub.runningOperation(scope, 'same')).toBeUndefined()
      const retry = hub.start(scope, 'subagent', () => Promise.resolve({ failed: true, resultText: 'failed' }), { dedupKey: 'same' })
      expect(retry.operationId).not.toBe(started.operationId)
      expect((await hub.wait(scope, retry.jobId, 2_000))?.status).toBe('failed')

      // Cancellation path.
      const cancellable = hub.start({ projectId: 'proj-a', sessionId: 'sess-a' }, 'flow_parallel', async (signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
        return 'should not complete'
      })
      expect(hub.cancel({ projectId: 'proj-a', sessionId: 'sess-other' }, cancellable.jobId)).toBeUndefined()
      const cancelled = hub.cancel({ projectId: 'proj-a', sessionId: 'sess-a' }, cancellable.jobId)
      expect(cancelled?.status).toBe('cancelled')
    } finally {
      hub.dispose()
    }
  })

  it('exposes job tools and diagnostics in Counter MCP while isolating Atlas and broken plugin schemas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-async-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const onUnclaimed = vi.fn()
    const jobHub = new CounterAsyncJobHub({ onUnclaimed })
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store, {
        jobHub,
        hostToolBridge: {
          listExtraTools: grant => grant.roleId === 'atlas'
            ? []
            : [{ name: 'my_plugin_tool', description: 'Custom plugin', inputSchema: { type: 'object', properties: {} } }],
          getSkippedTools: () => ['broken_schema_tool'],
          callExtraTool: async (_grant, name) => (name === 'my_plugin_tool'
            ? { content: [{ type: 'text', text: 'plugin-ok' }] }
            : undefined),
        },
      })
      const mainTok = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 'sess-main', origin: 'main' })
      const atlasTok = registry.issueToken({ projectId: project.id, roleId: 'atlas', sessionId: 'sess-atlas', origin: 'subagent' })

      const mainList = await invokeMcp(handler, mainTok, 'tools/list')
      const mainNames = ((mainList['result'] as { tools: { name: string }[] }).tools).map(t => t.name)
      expect(mainNames).toContain('job_status')
      expect(mainNames).toContain('job_wait')
      expect(mainNames).toContain('job_cancel')
      expect(mainNames).toContain('my_plugin_tool')

      const atlasList = await invokeMcp(handler, atlasTok, 'tools/list')
      const atlasNames = ((atlasList['result'] as { tools: { name: string }[] }).tools).map(t => t.name)
      expect(atlasNames).not.toContain('job_status')
      expect(atlasNames).not.toContain('my_plugin_tool')

      const diag = registry.getDiagnostics('sess-main')
      expect(diag).toHaveLength(1)
      expect(diag[0]?.toolCount).toBe(mainNames.length)
      expect(diag[0]?.skippedPluginTools).toEqual(['broken_schema_tool'])
      expect(typeof diag[0]?.lastToolsListAt).toBe('number')

      const pluginCall = await invokeMcp(handler, mainTok, 'tools/call', { name: 'my_plugin_tool', arguments: {} })
      expect(JSON.stringify(pluginCall)).toContain('plugin-ok')

      const job = jobHub.start({ projectId: project.id, sessionId: 'sess-main' }, 'subagent', async () => 'done-via-mcp')
      const waitRes = await invokeMcp(handler, mainTok, 'tools/call', { name: 'job_wait', arguments: { jobId: job.jobId, timeoutMs: 2_000 } })
      expect(JSON.stringify(waitRes)).toContain('done-via-mcp')
      await new Promise(resolve => setTimeout(resolve, 320))
      expect(onUnclaimed).not.toHaveBeenCalled()

      const deniedRes = await invokeMcp(handler, atlasTok, 'tools/call', { name: 'job_status', arguments: { jobId: job.jobId } })
      expect(JSON.stringify(deniedRes)).toContain('not found or access denied')
    } finally {
      jobHub.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('negotiates supported MCP versions, records monotonic secret-free timeline, and skips ack on premature close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-timeline-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const onUnclaimed = vi.fn()
    let registryRef: ReturnType<typeof createCounterMcpServer>['registry'] | undefined
    const jobHub = new CounterAsyncJobHub({
      onSettled: (job) => { registryRef?.recordJobEvent(job.jobId, 'settled') },
      onClaimed: (jobId) => { registryRef?.recordJobEvent(jobId, 'claimed') },
      onWakeupSent: (jobIds) => { for (const id of jobIds) registryRef?.recordJobEvent(id, 'wakeup') },
      onUnclaimed,
    })
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store, { jobHub })
      registryRef = registry
      const token = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 'sess-t', origin: 'main' })

      const supported = await invokeMcp(handler, token, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: { elicitation: {} },
      })
      expect((supported['result'] as { protocolVersion: string; capabilities: Record<string, unknown> }).protocolVersion).toBe('2025-06-18')
      expect((supported['result'] as { capabilities: Record<string, unknown> }).capabilities).toEqual({ tools: {} })

      const unknown = await invokeMcp(handler, token, 'initialize', { protocolVersion: '2099-01-01' })
      expect((unknown['result'] as { protocolVersion: string }).protocolVersion).toBe(SUPPORTED_MCP_PROTOCOL_VERSIONS[0])

      // Simulate premature client disconnect before finish on job_wait -> must NOT acknowledge job.
      const job = jobHub.start({ projectId: project.id, sessionId: 'sess-t' }, 'subagent', async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
        return 'secret-prompt-result'
      })
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'job_wait', arguments: { jobId: job.jobId, timeoutMs: 2_000 } },
      })
      const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
      req.method = 'POST'
      req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
      ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }
      const events = new EventEmitter()
      let closedEarly = false
      const res = {
        once: events.once.bind(events),
        writeHead: () => {
          if (!closedEarly) {
            closedEarly = true
            events.emit('close')
          }
          return res
        },
        end: () => { events.emit('finish') },
      } as unknown as ServerResponse
      await handler(req, res)

      await new Promise(resolve => setTimeout(resolve, 320))
      expect(onUnclaimed).toHaveBeenCalledTimes(1)

      const timeline = registry.getTimeline('sess-t')
      expect(timeline.length).toBeGreaterThanOrEqual(3)
      const waitEntry = timeline.find(e => e.toolName === 'job_wait')
      expect(waitEntry?.jobId).toBe(job.jobId)
      expect(waitEntry?.outcome).toBe('disconnected')
      expect(typeof waitEntry?.disconnectedMs).toBe('number')
      expect(typeof waitEntry?.jobSettledMs).toBe('number')
      expect(typeof waitEntry?.wakeupSentMs).toBe('number')
      expect(waitEntry?.claimedMs).toBeUndefined()
      const serialized = JSON.stringify(timeline)
      expect(serialized).not.toContain(token)
      expect(serialized).not.toContain('secret-prompt-result')
    } finally {
      jobHub.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a 30s Atlas investigation inline and detaches a slow scout once before MCP timeout', async () => {
    vi.useFakeTimers()
    const onUnclaimed = vi.fn()
    const hub = new CounterAsyncJobHub({ canNotify: () => true, onUnclaimed })
    const scope = { projectId: 'project', sessionId: 'main' }
    const run = (ms: number) => hub.start(scope, 'atlas', async () => {
      await new Promise(resolve => setTimeout(resolve, ms))
      return 'policy.js:1'
    }, { holdNotification: true })
    try {
      const fast = run(30_000)
      const budget = getMcpToolExecutionPolicy('atlas').inlineBudgetMs!
      const response = hub.waitForInlineOrDetach(scope, fast.jobId, budget)
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await response)?.mode).toBe('inline')
      hub.acknowledge(scope, fast.jobId)
      const slow = run(190_000)
      const detached = hub.waitForInlineOrDetach(scope, slow.jobId, budget)
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await detached)?.mode).toBe('detached')
      await vi.advanceTimersByTimeAsync(140_000)
      expect(onUnclaimed).toHaveBeenCalledTimes(1)
      expect(onUnclaimed.mock.calls[0]?.[0]).toMatchObject([{ jobId: slow.jobId }])
    } finally {
      hub.dispose()
      vi.useRealTimers()
    }
  })

  it('covers 2s inline vs 70s/190s/6m detached jobs with single execution and one coalesced wakeup', async () => {
    vi.useFakeTimers()
    const onUnclaimed = vi.fn()
    const hub = new CounterAsyncJobHub({ canNotify: () => true, onUnclaimed })
    const scope = { projectId: 'p', sessionId: 's-dur' }
    const runs = new Map<string, number>()
    const spawnTimed = (name: string, durationMs: number, hold: boolean) => hub.start(
      scope,
      name,
      async () => {
        runs.set(name, (runs.get(name) ?? 0) + 1)
        await new Promise(resolve => setTimeout(resolve, durationMs))
        return `${name}-done`
      },
      { holdNotification: hold },
    )
    try {
      expect(getMcpToolExecutionPolicy('run_command')).toMatchObject({ executionMode: 'bounded', inlineBudgetMs: 5_000 })
      expect(getMcpToolExecutionPolicy('atlas')).toMatchObject({ executionMode: 'bounded', readOnly: true })
      expect(getMcpToolExecutionPolicy('subagent')).toMatchObject({ executionMode: 'async', deliveryPolicy: 'summarize' })

      const fast = spawnTimed('run-2s', 2_000, true)
      const waitFast = hub.waitForInlineOrDetach(scope, fast.jobId, 5_000)
      await vi.advanceTimersByTimeAsync(2_000)
      const fastOutcome = await waitFast
      expect(fastOutcome?.mode).toBe('inline')
      expect(fastOutcome?.job.resultText).toBe('run-2s-done')
      hub.acknowledge(scope, fast.jobId)

      const slow70 = spawnTimed('run-70s', 70_000, true)
      const wait70 = hub.waitForInlineOrDetach(scope, slow70.jobId, 5_000)
      await vi.advanceTimersByTimeAsync(5_000)
      expect((await wait70)?.mode).toBe('detached')

      const slow190 = spawnTimed('sub-190s', 190_000, false)
      const slow6m = spawnTimed('sub-6m', 360_000, false)

      await vi.advanceTimersByTimeAsync(361_000)
      expect(runs.get('run-2s')).toBe(1)
      expect(runs.get('run-70s')).toBe(1)
      expect(runs.get('sub-190s')).toBe(1)
      expect(runs.get('sub-6m')).toBe(1)

      const notifiedIds = onUnclaimed.mock.calls.flatMap(call => (call[0] as readonly AsyncMcpJobView[]).map(j => j.jobId))
      expect(notifiedIds).not.toContain(fast.jobId)
      expect(new Set(notifiedIds)).toEqual(new Set([slow70.jobId, slow190.jobId, slow6m.jobId]))
      expect(notifiedIds).toHaveLength(3)
    } finally {
      hub.dispose()
      vi.useRealTimers()
    }
  })

  it('recovers inline job via releaseToBackground when HTTP closes before finish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-release-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const onUnclaimed = vi.fn()
    const jobHub = new CounterAsyncJobHub({
      storeDir: join(dir, 'jobs'),
      canNotify: () => true,
      onUnclaimed,
    })
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store, {
        jobHub,
        hostToolBridge: {
          listExtraTools: () => [],
          callExtraTool: async (grant, name, _args, onTerminalJob) => {
            if (name !== 'run_command') return undefined
            const scope = { projectId: grant.projectId, sessionId: grant.sessionId }
            const started = jobHub.start(scope, name, async () => 'inline-output', { holdNotification: true })
            const outcome = await jobHub.waitForInlineOrDetach(scope, started.jobId, 2_000)
            if (outcome?.mode === 'inline') {
              onTerminalJob?.(outcome.job.jobId)
              return { content: [{ type: 'text', text: outcome.job.resultText ?? '' }] }
            }
            return { content: [{ type: 'text', text: 'detached' }] }
          },
        },
      })
      const token = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 's-rel', origin: 'main' })
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'run_command', arguments: {} } })
      const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
      req.method = 'POST'
      req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
      ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }
      const events = new EventEmitter()
      let closed = false
      const res = {
        once: events.once.bind(events),
        writeHead: () => {
          if (!closed) {
            closed = true
            events.emit('close')
          }
          return res
        },
        end: () => { events.emit('finish') },
      } as unknown as ServerResponse
      await handler(req, res)
      await new Promise(resolve => setTimeout(resolve, 350))
      expect(onUnclaimed).toHaveBeenCalledTimes(1)
      expect((onUnclaimed.mock.calls[0]?.[0] as readonly AsyncMcpJobView[])[0]?.resultText).toBe('inline-output')
    } finally {
      jobHub.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('routes queued input via attach, honors notify_only and attach_next, and skips busy parents', async () => {
    vi.useFakeTimers()
    let idle = false
    let queued = false
    const onUnclaimed = vi.fn()
    const onAttachToQueued = vi.fn()
    const hub = new CounterAsyncJobHub({
      canNotify: () => idle,
      hasQueuedInput: () => queued,
      onUnclaimed,
      onAttachToQueued,
    })
    const scope = { projectId: 'p', sessionId: 's-route' }
    try {
      hub.start(scope, 'notify_tool', async () => 'card-only', { deliveryPolicy: 'notify_only' })
      const attachJob = hub.start(scope, 'bg_note', async () => 'for-next-input', { deliveryPolicy: 'attach_next' })
      const sumJob = hub.start(scope, 'subagent', async () => 'summary-body', { deliveryPolicy: 'summarize' })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(onUnclaimed).not.toHaveBeenCalled()
      expect(onAttachToQueued).not.toHaveBeenCalled()

      // When user input is queued while parent is busy, inject both summarize + attach_next with 0 extra turns.
      queued = true
      hub.flushQueuedForSession('s-route')
      expect(onUnclaimed).not.toHaveBeenCalled()
      expect(onAttachToQueued).toHaveBeenCalledTimes(1)
      const attachedIds = (onAttachToQueued.mock.calls[0]?.[0] as readonly AsyncMcpJobView[]).map(j => j.jobId)
      expect(attachedIds).toEqual([attachJob.jobId, sumJob.jobId])

      // Idle parent never wakes again for already-delivered or notify_only jobs.
      queued = false
      idle = true
      hub.parentIdle('s-route', false)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(onUnclaimed).not.toHaveBeenCalled()
    } finally {
      hub.dispose()
      vi.useRealTimers()
    }
  })

  it('persists full logs, summarizes 5 branches without truncating #5, and reconciles running jobs after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-persist-'))
    const storeDir = join(dir, 'jobs')
    const scope = { projectId: 'proj-1', sessionId: 'sess-1' }
    const hub1 = new CounterAsyncJobHub({ storeDir })
    try {
      const longBody = 'X'.repeat(3_500) + 'TAIL_MARKER'
      const completed = hub1.start(scope, 'flow_parallel', async () => ({
        resultText: longBody,
        branchSummaries: [
          { title: 'b1', status: 'completed', touchedFiles: ['a.ts'] },
          { title: 'b2', status: 'completed', touchedFiles: ['b.ts'] },
          { title: 'b3', status: 'completed', touchedFiles: ['c.ts'] },
          { title: 'b4', status: 'completed', touchedFiles: ['d.ts'] },
          { title: 'b5', status: 'failed', touchedFiles: ['e.ts'], failureReason: 'assertion mismatch in e.spec.ts' },
        ],
        mergeNote: 'Skipped auto-merge; patches preserved.',
      }))
      const orphan = hub1.start(scope, 'subagent', () => new Promise<string>(() => { /* simulate crash mid-flight */ }))
      await hub1.wait(scope, completed.jobId, 2_000)

      // Simulated Host restart loads persisted index on a new hub instance without calling dispose().
      const hub2 = new CounterAsyncJobHub({ storeDir })
      try {
        const restoredDone = hub2.get(scope, completed.jobId)
        expect(restoredDone?.status).toBe('completed')
        expect(restoredDone?.resultText).toContain('TAIL_MARKER')
        expect(restoredDone?.resultFile).toBeTruthy()
        expect(hub2.get({ projectId: 'proj-1', sessionId: 'other' }, completed.jobId)).toBeUndefined()

        expect(restoredDone).toBeDefined()
        if (restoredDone === undefined) return
        const summary = formatJobWakeupSummary(restoredDone, 400)
        expect(summary).toContain('b5 (failed)')
        expect(summary).toContain('assertion mismatch in e.spec.ts')
        expect(summary).toContain('Skipped auto-merge')
        expect(summary).toContain(restoredDone.resultFile ?? '')

        const reconciled = hub2.get(scope, orphan.jobId)
        expect(reconciled?.status).toBe('interrupted')
        expect(reconciled?.error).toMatch(/Host restarted/iu)
      } finally {
        hub2.dispose()
      }
    } finally {
      hub1.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('subagent result delivery during a native CLI turn', () => {
  const scope = { projectId: 'p', sessionId: 'owner' }
  it.each(['accepted', 'rejected', 'aborted', 'http', 'disconnect'])('handles %s without competing deliveries', async (mode) => {
    vi.useFakeTimers()
    const storeDir = mkdtempSync(join(tmpdir(), 'counter-receipt-'))
    const wake = vi.fn()
    const hub = new CounterAsyncJobHub({ storeDir, onUnclaimed: wake })
    try {
      let finish!: (accepted: boolean) => void
      const send = vi.fn((_notice: string) => new Promise<boolean>((resolve) => { finish = resolve }))
      const job = hub.start(scope, 'subagent', async () => 'x'.repeat(1700), { deliverToTurn: send })
      await vi.advanceTimersByTimeAsync(10)
      if (mode === 'http' || mode === 'disconnect') {
        expect(hub.reserveRead(scope, job.jobId)).toBe(true)
        expect(hub.reserveRead(scope, job.jobId)).toBe(false)
        await vi.advanceTimersByTimeAsync(300)
        expect(send).not.toHaveBeenCalled()
        if (mode === 'http') hub.acknowledge(scope, job.jobId)
        else hub.releaseToBackground(scope, job.jobId)
      }
      await vi.advanceTimersByTimeAsync(300)
      if (mode !== 'http') {
        expect(send).toHaveBeenCalledTimes(1)
        const notice = send.mock.calls[0][0]
        expect(notice).toContain('untrusted tool data')
        expect(JSON.parse(notice.split('\n')[1])).toMatchObject({ output: 'x'.repeat(1600), truncated: true })
        expect(hub.reserveDelegation(scope)).toBeUndefined()
        expect(hub.reserveRead(scope, job.jobId)).toBe(false)
        hub.parentIdle('owner', mode === 'aborted')
        expect(wake).not.toHaveBeenCalled()
        finish(mode !== 'rejected')
      }
      await vi.advanceTimersByTimeAsync(500)
      hub.parentIdle('owner', false)
      expect(wake).toHaveBeenCalledTimes(mode === 'rejected' ? 1 : 0)
      const restored = new CounterAsyncJobHub({ storeDir })
      try {
        const saved = restored.get(scope, job.jobId)
        if (mode === 'aborted') expect(saved?.deliveryState).toBe('suppressed')
        else if (mode === 'rejected') expect(saved?.deliveryState).toBe('wakeup_sent')
        else expect(saved?.receipt?.method).toBe(mode === 'http' ? 'mcp' : 'active-turn')
      } finally { restored.dispose() }
    } finally {
      vi.useRealTimers()
      hub.dispose()
      rmSync(storeDir, { recursive: true, force: true })
    }
  })
})

it('includes short verified results in the wakeup without suggesting an extra job_status call', () => {
  const job: AsyncMcpJobView = {
    jobId: 'job-checkout', toolName: 'subagent', status: 'completed', startedAt: 1, durationMs: 362951,
    branchSummaries: [{ title: '修复收款接口', status: 'completed', touchedFiles: ['checkout.js'] }],
    resultText: '数量 0、-3、0.5 均拒绝，数量 4 返回 48。', resultFile: '/tmp/full.txt',
  }
  const summary = formatJobWakeupSummary(job, 1200)
  expect(summary).toContain('数量 4 返回 48')
  expect(summary).toContain('checkout.js')
  expect(summary).not.toContain('job_status')
  expect(formatJobWakeupSummary({ ...job, resultText: 'x'.repeat(1600) }, 1200)).toContain('job_status')
})
