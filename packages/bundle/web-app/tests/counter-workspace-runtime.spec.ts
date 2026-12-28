/// <reference types="node" />
import { projectWorkspace, selectCommandTarget } from '../src/counter-workspace-runtime.ts'
import { guardMounts } from '../src/counter-mount-guard.ts'
import { ClaudeCodePool } from '../src/counter-claude-driver.ts'
import { executeShellPipelineStep } from '../src/counter-command-pipeline.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { JsonlSessionPersistence } from '../../../session/session-persistence-jsonl/src/index.ts'
import { createIsolatedWorktree, createWorkingTreeSnapshotCommit, extractWorktreePatch } from '../src/counter-worktree-isolation.ts'
import { coordinateCrossRepoApply, planCrossRepoExecution, resolveCanonicalRepoKey } from '../src/counter-cross-repo.ts'
import { registerCounterFlowRoutes } from '../src/counter-flow-service.ts'
import { assembleCliPromptText, type CounterCliNativeAcpBridge } from '../src/counter-cli-llm-adapter.ts'
import {
  loadWorkspaceFoldersMap, mergeWorkspaceFoldersIntoSessionMounts, normalizeWorkspaceFolders, saveWorkspaceFolders,
} from '../src/counter-workspace-folders.ts'
import { EMPTY_SESSION_MOUNTS_MANIFEST, readWorkspaceReference, resolveDirectedWriteTarget } from '../src/counter-session-mounts.ts'

let home: string
let primary: string
let secondary: string
const cleanup: Array<() => void> = []
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'counter-workspace-')))
  vi.stubEnv('COUNTER_RUNTIME_HOME', home)
  primary = join(home, 'main')
  secondary = join(home, 'other root')
  mkdirSync(primary)
  mkdirSync(secondary)
  writeFileSync(join(primary, 'file.txt'), 'wrong-root')
  writeFileSync(join(secondary, 'file.txt'), 'correct-root')
})
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  vi.unstubAllEnvs()
  rmSync(home, { force: true, recursive: true })
})

it('keeps automatic aliases unique, rejects overlaps and strips stale workspace grants from legacy logs', () => {
  const nested = join(secondary, 'nested')
  mkdirSync(nested)
  const third = join(home, '.hidden')
  mkdirSync(third)
  expect(() => normalizeWorkspaceFolders([{ path: primary }, { path: secondary }, { path: nested }])).toThrow(/overlap/u)
  const folders = normalizeWorkspaceFolders([{ path: primary }, { path: secondary }, { path: third, alias: 'other-root' }])
  const manifest = mergeWorkspaceFoldersIntoSessionMounts(folders, EMPTY_SESSION_MOUNTS_MANIFEST, false)
  expect(manifest.mounts.map(m => m.alias)).toEqual(['other-root-2', 'other-root'])
  expect(mergeWorkspaceFoldersIntoSessionMounts(undefined, manifest).mounts).toHaveLength(0)
})

it('defaults new folders to read-write and preserves explicit restrictions across partial updates', () => {
  const added = join(home, 'new')
  mkdirSync(added)
  const saved = normalizeWorkspaceFolders([{ path: primary }, { path: secondary, access: 'read-only' }])
  const updated = normalizeWorkspaceFolders([{ path: primary }, { path: added }, { path: secondary, alias: 'docs' }], saved)
  expect(() => normalizeWorkspaceFolders([{ path: secondary }], saved)).toThrow(/writable primary/u)
  expect(normalizeWorkspaceFolders([{ path: secondary, access: 'read-write' }], saved)[0]?.primary).toBe(true)
  expect(updated.map(f => f.access)).toEqual(['read-write', 'read-write', 'read-only'])
  expect(() => normalizeWorkspaceFolders([{ path: primary }, { path: added, access: 'invalid' as never }])).toThrow(/access/u)
})

it('binds reads and directed writes to canonical roots, rejecting stale and replaced folders', () => {
  const resolve = (access: 'read-only' | 'read-write') => mergeWorkspaceFoldersIntoSessionMounts(
    normalizeWorkspaceFolders([{ path: primary }, { path: secondary, alias: 'sub', access }]), EMPTY_SESSION_MOUNTS_MANIFEST, false,
  )
  const manifest = resolve('read-write')
  const target = { primaryRoot: primary, targetMount: '@sub', manifest }
  expect(resolveDirectedWriteTarget(target).executionRoot).toBe(secondary)
  expect(() => resolveDirectedWriteTarget({ ...target, manifest: resolve('read-only') })).toThrow(/read-only/u)
  expect(readWorkspaceReference(manifest, '@sub')).toContain('file.txt')
  expect(() => readWorkspaceReference(manifest, '@sub/../main/file.txt')).toThrow(/boundary/u)
  expect(() => readWorkspaceReference(manifest, '@sub/.env')).toThrow(/sensitive/u)
  rmSync(secondary, { recursive: true })
  symlinkSync(primary, secondary, 'dir')
  expect(() => readWorkspaceReference(manifest, '@sub/file.txt')).toThrow(/changed/u)
  expect(() => resolveDirectedWriteTarget(target)).toThrow(/changed/u)
})

