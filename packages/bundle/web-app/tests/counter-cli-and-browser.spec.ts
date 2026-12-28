/**
 * Verification tests for Counter's unified ACP CLI adapter:
 * 1. CLI default context window = 1,000,000 (1M) + per-source `contextWindow` override.
 * 2. Flow soft-cap + `compaction-basic` `resolveCompactSpec` math with 1M CLI window.
 * 3. `extractAcpTokenUsage()` handling direct turnUsage and `usage_update._meta.antigravity.turnUsage`.
 * 4. Live 2-turn `CounterCliLlmAdapter.stream()` over shared `CounterAcpPool` against `agy acp`:
 *    verifies warm process/session reuse, real single-turn usage, and zero `</USER_REQUEST>` /
 *    `<SYSTEM_MESSAGE>` server-restart leakage.
 */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, TokenUsage } from '@deepseek-ai/dsh-llm'
import { resolveCompactSpec } from '../../../compaction/compaction-basic/src/config.ts'
import { CounterAcpPool } from '../src/counter-acp-session.ts'
import { resolveCliExecutable } from '../src/counter-cli-detect.ts'
import {
  CounterCliLlmAdapter,
  DEFAULT_CLI_CONTEXT_WINDOW,
  extractAcpTokenUsage,
  mainCliAcpTaskKey,
} from '../src/counter-cli-llm-adapter.ts'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostCliModelSourceConfig } from '../src/counter-quota-service.ts'

describe('CLI context window (1M default & per-source override)', () => {
  it('defaults CLI models to 1,000,000 tokens and honors explicit source.contextWindow', async () => {
    const sources: HostCliModelSourceConfig[] = [
      {
        id: 'default-cli',
        name: 'Default CLI',
        command: 'nonexistent-cli-for-unit-test',
        executablePath: 'nonexistent-cli-for-unit-test',
        version: null,
        modelQuery: '',
        usageQuery: '',
        models: ['m-default'],
      },
      {
        id: 'custom-window-cli',
        name: 'Custom Window CLI',
        command: 'nonexistent-cli-for-unit-test',
        executablePath: 'nonexistent-cli-for-unit-test',
        version: null,
        modelQuery: '',
        usageQuery: '',
        models: ['m-500k'],
        contextWindow: 500_000,
      },
    ]
    const adapter = new CounterCliLlmAdapter(() => sources)

    expect(DEFAULT_CLI_CONTEXT_WINDOW).toBe(1_000_000)

    const defaultModels = await adapter.listModels('cli:default-cli')
    expect(defaultModels[0]?.context?.contextWindow).toBe(1_000_000)
    const defaultResolved = await adapter.resolveModel('cli:default-cli', 'm-default')
    expect(defaultResolved.context?.contextWindow).toBe(1_000_000)

    const customModels = await adapter.listModels('cli:custom-window-cli')
    expect(customModels[0]?.context?.contextWindow).toBe(500_000)
    const customResolved = await adapter.resolveModel('cli:custom-window-cli', 'm-500k')
    expect(customResolved.context?.contextWindow).toBe(500_000)
  })

  it('unlocks Flow soft caps (300K / 500K / 1M) instead of clamping at 126.3K', () => {
    const modelWindow = DEFAULT_CLI_CONTEXT_WINDOW
    const rawReserved = 8_192
    const baseHeadroom = 65_536

    const computeThreshold = (userCap: number | undefined, ratio: number): number => {
      const effectiveWindow = userCap === undefined ? modelWindow : Math.min(modelWindow, userCap)
      const physicalSlack = Math.max(0, modelWindow - effectiveWindow)
      const effectiveReserved = Math.max(0, rawReserved - physicalSlack)
      const remainingSlack = Math.max(0, physicalSlack - rawReserved)
      const headroomTokens = Math.max(0, baseHeadroom - remainingSlack)
      return resolveCompactSpec(
        {
          target: { provider: 'cli:antigravity-cli', model: 'test' },
          thresholdRatio: ratio,
          headroomTokens,
          retainRatio: 0.16,
          maxTokens: headroomTokens || 8_192,
          compactionRetries: 1,
          maxOverflowRetries: 1,
        },
        effectiveWindow,
        effectiveReserved,
      ).thresholdTokens
    }

    expect(computeThreshold(300_000, 0.9)).toBe(270_000)
    expect(computeThreshold(500_000, 0.8)).toBe(400_000)
    expect(computeThreshold(undefined, 0.9)).toBe(900_000)
    expect(computeThreshold(undefined, 0.8)).toBe(800_000)
  })
})

