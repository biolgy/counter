import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { CliBindingRecord } from '../src/counter-cli-driver.ts'
import { CounterAcpPool } from '../src/counter-acp-session.ts'
import { UnifiedCliSessionHub } from '../src/counter-cli-hub.ts'
import { CounterCliLlmAdapter, mainCliAcpTaskKey } from '../src/counter-cli-llm-adapter.ts'
import { cliMcpServerName, getCliTemplate, parseCliAdapterTemplate, saveUserCliTemplate } from '../src/counter-cli-templates.ts'
import { CounterAsyncJobHub } from '../src/counter-mcp-jobs.ts'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

function mockCli(script: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'counter-cli-test-'))
  dirs.push(cwd)
  const executablePath = join(cwd, 'mock')
  writeFileSync(executablePath, '#!/usr/bin/env node\n' + script, { mode: 0o700 })
  return { cwd, executablePath }
}

const claude = `
let input = ''
process.stdin.on('data', b => input += b)
process.stdin.on('end', () => {
  const fork = process.argv.includes('--fork-session')
  const session_id = fork && input !== 'reuse' ? 'child' : 'parent'
  const result = { type:'result', session_id, result:input, is_error:input === 'error' }
  if (input !== 'missing') process.stdout.write(JSON.stringify(result))
  if (input === 'exit') process.exitCode = 1
})
`

it('forks Claude on the real first prompt without a synthetic parent turn', async () => {
  const hub = new UnifiedCliSessionHub()
  try {
    const options = mockCli(claude)
    const parent = await hub.claudePool.acquire({ ...options, taskKey: 'p', resumeSessionId: 'parent' })
    await parent.release()
    const plan = await hub.forkFromTask('cli:claude-code', 'p')
    expect(plan).toEqual({ mode: 'fork-on-prompt', parentSessionId: 'parent' })
    const child = await hub.claudePool.acquire({ ...options, taskKey: 'c', forkParentId: plan.parentSessionId ?? '' })
    expect(child.session.sessionId).toBe('')
    expect((await child.session.prompt('real task')).text).toBe('real task')
    expect(child.session.sessionId).toBe('child')
    expect(parent.session.sessionId).toBe('parent')
    await child.release()
    const bad = await hub.claudePool.acquire({ ...options, taskKey: 'bad', forkParentId: 'parent' })
    await expect(bad.session.prompt('reuse')).rejects.toThrow(/fork/u)
  } finally { await hub.disposeAll() }
})

it.each(['error', 'exit', 'missing'])('rejects Claude terminal failure %s', async (input) => {
  const hub = new UnifiedCliSessionHub()
  try {
    const lease = await hub.claudePool.acquire(mockCli(claude))
    await expect(lease.session.prompt(input)).rejects.toThrow()
  } finally { await hub.disposeAll() }
})

it('interrupts the exact Codex turn even if aborted before the start response', async () => {
  const hub = new UnifiedCliSessionHub()
  const options = mockCli(`
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if(method==='turn/start') {
    send({id,result:{turn:{id:'current'}}})
    send({method:'turn/completed',params:{threadId:'thread',turn:{id:'stale',status:'failed'}}})
  } else if(method==='turn/interrupt') {
    send({id,result:{}})
    send({method:'turn/completed',params:{threadId:'thread',turn:{id:'current',status:params.turnId==='current'?'interrupted':'failed'}}})
  } else send({id,result:{thread:{id:'thread'}}})
})
`)
  try {
    const lease = await hub.codexPool.acquire(options)
    const controller = new AbortController()
    const result = lease.session.prompt('cancel', controller.signal)
    controller.abort()
    expect((await result).stopReason).toBe('cancelled')
  } finally { await hub.disposeAll() }
})

it('separates card completion from wakeup and closes cancelled jobs once', async () => {
  vi.useFakeTimers()
  const onSettled = vi.fn()
  const onUnclaimed = vi.fn()
  const hub = new CounterAsyncJobHub({ onSettled, onUnclaimed })
  const scope = { projectId: 'p', sessionId: 's' }
  const a = hub.start(scope, 'subagent', async () => 'ok')
  const b = hub.start(scope, 'subagent', async () => 'unread')
  const c = hub.start(scope, 'subagent', async () => 'late')
  hub.cancel(scope, c.jobId)
  const result = await hub.wait(scope, a.jobId)
  expect(result?.status).toBe('completed')
  hub.acknowledge(scope, a.jobId)
  hub.acknowledge({ ...scope, sessionId: 'other' }, b.jobId)
  await vi.runAllTimersAsync()
  expect(onSettled).toHaveBeenCalledTimes(3)
  expect(onUnclaimed).toHaveBeenCalledTimes(1)
  expect(onUnclaimed).toHaveBeenCalledWith([expect.objectContaining({ jobId: b.jobId })], scope)
  hub.dispose()
})

