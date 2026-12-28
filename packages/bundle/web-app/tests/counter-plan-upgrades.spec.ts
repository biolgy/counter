import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BUILTIN_MIGRATIONS,
  CounterProjectStore,
  migrateDatabaseWithBackup,
  validateMigrationSequence,
} from '@counter/project'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'
import { buildNativeAcpSystemPromptAppend, stripCliOverlappingSystemSections } from '../src/counter-acp-turn-bridge.ts'
import { classifySwitchCost } from '../src/counter-role-handoff.ts'
import { runCliQuery } from '../src/counter-cli-detect.ts'
import { CodexAppServerPool } from '../src/counter-codex-driver.ts'
import { ClaudeCodePool } from '../src/counter-claude-driver.ts'
import {
  BUILTIN_CLI_TEMPLATES,
  getCliTemplate,
  loadAllCliTemplates,
  saveUserCliTemplate,
} from '../src/counter-cli-templates.ts'
import { UnifiedCliSessionHub } from '../src/counter-cli-hub.ts'
import { buildCounterGlobalConstraintsDigest } from '../src/counter-flow-tools.ts'

describe('Counter plan upgrades: version guards, CLI drivers, MCP lazy gateway & prompt gates', () => {
  it('rejects duplicate/non-increasing migrations and allows compatible newer DB schemas', () => {
    expect(() => { validateMigrationSequence(BUILTIN_MIGRATIONS) }).not.toThrow()
    expect(() => {
      validateMigrationSequence([...BUILTIN_MIGRATIONS, { version: 16, name: 'dup', up() {} }])
    }).toThrow(/Duplicate migration version v16/u)

    const dir = mkdtempSync(join(tmpdir(), 'counter-mig-guard-'))
    try {
      const dbPath = join(dir, 'counter.db')
      const init = migrateDatabaseWithBackup(dbPath, BUILTIN_MIGRATIONS)
      expect(init.ok).toBe(true)

      // Simulate a future branch adding v99
      const withFuture = migrateDatabaseWithBackup(dbPath, [
        ...BUILTIN_MIGRATIONS,
        { version: 99, name: 'future-additive', up() {} },
      ])
      expect(withFuture.ok).toBe(true)
      expect(withFuture.toVersion).toBe(99)

      // Rolled-back code expecting v16 should continue safely with a warning
      const reopened = migrateDatabaseWithBackup(dbPath, BUILTIN_MIGRATIONS)
      expect(reopened.ok).toBe(true)
      expect(reopened.fromVersion).toBe(99)
      expect(reopened.newerSchemaWarning).toMatch(/newer schema v99/u)

      // Name collision at an applied version must fail loudly
      const collided = migrateDatabaseWithBackup(dbPath, [
        ...BUILTIN_MIGRATIONS.slice(0, -1),
        { version: BUILTIN_MIGRATIONS.at(-1)!.version, name: 'wrong-name', up() {} },
      ])
      expect(collided.ok).toBe(false)
      expect(collided.error).toMatch(/collision/u)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strips CLI-overlapping DSH prompt sections without touching Counter rules', () => {
    const raw = [
      'Counter rule: check timeline_read before UI edits.',
      'Use the read tool — not shell commands like cat, sed, head, or tail.',
      'Read a file before editing it unless you just created or edited it in this session.',
      'Use the glob tool — not shell find — to discover files by path pattern.',
      'Use the grep tool — not shell grep or rg — to search file contents.',
      'Keep edits minimal and verified.',
    ].join('\n\n')
    const out = stripCliOverlappingSystemSections(raw)
    expect(out).toContain('Counter rule: check timeline_read before UI edits.')
    expect(out).toContain('Keep edits minimal and verified.')
    expect(out).not.toContain('Use the read tool')
    expect(out).not.toContain('Use the glob tool')
    expect(out).not.toContain('Use the grep tool')
  })

  it('gives the CLI only the guidance applicable to its role', () => {
    const scout = buildNativeAcpSystemPromptAppend([], { worker: true, atlas: true })
    expect(scout).toContain('atlas_query')
    expect(scout).not.toContain('run_command')
    expect(scout).not.toContain('switch_role')
    const worker = buildNativeAcpSystemPromptAppend([], { worker: true })
    expect(worker).not.toContain('ask Counter atlas')
    const main = buildNativeAcpSystemPromptAppend([])
    expect(main).toContain('ask Counter atlas')
    expect(main).toContain('known files')
  })

  it('exposes Tier A core + Tier B lazy plugin gateway and isolates Atlas & Tier C tools', async () => {
    const store = new CounterProjectStore(':memory:')
    const { handler, registry } = createCounterMcpServer(store, {
      hostToolBridge: {
        listExtraTools: g => g.roleId === 'atlas' ? [] : [{ name: 'atlas', description: 'Atlas scout', inputSchema: { type: 'object' } }],
        listPluginCatalog: (g, opts) => {
          if (g.roleId === 'atlas') return []
          const all = [{ name: 'plugin_alpha', summary: 'Alpha tool', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }]
          const hit = opts?.query ? all.filter(t => t.name.includes(opts.query!)) : all
          return opts?.includeSchema ? hit : hit.map(({ name, summary }) => ({ name, summary }))
        },
        callExtraTool: (_g, name, args) => {
          if (name === 'read') return Promise.resolve(undefined)
          if (name === 'plugin_alpha') {
            return Promise.resolve({ content: [{ type: 'text' as const, text: `alpha:${String(args['q'])}` }] })
          }
          return Promise.resolve(undefined)
        },
      },
    })
    const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
      let body = ''
      await handler(
        {
          method: 'POST',
          url: '/api/counter/mcp',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
          },
        } as never,
        { writeHead() {}, end(c: string) { body += c } } as never,
      )
      return JSON.parse(body) as { result: Record<string, unknown> }
    }

    const mainTok = registry.issueToken({ projectId: 'proj-test', roleId: 'main', sessionId: 's-1' })
    const listed = await rpc(mainTok, 'tools/list')
    const names = (listed.result['tools'] as { name: string }[]).map(t => t.name)
    expect(names).toContain('atlas')
    expect(names).toContain('counter_plugin_list')
    expect(names).toContain('counter_plugin_call')
    expect(names).not.toContain('plugin_alpha')

    const compact = await rpc(mainTok, 'tools/call', { name: 'counter_plugin_list', arguments: {} })
    const compactText = (compact.result['content'] as { text: string }[])[0]?.text
    expect(compactText).toContain('plugin_alpha')
    expect(compactText).not.toContain('inputSchema')

    const detail = await rpc(mainTok, 'tools/call', { name: 'counter_plugin_list', arguments: { query: 'alpha', includeSchema: true } })
    expect((detail.result['content'] as { text: string }[])[0]?.text).toContain('inputSchema')

    const invoked = await rpc(mainTok, 'tools/call', { name: 'counter_plugin_call', arguments: { name: 'plugin_alpha', args: { q: 'ok' } } })
    expect((invoked.result['content'] as { text: string }[])[0]?.text).toBe('alpha:ok')

    const blocked = await rpc(mainTok, 'tools/call', { name: 'counter_plugin_call', arguments: { name: 'read', args: {} } })
    expect(blocked.result['isError']).toBe(true)

    const atlasTok = registry.issueToken({ projectId: 'proj-test', roleId: 'atlas', sessionId: 's-a' })
    const atlasList = ((await rpc(atlasTok, 'tools/list')).result['tools'] as { name: string }[]).map(t => t.name)
    expect(atlasList).toContain('atlas_query')
    expect(atlasList).not.toContain('counter_plugin_list')
  })

  it('classifies switch_role cost tiers accurately and tags UI-required global constraints', () => {
    expect(classifySwitchCost({ provider: 'a', model: 'm', reasoningEffort: 'low' }, { provider: 'a', model: 'm', reasoningEffort: 'low' })).toBe('same')
    expect(classifySwitchCost({ provider: 'a', model: 'm', reasoningEffort: 'low' }, { provider: 'a', model: 'm', reasoningEffort: 'high' })).toBe('zero')
    expect(classifySwitchCost({ provider: 'a', model: 'm1' }, { provider: 'a', model: 'm2' })).toBe('low')
    expect(classifySwitchCost({ provider: 'cli:agy', model: 'm1' }, { provider: 'api:openai', model: 'm1' })).toBe('phase')

    const store = new CounterProjectStore(':memory:')
    const proj = store.ensureProjectByRoot('/tmp/ui-gate-test')
    store.applyConstraintChange({
      projectId: proj.id,
      assetId: 'design-language-tokens',
      type: 'design-language',
      scope: 'project',
      placement: 'global',
      title: 'Tokens',
      summary: 'Warm paper + oxide red',
      body: [{ kind: 'paragraph', text: 'Use --counter-signal' }],
      requestId: 'req-ui-gate-1',
      actor: 'main',
      sourceRef: 'test',
    })
    const digest = buildCounterGlobalConstraintsDigest(store, proj.id)
    expect(digest).toContain('[UI-REQUIRED: expand via timeline_read]')
  })

  it('drives mocked Codex app-server JSON-RPC probe, turn, compact & fork without TUI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-codex-mock-'))
    const script = join(dir, 'codex')
    writeFileSync(script, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: 'mock/0.180.0' } }) + '\\n');
  } else if (m.method === 'model/list') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { data: [{ id: 'gpt-mock', displayName: 'GPT Mock', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }] } }) + '\\n');
  } else if (m.method === 'account/rateLimits/read') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 } } } }) + '\\n');
  } else if (m.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: 'thr-1' } } }) + '\\n');
  } else if (m.method === 'turn/start' && m.params.input[0].text === 'review') {
    const send = obj => console.log(JSON.stringify(obj))
    const params = { threadId: 'thr-1', turnId: 't-2', command: 'git status', cwd: '/tmp' }
    send({id:m.id,result:{turn:{id:'t-2'}}})
    send({id:'ask1',method:'item/commandExecution/requestApproval',params})
    send({id:'ask2',method:'item/commandExecution/requestApproval',params:{...params,turnId:'stale'}})
    send({id:'ask3',method:'mcpServer/elicitation/request',params:{...params,message:'Review?',mode:'form',requestedSchema:{type:'object',properties:{}}}})
    send({id:'ask4',method:'mcpServer/elicitation/request',params:{...params,message:'Input?',mode:'form',requestedSchema:{type:'object',properties:{value:{type:'string'}}}}})
  } else if (String(m.id).startsWith('ask')) {
    const replies = globalThis.replies ??= {}
    replies[m.id] = m.result.decision ?? m.result.action
    if (Object.keys(replies).length === 4) {
      const send = obj => console.log(JSON.stringify(obj))
      send({method:'item/agentMessage/delta',params:{delta:JSON.stringify(replies)}})
      for (let i=0;i<2;i++) send({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{totalTokens:50},total:{totalTokens:1100,inputTokens:970,cachedInputTokens:350}}}})
      send({method:'turn/completed',params:{turn:{id:'t-2',status:'completed'}}})
    }
  } else if (m.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { turn: { id: 't-1' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'Hello from Codex' } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { totalTokens: 420 }, total: { totalTokens: 900, inputTokens: 800, cachedInputTokens: 300 } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\\n');
  } else if (m.method === 'thread/compact/start') {
    process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
  } else if (m.method === 'thread/fork') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: 'thr-fork-2' } } }) + '\\n');
  }
});
`)
    chmodSync(script, 0o755)
    try {
      const models = await runCliQuery(script, 'rpc:model/list', 'models')
      expect(models.ok).toBe(true)
      if (models.ok) {
        expect(models.models[0]?.id).toBe('gpt-mock')
        expect(models.models[0]?.efforts).toEqual(['low', 'high'])
      }
      const usage = await runCliQuery(script, 'rpc:account/rateLimits/read', 'usage')
      expect(usage.ok).toBe(true)
      if (usage.ok) {
        expect(usage.raw).toContain('5h limit\t88% remaining')
      }

      const pool = new CodexAppServerPool()
      const chunks: string[] = []
      const lease = await pool.acquire({
        executablePath: script,
        cwd: dir,
        taskKey: 'k1',
        requestCodexApproval: (_name, reason) => Promise.resolve(reason.includes('git status') || reason.includes('Review?')),
        model: 'gpt-mock',
        effort: 'high',
        onUpdate: (u) => { if (u.kind === 'agent_message_chunk') chunks.push(u.textDelta ?? '') },
      })
      const turn = await lease.session.prompt('hi')
      expect(turn.text).toBe('Hello from Codex')
      expect(chunks.join('')).toBe('Hello from Codex')
      expect((lease.session as { latestContextUsedTokens?: number }).latestContextUsedTokens).toBe(420)
      expect(turn.usage).toMatchObject({ totalTokens: 900, inputTokens: 500, cacheReadTokens: 300 })
      const review = await lease.session.prompt('review')
      expect(JSON.parse(review.text)).toEqual({ ask1: 'accept', ask2: 'decline', ask3: 'accept', ask4: 'decline' })
      expect(review.usage).toMatchObject({ totalTokens: 200, inputTokens: 120, cacheReadTokens: 50 })
      expect((lease.session as { latestContextUsedTokens?: number }).latestContextUsedTokens).toBe(50)
      const compact = await lease.session.compactSession()
      expect(compact.text).toContain('compacted')
      const forkedId = await (lease.session as unknown as { forkThread(): Promise<string> }).forkThread()
      expect(forkedId).toBe('thr-fork-2')
      await lease.release({ destroy: true })
      await pool.disposeAll()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('drives mocked Claude Code stream-json turn, resume, and compact cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-claude-mock-'))
    const script = join(dir, 'claude')
    writeFileSync(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'cl-sess-1';
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }) + '\\n');
  const usage = input.trim() === 'ping' ? { input_tokens: 23, cache_read_input_tokens: 12 } : undefined;
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { usage, content: [{ type: 'text', text: 'echo:' + input.trim() }] } }) + '\\n');
  const totals = { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 12 };
  process.stdout.write(JSON.stringify({ type: 'result', session_id: sid, num_turns: 3, usage: totals }) + '\\n');
});
`)
    chmodSync(script, 0o755)
    try {
      const pool = new ClaudeCodePool()
      const lease = await pool.acquire({ executablePath: script, cwd: dir, taskKey: 'c1', model: 'sonnet', effort: 'low' })
      const res = await lease.session.prompt('ping')
      expect(res.text).toBe('echo:ping')
      expect(lease.session.sessionId).toBe('cl-sess-1')
      expect((lease.session as { latestContextUsedTokens?: number }).latestContextUsedTokens).toBe(35)
      expect(res.usage?.['input_tokens']).toBe(100)
      const compact = await lease.session.compactSession()
      expect(compact.text).toBe('echo:/compact')
      expect((lease.session as { latestContextUsedTokens?: number }).latestContextUsedTokens).toBeUndefined()
      await lease.release({ destroy: true })
      await pool.disposeAll()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps CounterCliPanel header minimal (name, version, model count only)', () => {
    const src = readFileSync(join(join(import.meta.dirname, '..'), '../../client/ui-settings-models/src/client/CounterCliPanel.tsx'), 'utf8')
    expect(src).not.toContain('hubCliPendingVerify')
    expect(src).not.toContain('driverBadgeLabel')
    expect(src).not.toMatch(/>\s*Fork\s*</u)
    expect(src).not.toMatch(/>\s*Compact\s*</u)
  })

  it('loads shipped builtin CLI JSON templates, supports custom templates, and guards rewind/fork', () => {
    expect(BUILTIN_CLI_TEMPLATES.map(t => t.id)).toEqual(['antigravity-cli', 'codex-cli', 'claude-code'])
    expect(getCliTemplate('codex')?.operations.fork.mode).toBe('rpc-method')
    expect(getCliTemplate('claude')?.operations.fork.mode).toBe('cli-flag')
    expect(getCliTemplate('agy')?.operations.fork.mode).toBe('acp-native')

    const dir = mkdtempSync(join(tmpdir(), 'counter-cli-tpl-'))
    try {
      const saved = saveUserCliTemplate({
        schemaVersion: 1,
        id: 'acme-cli',
        name: 'Acme CLI',
        binary: 'acme',
        protocol: 'acp-stdio',
        capabilities: { usageSupported: false, nativeTools: true, httpMcp: true, systemPromptAppend: true, images: false },
        discovery: { models: { mode: 'subcommand', query: 'models' }, usage: { mode: 'subcommand', query: '' } },
        operations: {
          fork: { mode: 'transcript-replay' },
          rewind: { mode: 'truncate-replay' },
          compact: { mode: 'prompt-handoff' },
          setModel: { mode: 'route-state' },
          setEffort: { mode: 'route-state' },
        },
        mcp: { mode: 'acp-capability' },
      }, dir)
      expect(saved.origin).toBe('custom')
      expect(loadAllCliTemplates(dir).some(t => t.id === 'acme-cli')).toBe(true)
      expect(() => {
        saveUserCliTemplate({
          schemaVersion: 1,
          id: 'codex-cli',
          name: 'Hijack',
          binary: 'codex',
          protocol: 'acp-stdio',
        }, dir)
      }).toThrow(/Cannot overwrite built-in/u)

      const hub = new UnifiedCliSessionHub()
      // Mid-history rewind must always force truncate-replay (zero silent divergence)
      expect(hub.decideRewindStrategy('cli:codex-cli', 40, 12)).toBe('truncate-replay')
      // Tail rewind on codex (fork-at-turn) allows native-fork
      expect(hub.decideRewindStrategy('cli:codex-cli', 40, 40)).toBe('native-fork')
      // Pending fork binding staging & single-use consumption
      hub.stageForkedBinding('child-k1', 'cli:codex-cli', 'thr-fork-99')
      expect(hub.takeForkedBinding('child-k1', 'cli:codex-cli')).toBe('thr-fork-99')
      expect(hub.takeForkedBinding('child-k1', 'cli:codex-cli')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