it('propagates workspace-only folders through required context, the CLI bridge, MCP, and removal', async () => {
  const file = join(home, 'workspace-folders.json')
  const folders = normalizeWorkspaceFolders([{ path: primary }, { path: secondary, alias: 'sub', access: 'read-only' }])
  saveWorkspaceFolders(file, 'ws', folders)
  const session = { id: 'main', header: { cwd: primary }, snapshotEvents: () => [] }
  const agent = { id: session.id, session, options: {}, model: { current: () => ({ provider: 'local', model: 'test' }) } }
  const agents = new Map<string, unknown>([[session.id, agent]])
  type Handler = (request: Readable, response: unknown) => Promise<void>
  const routes = new Map<string, Handler>()
  const tools = new Map<string, { name: string }>()
  let context!: { required: boolean; text(input: { agent: unknown }): string }
  let rules!: typeof context
  let bridge!: CounterCliNativeAcpBridge
  const listeners: Array<(s: typeof session, e: { type: string }) => void> = []
  const services: Record<string, unknown> = {
    agents, workspaceRegistry: { list: () => [{ id: 'ws', path: primary, sessionIds: ['main'] }] },
    tools: {
      register(def: { name: string }) { tools.set(def.name, def); return () => tools.delete(def.name) },
      getAll: () => [...tools.values()], get: (name: string) => tools.get(name),
    },
    systemPrompt: {
      getContextOrder: () => 1, getSectionOrder: () => 1, section: () => () => {},
      context(entry: typeof context & { name: string }) {
        if (entry.name === 'counter:timeline-rules') rules = entry
        else context = entry
        return () => {}
      },
    },
  }
  const ctx = {
    ...services, get: (name: string) => services[name],
    effect(fn: () => () => void) { const off = fn(); if (typeof off === 'function') cleanup.push(off) },
    on(name: string, fn: typeof listeners[number]) {
      if (name === 'session/event') listeners.push(fn)
      return () => {}
    }, emit: () => {},
    inject(names: string[], fn: (scope: unknown) => void) { if (names.every(n => n in services)) fn(ctx) },
    webServer: {
      register(route: { path: string; handler: Handler }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  registerCounterFlowRoutes(ctx as never, { onNativeAcpBridge: (value) => { bridge = value } })
  expect(context.required).toBe(true)
  const snapshot = context.text({ agent })
  expect(snapshot).toContain('2 folders')
  expect(snapshot).toContain(`@sub = "${secondary}"`)
  expect(context.text({ agent: { session: { ...session, id: 'independent', header: { cwd: secondary } } } })).toBe('')
  expect(context.text({ agent: { session: { ...session, id: 'child', header: { cwd: home, origin: 'subagent', parentSession: 'main' } } } })).toBe(snapshot)
  const live = bridge.resolveSession('main')!
  services.approval = { request: () => Promise.resolve('allowed-once') }
  const controller = new AbortController()
  expect(await live.requestCodexApproval!('Codex · command', 'git status', controller.signal)).toBe(true)
  controller.abort()
  expect(await live.requestCodexApproval!('Codex · command', 'git status', controller.signal)).toBe(false)
  expect(live.workspaceContext).toBe(snapshot)
  expect(live.readOnlyRoots).toEqual([secondary])
  expect(snapshot).toContain('read-only; reference only, no edits or write delegation')
  expect(snapshot).toContain('Before planning writes')
  const shell = tools.get('run_command') as unknown as {
    execute(args: unknown, exec: unknown): Promise<{ ok: boolean }>
  }
  const run = (command: string) => shell.execute({ command }, { agent, signal: new AbortController().signal })
  if (process.platform === 'darwin') {
    expect((await run(`cat "${secondary}/file.txt" > local.txt`)).ok).toBe(true)
    expect(readFileSync(join(primary, 'local.txt'), 'utf8')).toBe('correct-root')
    expect((await run(`echo edited > "${secondary}/file.txt"`)).ok).toBe(false)
    expect(readFileSync(join(secondary, 'file.txt'), 'utf8')).toBe('correct-root')
  }
  const prompt = assembleCliPromptText({ rawTranscript: '@sub', latestUserText: '@sub', canSendDelta: true, advertisedCommands: [], workspaceContext: snapshot })
  expect(prompt).toContain(secondary)
  const slash = assembleCliPromptText({
    rawTranscript: '/review @sub', latestUserText: '/review @sub', canSendDelta: true, advertisedCommands: ['review'], workspaceContext: snapshot,
  })
  expect(slash.startsWith('/review @sub')).toBe(true)
  expect(slash.match(/\/review/gu)).toHaveLength(1)
  expect(slash).toContain(secondary)
  const token = bridge.mcpRegistry.issueToken({ sessionId: 'main', projectId: live.projectId })
  const post = async (path: string, data: unknown, bearer = token) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' },
    })
    let output = ''
    await routes.get(path)!(req, { writeHead() {}, end(chunk: string) { output += chunk } })
    return output
  }
  const mcp = (method: string, params: unknown) => post('/api/counter/mcp', { jsonrpc: '2.0', id: 1, method, params })
  expect(rules.required).toBe(true)
  expect(rules.text({ agent })).toBe('')
  const rule = (summary: string, content: string) => mcp('tools/call', {
    name: 'project_apply_change', arguments: { action: 'apply_constraint', assetId: 'minimum', type: 'rule', summary, content },
  })
  await rule('At least one', 'Reject zero')
  const original = rules.text({ agent })
  expect(original).toContain('minimum@v1')
  expect(original).toContain('Reject zero')
  expect(rules.text({ agent })).toBe(original)
  await rule('At least two', 'Long body '.repeat(100))
  const revised = rules.text({ agent })
  expect(revised).toContain('minimum@v2')
  expect(revised).not.toContain('Long body')
  expect(revised).not.toContain('Reject zero')
  expect(rules.text({ agent: { session: { id: 'other', header: { cwd: secondary } } } })).toBe('')
  const listed = await mcp('tools/list', {})
  expect(listed).toContain('workspace_read')
  expect(listed).not.toContain('job_wait')
  expect(listed).toContain('job_cancel')
  expect(listed).toContain('run_command')
  const events = session.snapshotEvents
  Object.assign(session, { snapshotEvents: () => [{ type: 'sandbox/mode', data: { mode: 'read-only' } }] })
  for (const fn of listeners) fn(session, { type: 'sandbox/mode' })
  const restricted = await mcp('tools/list', {})
  expect(restricted).not.toContain('"name":"run_command"')
  expect(restricted).not.toContain('"name":"subagent"')
  expect(await mcp('tools/call', { name: 'run_command', arguments: { command: 'pwd' } })).toContain('unavailable in plan mode')
  expect(bridge.resolveSession('main')?.readOnlyRoots).toEqual([primary, secondary].sort())
  await expect(run('pwd')).rejects.toThrow(/read-only/u)
  session.snapshotEvents = events
  for (const fn of listeners) fn(session, { type: 'sandbox/mode' })
  const read = () => mcp('tools/call', { name: 'workspace_read', arguments: { path: '@sub/file.txt' } })
  expect(await read()).toContain('correct-root')
  const atlas = bridge.mcpRegistry.issueToken({ sessionId: 'main', projectId: live.projectId, roleId: 'atlas' })
  const atlasCall = (name: string, args: unknown) => post('/api/counter/mcp', {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args },
  }, atlas)
  const lookup = await atlasCall('timeline_read', { view: 'asset_detail', assetId: 'minimum' })
  expect(lookup).toContain('At least two')
  expect(lookup).not.toContain('denied')
  const invalidOp = await atlasCall('atlas_query', { op: 'grep' })
  expect(invalidOp).toContain('not permitted')
  expect(invalidOp).toContain('search')
  const batch = await atlasCall('atlas_query', { op: 'read_range', paths: ['file.txt', '@sub/file.txt', 'file.txt'] })
  expect(batch.match(/wrong-root/gu)).toHaveLength(1)
  expect(batch).toContain('correct-root')
  writeFileSync(join(primary, 'search.js'), 'wrong-root')
  writeFileSync(join(secondary, 'search.js'), 'correct-root')
  const search = await atlasCall('atlas_query', { op: 'search', terms: ['WRONG', 'correct', '-root'], mount: '*' })
  expect(search.match(/wrong-root/gu)).toHaveLength(1)
  expect(search.match(/correct-root/gu)).toHaveLength(1)
  expect(await atlasCall('atlas_query', { op: 'search', terms: ['not-found', 'WRONG'] })).toContain('wrong-root')
  expect(await atlasCall('atlas_query', { op: 'search', terms: Array(9).fill('wrong') })).toContain('1–8')
  expect(await atlasCall('atlas_query', { op: 'read_range', paths: ['file.txt', '../file.txt'] })).not.toContain('wrong-root')
  expect(await atlasCall('atlas_query', { op: 'read_range', paths: ['file.txt'], mount: '*' })).toContain('wildcard')
  expect(await atlasCall('run_command', { command: 'pwd' })).toContain('denied')
  expect(await atlasCall('project_apply_change', {})).toContain('denied')
  const atlasList = await post('/api/counter/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }, atlas)
  expect(atlasList).toContain('atlas_expand')
  expect(atlasList).not.toContain('switch_role')
  const directory = await mcp('tools/call', { name: 'flow_read', arguments: {} })
  expect(directory).toContain('responsibility')
  expect(directory).toContain('modelSummary')
  expect(directory).not.toContain('switchCostTier')
  expect(directory).not.toContain('versions')
  expect(await mcp('tools/call', { name: 'flow_read', arguments: { detail: true } })).toContain('versions')
  const query = () => post('/api/counter/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'atlas_query', arguments: { op: 'read_range', path: '@sub/file.txt' } },
  }, atlas)
  expect(await query()).toContain('correct-root')
  let pluginCalls = 0
  const plugin = {
    name: 'example_external', description: 'Probe external execution', parameters: { type: 'object' },
    execute(_args: unknown, { signal }: { signal: AbortSignal }) {
      pluginCalls++
      return new Promise<string>((resolve) => {
        signal.addEventListener('abort', () => { resolve('stale plugin data') }, { once: true })
      })
    },
  }
  tools.set(plugin.name, plugin)
  const callPlugin = () => mcp('tools/call', { name: 'counter_plugin_call', arguments: { name: plugin.name } })
  expect(await callPlugin()).toContain('cannot enforce')
  expect(pluginCalls).toBe(0)
  // A child retains the parent's durable header, but its CLI MUST launch
  // at the root assigned by the subagent coordinator.
  saveWorkspaceFolders(file, 'ws', normalizeWorkspaceFolders([
    { path: primary }, { path: secondary, alias: 'sub', access: 'read-write' },
  ]))
  expect(bridge.resolveSession('main')?.readOnlyRoots).toEqual([])
  expect(context.text({ agent })).toContain('read-write; run_command(targetMount:"sub"')
  expect(listed).toContain('targetMount')
  const runIn = (targetMount: string, command: string, cwd?: string) =>
    shell.execute({ targetMount, command, ...cwd ? { cwd } : {} }, { agent, signal: new AbortController().signal })
  await expect(runIn('missing', 'pwd')).rejects.toThrow(/removed/u)
  await expect(runIn('@', 'pwd')).rejects.toThrow(/alias/u)
  await expect(runIn('sub', 'pwd', '../main')).rejects.toThrow(/escapes/u)
  if (process.platform === 'darwin') {
    symlinkSync(primary, join(secondary, 'link'))
    await expect(runIn('sub', 'pwd', 'link')).rejects.toThrow(/escapes/u)
    const direct = await mcp('tools/call', {
      name: 'run_command', arguments: { targetMount: '@sub', command: 'cat file.txt && echo direct > edited.txt' },
    })
    expect(direct).toContain('correct-root')
    expect(readFileSync(join(secondary, 'edited.txt'), 'utf8')).toBe('direct\n')
    expect((await runIn('sub', `echo wrong > "${primary}/file.txt"`)).ok).toBe(false)
    expect(readFileSync(join(primary, 'file.txt'), 'utf8')).toBe('wrong-root')
    const pipeline = tools.get('command_pipeline') as unknown as typeof shell
    const check = await pipeline.execute({
      targetMount: 'sub', steps: [{ id: 'one', kind: 'run', command: 'test -f edited.txt' }],
    }, { agent, callId: 'test', signal: new AbortController().signal })
    expect(check.ok).toBe(true)
    expect(bridge.resolveSession('main')?.cwd).toBe(primary)
    expect(bridge.resolveSession('main')?.projectId).toBe(live.projectId)
  }
  if (process.platform === 'darwin') {
    const service = services.workspaceRegistry
    let revision = 0
    let managed = loadWorkspaceFoldersMap(file)['ws']
    services.workspaceRegistry = {
      list: () => [{ id: 'ws', path: primary, sessionIds: ['main'] }],
      getFolderPolicy: () => ({ revision, folders: managed }),
      configureFolders(input: { folders: typeof folders; expectedRevision: number }) {
        if (input.expectedRevision !== revision) throw new Error('Workspace revision conflict.')
        managed = input.folders
        revision++
        return Promise.resolve({ id: 'ws', path: primary, title: 'test' })
      },
    }
    const before = bridge.resolveSession('main')!
    const pendingPlugin = callPlugin()
    await vi.waitFor(() => { expect(pluginCalls).toBe(1) })
    const command = runIn('sub', 'echo ready > ready; (sleep 0.6; echo stale > stale) & wait')
    await vi.waitFor(() => { expect(existsSync(join(secondary, 'ready'))).toBe(true) })
    const update = (expectedRevision: number, list: typeof folders) => post('/api/counter/workspaces/update', {
      workspaceId: 'ws', expectedRevision, folders: list,
    })
    expect(await update(0, folders)).toContain('"revision":1')
    expect(before.grantSignal?.aborted).toBe(true)
    const interrupted = await pendingPlugin
    expect(interrupted).not.toContain('stale plugin data')
    expect(interrupted).toContain('grants changed')
    expect((await command).ok).toBe(false)
    const current = bridge.resolveSession('main')!
    expect(current.readOnlyRoots).toContain(secondary)
    expect(await update(0, loadWorkspaceFoldersMap(file)['ws'])).toContain('revision conflict')
    expect(current.grantSignal?.aborted).toBe(false)
    await expect(runIn('sub', 'pwd')).rejects.toThrow(/read-only/u)
    await new Promise(resolve => setTimeout(resolve, 750))
    expect(existsSync(join(secondary, 'stale'))).toBe(false)
    services.workspaceRegistry = service
  }
  const executeGuardedWrite = (roots: readonly string[], dir: string) => {
    const [bin, args] = guardMounts('/bin/sh', ['-c', 'echo probe > "$1"/probe', 'probe', dir], roots)
    execFileSync(bin, args, { stdio: 'pipe' })
  }
  const launches: string[] = []
  services.subagents = {
    startActivation({ childId, cwd }: { childId: string; cwd: string }) {
      agents.set(childId, {
        id: childId,
        session: { ...session, id: childId, header: { cwd: primary, origin: 'subagent', parentSession: session.id } },
      })
      const child = bridge.resolveSession(childId)
      if (!child) throw new Error('No CLI session for worker')
      expect(child.readOnlyRoots).toEqual([primary])
      expect(child.workspaceContext).toContain('@sub is the assigned repo')
      if (process.platform === 'darwin') {
        expect(() => { executeGuardedWrite(child.readOnlyRoots ?? [], primary) }).toThrow()
        executeGuardedWrite(child.readOnlyRoots ?? [], secondary)
      }
      if (launches.length === 0) {
        saveWorkspaceFolders(file, 'ws', folders)
        const revoked = bridge.resolveSession(childId)!
        expect(revoked.readOnlyRoots).toEqual([primary, secondary].sort())
        expect(revoked.workspaceContext).toContain('read-only, stop edits')
        saveWorkspaceFolders(file, 'ws', normalizeWorkspaceFolders([{ path: primary }, { path: secondary, alias: 'sub', access: 'read-write' }]))
        expect(child.grantSignal?.aborted).toBe(true)
      }
      launches.push(child.cwd)
      return {
        childId, result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: () => Promise.resolve(agents.delete(childId)), cwd,
      }
    },
  }
  const subagent = tools.get('subagent') as unknown as {
    execute(args: unknown, exec: unknown): Promise<unknown>
  }
  await expect(subagent.execute({ fork: true, targetMount: 'sub', prompt: 'Test secondary cwd' },
    { agent, signal: new AbortController().signal })).rejects.toThrow(/grants changed/u)
  const malformed = { prompt: 'Work in @sub (targetMount="sub")' }
  expect(await mcp('tools/call', { name: 'subagent', arguments: malformed })).toContain('No worker started')
  await expect(subagent.execute(malformed, { agent, signal: new AbortController().signal })).rejects.toThrow(/targetMount/u)
  await subagent.execute({ fork: true, targetMount: 'sub', tasks: [{ title: 'Branch', prompt: 'Check cwd' }] },
    { agent, signal: new AbortController().signal })
  expect(launches).toEqual([secondary, secondary])
  expect(bridge.resolveSession('main')?.cwd).toBe(primary)
  saveWorkspaceFolders(file, 'ws', folders)
  expect(bridge.resolveSession('main')?.readOnlyRoots).toEqual([secondary])
  await expect(runIn('sub', 'pwd')).rejects.toThrow(/read-only/u)
  saveWorkspaceFolders(file, 'ws', folders.slice(0, 1))
  await expect(runIn('sub', 'pwd')).rejects.toThrow(/removed/u)
  expect(context.text({ agent })).toBe('')
  expect(await mcp('tools/list', {})).not.toContain('workspace_read')
  expect(await read()).toContain('Unknown workspace folder')
  expect(await query()).toContain('Mount access denied')
  // Moving the workspace anchor must not silently promote the old cwd to read-write.
  services.workspaceRegistry = {
    list: () => [{ id: 'ws', path: secondary, sessionIds: ['main'] }],
    projectBindings: () => [{ projectId: live.projectId, path: secondary, sessionIds: ['main'] }],
  }
  expect(bridge.resolveSession('main')?.projectId).toBe(live.projectId)
  expect(rules.text({ agent })).toContain('minimum@v2')
  const pinned = await post('/api/counter/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'atlas_query', arguments: { op: 'read_range', path: 'file.txt' } },
  }, atlas)
  expect(pinned).toContain('wrong-root')
  expect(pinned).not.toContain('correct-root')
  saveWorkspaceFolders(file, 'ws', normalizeWorkspaceFolders([
    { path: secondary }, { path: primary, access: 'read-only' },
  ]))
  expect(bridge.resolveSession('main')?.canEditFiles).toBe(false)
  expect(bridge.resolveSession('main')?.readOnlyRoots).toContain(primary)
  await expect(run('pwd')).rejects.toThrow(/read-only/u)
  expect(await mcp('tools/list', {})).not.toContain('"name":"run_command"')
  saveWorkspaceFolders(file, 'ws', normalizeWorkspaceFolders([{ path: secondary }]))
  expect(bridge.resolveSession('main')?.canEditFiles).toBe(false)
  const order: string[] = []
  services.agentLoop = { disposeSession(id: string) { order.push('dispose'); agents.delete(id) } }
  const storage = { root: join(home, 'sessions') }
  const persistence = new JsonlSessionPersistence(new Context(), storage)
  for (const id of ['main', 'main-similar']) {
    const handle = await persistence.create({
      version: SESSION_FORMAT_VERSION, id: id as SessionId, cwd: primary, createdAt: 1, isSeeded: false,
    })
    await handle.flush()
    await handle.close()
  }
  expect(await persistence.list()).toHaveLength(2)
  services.sessionPersistence = { delete(id: SessionId) { order.push('delete'); return persistence.delete(id) } }
  services.workspaceRegistry = { deleteSession() { order.push('remove') } }
  expect(await post('/api/counter/sessions/delete', { sessionId: 'main' })).toContain('"ok":true')
  expect(order).toEqual(['dispose', 'delete', 'remove'])
  const reopened = new JsonlSessionPersistence(new Context(), storage)
  expect((await reopened.list()).map(item => item.header.id)).toEqual(['main-similar'])
  expect(bridge.resolveSession('main')).toBeUndefined()
})