it('holds notifications until idle, coalesces unread jobs and respects stop', async () => {
  vi.useFakeTimers()
  let idle = false
  const onUnclaimed = vi.fn()
  const hub = new CounterAsyncJobHub({ canNotify: () => idle, onUnclaimed })
  const scope = { projectId: 'p', sessionId: 's' }
  const read = hub.start(scope, 'atlas', async () => 'read')
  hub.start(scope, 'subagent', async () => 'one')
  hub.start(scope, 'subagent', async () => 'two')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(onUnclaimed).not.toHaveBeenCalled()
  hub.acknowledge(scope, read.jobId)
  idle = true
  hub.parentIdle('s', false)
  expect(onUnclaimed).toHaveBeenCalledWith([
    expect.objectContaining({ resultText: 'one' }),
    expect.objectContaining({ resultText: 'two' }),
  ], scope)
  hub.start(scope, 'subagent', async () => 'after stop')
  hub.parentIdle('s', true)
  await vi.runAllTimersAsync()
  expect(onUnclaimed).toHaveBeenCalledTimes(1)
  hub.dispose()
})

it('keeps server approval IDs separate from client RPCs and isolates other threads', async () => {
  const hub = new UnifiedCliSessionHub()
  const options = mockCli(`
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,result}=JSON.parse(line)
  if(method==='turn/start') {
    send({id,method:'item/fileChange/requestApproval',params:{threadId:'thread',turnId:'turn'}})
  } else if(method===undefined) {
    send({id,result:{turn:{id:'turn'}}})
    send({method:'item/agentMessage/delta',params:{threadId:'other',turnId:'turn',delta:'leak'}})
    send({method:'item/agentMessage/delta',params:{threadId:'thread',turnId:'turn',delta:result.decision}})
    send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})
  } else send({id,result:{thread:{id:'thread'}}})
})
`)
  try {
    const opening = hub.codexPool.acquire({ ...options, taskKey: 'same' })
    await expect(hub.codexPool.acquire({ ...options, taskKey: 'same' })).rejects.toThrow(/in use/u)
    const lease = await opening
    expect((await lease.session.prompt('check')).text).toBe('decline')
  } finally { await hub.disposeAll() }
})

