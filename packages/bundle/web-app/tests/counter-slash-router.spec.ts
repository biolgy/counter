/**
 * Phase 3 (§03) acceptance tests:
 * - Source-preserving unified slash routing and same-name disambiguation.
 * - Zero-lookup targeted Counter tool/plugin directives.
 * - Leading advertised CLI slash command preservation at character 0.
 * - Session-isolated ACP command catalogs & update notifications.
 * - Unified MCP authorization gate and `plugin`-scoped `counter_plugin_list`.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { CounterAcpPool, type AcpAdvertisedCommand } from '../src/counter-acp-session.ts'
import { assembleCliPromptText } from '../src/counter-cli-llm-adapter.ts'
import { authorizeMcpHostToolCall } from '../src/counter-flow-service.ts'
import { createCounterMcpServer, type CounterMcpSessionGrant } from '../src/counter-mcp-server.ts'
import {
  buildUnifiedSlashCatalog,
  deriveExtensionIdFromToolName,
  resolveSlashSelection,
} from '../src/counter-slash-router.ts'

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
  const res = {
    writeHead: () => res,
    end: (chunk?: string | Buffer) => { rawBody += chunk ? String(chunk) : '' },
  } as unknown as ServerResponse

  await handler(req, res)
  return JSON.parse(rawBody) as Record<string, unknown>
}

function makeGrant(overrides: Partial<CounterMcpSessionGrant> = {}): CounterMcpSessionGrant {
  return {
    projectId: 'proj-1',
    roleId: 'main',
    sessionId: 'sess-1',
    origin: 'main',
    allowedAtlasOps: [],
    capabilities: new Set(),
    createdAt: 0,
    ...overrides,
  }
}

describe('Phase 3 unified slash routing', () => {
  it('disambiguates same-name /review entries by owner without cross-owner fallback', () => {
    const catalog = buildUnifiedSlashCatalog({
      activeProvider: 'cli:mock',
      catalogRevision: 3,
      cliCommands: [
        { name: 'review', description: 'Native CLI review', provider: 'cli:mock' },
        { name: 'compact', description: 'Should be excluded', provider: 'cli:mock' },
      ],
      pluginTools: [
        { name: 'review', description: 'Team review workflow', extensionId: 'team' },
        { name: 'mcp__github__list_issues', description: 'List GitHub issues' },
        { name: 'mcp__github__create_pr', description: 'Open pull request' },
      ],
    })

    expect(catalog.entries.some(e => e.owner === 'cli' && e.name === 'compact')).toBe(false)
    expect(deriveExtensionIdFromToolName('mcp__github__list_issues')).toBe('github')
    expect(deriveExtensionIdFromToolName('team_review:run')).toBe('team_review')
    expect(deriveExtensionIdFromToolName('linear_create_issue')).toBe('linear')

    const cliResolved = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'cli',
        kind: 'cli-command',
        provider: 'cli:mock',
        actionId: 'review',
      },
      activeProvider: 'cli:mock',
      catalogRevision: catalog.catalogRevision,
      entries: catalog.entries,
    })
    expect(cliResolved).toEqual(expect.objectContaining({
      ok: true,
      mode: 'cli-native',
      serializedText: '/review',
    }))

    const counterResolved = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'counter',
        kind: 'counter-tool',
        extensionId: 'team',
        actionId: 'review',
      },
      activeProvider: 'cli:mock',
      catalogRevision: catalog.catalogRevision,
      entries: catalog.entries,
      getToolSchema: name => name === 'review'
        ? { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] }
        : undefined,
    })
    expect(counterResolved.ok).toBe(true)
    if (counterResolved.ok) {
      expect(counterResolved.mode).toBe('counter-tool')
      expect(counterResolved.serializedText).toContain('counter_plugin_call({ name: "review"')
      expect(counterResolved.serializedText).toContain('without running counter_plugin_list')
      expect(counterResolved.serializedText).toContain('"target"')
    }
  })

  it('targets a single plugin scope without scanning other plugins', () => {
    const catalog = buildUnifiedSlashCatalog({
      activeProvider: 'cli:mock',
      catalogRevision: 1,
      cliCommands: [],
      pluginTools: [
        { name: 'mcp__github__list_issues', description: 'List issues' },
        { name: 'mcp__github__create_pr', description: 'Create PR' },
        { name: 'linear_create_issue', description: 'Create Linear issue' },
      ],
    })
    const pluginEntry = catalog.entries.find(e => e.kind === 'counter-plugin' && e.actionId === 'github')
    expect(pluginEntry?.toolNames).toEqual(['mcp__github__list_issues', 'mcp__github__create_pr'])
    expect(catalog.entries.some(e => e.kind === 'counter-plugin' && e.actionId === 'linear')).toBe(false)

    const resolved = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'counter',
        kind: 'counter-plugin',
        extensionId: 'github',
        actionId: 'github',
      },
      activeProvider: 'cli:mock',
      catalogRevision: 1,
      entries: catalog.entries,
    })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.mode).toBe('counter-plugin')
      expect(resolved.serializedText).toContain('counter_plugin_list({ plugin: "github", includeSchema: true })')
      expect(resolved.serializedText).toContain('mcp__github__list_issues, mcp__github__create_pr')
      expect(resolved.serializedText).not.toContain('linear_create_issue')
    }
  })

  it('fails loudly on switched provider, removed plugin/tool, or invalid scope', () => {
    const catalog = buildUnifiedSlashCatalog({
      activeProvider: 'cli:other',
      catalogRevision: 2,
      cliCommands: [{ name: 'review', provider: 'cli:other' }],
      pluginTools: [{ name: 'review', extensionId: 'team' }],
    })

    const switched = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'cli',
        kind: 'cli-command',
        provider: 'cli:mock',
        actionId: 'review',
      },
      activeProvider: 'cli:other',
      catalogRevision: 2,
      entries: catalog.entries,
    })
    expect(switched).toEqual(expect.objectContaining({ ok: false, code: 'provider_changed' }))

    const missingTool = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'counter',
        kind: 'counter-tool',
        extensionId: 'deleted_ext',
        actionId: 'review',
      },
      activeProvider: 'cli:other',
      catalogRevision: 2,
      entries: catalog.entries,
    })
    expect(missingTool).toEqual(expect.objectContaining({ ok: false, code: 'not_found' }))

    const missingPlugin = resolveSlashSelection({
      selection: {
        scope: 'current-session',
        owner: 'counter',
        kind: 'counter-plugin',
        actionId: 'deleted_ext',
      },
      activeProvider: 'cli:other',
      catalogRevision: 2,
      entries: catalog.entries,
    })
    expect(missingPlugin).toEqual(expect.objectContaining({ ok: false, code: 'not_found' }))

    const badScope = resolveSlashSelection({
      selection: {
        scope: 'global' as 'current-session',
        owner: 'cli',
        kind: 'cli-command',
        provider: 'cli:other',
        actionId: 'review',
      },
      activeProvider: 'cli:other',
      catalogRevision: 2,
      entries: catalog.entries,
    })
    expect(badScope).toEqual(expect.objectContaining({ ok: false, code: 'invalid_scope' }))
  })

  it('keeps leading advertised CLI slash commands at character index 0 during replay', () => {
    const prompt = assembleCliPromptText({
      rawTranscript: 'User:\n/review src/a.ts\nCheck edge cases',
      latestUserText: '/review src/a.ts\nCheck edge cases',
      canSendDelta: false,
      prependSystemInstructions: 'SYSTEM RULES',
      advertisedCommands: ['review', 'goal'],
    })
    expect(prompt.startsWith('/review src/a.ts')).toBe(true)
    expect(prompt).toContain('<counter_system_instructions>\nSYSTEM RULES\n</counter_system_instructions>')
    expect(prompt).toContain('Check edge cases')

    const nonCommand = assembleCliPromptText({
      rawTranscript: '/unknown src/a.ts',
      latestUserText: '/unknown src/a.ts',
      canSendDelta: false,
      prependSystemInstructions: 'SYSTEM RULES',
      advertisedCommands: ['review'],
    })
    expect(nonCommand.startsWith('<counter_system_instructions>')).toBe(true)
  })

  it('keeps advertised commands isolated per logical session on one shared ACP binary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-slash-acp-'))
    const scriptPath = join(dir, 'mock-acp.mjs')
    writeFileSync(scriptPath, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
let seq = 0
const rl = createInterface({ input: process.stdin })
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n') }
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } })
    return
  }
  if (msg.method === 'session/new') {
    seq += 1
    const sid = 'sess-' + seq
    const cmds = seq === 1
      ? [{ name: 'alpha-only', description: 'Session A cmd' }]
      : [{ name: 'beta-only', description: 'Session B cmd' }]
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: cmds } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
    return
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)
    chmodSync(scriptPath, 0o755)

    const pool = new CounterAcpPool(60_000)
    const updates: Array<{ readonly sid: string; readonly cmds: readonly AcpAdvertisedCommand[] }> = []
    pool.setCommandsUpdatedListener((sid, cmds) => {
      updates.push({ sid, cmds })
    })
    try {
      const leaseA = await pool.acquire({ executablePath: scriptPath, args: [], cwd: dir, taskKey: 'main:a:cli:mock' })
      await leaseA.release()
      const leaseB = await pool.acquire({ executablePath: scriptPath, args: [], cwd: dir, taskKey: 'main:b:cli:mock' })
      await leaseB.release()
      await vi.waitFor(() => { expect(updates).toHaveLength(2) })

      expect(pool.getTaskCommands('main:a:cli:mock').map(c => c.name)).toEqual(['alpha-only'])
      expect(pool.getTaskCommands('main:b:cli:mock').map(c => c.name)).toEqual(['beta-only'])
      expect(updates.map(u => u.sid)).toEqual(['sess-1', 'sess-2'])
    } finally {
      await pool.disposeAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces unified MCP tool authorization and filters counter_plugin_list by plugin', async () => {
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'bash', via: 'direct' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'read', via: 'plugin-gateway' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant({ roleId: 'atlas' }), name: 'mcp__github__list_issues', via: 'plugin-gateway' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant({ origin: 'subagent' }), name: 'subagent', via: 'direct' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant({ origin: 'subagent' }), name: 'switch_role', via: 'direct' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'flow_read', via: 'plugin-gateway' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'run_command', via: 'plugin-gateway' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'run_command', via: 'direct', sessionMode: 'plan' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant: makeGrant(), name: 'mcp__github__list_issues', via: 'plugin-gateway' }).allowed).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), 'counter-slash-mcp-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const recordedCalls: Array<{ readonly name: string; readonly via: string | undefined }> = []
      const catalogItems = [
        { name: 'mcp__github__list_issues', extensionId: 'github', summary: 'List issues' },
        { name: 'linear_create_issue', extensionId: 'linear', summary: 'Create issue' },
      ]
      const { registry, handler } = createCounterMcpServer(store, {
        hostToolBridge: {
          listExtraTools: () => [],
          listPluginCatalog: (_grant, opts) => catalogItems.filter(item => opts?.plugin === undefined || item.extensionId === opts.plugin),
          async callExtraTool(_grant, name, _args, _onTerminalJob, via) {
            recordedCalls.push({ name, via })
            if (name === 'mcp__github__list_issues') return { content: [{ type: 'text', text: 'ok:github' }] }
            return undefined
          },
        },
      })
      const token = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 'sess-mcp' })
      const listed = await invokeMcp(handler, token, 'tools/call', {
        name: 'counter_plugin_list',
        arguments: { plugin: 'github' },
      })
      const listedPayload = JSON.parse(((listed['result'] as { content: Array<{ text: string }> }).content[0]?.text) ?? '{}') as {
        readonly count: number
        readonly tools: ReadonlyArray<{ readonly name: string }>
      }
      expect(listedPayload.count).toBe(1)
      expect(listedPayload.tools.map(t => t.name)).toEqual(['mcp__github__list_issues'])

      await invokeMcp(handler, token, 'tools/call', {
        name: 'counter_plugin_call',
        arguments: { name: 'mcp__github__list_issues', args: {} },
      })
      await invokeMcp(handler, token, 'tools/call', {
        name: 'mcp__github__list_issues',
        arguments: {},
      })
      expect(recordedCalls).toEqual([
        { name: 'mcp__github__list_issues', via: 'plugin-gateway' },
        { name: 'mcp__github__list_issues', via: 'direct' },
      ])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