it('keeps a single @ in the editor, clipboard and wire value and invalidates a reassigned alias', async () => {
  const { registerCounterMountReferenceSource } = await import('../../../client/ui-settings-models/src/client/counter-mount-references.ts')
  type Candidate = { name: string; value: string }
  const session = { sessionId: 's' }
  const signal = new AbortController().signal
  let source!: {
    trigger: string
    candidates(s: typeof session, req: { query: string; signal: AbortSignal }): Promise<Candidate[]>
    onPick(pick: { session: typeof session; candidate: Candidate; action?: string }): {
      insert: { label: string; clipboardText: string; ref: string }
    }
    codec: { serialize(ref: string, signal: AbortSignal): Promise<string> }
  }
  const ctx = {
    inject(_names: string[], fn: (scope: unknown) => void) { fn(ctx) },
    effect(fn: () => () => void) { cleanup.push(fn()) },
    get: () => ({ registerSource(src: typeof source) { source = src; return () => {} } }),
  }
  let mountId = 'ws_old'
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({
    ok: true, mounts: [{ mountId, alias: 'sub', access: 'read-only' }],
    files: [{ mountId, alias: 'sub', path: '@sub/file.txt', relativePath: 'file.txt', isDirectory: false }],
  })))
  cleanup.push(() => { vi.unstubAllGlobals() })
  registerCounterMountReferenceSource(ctx as never, key => key)
  expect(source.trigger).toBe('@')
  const [root] = await source.candidates(session, { query: '', signal })
  if (!root) throw new Error('Missing root')
  expect(root.name).toBe('@sub')
  expect(source.onPick({ session, candidate: root, action: 'drill' })).toMatchObject({ text: '@sub/', continue: true })
  const chip = source.onPick({ session, candidate: root }).insert
  expect(chip.label).toBe('sub')
  expect(chip.clipboardText).toBe('@sub')
  expect(await source.codec.serialize(chip.ref, signal)).toBe('@sub')
  const [file] = await source.candidates(session, { query: 'sub/', signal })
  if (!file) throw new Error('Missing file')
  const fileChip = source.onPick({ session, candidate: file }).insert
  expect(fileChip.label).toBe('sub/file.txt')
  expect(await source.codec.serialize(fileChip.ref, signal)).toBe('@sub/file.txt')
  mountId = 'ws_new'
  await expect(source.codec.serialize(chip.ref, signal)).rejects.toThrow(/no longer mounted/u)
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(root: string): void {
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Counter Test')
  git(root, 'config', 'user.email', 'counter@example.test')
  git(root, 'add', 'file.txt')
  git(root, 'commit', '-m', 'baseline')
}