it('honors custom codex mcp configKey and claude flag/system/mcp opt-outs', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'counter-runtime-tpl-'))
  dirs.push(runtimeDir)
  vi.stubEnv('COUNTER_RUNTIME_HOME', runtimeDir)

  const codexMock = mockCli(`
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if(method==='thread/start') {
    const ok = params.config?.tools?.mcp?.counter?.url === 'http://127.0.0.1:9/mcp'
      && params.config?.mcp_servers === undefined
    send({id,result:{thread:{id:ok?'ok-thread':'bad-thread'}}})
  } else send({id,result:{}})
})
`)
  const codexTpl = saveUserCliTemplate({
    schemaVersion: 1,
    id: 'custom-codex-mcp',
    name: 'Custom Codex MCP',
    binary: codexMock.executablePath,
    protocol: 'codex-app-server',
    launchArgs: ['app-server', '--stdio'],
    capabilities: { usageSupported: false, nativeTools: true, httpMcp: true, systemPromptAppend: true, images: false },
    discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
    operations: {
      fork: { mode: 'rpc-method', rpcMethod: 'thread/fork', sessionIdParam: 'threadId', sessionIdPath: 'thread.id' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
    mcp: { mode: 'config-override', configKey: 'tools.mcp.counter' },
  })
  const hub = new UnifiedCliSessionHub()
  try {
    const lease = await hub.codexPool.acquire({
      executablePath: codexMock.executablePath,
      cwd: codexMock.cwd,
      args: codexTpl.launchArgs,
      template: codexTpl,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpToken: 'tok-1',
    })
    expect(lease.session.sessionId).toBe('ok-thread')
    await lease.release({ destroy: true })

    const claudeMock = mockCli(`
const args = process.argv.slice(2)
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'result', session_id: 'c1', result: JSON.stringify(args) }))
})
`)
    const claudeTpl = saveUserCliTemplate({
      schemaVersion: 1,
      id: 'custom-claude-min',
      name: 'Custom Claude Min',
      binary: claudeMock.executablePath,
      protocol: 'claude-stream-json',
      launchArgs: ['-p', '--output-format', 'stream-json'],
      sandboxArgs: { 'workspace-write': ['--local-edit'], 'read-only': ['--view'] },
      capabilities: { usageSupported: false, nativeTools: true, httpMcp: false, systemPromptAppend: false, images: false },
      discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
      operations: {
        fork: { mode: 'transcript-replay' },
        rewind: { mode: 'truncate-replay' },
        compact: { mode: 'prompt-handoff' },
        setModel: { mode: 'route-state' },
        setEffort: { mode: 'route-state' },
      },
      mcp: { mode: 'none' },
    })
    const cLease = await hub.claudePool.acquire({
      executablePath: claudeMock.executablePath,
      cwd: claudeMock.cwd,
      template: claudeTpl,
      taskKey: 'switch-policy',
      sandboxMode: 'workspace-write',
      model: 'ignored-model',
      effort: 'high',
      systemPromptAppend: 'ignored-system',
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpToken: 'tok-2',
    })
    const res = await cLease.session.prompt('hello')
    const passed = JSON.parse(res.text) as string[]
    expect(passed).not.toContain('--model')
    expect(passed).not.toContain('--effort')
    expect(passed).not.toContain('--mcp-config')
    expect(passed).not.toContain('--append-system-prompt')
    expect(passed).toContain('--local-edit')
    await cLease.release()
    const next = await hub.claudePool.acquire({ ...claudeMock, taskKey: 'switch-policy', template: claudeTpl, sandboxMode: 'read-only' })
    const nextArgs = JSON.parse((await next.session.prompt('check')).text) as string[]
    expect(nextArgs).toContain('--view')
    expect(nextArgs).not.toContain('--local-edit')
    await next.release({ destroy: true })
  } finally { await hub.disposeAll() }
})

