/**
 * Verifies the unified CLI vs API context & compaction single-source-of-truth contract:
 * 1. `contextPressure` records `provider`, omits heuristic `projectedTokens` on `cli:` routes,
 *    and preserves `projectedTokens` on API routes.
 * 2. `CounterCliLlmAdapter.stream({ purpose: 'compaction' })` calls native `compactSession()`
 *    without injecting `<counter_tool_call>` or Counter's `COMPACTION_INSTRUCTION`.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { BasicCompactionEngine } from '../../../compaction/compaction-basic/src/index.ts'
import { apply as applyCompactCommand } from '../../../compaction/command-compact/src/index.ts'
import { contextPressureProjectionDefinition } from '../../../llm/token-meter/src/usage-projection.ts'
import type { CounterAcpPool } from '../src/counter-acp-session.ts'
import { CounterCliLlmAdapter } from '../src/counter-cli-llm-adapter.ts'

describe('Unified CLI vs API context & compaction ownership', () => {
  it('omits heuristic projectedTokens on cli: routes and keeps projectedTokens on API routes', () => {
    const cliEvents = [
      {
        seq: 0,
        type: 'request/header',
        data: { header: { config: { provider: 'cli:antigravity-cli', model: 'default' } } },
      },
      {
        seq: 1,
        type: 'request/context',
        data: { contextWindow: 400_000 },
      },
      {
        seq: 2,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(400) }] },
          stream: [],
          usage: { inputTokens: 98_200, outputTokens: 100 },
        },
      },
    ]

    let cliState = contextPressureProjectionDefinition.init()
    for (const ev of cliEvents) {
      cliState = contextPressureProjectionDefinition.apply(cliState, ev as never)
    }
    const cliView = contextPressureProjectionDefinition.wire.view(cliState)
    expect(cliView.provider).toBe('cli:antigravity-cli')
    expect(cliView.pressureTokens).toBeUndefined()
    expect(cliView.contextWindow).toBe(400_000)
    expect(cliView.projectedTokens).toBeUndefined()

    let apiState = contextPressureProjectionDefinition.init()
    for (const ev of [
      { ...cliEvents[0], data: { header: { config: { provider: 'openai', model: 'gpt-4o' } } } },
      cliEvents[1],
      cliEvents[2],
    ]) {
      apiState = contextPressureProjectionDefinition.apply(apiState, ev as never)
    }
    const apiView = contextPressureProjectionDefinition.wire.view(apiState)
    expect(apiView.provider).toBe('openai')
    expect(apiView.pressureTokens).toBe(98_200)
    expect(apiView.projectedTokens).toBeGreaterThanOrEqual(98_200)
  })

  it('uses counter/cli-binding.contextUsedTokens so cumulative turnUsage never inflates context meter and /compact drops it', () => {
    const events = [
      { seq: 0, type: 'request/header', data: { header: { config: { provider: 'cli:antigravity-cli', model: 'gemini-helium-high' } } } },
      { seq: 1, type: 'request/context', data: { contextWindow: 400_000 } },
      {
        seq: 2,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          stream: [],
          // Cumulative billed tokens across ~10 internal tool calls: 52,916 + 307,280 = 360,196 (90%!).
          usage: { inputTokens: 52_916, outputTokens: 5_230, cacheReadTokens: 307_280, totalTokens: 365_426 },
        },
      },
      // Real context window occupancy pushed by CLI `usage_update.used`.
      {
        seq: 3,
        type: 'counter/cli-binding',
        data: { provider: 'cli:antigravity-cli', cliSessionId: 's1', track: 'native-acp', lastSyncedSeq: 2, contextUsedTokens: 38_400, updatedAt: 1 },
      },
    ]

    let state = contextPressureProjectionDefinition.init()
    for (const ev of events) {
      state = contextPressureProjectionDefinition.apply(state, ev as never)
    }
    expect(contextPressureProjectionDefinition.wire.view(state).pressureTokens).toBe(38_400)

    // After `/compact`, updated binding drops pressureTokens immediately to post-compaction usage.
    state = contextPressureProjectionDefinition.apply(state, {
      seq: 4,
      type: 'counter/cli-binding',
      data: { provider: 'cli:antigravity-cli', cliSessionId: 's1', track: 'native-acp', lastSyncedSeq: 3, contextUsedTokens: 13_800, updatedAt: 2 },
    } as never)
    expect(contextPressureProjectionDefinition.wire.view(state).pressureTokens).toBe(13_800)

    // Real-world seq order (`session-c67bc553`): `counter/cli-binding` (seq 68: 84,767) arrives
    // BEFORE `assistant/message` (seq 69: cumulative 483,235). Must NEVER overwrite back to 100%!
    let ordered = contextPressureProjectionDefinition.init()
    for (const ev of [
      { seq: 0, type: 'request/header', data: { header: { config: { provider: 'cli:antigravity-cli', model: 'gemini-helium-high' } } } },
      { seq: 1, type: 'request/context', data: { contextWindow: 400_000 } },
      {
        seq: 68,
        type: 'counter/cli-binding',
        data: { provider: 'cli:antigravity-cli', cliSessionId: 's1', track: 'native-acp', lastSyncedSeq: 67, contextUsedTokens: 84_767, updatedAt: 3 },
      },
      {
        seq: 69,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
          stream: [],
          usage: { inputTokens: 79_678, outputTokens: 10_336, cacheReadTokens: 403_557, totalTokens: 493_571 },
        },
      },
    ]) {
      ordered = contextPressureProjectionDefinition.apply(ordered, ev as never)
    }
    expect(contextPressureProjectionDefinition.wire.view(ordered).pressureTokens).toBe(84_767)
  })

  it('routes purpose=compaction directly to warm ACP compactSession() without running prompt bridge', async () => {
    const compactSession = vi.fn(async () => ({
      stopReason: 'end_turn',
      text: 'Compacted via CLI',
      reasoning: '',
      usage: { inputTokens: 42_000, outputTokens: 50 },
    }))
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn', text: 'should not run', reasoning: '' }))
    const release = vi.fn(async () => undefined)
    const fakePool = {
      acquireExisting: vi.fn(() => ({
        session: { compactSession, prompt },
        reusedProcess: true,
        reusedSession: true,
        release,
      })),
    } as unknown as CounterAcpPool

    const dir = mkdtempSync(join(tmpdir(), 'counter-compact-cli-'))
    const fakeBin = join(dir, 'fake-acp')
    writeFileSync(fakeBin, '#!/bin/sh\necho "Available subcommands:"\necho "  acp  Start ACP"\n', 'utf8')
    chmodSync(fakeBin, 0o755)
    try {
      const adapter = new CounterCliLlmAdapter(() => [{
        id: 'antigravity-cli',
        name: 'Antigravity CLI',
        command: fakeBin,
        executablePath: fakeBin,
        version: null,
        modelQuery: '',
        usageQuery: '',
        models: ['default'],
      }], fakePool, { cursorFilePath: null })

      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'cli:antigravity-cli',
        model: 'default',
        sessionId: brandString<SessionId>('s-compact-1'),
        purpose: 'compaction',
        messages: [],
      })) {
        chunks.push(chunk)
      }

      expect(compactSession).toHaveBeenCalledTimes(1)
      expect(prompt).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledWith({ destroy: false })
      expect(chunks.some(c => c.type === 'text-delta' && c.text === 'Compacted via CLI')).toBe(true)
      expect(chunks.some(c => c.type === 'usage' && c.usage.inputTokens === 42_000)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes /compact straight through to CLI backend and keeps API route on compactNow()', async () => {
    const streamCalls: { provider: string; model: string; purpose?: string; text?: string }[] = []
    let streamReply = 'CLI compacted summary.'
    let streamUsage: number | undefined = 38_500

    const fakeCtx = {
      llm: {
        stream: async function* (opts: {
          provider: string
          model: string
          purpose?: string
          messages: readonly { role: string; content: readonly { type: string; text?: string }[] }[]
        }) {
          const text = opts.messages.flatMap(m => m.content).map(b => b.text ?? '').join(' ').trim()
          streamCalls.push({
            provider: opts.provider,
            model: opts.model,
            ...opts.purpose === undefined ? {} : { purpose: opts.purpose },
            ...text === '' ? {} : { text },
          })
          yield { type: 'text-delta', index: 0, text: streamReply }
          if (streamUsage !== undefined) {
            yield { type: 'usage', usage: { inputTokens: streamUsage, outputTokens: 10 } }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      sessionProjections: { register: () => ({}) },
      get: () => undefined,
      effect: () => undefined,
    }
    const engine = Object.create(BasicCompactionEngine.prototype) as BasicCompactionEngine
    ;(engine as unknown as { ctx: unknown }).ctx = fakeCtx

    const makeAgent = (provider: string, model: string) => ({
      session: { id: 'sess-cmd', requestHeader: () => ({ config: { provider, model } }) },
      model: { current: () => ({ provider, model }) },
      options: { provider, model },
      runMaintenance: <T>(fn: (sig: AbortSignal) => Promise<T>) => fn(new AbortController().signal),
    })

    let registeredHandler: ((inv: {
      agent: unknown
      signal: AbortSignal
      commandId: string
      rawInput: string
    }) => Promise<{ kind: string; text: string }>) | undefined
    const compactNow = vi.fn(async () => null)
    const cmdCtx = {
      compaction: {
        compactCliPassthrough: (agent: never, signal: AbortSignal, args?: string) => engine.compactCliPassthrough(agent, signal, args),
        compactNow,
      },
      commands: {
        register: (def: { handler: typeof registeredHandler }) => {
          registeredHandler = def.handler
          return () => undefined
        },
      },
      effect: (fn: () => Generator) => {
        const gen = fn()
        while (!gen.next().done) { /* register */ }
      },
    }
    applyCompactCommand(cmdCtx as never)
    if (registeredHandler === undefined) throw new Error('expected /compact command handler')

    // CLI route with optional args: passes straight through and reports real CLI reply + token usage.
    const cliOk = await registeredHandler({
      agent: makeAgent('cli:agy', 'gemini-pro'),
      signal: new AbortController().signal,
      commandId: 'cmd-1',
      rawInput: 'keep auth decisions',
    })
    expect(cliOk).toEqual({
      kind: 'success',
      text: 'CLI compacted summary. (CLI context: ~38.5K tokens)',
    })
    expect(compactNow).not.toHaveBeenCalled()
    expect(streamCalls[0]).toEqual({
      provider: 'cli:agy',
      model: 'gemini-pro',
      purpose: 'compaction',
      text: 'keep auth decisions',
    })

    // CLI route with no active/resumable session: returns error instead of "No compactable history yet."
    streamReply = 'No active CLI session to compact.'
    streamUsage = undefined
    const cliErr = await registeredHandler({
      agent: makeAgent('cli:agy', 'gemini-pro'),
      signal: new AbortController().signal,
      commandId: 'cmd-2',
      rawInput: '',
    })
    expect(cliErr).toEqual({
      kind: 'error',
      text: 'No active CLI session to compact.',
    })
    expect(compactNow).not.toHaveBeenCalled()

    // API route: returns null from passthrough and runs Counter's normal compactNow().
    const apiRes = await registeredHandler({
      agent: makeAgent('openai', 'gpt-4o'),
      signal: new AbortController().signal,
      commandId: 'cmd-3',
      rawInput: '',
    })
    expect(apiRes).toEqual({ kind: 'success', text: 'No compactable history yet.' })
    expect(compactNow).toHaveBeenCalledTimes(1)
  })
})