it('keeps Timeline separate across two same-branch repositories and invalidates the old pack', () => {
  seedRepo(primary)
  seedRepo(secondary)
  const store = new CounterProjectStore(join(home, 'projects.db'))
  cleanup.push(() => { store.close() })
  const projectId = store.ensureProjectByRoot(primary).id
  const other = store.ensureProjectByRoot(secondary)
  const meta = { actor: 'main', sourceRef: 'test', projectId }
  store.createTask({ ...meta, requestId: 'task', id: 'task', title: 'One', goal: 'One', acceptance: ['OK'] })
  const pack = store.buildContextPack({
    ...meta, requestId: 'pack', taskId: 'task', assigneeRoleId: 'main', budgetTokens: 2048,
  })
  expect(store.contextConstraintConflict(pack)).toBeUndefined()
  store.setWorkspaceBindings(() => [{ projectId, path: secondary, sessionIds: ['old'] }])
  expect(store.currentCheckout(projectId)).toBe(pack.l1.checkout)
  expect(store.contextConstraintConflict(pack)).toContain('primary directory changed')
  expect(store.ensureProjectByRoot(secondary).id).toBe(projectId)
  expect(store.findProjectByRoot(primary, 'old')?.id).toBe(projectId)
  expect(store.ensureProjectByRoot(primary).id).not.toBe(projectId)
  expect(store.getTask(other.id, 'task')).toBeUndefined()
  expect(store.getTask(projectId, 'task')?.title).toBe('One')
})