it('runs ACP templates with mcp.mode=none on the native track, respects setModel/setEffort/images', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'counter-runtime-acp-'))
  dirs.push(runtimeDir)
  vi.stubEnv('COUNTER_RUNTIME_HOME', runtimeDir)

  const acpMock = mockCli(`
const calls = []
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  calls.push({method,cwd:params?.cwd,mcpServers:params?.mcpServers,effort:params?.effort})
  if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}})
  else if(method==='session/new') send({id,result:{sessionId:'acp-s1'}})
  else if(method==='custom/effort') send({id,result:{}})
  else if(method==='session/prompt') {
    send({method:'session/update',params:{sessionId:'acp-s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(calls)}}}})
    send({id,result:{stopReason:'end_turn'}})
  } else send({id,result:{}})
})
`)
  const tpl = saveUserCliTemplate({
    schemaVersion: 1,
    id: 'custom-acp-nomcp',
    name: 'Custom ACP NoMCP',
    binary: acpMock.executablePath,
    protocol: 'acp-stdio',
    launchArgs: ['acp'],
    capabilities: { usageSupported: false, nativeTools: true, httpMcp: false, systemPromptAppend: true, images: false },
    discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
    operations: {
      fork: { mode: 'transcript-replay' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'rpc-method', rpcMethod: 'custom/effort' },
    },
    mcp: { mode: 'none' },
  })

  const store = new CounterProjectStore(join(runtimeDir, 'counter.db'))
  const { registry } = createCounterMcpServer(store)
  const bindings: CliBindingRecord[] = []
  const adapter = new CounterCliLlmAdapter(() => [{
    id: tpl.id,
    name: tpl.name,
    command: acpMock.executablePath,
    executablePath: acpMock.executablePath,
    version: '1.0.0',
    modelQuery: 'models',
    usageQuery: '',
    models: ['m1'],
    origin: 'custom',
    driver: 'acp-http-mcp',
  }], undefined, {
    cursorFilePath: null,
    nativeAcpBridge: {
      mcpRegistry: registry,
      getMcpUrl: () => undefined,
      resolveSession: () => ({
        cwd: acpMock.cwd,
        projectId: 'proj-1',
        roleId: 'main',
        origin: 'main',
      }),
      writeCliBinding: (_sid, b) => { bindings.push(b) },
      getSessionHeadSeq: () => 5,
    },
  })
  try {
    const caps = await adapter.listCapabilities()
    expect(caps[0]).toMatchObject({
      mcpHttp: false,
      imagePrompt: false,
      cliToolsDisabled: false,
      hostManagedTools: false,
    })
    let text = ''
    for await (const chunk of adapter.stream({
      provider: `cli:${tpl.id}`,
      model: 'm1',
      reasoningEffort: brandString('high'),
      sessionId: brandString<SessionId>('sess-nomcp'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    const recorded = JSON.parse(text) as Array<{ method: string; cwd?: string; mcpServers?: unknown[]; effort?: string }>
    expect(recorded.some(c => c.method === 'session/set_model')).toBe(false)
    expect(recorded.some(c => c.method === 'custom/effort' && c.effort === 'high')).toBe(true)
    const created = recorded.find(c => c.method === 'session/new')
    expect(created?.cwd).toBe(acpMock.cwd)
    expect(created?.mcpServers).toEqual([])
    expect(bindings[0]).toMatchObject({ cliSessionId: 'acp-s1', track: 'native-acp', lastSyncedSeq: 5 })
  } finally {
    await adapter.cliHub.disposeAll()
    registry.dispose()
    store.close()
  }
})

it('wires desktop rewind to fork-at-turn when verified and falls back safely to truncate-replay otherwise', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'counter-runtime-rewind-'))
  dirs.push(runtimeDir)
  vi.stubEnv('COUNTER_RUNTIME_HOME', runtimeDir)

  const codexMock = mockCli(`
let threadSeq = 0
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if(method==='thread/start') {
    threadSeq += 1
    send({id,result:{thread:{id:'fresh-' + threadSeq}}})
  } else if(method==='thread/resume') {
    send({id,result:{thread:{id:params.threadId}}})
  } else if(method==='thread/fork') {
    send({id,result:{thread:{id:params.lastTurnId==='t-cut'?'forked-child':'bad'}}})
  } else if(method==='turn/start') {
    send({id,result:{turn:{id:'turn-1'}}})
    send({method:'item/agentMessage/delta',params:{threadId:params.threadId,turnId:'turn-1',delta:params.threadId + '|' + params.input[0].text}})
    send({method:'turn/completed',params:{threadId:params.threadId,turn:{id:'turn-1',status:'completed'}}})
  } else send({id,result:{}})
})
`)
  const tpl = saveUserCliTemplate({
    schemaVersion: 1,
    id: 'rewind-codex-cli',
    name: 'Rewind Codex CLI',
    binary: codexMock.executablePath,
    protocol: 'codex-app-server',
    launchArgs: ['app-server', '--stdio'],
    capabilities: { usageSupported: false, nativeTools: true, httpMcp: false, systemPromptAppend: true, images: false },
    discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
    operations: {
      fork: { mode: 'rpc-method', rpcMethod: 'thread/fork', sessionIdParam: 'threadId', sessionIdPath: 'thread.id' },
      rewind: { mode: 'fork-at-turn', rpcMethod: 'thread/fork', sessionIdParam: 'threadId', turnIdParam: 'lastTurnId', sessionIdPath: 'thread.id' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
    mcp: { mode: 'none' },
  })
  const store = new CounterProjectStore(join(runtimeDir, 'counter.db'))
  const { registry } = createCounterMcpServer(store)
  const provider = `cli:${tpl.id}`
  const adapter = new CounterCliLlmAdapter(() => [{
    id: tpl.id,
    name: tpl.name,
    command: codexMock.executablePath,
    executablePath: codexMock.executablePath,
    version: '1.0.0',
    modelQuery: 'models',
    usageQuery: '',
    models: ['m1'],
    origin: 'custom',
    driver: 'codex-app-server',
  }], undefined, {
    cursorFilePath: null,
    nativeAcpBridge: {
      mcpRegistry: registry,
      getMcpUrl: () => undefined,
      resolveSession: () => ({ cwd: codexMock.cwd, projectId: 'p', roleId: 'main', origin: 'main' }),
      resolveRewindSource: sid => sid === 'child-with-turn'
        ? { parentSessionId: 'parent', lastTurnId: 't-cut', parentLastSyncedSeq: 10, inheritedEventCount: 8 }
        : { parentSessionId: 'parent', parentLastSyncedSeq: 10, inheritedEventCount: 8 },
    },
  })
  try {
    const parentLease = await adapter.cliHub.codexPool.acquire({
      executablePath: codexMock.executablePath,
      cwd: codexMock.cwd,
      args: tpl.launchArgs,
      template: tpl,
      taskKey: mainCliAcpTaskKey('parent', provider),
    })
    await parentLease.release()

    let forkedText = ''
    for await (const chunk of adapter.stream({
      provider,
      model: 'm1',
      sessionId: brandString<SessionId>('child-with-turn'),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'old-q' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'old-a' }] },
        { role: 'user', content: [{ type: 'text', text: 'new-q' }] },
      ],
    })) {
      if (chunk.type === 'text-delta') forkedText += chunk.text
    }
    expect(forkedText).toBe('forked-child|new-q')

    let replayText = ''
    for await (const chunk of adapter.stream({
      provider,
      model: 'm1',
      sessionId: brandString<SessionId>('child-no-turn'),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'old-q' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'old-a' }] },
        { role: 'user', content: [{ type: 'text', text: 'new-q' }] },
      ],
    })) {
      if (chunk.type === 'text-delta') replayText += chunk.text
    }
    expect(replayText.startsWith('fresh-1|')).toBe(true)
    expect(replayText).toContain('old-q')
    expect(replayText).toContain('new-q')
  } finally {
    await adapter.cliHub.disposeAll()
    registry.dispose()
    store.close()
  }
})

