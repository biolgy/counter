/**
 * Live 4th-CLI E2E acceptance test using locally installed `opencode` (standard ACP v1).
 * Skips cleanly on machines where OpenCode is not installed.
 * Exercises template installation, model discovery, quota honesty (`usageSupported: false`),
 * loopback HTTP MCP attachment, live turn streaming (free model), `resolveModel` enrichment,
 * native `session/fork`, cold `session/resume`, and temporary session cleanup.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CounterAcpSession } from '../src/counter-acp-session.ts'
import { detectInstalledClis, resolveCliExecutable, validateAndSaveCustomCli } from '../src/counter-cli-detect.ts'
import type { CliBindingRecord } from '../src/counter-cli-driver.ts'
import { CounterCliLlmAdapter, mainCliAcpTaskKey } from '../src/counter-cli-llm-adapter.ts'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'
import { CounterQuotaService } from '../src/counter-quota-service.ts'

const OPENCODE_BIN = resolveCliExecutable('opencode')
  ?? [join(homedir(), '.opencode/bin/opencode')].find(p => existsSync(p))
  ?? null
const FREE_MODEL = 'opencode/deepseek-v4.1-flash-free'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function deleteOpencodeSessions(executablePath: string, cwd: string, sessionIds: readonly string[]): Promise<void> {
  const ids = [...new Set(sessionIds.filter(Boolean))]
  if (ids.length === 0) return
  await new Promise<void>((resolve) => {
    const proc = spawn(executablePath, ['acp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let remaining = ids.length
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM') } catch { /* ignore */ }
      resolve()
    }, 8_000)
    timer.unref()
    const done = (): void => {
      clearTimeout(timer)
      try { proc.kill('SIGTERM') } catch { /* ignore */ }
      resolve()
    }
    proc.on('error', done)
    proc.on('exit', done)
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buf += chunk
      let idx: number
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('{')) continue
        try {
          const msg = JSON.parse(line) as { id?: unknown }
          if (msg.id === 1) {
            for (let i = 0; i < ids.length; i += 1) {
              proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10 + i, method: 'session/delete', params: { sessionId: ids[i] } })}\n`)
            }
          } else if (typeof msg.id === 'number' && msg.id >= 10) {
            remaining -= 1
            if (remaining <= 0) done()
          }
        } catch { /* ignore */ }
      }
    })
    proc.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'counter-cleanup', version: '0.1.0' } },
    })}\n`)
  })
}

