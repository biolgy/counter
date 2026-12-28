/**
 * Regression tests for the 6 live-app fixes reported during real user testing:
 * 1. Claude CLI `--allowedTools mcp__counter__*` & `system/init` `slash_commands` capture
 * 2. Unified CLI slash command lookup across `antigravity-cli`, `codex-cli`, `claude-code`, and custom CLIs
 * 3. `project_apply_change` MCP schema enums & required-field documentation
 * 4. Counter UI focus ring CSS tokens remain transparent
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  CounterProjectStore,
  TIMELINE_ASSET_CATEGORIES,
  TIMELINE_ASSET_KINDS,
  TIMELINE_ASSET_PLACEMENTS,
} from '@counter/project'
import { ClaudeCodePool } from '../src/counter-claude-driver.ts'
import { UnifiedCliSessionHub } from '../src/counter-cli-hub.ts'
import { getCliTemplate } from '../src/counter-cli-templates.ts'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'
import { pickNativeDirectories } from '../src/counter-native-picker.ts'
import {
  deleteWorkspaceFolders,
  loadWorkspaceFoldersMap,
  mergeWorkspaceFoldersIntoSessionMounts,
  normalizeWorkspaceFolders,
  saveWorkspaceFolders,
} from '../src/counter-workspace-folders.ts'
import { EMPTY_SESSION_MOUNTS_MANIFEST } from '../src/counter-session-mounts.ts'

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

describe('Counter live-app regression fixes', () => {
  it('passes --allowedTools mcp__counter__* and captures slash_commands in ClaudeCodePool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-claude-fix-'))
    const scriptPath = join(dir, 'fake-claude.mjs')
    const capturedArgsPath = join(dir, 'args.json')
    writeFileSync(
      scriptPath,
      [
        '#!/usr/bin/env node',
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(capturedArgsPath)}, JSON.stringify(process.argv.slice(2)));`,
        'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-s1", slash_commands: ["/compact", "usage", "code-review"] }));',
        'console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "claude-s1" }));',
      ].join('\n'),
      'utf8',
    )
    chmodSync(scriptPath, 0o755)

    try {
      const pool = new ClaudeCodePool()
      const seenUpdates: string[] = []
      pool.setCommandsUpdatedListener((cmds) => {
        seenUpdates.push(...cmds.map(c => c.name))
      })
      const claudeTemplate = getCliTemplate('claude-code')
      expect(claudeTemplate).toBeDefined()
      const lease = await pool.acquire({
        executablePath: scriptPath,
        cwd: dir,
        taskKey: 'main:s1:cli:claude-code',
        mcpUrl: 'http://127.0.0.1:49999/api/counter/mcp',
        mcpToken: 'test-token',
        template: claudeTemplate,
      })
      try {
        const res = await lease.session.prompt('hello')
        expect(res.text).toBe('ok')
      } finally {
        await lease.release()
      }

      const { readFileSync } = await import('node:fs')
      const args = JSON.parse(readFileSync(capturedArgsPath, 'utf8')) as string[]
      const allowedIdx = args.indexOf('--allowedTools')
      expect(allowedIdx).toBeGreaterThanOrEqual(0)
      expect(args[allowedIdx + 1]).toBe('mcp__counter__*')
      expect(pool.getTaskCommands('main:s1:cli:claude-code').map(c => c.name)).toEqual(['compact', 'usage', 'code-review'])
      expect(pool.getAdvertisedCommands(scriptPath).map(c => c.name)).toEqual(['compact', 'usage', 'code-review'])
      expect(seenUpdates).toEqual(['compact', 'usage', 'code-review'])

      // Without template.mcp.allowedToolsFlag, no vendor flag is injected.
      const leaseNoFlag = await pool.acquire({
        executablePath: scriptPath,
        cwd: dir,
        taskKey: 'main:s2:cli:custom-stream',
        mcpUrl: 'http://127.0.0.1:49999/api/counter/mcp',
        mcpToken: 'test-token',
      })
      try {
        await leaseNoFlag.session.prompt('hello')
      } finally {
        await leaseNoFlag.release()
      }
      const noFlagArgs = JSON.parse(readFileSync(capturedArgsPath, 'utf8')) as string[]
      expect(noFlagArgs).not.toContain('--allowedTools')
      await pool.disposeAll()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads template discovery.commands.defaults generically for bundled and custom CLIs', () => {
    const hub = new UnifiedCliSessionHub()
    const agy = hub.getProviderCommands('cli:antigravity-cli', 'main:s1:cli:antigravity-cli', '/nonexistent/agy')
    const codex = hub.getProviderCommands('cli:codex-cli', 'main:s1:cli:codex-cli', '/nonexistent/codex')
    const claude = hub.getProviderCommands('cli:claude-code', 'main:s1:cli:claude-code', '/nonexistent/claude')
    const unconfigured = hub.getProviderCommands('cli:my-custom-acp', 'main:s1:cli:my-custom-acp', '/nonexistent/custom')
    const customTemplate = {
      ...getCliTemplate('antigravity-cli')!,
      id: 'my-custom-acp',
      discovery: {
        commands: {
          defaults: [{ name: 'deploy', description: 'Run custom deploy' }],
        },
      },
    }
    const customConfigured = hub.getProviderCommands(
      'cli:my-custom-acp',
      'main:s1:cli:my-custom-acp',
      '/nonexistent/custom',
      customTemplate,
    )

    expect(agy.some(c => c.name === 'plan')).toBe(true)
    expect(codex.some(c => c.name === 'review')).toBe(true)
    expect(claude.some(c => c.name === 'usage')).toBe(true)
    expect(unconfigured).toEqual([])
    expect(customConfigured).toEqual([{ name: 'deploy', description: 'Run custom deploy' }])
  })

  it('declares closed Timeline enums and required-field guidance on project_apply_change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-schema-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store)
      const token = registry.issueToken({ projectId: project.id, roleId: 'main' })
      const listed = await invokeMcp(handler, token, 'tools/list')
      const tools = (listed['result'] as {
        tools: Array<{
          name: string
          description: string
          inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> }
        }>
      }).tools
      const applyTool = tools.find(t => t.name === 'project_apply_change')
      expect(applyTool).toBeDefined()
      expect(applyTool!.description).toContain('apply_constraint: assetId, summary')
      expect(applyTool!.description).toContain('design-language')
      expect(applyTool!.inputSchema.properties['type']?.enum).toEqual(TIMELINE_ASSET_KINDS.filter(k => k !== 'design'))
      expect(applyTool!.inputSchema.properties['category']?.enum).toEqual([...TIMELINE_ASSET_CATEGORIES])
      expect(applyTool!.inputSchema.properties['placement']?.enum).toEqual(TIMELINE_ASSET_PLACEMENTS.filter(p => p !== 'design'))
      expect(applyTool!.inputSchema.properties['category']?.enum).not.toContain('design-language')
      const saved = await invokeMcp(handler, token, 'tools/call', {
        name: 'project_apply_change', arguments: { action: 'apply_constraint', type: 'rule', summary: 'Minimum quantity is one.', content: 'Reject orders below one.' },
      })
      expect(JSON.stringify(saved)).toContain('rule-')
      expect(store.listAssets(project.id)).toEqual([expect.objectContaining({ placement: 'global', version: 1 })])
      const overview = await invokeMcp(handler, token, 'tools/call', { name: 'timeline_read', arguments: {} })
      expect(JSON.stringify(overview)).toContain('@v1')
      expect(JSON.stringify(overview)).toContain('Reject orders below one.')
      expect(JSON.stringify(overview)).toContain('rule, complete')
      const read = async (args: Record<string, string>) => JSON.stringify(
        await invokeMcp(handler, token, 'tools/call', { name: 'timeline_read', arguments: args }),
      )
      const assetId = store.listAssets(project.id).at(0)!.id
      expect(await read({ view: 'assets', type: 'constraint' })).toContain('Minimum quantity is one.')
      expect(await read({ assetId: assetId + '@v1' })).toContain('Minimum quantity is one.')
      await invokeMcp(handler, token, 'tools/call', {
        name: 'project_apply_change', arguments: { action: 'apply_constraint', type: 'rule', assetId, summary: 'Minimum quantity is two.' },
      })
      expect(await read({ assetId: assetId + '@v1' })).toContain('Minimum quantity is one.')
      expect(await read({ assetId: assetId + '@v3' })).toContain('Unknown version')
      expect(await read({ assetId })).toContain('Minimum quantity is two.')
      registry.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses macOS NSOpenPanel multi-selection JSON and Linux zenity output', async () => {
    const macPaths = await pickNativeDirectories(undefined, {
      platform: 'darwin',
      run: async () => ({ stdout: JSON.stringify(['/tmp/a', '/tmp/b', '/tmp/a', '  ']) }),
    })
    expect(macPaths).toEqual(['/tmp/a', '/tmp/b'])

    const macCancelled = await pickNativeDirectories(undefined, {
      platform: 'darwin',
      run: async () => ({ stdout: '[]\n' }),
    })
    expect(macCancelled).toEqual([])

    const linuxPaths = await pickNativeDirectories(undefined, {
      platform: 'linux',
      run: async () => ({ stdout: '/srv/app\n/srv/api\n/srv/app\n' }),
    })
    expect(linuxPaths).toEqual(['/srv/app', '/srv/api'])

    const fallback = await pickNativeDirectories(undefined, {
      platform: 'win32',
      fallbackSinglePick: async () => 'C:\\repo\\backend',
    })
    expect(fallback).toEqual(['C:\\repo\\backend'])
  })

  it('normalizes, persists, and projects multi-folder workspace configs into session mounts', async () => {
    const { mkdirSync } = await import('node:fs')
    const base = mkdtempSync(join(tmpdir(), 'counter-ws-folders-'))
    const primaryDir = join(base, 'frontend')
    const backendDir = join(base, 'backend')
    mkdirSync(primaryDir, { recursive: true })
    mkdirSync(backendDir, { recursive: true })
    const filePath = join(base, 'workspace-folders.json')
    try {
      const normalized = normalizeWorkspaceFolders([
        { path: primaryDir, alias: '@main', primary: true },
        { path: backendDir, alias: 'backend', access: 'read-only' },
      ])
      expect(normalized).toHaveLength(2)
      expect(normalized[0]?.primary).toBe(true)
      expect(normalized[0]?.alias).toBe('main')
      expect(normalized[1]?.primary).toBe(false)
      expect(normalized[1]?.alias).toBe('backend')
      expect(normalized[1]?.access).toBe('read-only')

      expect(() => normalizeWorkspaceFolders([
        { path: primaryDir, alias: 'dup', primary: true },
        { path: backendDir, alias: 'dup' },
      ])).toThrow(/Duplicate folder alias/iu)

      saveWorkspaceFolders(filePath, 'ws-1', normalized)
      const loaded = loadWorkspaceFoldersMap(filePath)
      expect(loaded['ws-1']).toHaveLength(2)

      execFileSync('git', ['init', '-q'], { cwd: backendDir })
      writeFileSync(join(backendDir, 'README.md'), 'backend\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: backendDir })
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'],
        { cwd: backendDir },
      )
      const merged = mergeWorkspaceFoldersIntoSessionMounts(loaded['ws-1'], EMPTY_SESSION_MOUNTS_MANIFEST)
      expect(merged.mounts).toHaveLength(1)
      expect(merged.mounts[0]?.alias).toBe('backend')
      expect(merged.mounts[0]?.access).toBe('read-only')
      expect(merged.mounts[0]?.repoId).toMatch(/^git:[0-9a-f]{12}$/u)
      expect(merged.mounts[0]?.checkoutId).toBeTruthy()

      deleteWorkspaceFolders(filePath, 'ws-1')
      expect(loadWorkspaceFoldersMap(filePath)['ws-1']).toBeUndefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('keeps completed Timeline tasks clean when non-retroactive constraints change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-timeline-light-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const task = store.createTask({
        projectId: project.id,
        title: 'Build login',
        goal: 'Implement login flow',
        acceptance: [],
        requestId: 'req-task-1',
        actor: 'main',
        sourceRef: 'test',
      })
      const done = store.updateTaskStatus({
        projectId: project.id,
        taskId: task.id,
        expectedRevision: task.revision,
        status: 'done',
        requestId: 'req-done-1',
        actor: 'main',
        sourceRef: 'test',
      })
      expect(done.status).toBe('done')
      expect(done.needsReview).toBe(false)

      // Update an explicit constraint bound to the done task without retroactive: true
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'rule.style',
        type: 'rule',
        scope: 'project',
        summary: 'Use concise copy',
        bindTaskIds: [task.id],
        requestId: 'req-rule-1',
        actor: 'main',
        sourceRef: 'test',
      })
      const after = store.getTask(project.id, task.id)
      expect(after?.status).toBe('done')
      expect(after?.needsReview).toBe(false)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