it('parses standard ACP v1 configOptions, switches model/effort via set_config_option, and skips unknown modes quietly', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'counter-runtime-acp-v1-'))
  dirs.push(runtimeDir)
  vi.stubEnv('COUNTER_RUNTIME_HOME', runtimeDir)

  const acpMock = mockCli(`
const calls = []
const configOptions = [
  { id: 'model', category: 'model', type: 'select', currentValue: 'm-default', options: [
    { value: 'm-default', name: 'Default Model' },
    { value: 'm-fast', name: 'Fast Model' },
  ] },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
    { value: 'default', name: 'Default' },
  ] },
  { id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [
    { value: 'build', name: 'Build' },
    { value: 'plan', name: 'Plan' },
  ] },
]
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  calls.push({method,configId:params?.configId,value:params?.value})
  if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}})
  else if(method==='session/new') send({id,result:{sessionId:'v1-s1',configOptions}})
  else if(method==='session/set_config_option') {
    const opt = configOptions.find(o => o.id === params.configId)
    if (opt) opt.currentValue = params.value
    send({id,result:{configOptions}})
  } else if(method==='session/set_model' || method==='session/set_mode') {
    send({id,error:{code:-32601,message:'Method not found'}})
  } else if(method==='session/prompt') {
    send({method:'session/update',params:{sessionId:'v1-s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(calls)}}}})
    send({id,result:{stopReason:'end_turn'}})
  } else send({id,result:{}})
})
`)
  const tpl = saveUserCliTemplate({
    schemaVersion: 1,
    id: 'acp-v1-config-opts',
    name: 'ACP v1 ConfigOpts',
    binary: acpMock.executablePath,
    protocol: 'acp-stdio',
    launchArgs: ['acp'],
    capabilities: { usageSupported: false, nativeTools: true, httpMcp: false, systemPromptAppend: false, images: true },
    discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
    operations: {
      fork: { mode: 'transcript-replay' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'rpc-method', rpcMethod: 'session/set_config_option' },
      setEffort: { mode: 'rpc-method', rpcMethod: 'session/set_config_option' },
    },
    mcp: { mode: 'none' },
  })
  const store = new CounterProjectStore(join(runtimeDir, 'counter.db'))
  const { registry } = createCounterMcpServer(store)
  const warnings: string[] = []
  const provider = `cli:${tpl.id}`
  const adapter = new CounterCliLlmAdapter(() => [{
    id: tpl.id,
    name: tpl.name,
    command: acpMock.executablePath,
    executablePath: acpMock.executablePath,
    version: '1.0.0',
    modelQuery: 'models',
    usageQuery: '',
    models: ['m-fast'],
    origin: 'custom',
    driver: 'acp-http-mcp',
  }], undefined, {
    cursorFilePath: null,
    nativeAcpBridge: {
      mcpRegistry: registry,
      getMcpUrl: () => undefined,
      resolveSession: () => ({ cwd: acpMock.cwd, projectId: 'p', roleId: 'main', origin: 'main', modeId: 'auto' }),
      onWarning: (msg) => { warnings.push(msg) },
    },
  })
  try {
    let text = ''
    for await (const chunk of adapter.stream({
      provider,
      model: 'm-fast',
      reasoningEffort: brandString('high'),
      sessionId: brandString<SessionId>('sess-v1'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    const recorded = JSON.parse(text) as Array<{ method: string; configId?: string; value?: string }>
    expect(recorded.some(c => c.method === 'session/set_model' || c.method === 'session/set_mode')).toBe(false)
    expect(recorded.some(c => c.method === 'session/set_config_option' && c.configId === 'model' && c.value === 'm-fast')).toBe(true)
    expect(recorded.some(c => c.method === 'session/set_config_option' && c.configId === 'effort' && c.value === 'high')).toBe(true)
    expect(warnings).toEqual([])

    const resolved = await adapter.resolveModel(provider, 'm-fast')
    expect(resolved.name).toBe('Fast Model')
    expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'high'])
  } finally {
    await adapter.cliHub.disposeAll()
    registry.dispose()
    store.close()
  }
})