it('separates linked checkouts but groups sibling packages, and refuses mixed non-Git parallel batches', () => {
  seedRepo(primary)
  const linked = join(home, 'linked')
  git(primary, 'worktree', 'add', '-b', 'feature', linked)
  expect(resolveCanonicalRepoKey(primary).repoKey).not.toBe(resolveCanonicalRepoKey(linked).repoKey)
  const subdir = join(primary, 'nested')
  mkdirSync(subdir)
  expect(resolveCanonicalRepoKey(primary).repoKey).toBe(resolveCanonicalRepoKey(subdir).repoKey)
  const branch = { branchId: 'a', title: 'a', targetMountId: 'a', targetAlias: 'a', targetRoot: primary, writeScope: ['file.txt'] }
  expect(planCrossRepoExecution([branch, { ...branch, branchId: 'b', targetRoot: secondary }]).canRunParallel).toBe(false)
  expect(planCrossRepoExecution([{ ...branch, targetRoot: subdir, writeScope: ['../outside'] }]).canRunParallel).toBe(false)
})

it('preserves staged drafts, checks both sides of renames and recovers a two-repo batch after a branch switch', async () => {
  const roots = [primary, secondary]
  const name = '结果 文件.txt'
  const batches = []
  for (const root of roots) {
    seedRepo(root)
    writeFileSync(join(root, 'draft'), 'staged')
    git(root, 'add', 'draft')
    writeFileSync(join(root, 'draft'), 'unstaged')
    const snapshot = await createWorkingTreeSnapshotCommit(root)
    const worker = await createIsolatedWorktree(root, 'worker', snapshot.snapshotCommit)
    try {
      git(worker.worktreePath, 'mv', 'file.txt', name)
      const denied = await extractWorktreePatch(worker.worktreePath, snapshot.snapshotCommit, 'move', [name])
      expect(denied.outOfScopeFiles).toEqual(['file.txt'])
      const patch = await extractWorktreePatch(worker.worktreePath, snapshot.snapshotCommit, 'move', [name, 'file.txt'])
      expect(patch.touchedFiles).toContain(name)
      batches.push({
        targetRoot: root, alias: root === primary ? 'main' : 'sub', repoKey: resolveCanonicalRepoKey(root).repoKey,
        baseSnapshotCommit: snapshot.snapshotCommit, expectedHead: snapshot.baseHeadCommit, expectedBranch: 'main', patches: [patch],
      })
    } finally {
      await worker.cleanup()
    }
  }
  git(secondary, 'switch', '-c', 'other')
  const blocked = await coordinateCrossRepoApply(batches, { preserveDir: join(home, 'recovery') })
  expect(blocked.status).toBe('precheck_failed')
  expect(blocked.repos[1]?.message).toMatch(/branch changed/u)
  for (const repo of blocked.repos) {
    expect(repo.preservedPatchFiles).toHaveLength(1)
    git(repo.targetRoot, 'apply', '--check', ...repo.preservedPatchFiles)
    expect(readFileSync(join(repo.targetRoot, 'file.txt'), 'utf8')).toContain('root')
  }
  git(secondary, 'switch', 'main')
  if (process.platform !== 'win32') {
    // Hold the actual apply subprocess open after both dry runs, then revoke mid-write.
    const shim = join(home, 'git')
    const ready = join(home, 'applying')
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    writeFileSync(shim, `#!/bin/sh
if [ "$1" = apply ] && [ "$2" != --check ]; then
  touch "$COUNTER_APPLY_READY"
  exec sleep 10
fi
exec "${realGit}" "$@"
`, { mode: 0o700 })
    vi.stubEnv('COUNTER_APPLY_READY', ready)
    vi.stubEnv('PATH', home + ':' + String(process.env['PATH']))
    const grant = new AbortController()
    const preserveDir = join(home, 'interrupted')
    const pending = coordinateCrossRepoApply(batches, { preserveDir, signal: grant.signal })
    await vi.waitFor(() => { expect(existsSync(ready)).toBe(true) }, { timeout: 3000 })
    const manifest = join(preserveDir, 'recovery-manifest.json')
    expect(readFileSync(manifest, 'utf8')).toContain('"inFlight"')
    grant.abort()
    const result = await pending
    expect(result.status).toBe('partial_failed')
    expect(result.retryableRepos).toEqual(['sub'])
    expect(readFileSync(manifest, 'utf8')).toContain('partial_failed')
    for (const repo of result.repos) {
      expect(repo.preservedPatchFiles).toHaveLength(1)
      git(repo.targetRoot, 'apply', '--check', ...repo.preservedPatchFiles)
      expect(existsSync(join(repo.targetRoot, name))).toBe(false)
    }
    rmSync(shim)
  }
  expect((await coordinateCrossRepoApply(batches)).status).toBe('applied')
  for (const root of roots) {
    expect(git(root, 'show', ':draft')).toBe('staged')
    expect(readFileSync(join(root, 'draft'), 'utf8')).toBe('unstaged')
    expect(readFileSync(join(root, name), 'utf8')).toBe(root === primary ? 'wrong-root' : 'correct-root')
    expect(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(1)
  }
}, 20_000)

it.runIf(process.platform === 'darwin')('updates CLI write protection across turns and restricts pipeline subprocesses', async () => {
  const fixture = join(primary, 'probe.sh')
  writeFileSync(fixture, `#!/bin/sh
cat >/dev/null
if echo probe > "../other root/probe.txt"; then result=written; else result=denied; fi
printf '{"type":"result","subtype":"success","result":"%s","session_id":"test"}\\n' "$result"
`, { mode: 0o700 })
  const pool = new ClaudeCodePool()
  try {
    const grant = new AbortController()
    const cached = await pool.acquire({ cwd: primary, executablePath: fixture, taskKey: 'revoked', grantSignal: grant.signal })
    await cached.release()
    grant.abort()
    expect(pool.acquireExisting('revoked')).toBeUndefined()
    for (const guarded of [true, false, true]) {
      const lease = await pool.acquire({
        cwd: primary, executablePath: fixture, taskKey: 'one-session', readOnlyRoots: guarded ? [secondary] : [],
      })
      const result = await lease.session.prompt('test')
      expect(result.text).toBe(guarded ? 'denied' : 'written')
      await lease.release()
    }
    const step = await executeShellPipelineStep(
      { id: 'check', kind: 'run', command: 'echo changed > "../other root/probe.txt"' }, primary, new AbortController().signal, [secondary],
    )
    expect(step.exitCode).not.toBe(0)
    expect(readFileSync(join(secondary, 'probe.txt'), 'utf8')).toBe('probe\n')
  } finally {
    await pool.disposeAll()
  }
})

it('pins command targets across pipeline steps and refuses revoked or reassigned aliases', () => {
  let folders = normalizeWorkspaceFolders([{ path: primary }, { path: secondary, alias: 'api' }])
  const current = (worker = false) => projectWorkspace({
    projectRoot: primary, own: EMPTY_SESSION_MOUNTS_MANIFEST, worker, binding: undefined,
    inspectGit: false, restricted: false, folders,
  })
  const role = { role: { tools: ['shell'] } } as never
  const operation = selectCommandTarget({} as never, role, () => current(), 'api')
  expect(operation.executionRoot).toBe(secondary)
  expect(operation.readOnlyRoots).toEqual([primary])
  expect(() => current(true).selectTarget('api')).toThrow(/assigned cwd/u)
  expect(() => selectCommandTarget({} as never, { role: { tools: ['fs'] } } as never, () => current(), 'api')).toThrow(/role/u)
  folders = normalizeWorkspaceFolders([{ path: primary }, { path: secondary, alias: 'api', access: 'read-only' }])
  expect(() => operation.revalidate()).toThrow(/read-only/u)
  const other = join(home, 'replacement')
  mkdirSync(other)
  folders = normalizeWorkspaceFolders([{ path: primary }, { path: other, alias: 'api' }])
  expect(() => operation.revalidate()).toThrow(/changed/u)
  expect(current().selectTarget('api').executionRoot).toBe(other)
})

it('distinguishes missing, offline and corrupt legacy grants without overwriting evidence', () => {
  const file = join(home, 'legacy.json')
  expect(loadWorkspaceFoldersMap(file)).toEqual({})
  const folders = normalizeWorkspaceFolders([{ path: primary }, { path: secondary, access: 'read-only' }])
  saveWorkspaceFolders(file, 'ws', folders)
  rmSync(secondary, { recursive: true })
  expect(loadWorkspaceFoldersMap(file)['ws']).toEqual(folders)
  for (const broken of ['{', '{}', 'null', JSON.stringify({ version: 1, byWorkspaceId: { ws: [folders[0], {}] } })]) {
    writeFileSync(file, broken)
    expect(() => loadWorkspaceFoldersMap(file)).toThrow()
    expect(() => saveWorkspaceFolders(file, 'another', folders)).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(broken)
  }
})