describe('Unified CounterAcpPool CLI adapter', () => {
  it('extracts real single-turn usage from both ACP usage_update and turn.usage shapes', () => {
    const fromUpdate = extractAcpTokenUsage({
      sessionUpdate: 'usage_update',
      used: 12744,
      size: 1048576,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 2298,
            outputTokens: 26,
            cachedReadTokens: 10420,
            cachedWriteTokens: 10,
            thoughtTokens: 23,
            totalTokens: 12744,
          },
        },
      },
    })
    expect(fromUpdate).toMatchObject({
      inputTokens: 2298,
      outputTokens: 26,
      cacheReadTokens: 10420,
      cacheWriteTokens: 10,
      reasoningTokens: 23,
      totalTokens: 12744,
    })

    const fromTurn = extractAcpTokenUsage({
      inputTokens: 12615,
      outputTokens: 26,
      cachedReadTokens: 0,
      thoughtTokens: 23,
      totalTokens: 12641,
    })
    expect(fromTurn).toMatchObject({
      inputTokens: 12615,
      outputTokens: 26,
      cacheReadTokens: 0,
      reasoningTokens: 23,
      totalTokens: 12641,
    })
  })

  it.skipIf(resolveCliExecutable('agy') === null)('@live-cli runs 2 live agy turns over the shared CounterAcpPool with accurate usage and zero leaked tags', async () => {
    const agyPath = resolveCliExecutable('agy')
    if (agyPath === null) return

    const pool = new CounterAcpPool()
    const adapter = new CounterCliLlmAdapter(() => [{
      id: 'antigravity-cli',
      name: 'Antigravity CLI',
      command: agyPath,
      executablePath: agyPath,
      version: null,
      modelQuery: 'models',
      usageQuery: 'usage',
      models: ['default'],
    }], pool)
    const sessionId = brandString<SessionId>(`counter-acp-live-${Date.now()}`)

    const runTurn = async (messages: Array<{ role: 'user' | 'assistant'; content: Array<{ type: 'text'; text: string }> }>) => {
      let text = ''
      let usage: TokenUsage | undefined
      for await (const chunk of adapter.stream({
        provider: 'cli:antigravity-cli',
        model: 'gemini-helium-medium',
        sessionId,
        messages,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'usage') usage = chunk.usage
      }
      const pressure = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
      return { text: text.trim(), usage, pressure }
    }

    try {
      const t1 = await runTurn([
        { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: LIVE1' }] },
      ])
      expect(t1.text).toContain('LIVE1')
      expect(t1.text).not.toContain('</USER_REQUEST>')
      expect(t1.text).not.toContain('<SYSTEM_MESSAGE>')
      expect(t1.pressure).toBeGreaterThan(0)

      const t2 = await runTurn([
        { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: LIVE1' }] },
        { role: 'assistant', content: [{ type: 'text', text: t1.text }] },
        { role: 'user', content: [{ type: 'text', text: 'Reply with exactly: LIVE2' }] },
      ])
      expect(t2.text).toContain('LIVE2')
      expect(t2.text).not.toContain('</USER_REQUEST>')
      expect(t2.text).not.toContain('<SYSTEM_MESSAGE>')
      expect(t2.pressure).toBeGreaterThan(0)
      expect(t2.pressure).toBeLessThan(t1.pressure + 5_000)
    } finally {
      await pool.disposeAll()
    }
  }, 60_000)

  it.skipIf(resolveCliExecutable('agy') === null)('@live-cli keeps taskKey stable across model switches and preserves warm multi-session + native fork + summary', async () => {
    expect(mainCliAcpTaskKey('s1', 'cli:antigravity-cli')).toBe('s1::cli:antigravity-cli')

    const agyPath = resolveCliExecutable('agy')
    if (agyPath === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-acp-pool-v2-'))
    const wt = join(dir, 'wt')
    mkdirSync(wt)
    const pool = new CounterAcpPool()
    try {
      // 1) Warm session A remembers SECRET-91
      const leaseA1 = await pool.acquire({ executablePath: agyPath, cwd: dir, model: 'gemini-helium-medium', taskKey: 'task-a' })
      await leaseA1.session.prompt('Remember exact token SECRET-91. Reply: OKA')
      await leaseA1.release()

      // 2) Distinct session B inside SAME process MUST NOT close A!
      const leaseB = await pool.acquire({ executablePath: agyPath, cwd: dir, model: 'gemini-helium-medium', taskKey: 'task-b' })
      expect(leaseB.reusedProcess).toBe(true)
      expect(leaseB.reusedSession).toBe(false)
      await leaseB.session.prompt('Reply: OKB')
      await leaseB.release()

      // 3) Native fork from warm A onto separate worktree cwd inherits SECRET-91
      const forkedLease = await pool.forkFromTask('task-a', { cwd: wt, childTaskKey: 'task-a-fork' })
      expect(forkedLease).toBeDefined()
      const forkedTurn = await forkedLease!.session.prompt('What exact token did I ask you to remember? Reply with token only.')
      expect(forkedTurn.text).toContain('SECRET-91')
      await forkedLease!.release()

      // 4) Switch back to A via acquireExisting() & extract hot handoff summary!
      const existingA = pool.acquireExisting('task-a')
      expect(existingA).toBeDefined()
      const summary = await existingA!.session.extractHandoffSummary('continue work')
      expect(summary).toContain('SECRET-91')
      await existingA!.release()
    } finally {
      await pool.disposeAll()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)
})