it('targets only the issuing Codex turn and requires its matching receipt', async () => {
  const hub = new UnifiedCliSessionHub()
  const options = mockCli(`
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line)
  if(method==='turn/start') send({id,result:{turn:{id:'current'}}})
  else if(method==='turn/steer') {
    const ok = params.threadId==='thread' && params.expectedTurnId==='current'
      && params.input[0].type==='text' && params.input[0].text==='verified checkout'
    send({id,result:{turnId:ok?'current':'stale'}})
    if(ok) send({method:'turn/completed',params:{threadId:'thread',turn:{id:'current',status:'completed'}}})
  } else send({id,result:{thread:{id:'thread'}}})
})
`)
  try {
    const lease = await hub.codexPool.acquire({ ...options, taskKey: 'owner', template: getCliTemplate('codex-cli')! })
    expect(hub.codexPool.captureJobDelivery('owner')).toBeUndefined()
    const result = lease.session.prompt('go')
    await vi.waitFor(() => { expect(hub.codexPool.captureJobDelivery('owner')).toBeDefined() })
    expect(hub.codexPool.captureJobDelivery('other')).toBeUndefined()
    const send = hub.codexPool.captureJobDelivery('owner')!
    expect(await send('mismatch')).toBe(false)
    expect(await send('verified checkout')).toBe(true)
    await result
    expect(await send('too late')).toBe(false)
  } finally { await hub.disposeAll() }
})

it('requires an explicit compatible job delivery operation on custom templates', () => {
  const template = getCliTemplate('codex-cli')!
  const parse = (jobDelivery: unknown, protocol = template.protocol) => parseCliAdapterTemplate({
    ...template, protocol, operations: { ...template.operations, jobDelivery },
  }, 'custom')
  expect(parse(undefined).operations.jobDelivery).toBeUndefined()
  expect(parse({ mode: 'deferred' }).operations.jobDelivery?.mode).toBe('deferred')
  expect(() => parse({ mode: 'active-turn', rpcMethod: ' ' })).toThrow(/jobDelivery/u)
  expect(() => parse(template.operations.jobDelivery, 'acp-stdio')).toThrow(/jobDelivery/u)
})

