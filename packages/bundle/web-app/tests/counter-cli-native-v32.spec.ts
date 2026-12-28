/**
 * Counter v3.2 Native CLI Dual-Track integration tests:
 * 1. Track A routing (real cwd, session-lifetime Bearer MCP token reused across turns,
 *    revoked strictly on `onDisposeSession`, no XML tool bridge,
 *    `tool_call` forwarded to `onToolUpdate`, `modeId` propagated).
 * 2. `CounterMcpHostToolBridge`: merges live Host tools in `tools/list`, dispatches `tools/call`,
 *    deduplicates built-in names.
 * 3. Compaction path resets persisted cursor and honors `compactSpec`.
 * 4. Atomic schema-v2 cursor store + legacy flat v1 cursor migration.
 * 5. Live `agy acp` smoke test verifying real cwd, negotiated metadata/models/modes,
 *    and `resolveModel()` enrichment.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore, COUNTER_ATLAS_CAPABILITIES, COUNTER_MAIN_CAPABILITIES, type FlowRoleRecord } from '@counter/project'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CounterAcpPool, CounterAcpSession, type AcpPermissionRequest, type AcpSessionUpdate, type PooledAcpLease } from '../src/counter-acp-session.ts'
import { resolveCliExecutable } from '../src/counter-cli-detect.ts'
import {
  findLatestCliBinding,
  toCliToolEventRecord,
  toDeniedToolEventRecord,
} from '../src/counter-acp-turn-bridge.ts'
import { canResumeBySeqWatermark, type CliBindingRecord, type CliToolEventRecord } from '../src/counter-cli-driver.ts'
import {
  CounterCliLlmAdapter,
  computeDeltaStartIndex,
  findLastRealUserIndex,
  formatReplayWithBoundary,
  isInvalidAcpSessionError,
  mainCliAcpTaskKey,
  type CounterCliNativeAcpBridge,
} from '../src/counter-cli-llm-adapter.ts'
import { decideAcpPermission } from '../src/counter-flow-delegation.ts'
import { createCounterMcpServer, type CounterMcpHostToolBridge } from '../src/counter-mcp-server.ts'

const XML_BRIDGE_OPEN = '<' + 'counter_tool_call>'
const XML_BRIDGE_CLOSE = '</' + 'counter_tool_call>'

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
    end: (chunk?: string | Buffer) => { rawBody += chunk !== undefined ? String(chunk) : '' },
  } as unknown as ServerResponse

  await handler(req, res)
  return JSON.parse(rawBody) as Record<string, unknown>
}

async function collectChunks(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

describe('Counter v3.2 native CLI dual-track architecture', () => {
  it('routes Track A through real cwd, reuses session-lifetime MCP token, skips XML bridge, and forwards tool updates', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-tracka-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store)

      const acquiredCalls: {
        cwd: string
        modeId?: string
        mcpUrl?: string
        mcpToken?: string
        systemPromptAppend?: string
        hasDisposeToken: boolean
        hasDisposeSession: boolean
      }[] = []
      const emittedToolEvents: CliToolEventRecord[] = []
      let disposeSessionCb: ((sessionId: string) => void) | undefined

      const fakePool = {
        acquire: async (opts: {
          cwd: string
          modeId?: string
          mcpUrl?: string
          mcpToken?: string
          systemPromptAppend?: string
          onUpdate?: (u: AcpSessionUpdate) => void
          onDisposeToken?: () => void
          onDisposeSession?: (sessionId: string) => void
        }): Promise<PooledAcpLease> => {
          acquiredCalls.push({
            cwd: opts.cwd,
            ...opts.modeId === undefined ? {} : { modeId: opts.modeId },
            ...opts.mcpUrl === undefined ? {} : { mcpUrl: opts.mcpUrl },
            ...opts.mcpToken === undefined ? {} : { mcpToken: opts.mcpToken },
            ...opts.systemPromptAppend === undefined ? {} : { systemPromptAppend: opts.systemPromptAppend },
            hasDisposeToken: opts.onDisposeToken !== undefined,
            hasDisposeSession: opts.onDisposeSession !== undefined,
          })
          disposeSessionCb = opts.onDisposeSession
          return {
            reusedProcess: true,
            reusedSession: acquiredCalls.length > 1,
            resumedFromDisk: false,
            release: async () => {},
            session: {
              sessionId: 'fake-session-1',
              supportsImagePrompt: true,
              prompt: async () => {
                opts.onUpdate?.({
                  kind: 'tool_call_update',
                  toolCallId: 'call-1',
                  toolKind: 'execute',
                  toolName: 'run_command',
                  toolStatus: 'completed',
                  toolTitle: 'Run tests',
                  toolExitCode: 0,
                })
                opts.onUpdate?.({
                  kind: 'agent_message_chunk',
                  textDelta: `Done ${XML_BRIDGE_OPEN}{"name":"read","arguments":{}}${XML_BRIDGE_CLOSE}`,
                })
                return { stopReason: 'end_turn', text: 'ok', reasoning: '' }
              },
            } as unknown as PooledAcpLease['session'],
          }
        },
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )

      const bridge: CounterCliNativeAcpBridge = {
        mcpRegistry: registry,
        getMcpUrl: () => 'http://127.0.0.1:4321/api/counter/mcp',
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'main',
          origin: 'main',
          modeId: 'accept-edits',
          canEditFiles: true,
        }),
        emitToolEvent: (_sessionId, ev) => { emittedToolEvents.push(ev) },
      }
      adapter.setNativeAcpBridge(bridge)

      const sessionId = brandString<SessionId>('sess-tracka')
      const chunks1 = await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        system: 'Base system instructions.',
        tools: [{ name: 'atlas', description: 'Find code', parameters: { type: 'object', properties: {} } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Turn 1' }] }],
      }))

      expect(acquiredCalls).toHaveLength(1)
      expect(acquiredCalls[0]?.cwd).toBe(dir)
      expect(acquiredCalls[0]?.modeId).toBe('accept-edits')
      expect(acquiredCalls[0]?.hasDisposeToken).toBe(false)
      expect(acquiredCalls[0]?.hasDisposeSession).toBe(true)
      expect(acquiredCalls[0]?.systemPromptAppend).toContain('Counter Native ACP + HTTP MCP runtime:')
      expect(acquiredCalls[0]?.systemPromptAppend).not.toContain('EMPTY sandbox directory')
      expect(acquiredCalls[0]?.systemPromptAppend).not.toContain('Available Counter Host tools:')
      const token1 = acquiredCalls[0]?.mcpToken
      expect(token1).toBeTruthy()
      expect(registry.activeTokenCount()).toBe(1)
      const authCheck1 = await invokeMcp(handler, token1 ?? '', 'tools/list')
      expect(authCheck1['result']).toBeDefined()
      expect(chunks1.find(c => c.type === 'finish')).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(emittedToolEvents).toHaveLength(1)
      expect(emittedToolEvents[0]?.callId).toBe('call-1')
      expect(emittedToolEvents[0]?.status).toBe('completed')

      await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
        ],
      }))
      expect(acquiredCalls).toHaveLength(2)
      expect(acquiredCalls[1]?.mcpToken).toBe(token1)
      expect(registry.activeTokenCount()).toBe(1)

      disposeSessionCb?.('fake-session-1')
      expect(registry.activeTokenCount()).toBe(0)
      const authAfterDispose = await invokeMcp(handler, token1 ?? '', 'tools/list')
      expect(authAfterDispose['error']).toBeDefined()

      expect(existsSync(cursorFilePath)).toBe(true)
      expect(readdirSync(dir).some(f => f.endsWith('.tmp'))).toBe(false)
      const rawCursors = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as { version: number; sessions: Record<string, unknown> }
      expect(rawCursors.version).toBe(2)
      expect(rawCursors.sessions[mainCliAcpTaskKey('sess-tracka', 'cli:agy')]).toBeDefined()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('merges live Host tools in CounterMcpHostToolBridge without duplicates and dispatches calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-mcp-bridge-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const bridgeCalls: { name: string; roleId: string; args: Record<string, unknown> }[] = []
      const hostToolBridge: CounterMcpHostToolBridge = {
        listExtraTools: () => [
          { name: 'flow_read', description: 'dup should be skipped', inputSchema: { type: 'object' } },
          { name: 'atlas', description: 'Locate code', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        ],
        callExtraTool: async (grant, name, args) => {
          if (name !== 'atlas') return undefined
          bridgeCalls.push({ name, roleId: grant.roleId, args })
          return { content: [{ type: 'text', text: 'atlas-hit: src/index.ts:1-10' }] }
        },
      }
      const { registry, handler } = createCounterMcpServer(store, { hostToolBridge })
      const token = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 's-1', origin: 'main' })

      const listRes = await invokeMcp(handler, token, 'tools/list')
      const tools = ((listRes['result'] as { tools: { name: string }[] }).tools).map(t => t.name)
      expect(tools.filter(n => n === 'flow_read')).toHaveLength(1)
      expect(tools).toContain('atlas')

      const callRes = await invokeMcp(handler, token, 'tools/call', { name: 'atlas', arguments: { query: 'auth' } })
      expect(bridgeCalls).toEqual([{ name: 'atlas', roleId: 'main', args: { query: 'auth' } }])
      expect(JSON.stringify(callRes)).toContain('atlas-hit: src/index.ts:1-10')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy flat v1 cursors and preserves cursor after native compaction', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-compact-'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const sessionId = brandString<SessionId>('sess-compact')
      const taskKey = mainCliAcpTaskKey('sess-compact', 'cli:agy')
      writeFileSync(cursorFilePath, JSON.stringify({ [taskKey]: { sessionId: 'legacy-acp-1', hashes: ['h1', 'h2'] } }), 'utf8')

      let compactedWith: unknown
      const fakePool = {
        acquireExisting: (key: string) => (key === taskKey
          ? {
            reusedProcess: true,
            reusedSession: true,
            resumedFromDisk: false,
            release: async () => {},
            session: {
              sessionId: 'legacy-acp-1',
              compactSession: async (_signal?: AbortSignal, spec?: unknown) => {
                compactedWith = spec
                return { stopReason: 'end_turn', text: 'Compacted summary.', reasoning: '' }
              },
            } as unknown as PooledAcpLease['session'],
          }
          : undefined),
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )

      const chunks = await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        purpose: 'compaction' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'compact' }] }],
      }))
      expect(compactedWith).toBeDefined()
      expect(chunks.map(c => c.type)).toContain('text-delta')
      expect(chunks.find(c => c.type === 'finish')).toEqual({ type: 'finish', reason: { kind: 'stop' } })

      const saved = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as {
        version: number
        sessions: Record<string, { sessionId: string; hashes: string[]; track?: string }>
      }
      expect(saved.version).toBe(2)
      // Keep cursor so the next turn sends only the new delta into the compacted ACP session.
      expect(saved.sessions[taskKey]).toEqual({
        sessionId: 'legacy-acp-1',
        hashes: ['h1', 'h2'],
        track: 'xml-bridge',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resumes persisted ACP session for /compact after idle eviction and forwards optional args', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-compact-resume-'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const sessionId = brandString<SessionId>('sess-compact-resume')
      const taskKey = mainCliAcpTaskKey('sess-compact-resume', 'cli:agy')
      writeFileSync(cursorFilePath, JSON.stringify({
        version: 2,
        sessions: {
          [taskKey]: { sessionId: 'persisted-acp-9', hashes: ['h1', 'h2'], track: 'xml-bridge' },
        },
      }), 'utf8')

      let receivedResumeId: string | undefined
      let receivedArgs: string | undefined
      const fakePool = {
        acquireExisting: () => undefined,
        acquire: async (opts: { resumeSessionId?: string }): Promise<PooledAcpLease> => {
          receivedResumeId = opts.resumeSessionId
          return {
            reusedProcess: false,
            reusedSession: false,
            resumedFromDisk: true,
            release: async () => {},
            session: {
              sessionId: 'persisted-acp-9',
              compactSession: async (_signal?: AbortSignal, _spec?: unknown, args?: string) => {
                receivedArgs = args
                return { stopReason: 'end_turn', text: 'CLI compacted OK.', reasoning: '', usage: { inputTokens: 12_300, outputTokens: 20 } }
              },
            } as unknown as PooledAcpLease['session'],
          }
        },
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )

      const chunks = await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        purpose: 'compaction' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'keep auth decisions' }] }],
      }))
      expect(receivedResumeId).toBe('persisted-acp-9')
      expect(receivedArgs).toBe('keep auth decisions')
      expect(chunks.some(c => c.type === 'text-delta' && c.text === 'CLI compacted OK.')).toBe(true)
      expect(chunks.some(c => c.type === 'usage' && c.usage.inputTokens === 12_300)).toBe(true)

      const saved = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as {
        version: number
        sessions: Record<string, { sessionId: string; hashes: string[]; track?: string }>
      }
      expect(saved.sessions[taskKey]).toEqual({
        sessionId: 'persisted-acp-9',
        hashes: ['h1', 'h2'],
        track: 'xml-bridge',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies live agy acp Track A real cwd, negotiated metadata, and resolveModel enrichment', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-live-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const server = createServer((_req, res) => { res.writeHead(404); res.end() })
    const pool = new CounterAcpPool()
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store)
      server.removeAllListeners('request')
      server.on('request', (req, res) => { void handler(req, res) })
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      const mcpUrl = `http://127.0.0.1:${String(port)}/api/counter/mcp`

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        pool,
        { cursorFilePath: join(dir, 'cursors.json') },
      )
      adapter.setNativeAcpBridge({
        mcpRegistry: registry,
        getMcpUrl: () => mcpUrl,
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'main',
          origin: 'main',
          modeId: 'accept-edits',
          canEditFiles: true,
        }),
      })

      const token = registry.issueToken({ projectId: project.id, roleId: 'main', sessionId: 'live-v32', origin: 'main' })
      const lease = await pool.acquire({
        executablePath: agy,
        cwd: dir,
        taskKey: 'live-v32',
        modeId: 'accept-edits',
        mcpUrl,
        mcpToken: token,
      })
      try {
        expect(lease.session.supportsImagePrompt).toBe(true)
        expect(lease.session.supportsSessionFork).toBe(true)
        expect(lease.session.supportsSessionResume).toBe(true)
        expect(lease.session.availableModels.length).toBeGreaterThan(0)
        expect(lease.session.availableModes.length).toBeGreaterThan(0)
        expect(lease.session.currentModeId).toBe('accept-edits')

        const caps = await adapter.listCapabilities()
        expect(caps[0]?.mcpHttp).toBe(true)
        expect(caps[0]?.imagePrompt).toBe(true)
        expect(caps[0]?.sessionFork).toBe(true)
        expect(caps[0]?.sessionResume).toBe(true)
        expect(caps[0]?.availableModels?.length ?? 0).toBeGreaterThan(0)
        expect(caps[0]?.availableModes?.length ?? 0).toBeGreaterThan(0)

        const firstModel = lease.session.availableModels[0]
        if (firstModel !== undefined) {
          const resolved = await adapter.resolveModel('cli:agy', firstModel.modelId)
          expect(resolved.name).toBe(firstModel.name)
        }
      } finally {
        await lease.release()
        registry.revokeToken(token)
      }
    } finally {
      await pool.disposeAll()
      server.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('handles standard ACP session/request_permission with kind/title and no toolCall.name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-perm-'))
    const scriptPath = join(dir, 'fake-acp.mjs')
    try {
      // Minimal stdio JSON-RPC ACP mock emitting `session/request_permission` without `toolCall.name`.
      writeFileSync(scriptPath, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const outcomes = []
let waitingPermId = null
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')
let promptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mock-perm-sess' } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    waitingPermId = 9001
    send({
      id: waitingPermId,
      method: 'session/request_permission',
      params: {
        sessionId: 'mock-perm-sess',
        toolCall: { toolCallId: 'tc-read-1', kind: 'read', title: 'Read package.json', rawInput: { path: 'package.json' } },
        options: [
          { optionId: 'opt-reject', kind: 'reject_once', name: 'Reject' },
          { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow' },
        ],
      },
    })
  } else if (msg.id === 9001) {
    outcomes.push(msg.result?.outcome)
    waitingPermId = 9002
    send({
      id: waitingPermId,
      method: 'session/request_permission',
      params: {
        sessionId: 'mock-perm-sess',
        toolCall: { toolCallId: 'tc-exec-1', kind: 'execute', title: 'Run unit tests', rawInput: { command: 'pnpm test' } },
        options: [
          { optionId: 'opt-allow-exec', kind: 'allow_once', name: 'Allow' },
          { optionId: 'opt-reject-exec', kind: 'reject_once', name: 'Reject' },
        ],
      },
    })
  } else if (msg.id === 9002) {
    outcomes.push(msg.result?.outcome)
    send({ id: promptId, result: { stopReason: 'end_turn', _meta: { outcomes } } })
  }
})
`, 'utf8')

      const mainRole: FlowRoleRecord = {
        projectId: 'p1',
        flowVersion: 1,
        roleId: 'main',
        kind: 'main',
        name: 'Main',
        responsibility: 'Lead',
        tools: [...COUNTER_MAIN_CAPABILITIES],
        sortOrder: 0,
      }
      const atlasRole: FlowRoleRecord = {
        projectId: 'p1',
        flowVersion: 1,
        roleId: 'atlas',
        kind: 'atlas',
        name: 'Atlas',
        responsibility: 'Scout',
        tools: [...COUNTER_ATLAS_CAPABILITIES],
        sortOrder: 1,
      }

      const opts = [
        { optionId: 'reject', kind: 'reject_once' },
        { optionId: 'allow', kind: 'allow_once' },
      ]
      expect(decideAcpPermission(mainRole, true, 'read', opts, { toolKind: 'read', toolTitle: 'Read file' })).toBe('allow')
      expect(decideAcpPermission(mainRole, true, 'execute', opts, { toolKind: 'execute', toolTitle: 'Run tests' })).toBe('allow')
      expect(decideAcpPermission(mainRole, true, 'edit', opts, { toolKind: 'edit', toolTitle: 'Edit read.ts' })).toBe('allow')
      // Legacy pre-v4 non-Atlas role without fs/shell/git still works in writable sessions, even for unknown tool names.
      const legacyMainRole: FlowRoleRecord = { ...mainRole, tools: ['project.applyChange', 'flow.revise', 'atlas.query'] }
      expect(decideAcpPermission(legacyMainRole, true, 'execute', opts, { toolKind: 'execute', toolTitle: 'Run tests' })).toBe('allow')
      expect(decideAcpPermission(legacyMainRole, true, 'custom_cli_tool', opts, { toolKind: 'other', toolTitle: 'Custom action' })).toBe('allow')
      expect(decideAcpPermission(mainRole, false, 'edit', opts, { toolKind: 'edit', toolTitle: 'Edit read.ts' })).toBeUndefined()
      expect(decideAcpPermission(mainRole, false, 'unknown', opts, { toolTitle: 'Edit read.ts' })).toBeUndefined()
      expect(decideAcpPermission(atlasRole, false, 'read', opts, { toolKind: 'read', toolTitle: 'Read file' })).toBe('allow')
      expect(decideAcpPermission(atlasRole, true, 'execute', opts, { toolKind: 'execute', toolTitle: 'Run shell' })).toBeUndefined()
      expect(decideAcpPermission(atlasRole, true, 'edit', opts, { toolKind: 'edit', toolTitle: 'Modify file' })).toBeUndefined()
      expect(decideAcpPermission(mainRole, true, 'read', [{ optionId: 'only-reject', kind: 'reject_once' }], { toolKind: 'read' })).toBeUndefined()
      expect(decideAcpPermission(mainRole, true, 'call_mcp_tool', opts, { toolTitle: 'MCP Tool atlas' })).toBe('allow')

      const seenRequests: AcpPermissionRequest[] = []
      const session = await CounterAcpSession.open({
        executablePath: process.execPath,
        args: [scriptPath],
        cwd: dir,
        onPermissionRequest: (req) => {
          seenRequests.push(req)
          return decideAcpPermission(atlasRole, false, req.toolName, req.options, {
            ...req.toolKind === undefined ? {} : { toolKind: req.toolKind },
            ...req.toolTitle === undefined ? {} : { toolTitle: req.toolTitle },
          })
        },
      })
      try {
        await session.prompt('test permission metadata')
        expect(seenRequests).toHaveLength(2)
        expect(seenRequests[0]).toMatchObject({
          toolCallId: 'tc-read-1',
          toolName: 'read',
          toolKind: 'read',
          toolTitle: 'Read package.json',
          rawArgs: { path: 'package.json' },
        })
        expect(seenRequests[1]).toMatchObject({
          toolCallId: 'tc-exec-1',
          toolName: 'execute',
          toolKind: 'execute',
          toolTitle: 'Run unit tests',
          rawArgs: { command: 'pnpm test' },
        })
      } finally {
        await session.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('surfaces native ACP tool updates and permission denials so Track A never ends silently blank', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-denial-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry } = createCounterMcpServer(store)
      const fakePool = {
        acquire: async (opts: {
          onUpdate?: (u: AcpSessionUpdate) => void
          onPermissionRequest?: (req: AcpPermissionRequest) => Promise<string | undefined> | string | undefined
        }): Promise<PooledAcpLease> => ({
          reusedProcess: true,
          reusedSession: false,
          resumedFromDisk: false,
          release: async () => {},
          session: {
            sessionId: 'fake-denial-sess',
            supportsImagePrompt: false,
            prompt: async () => {
              opts.onUpdate?.({
                kind: 'tool_call',
                toolCallId: 'tc-1',
                toolKind: 'execute',
                toolTitle: 'Run deploy script',
              })
              await opts.onPermissionRequest?.({
                sessionId: 'fake-denial-sess',
                toolName: 'execute',
                toolKind: 'execute',
                toolTitle: 'Run deploy script',
                rawArgs: { command: 'deploy' },
                options: [{ optionId: 'allow', kind: 'allow_once' }],
              })
              opts.onUpdate?.({
                kind: 'tool_call_update',
                toolCallId: 'tc-1',
                toolKind: 'execute',
                toolTitle: 'Run deploy script',
                toolStatus: 'failed',
                toolExitCode: 1,
              })
              // Simulate CLI stopping with zero assistant prose after cancelled/failed tool call.
              return { stopReason: 'end_turn', text: '', reasoning: '' }
            },
          } as unknown as PooledAcpLease['session'],
        }),
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath: join(dir, 'cursors.json') },
      )
      adapter.setNativeAcpBridge({
        mcpRegistry: registry,
        getMcpUrl: () => 'http://127.0.0.1:4321/api/counter/mcp',
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'atlas',
          origin: 'main',
          modeId: 'plan',
          canEditFiles: false,
        }),
        onPermissionRequest: () => undefined,
      })

      const chunks = await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId: brandString<SessionId>('sess-denial'),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'deploy' }] }],
      }))

      // Never emits fake Harness tool-call blocks on Track A.
      expect(chunks.some(c => c.type === 'tool-call-delta')).toBe(false)
      const reasoningText = chunks
        .filter((c): c is Extract<StreamChunk, { type: 'reasoning-delta' }> => c.type === 'reasoning-delta')
        .map(c => c.text)
        .join('')
      const assistantText = chunks
        .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      expect(reasoningText).toContain('调用工具')
      expect(reasoningText).toContain('ACP 权限已拒绝')
      expect(reasoningText).toContain('工具失败')
      expect(assistantText).toContain('被权限策略拒绝并取消')
      expect(assistantText).toContain('工具执行失败')
      expect(chunks.find(c => c.type === 'finish')).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('isolates SessionCursor by track so legacy xml-bridge cursors never resume into Track A', async () => {
    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-track-iso-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry } = createCounterMcpServer(store)
      const sessionId = brandString<SessionId>('sess-track-iso')
      const taskKey = mainCliAcpTaskKey('sess-track-iso', 'cli:agy')
      // Persist a legacy cursor without `track` (treated as `xml-bridge`).
      writeFileSync(cursorFilePath, JSON.stringify({
        version: 2,
        sessions: {
          [taskKey]: { sessionId: 'old-xml-session', hashes: ['h1', 'h2'] },
        },
      }), 'utf8')

      const resumeCalls: (string | undefined)[] = []
      const fakePool = {
        acquire: async (opts: { resumeSessionId?: string }): Promise<PooledAcpLease> => {
          resumeCalls.push(opts.resumeSessionId)
          return {
            reusedProcess: true,
            reusedSession: opts.resumeSessionId !== undefined,
            resumedFromDisk: opts.resumeSessionId !== undefined,
            release: async () => {},
            session: {
              sessionId: opts.resumeSessionId ?? 'fresh-native-session',
              supportsImagePrompt: false,
              prompt: async () => ({ stopReason: 'end_turn', text: 'ok', reasoning: '' }),
            } as unknown as PooledAcpLease['session'],
          }
        },
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )
      adapter.setNativeAcpBridge({
        mcpRegistry: registry,
        getMcpUrl: () => 'http://127.0.0.1:4321/api/counter/mcp',
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'main',
          origin: 'main',
          modeId: 'accept-edits',
          canEditFiles: true,
        }),
      })

      // Turn 1 on Track A must NOT resume `old-xml-session`.
      await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      }))
      expect(resumeCalls[0]).toBeUndefined()

      const saved = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as {
        version: number
        sessions: Record<string, { sessionId: string; track?: string }>
      }
      expect(saved.sessions[taskKey]?.sessionId).toBe('fresh-native-session')
      expect(saved.sessions[taskKey]?.track).toBe('native-acp')

      // Turn 2 on Track A MUST resume `fresh-native-session`.
      await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { role: 'user', content: [{ type: 'text', text: 'Follow up' }] },
        ],
      }))
      expect(resumeCalls[1]).toBe('fresh-native-session')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('survives older image-offload changes in delta tracking, rejects rewind, and keeps cursor on transient errors', async () => {
    expect(isInvalidAcpSessionError(new Error('request timed out after 120000ms'))).toBe(false)
    expect(isInvalidAcpSessionError(new Error('ECONNRESET'))).toBe(false)
    expect(isInvalidAcpSessionError(new Error('Session not found: abc'))).toBe(true)
    expect(isInvalidAcpSessionError(new Error('unknown session id'))).toBe(true)

    const messages = [
      { role: 'user' }, { role: 'assistant' },
      { role: 'user' }, { role: 'assistant' },
      { role: 'user' },
    ]
    // Older message hash changed (e.g. image offloaded), tail anchors match -> keep delta!
    expect(computeDeltaStartIndex(['h0', 'h1', 'h2'], messages, ['h0-offloaded', 'h1', 'h2', 'h3', 'h4'])).toBe(4)
    // Tail edited / diverged -> rebuild safely!
    expect(computeDeltaStartIndex(['h0', 'h1', 'h2'], messages, ['h0', 'h1', 'h2-edited', 'h3', 'h4'])).toBeUndefined()
    // Rewind (shorter history) -> rebuild safely!
    expect(computeDeltaStartIndex(['h0', 'h1', 'h2'], messages.slice(0, 3), ['h0', 'h1', 'h2'])).toBeUndefined()

    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-transient-err-'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const sessionId = brandString<SessionId>('sess-transient')
      const taskKey = mainCliAcpTaskKey('sess-transient', 'cli:agy')
      writeFileSync(cursorFilePath, JSON.stringify({
        version: 2,
        sessions: { [taskKey]: { sessionId: 'stable-acp-1', hashes: ['h1'], track: 'xml-bridge' } },
      }), 'utf8')

      let failWith = new Error('request timed out after 120000ms')
      const fakePool = {
        acquire: async (): Promise<PooledAcpLease> => ({
          reusedProcess: true,
          reusedSession: true,
          resumedFromDisk: false,
          release: async () => {},
          session: {
            sessionId: 'stable-acp-1',
            supportsImagePrompt: false,
            prompt: async () => { throw failWith },
          } as unknown as PooledAcpLease['session'],
        }),
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )

      // Transient timeout must NOT wipe persisted cursor.
      await expect(collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }))).rejects.toThrow(/timed out/i)
      const afterTimeout = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as { sessions: Record<string, { sessionId: string }> }
      expect(afterTimeout.sessions[taskKey]?.sessionId).toBe('stable-acp-1')

      // Explicit invalid-session error MUST clear persisted cursor.
      failWith = new Error('Session not found: stable-acp-1')
      await expect(collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }))).rejects.toThrow(/Session not found/i)
      const afterInvalid = JSON.parse(readFileSync(cursorFilePath, 'utf8')) as { sessions: Record<string, unknown> }
      expect(afterInvalid.sessions[taskKey]).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('captures available_commands_update from ACP sessions for unified command projection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-cmds-'))
    const scriptPath = join(dir, 'fake-acp-cmds.mjs')
    try {
      writeFileSync(scriptPath, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mock-cmd-sess' } })
    send({
      method: 'session/update',
      params: {
        sessionId: 'mock-cmd-sess',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: 'Compact CLI context' },
            { name: 'usage', description: 'Show usage' },
          ],
        },
      },
    })
  }
})
`, 'utf8')
      const session = await CounterAcpSession.open({ executablePath: process.execPath, args: [scriptPath], cwd: dir })
      try {
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(session.availableCommands).toEqual([
          { name: 'compact', description: 'Compact CLI context' },
          { name: 'usage', description: 'Show usage' },
        ])
        session.switchSession('different-project', {})
        expect(session.availableCommands).toEqual([])
        session.switchSession('mock-cmd-sess', {})
        expect(session.availableCommands.map(cmd => cmd.name)).toEqual(['compact', 'usage'])
      } finally {
        await session.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses counter/cli-binding as single source of truth and emits durable acp/tool-event cards without polluting reasoning', async () => {
    const binding = findLatestCliBinding([
      { type: 'user/message', data: {} },
      { type: 'counter/cli-binding', data: { provider: 'cli:agy', cliSessionId: 'old-id', track: 'native-acp', lastSyncedSeq: 1, updatedAt: 1 } },
      { type: 'counter/cli-binding', data: { provider: 'cli:agy', cliSessionId: 'log-bound-42', track: 'native-acp', lastSyncedSeq: 12, updatedAt: 2 } },
    ], 'cli:agy')
    expect(binding?.cliSessionId).toBe('log-bound-42')
    expect(canResumeBySeqWatermark(binding, 'log-bound-42', 'native-acp', 15, false)).toBe(true)
    expect(canResumeBySeqWatermark(binding, 'log-bound-42', 'native-acp', 10, false)).toBe(false)
    expect(canResumeBySeqWatermark(binding, 'log-bound-42', 'native-acp', 15, true)).toBe(false)
    expect(canResumeBySeqWatermark(binding, 'log-bound-42', 'xml-bridge', 15, false)).toBe(false)

    const toolEv = toCliToolEventRecord({
      kind: 'tool_call_update',
      toolCallId: 'tc-42',
      toolKind: 'execute',
      toolTitle: 'Run tests',
      toolStatus: 'completed',
      toolExitCode: 0,
    })
    expect(toolEv).toMatchObject({ callId: 'tc-42', kind: 'execute', status: 'completed', exitCode: 0 })
    const deniedEv = toDeniedToolEventRecord(
      { sessionId: 's', toolName: 'edit', toolKind: 'edit', toolTitle: 'Write a.ts', toolCallId: 'tc-d1', rawArgs: {}, options: [] },
      'atlas',
      'plan',
    )
    expect(deniedEv).toMatchObject({ callId: 'tc-d1', status: 'denied' })

    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-optionb-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry } = createCounterMcpServer(store)
      const emittedTools: CliToolEventRecord[] = []
      const writtenBindings: CliBindingRecord[] = []
      let seenResumeId: string | undefined

      const fakePool = {
        acquire: async (opts: {
          resumeSessionId?: string
          onUpdate?: (u: AcpSessionUpdate) => void
        }): Promise<PooledAcpLease> => {
          seenResumeId = opts.resumeSessionId
          return {
            reusedProcess: true,
            reusedSession: true,
            resumedFromDisk: true,
            release: async () => {},
            session: {
              sessionId: opts.resumeSessionId ?? 'fallback-id',
              supportsImagePrompt: false,
              prompt: async () => {
                opts.onUpdate?.({ kind: 'tool_call', toolCallId: 'tc-live', toolKind: 'read', toolTitle: 'Read README.md' })
                opts.onUpdate?.({ kind: 'tool_call_update', toolCallId: 'tc-live', toolKind: 'read', toolTitle: 'Read README.md', toolStatus: 'completed' })
                opts.onUpdate?.({ kind: 'agent_message_chunk', textDelta: 'All good.' })
                return { stopReason: 'end_turn', text: 'All good.', reasoning: '' }
              },
            } as unknown as PooledAcpLease['session'],
          }
        },
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath: join(dir, 'cursors.json') },
      )
      adapter.setNativeAcpBridge({
        mcpRegistry: registry,
        getMcpUrl: () => 'http://127.0.0.1:4321/api/counter/mcp',
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'main',
          origin: 'main',
          modeId: 'accept-edits',
          canEditFiles: true,
        }),
        readCliBinding: () => binding,
        writeCliBinding: (_sid, b) => { writtenBindings.push(b) },
        getSessionHeadSeq: () => 25,
        emitToolEvent: (_sid, ev) => { emittedTools.push(ev) },
      })

      const chunks = await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId: brandString<SessionId>('sess-optionb'),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'check README' }] }],
      }))

      // Prefers `counter/cli-binding` over empty JSON cursor store.
      expect(seenResumeId).toBe('log-bound-42')
      // Tool events flow to durable `acp/tool-event`, NEVER polluting `reasoning`.
      expect(emittedTools).toHaveLength(2)
      expect(emittedTools[0]?.status).toBe('pending')
      expect(emittedTools[1]?.status).toBe('completed')
      expect(chunks.some(c => c.type === 'reasoning-delta')).toBe(false)
      // Persists updated watermark directly to `counter/cli-binding`.
      expect(writtenBindings).toHaveLength(1)
      expect(writtenBindings[0]).toMatchObject({
        provider: 'cli:agy',
        cliSessionId: 'log-bound-42',
        track: 'native-acp',
        lastSyncedSeq: 25,
      })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps real user prompt in <current_user_request> despite trailing <system-reminder> and isolates session-title calls', async () => {
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'Turn 1 question' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Turn 1 answer' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'Real latest user request' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: '<system-reminder>\nCurrent working directory: "/repo"\n</system-reminder>' }] },
    ]
    expect(findLastRealUserIndex(messages)).toBe(2)
    const framed = formatReplayWithBoundary(messages)
    const [historyPart = '', currentPart = ''] = framed.split('<current_user_request>')
    expect(historyPart).toContain('Turn 1 question')
    expect(historyPart).not.toContain('Real latest user request')
    expect(currentPart).toContain('Real latest user request')
    expect(currentPart).toContain('<system-reminder>')

    const agy = resolveCliExecutable('agy')
    if (agy === null) return

    const dir = mkdtempSync(join(tmpdir(), 'counter-v32-title-iso-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    const cursorFilePath = join(dir, 'cursors.json')
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry } = createCounterMcpServer(store)
      const writtenBindings: CliBindingRecord[] = []
      let sawMcpUrl = false
      const fakePool = {
        acquire: async (opts: { mcpUrl?: string }): Promise<PooledAcpLease> => {
          if (opts.mcpUrl !== undefined) sawMcpUrl = true
          return {
            reusedProcess: true,
            reusedSession: false,
            resumedFromDisk: false,
            release: async () => {},
            session: {
              sessionId: 'title-temp-sess',
              supportsImagePrompt: false,
              prompt: async () => ({ stopReason: 'end_turn', text: 'Short Title', reasoning: '' }),
            } as unknown as PooledAcpLease['session'],
          }
        },
        acquireExisting: () => undefined,
        getAdvertisedMetadata: () => undefined,
        disposeAll: async () => {},
      } as unknown as CounterAcpPool

      const adapter = new CounterCliLlmAdapter(
        () => [{ id: 'agy', name: 'Antigravity', command: 'agy', executablePath: agy, models: ['gemini-pro'] }],
        fakePool,
        { cursorFilePath },
      )
      adapter.setNativeAcpBridge({
        mcpRegistry: registry,
        getMcpUrl: () => 'http://127.0.0.1:4321/api/counter/mcp',
        resolveSession: () => ({
          cwd: dir,
          projectId: project.id,
          roleId: 'main',
          origin: 'main',
          modeId: 'accept-edits',
          canEditFiles: true,
        }),
        writeCliBinding: (_sid, b) => { writtenBindings.push(b) },
      })

      await collectChunks(adapter.stream({
        provider: 'cli:agy',
        model: 'gemini-pro',
        sessionId: brandString<SessionId>('sess-main-protected'),
        purpose: 'session-title' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Generate title' }] }],
      }))
      expect(sawMcpUrl).toBe(false)
      expect(writtenBindings).toHaveLength(0)
      expect(registry.activeTokenCount()).toBe(0)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
