/**
 * End-to-end resilience test for Counter's unified CLI adapter:
 * Live cross-process `session/resume` continuity on local `agy acp`:
 * kills pool #1 completely, spawns brand-new pool #2 + adapter #2, restores the persisted
 * `acpSessionId` from disk, sends ONLY Turn 2, verifies protocol resume and recall without prompt replay.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CounterAcpPool, CounterAcpSession } from '../src/counter-acp-session.ts'
import { resolveCliExecutable } from '../src/counter-cli-detect.ts'
import { CounterCliLlmAdapter } from '../src/counter-cli-llm-adapter.ts'

describe('Counter ACP CLI resilience', () => {
  it.skipIf(resolveCliExecutable('agy') === null)('@live-cli persists acpSessionId and restores context across full process kill/restart via session/resume', async () => {
    const agyPath = resolveCliExecutable('agy')
    if (agyPath === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-acp-persist-'))
    const cursorFile = join(dir, 'counter-acp-sessions.json')
    const sources = [{
      id: 'antigravity-cli',
      name: 'Antigravity CLI',
      command: agyPath,
      executablePath: agyPath,
      version: null,
      modelQuery: 'models',
      usageQuery: 'usage',
      models: ['default'],
    }]
    const sessionId = brandString<SessionId>(`persist-${Date.now()}`)

    // Generation 1: create session, memorize token, then completely dispose/kill pool #1.
    const pool1 = new CounterAcpPool()
    const adapter1 = new CounterCliLlmAdapter(() => sources, pool1, { cursorFilePath: cursorFile })
    let t1 = ''
    for await (const chunk of adapter1.stream({
      provider: 'cli:antigravity-cli',
      model: 'gemini-helium-medium',
      sessionId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Remember exact token FALCON-88. Reply: OK1' }] }],
    })) {
      if (chunk.type === 'text-delta') t1 += chunk.text
    }
    await pool1.disposeAll()
    expect(t1).toContain('OK1')

    // Generation 2: brand-new pool #2 + adapter #2 -> must resume via session/resume with cached context.
    const pool2 = new CounterAcpPool()
    const adapter2 = new CounterCliLlmAdapter(() => sources, pool2, { cursorFilePath: cursorFile })
    let t2 = ''
    // Cache hits depend on the provider. Verify the resumed lease and actual outgoing delta instead.
    const acquired = vi.spyOn(pool2, 'acquire')
    const prompts = vi.spyOn(CounterAcpSession.prototype, 'prompt')
    for await (const chunk of adapter2.stream({
      provider: 'cli:antigravity-cli',
      model: 'gemini-helium-medium',
      sessionId,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Remember exact token FALCON-88. Reply: OK1' }] },
        { role: 'assistant', content: [{ type: 'text', text: t1.trim() }] },
        { role: 'user', content: [{ type: 'text', text: 'What exact token did I ask you to remember? Reply with token only.' }] },
      ],
    })) {
      if (chunk.type === 'text-delta') t2 += chunk.text
    }
    await pool2.disposeAll()
    rmSync(dir, { recursive: true, force: true })

    expect(t2).toContain('FALCON-88')
    const lease = await (acquired.mock.results[0]?.value as ReturnType<CounterAcpPool['acquire']> | undefined)
    expect(lease?.resumedFromDisk).toBe(true)
    expect(lease?.session.sessionId).toBe(acquired.mock.calls[0]?.[0].resumeSessionId)
    const sent = JSON.stringify(prompts.mock.calls.map(call => call[0]))
    prompts.mockRestore()
    expect(sent).toContain('What exact token')
    expect(sent).not.toContain('FALCON-88')
  }, 90_000)
})