it('destroys a running CLI lease when workspace permissions change', async () => {
  const cli = mockCli(`
const send = obj => console.log(JSON.stringify(obj))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const {id,method} = JSON.parse(line)
  if(method==='turn/start') send({id,result:{turn:{id:'active'}}})
  else send({id,result:{thread:{id:'thread'}}})
})
`)
  const store = new CounterProjectStore(join(cli.cwd, 'counter.db'))
  const { registry } = createCounterMcpServer(store)
  const grant = new AbortController()
  const provider = 'cli:codex-cli'
  const key = mainCliAcpTaskKey('owner', provider)
  const adapter = new CounterCliLlmAdapter(() => [{
    id: 'codex-cli', name: 'Codex CLI', command: cli.executablePath, executablePath: cli.executablePath,
    version: 'test', modelQuery: 'models', usageQuery: '', models: ['test'], origin: 'builtin', driver: 'codex-app-server',
  }], undefined, {
    cursorFilePath: null,
    nativeAcpBridge: {
      mcpRegistry: registry,
      getMcpUrl: () => undefined,
      resolveSession: () => ({ cwd: cli.cwd, projectId: 'p', roleId: 'main', origin: 'main', grantSignal: grant.signal }),
    },
  })
  try {
    const turn = (async () => {
      for await (const chunk of adapter.stream({
        provider, model: 'test', sessionId: brandString<SessionId>('owner'),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'wait' }] }],
      })) {
        if (chunk.type === 'finish') return chunk.reason.kind
      }
      return 'unfinished'
    })()
    await vi.waitFor(() => { expect(adapter.cliHub.codexPool.captureJobDelivery(key)).toBeDefined() }, { timeout: 3_000 })
    grant.abort()
    expect(await turn).toBe('aborted')
    expect(adapter.cliHub.codexPool.acquireExisting(key)).toBeUndefined()
  } finally {
    await adapter.cliHub.disposeAll()
    registry.dispose()
    store.close()
  }
})

it('keeps role catalogs distinct on ACP startup and reuse only when requested by the template', async () => {
  const template = getCliTemplate('antigravity-cli')!
  const atlas = { roleId: 'atlas', origin: 'subagent' } as const
  const parse = (catalogScope: unknown) => parseCliAdapterTemplate({
    ...template, id: 'third-party', mcp: { mode: 'acp-capability', catalogScope },
  }, 'custom')
  expect(cliMcpServerName(parse(undefined), atlas)).toBe('counter')
  expect(cliMcpServerName(parse('role'), atlas)).toBe('counter_atlas')
  expect(cliMcpServerName(template, { ...atlas, roleId: 'coder' })).toBe('counter_worker')
  expect(() => parse('unknown')).toThrow(/catalogScope/u)
  const cli = mockCli(`
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line)
  const result = method==='initialize' ? {protocolVersion:1,agentCapabilities:{}}
    : {sessionId:params.mcpServers?.[0]?.name}
  console.log(JSON.stringify({id,result}))
})
`)
  const pool = new CounterAcpPool()
  try {
    const options = { ...cli, template, mcpUrl: 'http://localhost/', mcpToken: 'test' }
    for (const [taskKey, caller, name] of [
      ['main', { roleId: 'main', origin: 'main' }, 'counter'],
      ['atlas', atlas, 'counter_atlas'],
      ['second', atlas, 'counter_atlas'],
    ] as const) {
      const lease = await pool.acquire({ ...options, taskKey, mcpServerName: cliMcpServerName(template, caller) })
      expect(lease.session.sessionId).toBe(name)
      expect(lease.reusedProcess).toBe(taskKey === 'second')
      await lease.release()
    }
  } finally { await pool.disposeAll() }
})

it('rejects a refused model before prompting and clears the failed warm route', async () => {
  const cli = mockCli(`
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line)
  const result = method==='initialize' ? {protocolVersion:1,agentCapabilities:{}}
    : {sessionId:'test',configOptions:[{id:'model',category:'model',type:'select',options:[]}]}
  const reject = params?.modelId==='invalid' || params?.value==='invalid'
  console.log(JSON.stringify(reject ? {id,error:{code:-32602,message:'invalid model'}} : {id,result}))
})
`)
  const pool = new CounterAcpPool()
  const options = { ...cli, template: getCliTemplate('antigravity-cli')!, taskKey: 'route' }
  try {
    const invalid = { ...options, model: 'invalid' }
    await expect(pool.acquire(invalid)).rejects.toThrow(/could not select model/u)
    const first = await pool.acquire({ ...options, model: 'medium' })
    await first.release()
    await expect(pool.acquire(invalid)).rejects.toThrow(/could not select model/u)
    expect(pool.hasWarmSession('route')).toBe(false)
    const recovered = await pool.acquire({ ...options, model: 'low' })
    await recovered.release()
  } finally { await pool.disposeAll() }
})