it.skipIf(!OPENCODE_BIN)('@live-cli connects live OpenCode via declarative ACP v1 template with loopback MCP, fork, and cold resume', async () => {
  const binary = OPENCODE_BIN!
  const runtimeDir = mkdtempSync(join(tmpdir(), 'counter-opencode-e2e-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'counter-opencode-proj-'))
  roots.push(runtimeDir, projectDir)
  vi.stubEnv('COUNTER_RUNTIME_HOME', runtimeDir)

  const quotaService = new CounterQuotaService({
    extrasFilePath: join(runtimeDir, 'hub.json'),
    cacheFilePath: join(runtimeDir, 'quota.json'),
  })
  const tpl = {
    schemaVersion: 1,
    id: 'opencode-cli',
    name: 'OpenCode CLI',
    binary,
    versionArgs: ['--version'],
    launchArgs: ['acp'],
    protocol: 'acp-stdio',
    verified: false,
    capabilities: {
      usageSupported: false,
      nativeTools: true,
      httpMcp: true,
      systemPromptAppend: false,
      images: true,
    },
    discovery: {
      models: { mode: 'subcommand', args: ['models'], format: 'text' },
      usage: { mode: 'subcommand', query: '' },
    },
    operations: {
      fork: { mode: 'acp-native', rpcMethod: 'session/fork' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'slash-command', command: '/compact' },
      setModel: { mode: 'rpc-method', rpcMethod: 'session/set_config_option' },
      setEffort: { mode: 'rpc-method', rpcMethod: 'session/set_config_option' },
    },
    mcp: { mode: 'acp-capability' },
  }

  const saved = await validateAndSaveCustomCli(quotaService, {
    name: tpl.name,
    command: binary,
    templateJson: JSON.stringify(tpl),
  })
  expect(saved.ok).toBe(true)
  if (saved.ok) {
    expect(saved.source.version).toMatch(/^opencode\s+v?\d/iu)
    expect(saved.source.models).toContain(FREE_MODEL)
  }
  const detected = (await detectInstalledClis()).find(t => t.id === tpl.id)
  expect(detected).toMatchObject({ origin: 'custom', usageSupported: false })
  expect(await quotaService.refreshAll(true)).toEqual([])

  const store = new CounterProjectStore(join(runtimeDir, 'counter.db'))
  const project = store.ensureProjectByRoot(projectDir)
  const { registry, handler } = createCounterMcpServer(store)
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  const mcpUrl = `http://127.0.0.1:${String(port)}/api/counter/mcp`

  const bindings: CliBindingRecord[] = []
  const provider = `cli:${tpl.id}`
  const sessionKey = 'sess-opencode'
  const adapter = new CounterCliLlmAdapter(() => quotaService.getExtras().cliSources, undefined, {
    cursorFilePath: null,
    nativeAcpBridge: {
      mcpRegistry: registry,
      getMcpUrl: () => mcpUrl,
      resolveSession: () => ({
        cwd: projectDir,
        projectId: project.id,
        roleId: 'main',
        origin: 'main',
        modeId: 'auto',
      }),
      writeCliBinding: (_sid, binding) => { bindings.push(binding) },
      getSessionHeadSeq: () => 1,
    },
  })

  const createdSessionIds: string[] = []
  try {
    let text = ''
    let sawUsage = false
    for await (const chunk of adapter.stream({
      provider,
      model: FREE_MODEL,
      reasoningEffort: brandString('low'),
      sessionId: brandString<SessionId>(sessionKey),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with only the single word PONG.' }] }],
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'usage') sawUsage = true
    }
    expect(text.toUpperCase()).toContain('PONG')
    expect(sawUsage).toBe(true)

    const parentSessionId = bindings.at(-1)?.cliSessionId ?? ''
    expect(parentSessionId).not.toBe('')
    expect(bindings.at(-1)?.track).toBe('native-acp')
    createdSessionIds.push(parentSessionId)

    const diag = registry.getDiagnostics(sessionKey)
    expect(diag).toHaveLength(1)
    expect(diag[0]?.negotiatedProtocolVersion).toBe('2025-11-25')
    expect(diag[0]?.toolCount).toBeGreaterThan(0)
    const timeline = registry.getTimeline(sessionKey)
    expect(timeline.some(e => e.method === 'initialize')).toBe(true)
    expect(timeline.some(e => e.method === 'tools/list')).toBe(true)

    const caps = await adapter.listCapabilities()
    const opencodeCap = caps.find(c => c.providerId === provider)
    expect(opencodeCap).toMatchObject({
      transport: 'acp-stdio',
      mcpHttp: true,
      imagePrompt: true,
      sessionFork: true,
      sessionResume: true,
    })
    expect((opencodeCap?.availableModels?.length ?? 0)).toBeGreaterThan(0)
    expect((opencodeCap?.availableModes?.length ?? 0)).toBeGreaterThan(0)
    expect((opencodeCap?.availableCommands?.length ?? 0)).toBeGreaterThan(0)

    const resolved = await adapter.resolveModel(provider, FREE_MODEL)
    expect(resolved.name).toContain('DeepSeek')
    expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(expect.arrayContaining(['low', 'high']))

    const forked = await adapter.cliHub.forkFromTask(provider, mainCliAcpTaskKey(sessionKey, provider), { cwd: projectDir })
    expect(forked.mode).toBe('native-fork')
    expect(forked.sessionId).toBeTruthy()
    expect(forked.sessionId).not.toBe(parentSessionId)
    if (forked.sessionId) createdSessionIds.push(forked.sessionId)

    // Dispose warm process and verify cold session/resume restores the exact parent session.
    await adapter.cliHub.disposeAll()
    const resumed = await CounterAcpSession.open({
      executablePath: binary,
      args: ['acp'],
      cwd: projectDir,
      resumeSessionId: parentSessionId,
    })
    try {
      expect(resumed.wasResumed).toBe(true)
      expect(resumed.sessionId).toBe(parentSessionId)
    } finally {
      await resumed.dispose()
    }
  } finally {
    await adapter.cliHub.disposeAll()
    await deleteOpencodeSessions(binary, projectDir, createdSessionIds)
    server.close()
    registry.dispose()
    store.close()
  }
}, 60_000)
