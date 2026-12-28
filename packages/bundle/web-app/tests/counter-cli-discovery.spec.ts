import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import example from '../src/cli-templates/TEMPLATE.example.json' with { type: 'json' }
import { CUSTOM_CLI_SCHEMA, detectInstalledClis, runRegisteredCliQuery, validateAndSaveCustomCli } from '../src/counter-cli-detect.ts'
import { mapCliUsage } from '../src/counter-cli-discovery.ts'
import { UnifiedCliSessionHub } from '../src/counter-cli-hub.ts'
import { CounterCliLlmAdapter } from '../src/counter-cli-llm-adapter.ts'
import { getCliTemplate, parseCliAdapterTemplate, saveUserCliTemplate } from '../src/counter-cli-templates.ts'
import { CounterQuotaService } from '../src/counter-quota-service.ts'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

function fixture(script: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'counter discovery-'))
  vi.stubEnv('COUNTER_RUNTIME_HOME', cwd)
  roots.push(cwd)
  const binary = join(cwd, 'lunar cli')
  writeFileSync(binary, '#!/usr/bin/env node\n' + script, { mode: 0o700 })
  const service = new CounterQuotaService({ extrasFilePath: join(cwd, 'hub.json'), cacheFilePath: join(cwd, 'quota.json') })
  return { binary, cwd, service }
}

it('installs the example via Main, maps models and keeps structured quota through cache and sidebar', async () => {
  const { binary, service } = fixture(`
    const [command, arg] = process.argv.slice(2)
    console.error('diagnostic')
    if(command === 'build') console.log('lunar 42')
    else if(command === 'catalog' && arg === 'team alpha') console.log(JSON.stringify({
      token:'secret', payload:{engines:[
        {slug:'m1',display:'Moon',limits:{context:65000},levels:[{key:'deep'}]},
        {slug:'m2',display:'Star',limits:{context:32000}}
      ]}}))
    else if(command === 'account') console.log(JSON.stringify({payload:{quotas:[
      {period:'Daily',pool:'team',consumed:0.99,renewAt:2000000000},
      {period:'Credits',pool:'org',credits:0,capacity:200,currency:'USD'}
    ]}}))
    else process.exitCode = 1
  `)
  const tpl = structuredClone(example)
  tpl.binary = binary
  tpl.id = 'lunar-cli'
  tpl.versionArgs = ['build']
  tpl.discovery.models.args = ['catalog', 'team alpha']
  const save = () => validateAndSaveCustomCli(service, { name: tpl.name, command: binary, templateJson: JSON.stringify(tpl) })
  expect(await save()).toMatchObject({ ok: true, source: { origin: 'custom', version: 'lunar 42', models: ['m1', 'm2'] } })
  expect((await detectInstalledClis()).find(t => t.id === tpl.id)).toMatchObject({ origin: 'custom', version: 'lunar 42' })
  const adapter = new CounterCliLlmAdapter(() => service.getExtras().cliSources, undefined, { cursorFilePath: null })
  expect((await adapter.listModels(tpl.id))[0]).toMatchObject({ name: 'Moon', context: { contextWindow: 65000 } })
  expect(await adapter.resolveModel(tpl.id, 'm1')).toMatchObject({ reasoning: { efforts: [{ id: 'deep', name: 'Deep' }] } })
  const query = () => runRegisteredCliQuery({ cliId: tpl.id, kind: 'usage' })
  const result = await query()
  expect(result).toMatchObject({ ok: true, windows: [
    { remainingPercent: 1, group: 'team', label: 'Daily', resetAt: 2000000000 },
    { remaining: 0, total: 200, unit: 'USD' },
  ] })
  expect(await query()).toMatchObject({ cached: true, windows: result.ok && result.windows })
  expect((await service.refreshAll(true))[0]).toMatchObject({ status: 'ok', windows: [
    { remainingPercent: 1, group: 'team', resetAtMs: 2000000000000 }, { remainingPercent: 0, group: 'org' },
  ] })
  const selected = service.getExtras().cliSources.map(source => ({ ...source, models: ['m2'], contextWindow: 8192 }))
  service.setExtras({ cliSources: selected, apiQuotaByProvider: {} })
  expect(await save()).toMatchObject({ ok: true, source: { models: ['m2'], contextWindow: 8192 } })
  tpl.discovery.usage.mapping.itemsPath = 'missing'
  expect(await save()).toMatchObject({ ok: false })
  expect(getCliTemplate(tpl.id)?.discovery.usage.mapping?.itemsPath).toBe('payload.quotas')
  saveUserCliTemplate(tpl)
  expect(await query()).toMatchObject({ ok: false })
  expect((await service.refreshAll(true))[0]?.status).toBe('stale')
}, 15000)

it('maps custom RPC requests, fork and explicit rewind results without reusing the parent', async () => {
  const { binary, cwd } = fixture(`
    if(process.argv[2] === 'serve') require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
      const {method,id,params}=JSON.parse(line)
      const result = method==='balance' && params.org==='x' ? {wallet:{available:3}} :
        method==='branch' ? {child:{key:'new'}} : method==='cut' && params.parent==='original' && params.at==='t' ? {cut:'earlier'} :
        {thread:{id:'original'}}
      console.log(JSON.stringify({id,result}))
    })
  `)
  const tpl = saveUserCliTemplate({
    schemaVersion: 1, id: 'lunar-rpc', binary, name: 'Lunar', protocol: 'codex-app-server', launchArgs: ['serve'],
    discovery: { usage: { mode: 'rpc', args: ['serve'], initialize: false, rpcMethod: 'balance', params: { org: 'x' },
      mapping: { mode: 'balance', remaining: 'wallet.available' } } },
    operations: { fork: { mode: 'rpc-method', rpcMethod: 'branch', sessionIdPath: 'child.key' },
      rewind: { mode: 'fork-at-turn', rpcMethod: 'cut', sessionIdParam: 'parent', turnIdParam: 'at', sessionIdPath: 'cut' } },
  })
  expect(await runRegisteredCliQuery({ cliId: tpl.id, kind: 'usage' })).toMatchObject({ windows: [{ remaining: 3 }] })
  const hub = new UnifiedCliSessionHub()
  try {
    const lease = await hub.codexPool.acquire({ executablePath: binary, cwd, args: tpl.launchArgs, taskKey: 'original' })
    await lease.release()
    expect(await hub.forkFromTask(tpl.id, 'original')).toMatchObject({ sessionId: 'new' })
    expect(await hub.forkFromTask(tpl.id, 'original', { lastTurnId: 't' })).toMatchObject({ sessionId: 'earlier' })
    expect(hub.decideRewindStrategy(tpl.id, 15, 4)).toBe('truncate-replay')
  } finally { await hub.disposeAll() }
})

it('distinguishes percentages, fractions, missing data and invalid operation mappings', () => {
  expect(mapCliUsage({ p: 1 }, { remainingPercent: 'p' })[0]?.remainingPercent).toBe(1)
  expect(mapCliUsage({ p: 1 }, { remainingPercent: 'p', percentScale: 'fraction' })[0]?.remainingPercent).toBe(100)
  expect(() => mapCliUsage({ p: '' }, { remainingPercent: 'p' })).toThrow()
  expect(() => parseCliAdapterTemplate({ ...example, operations: { fork: { mode: 'rpc-method' } } }, 'custom')).toThrow()
})

it('keeps file secrets out of results and maps TSV columns, including a literal percent', async () => {
  const { binary, cwd } = fixture('if (process.argv[2] === "print") console.log("weekly\\t1%")')
  const file = join(cwd, 'local settings.json')
  writeFileSync(file, JSON.stringify({ apiKey: 'hidden', config: { active: 'x-model' } }))
  const tpl = saveUserCliTemplate({
    ...example, id: 'file-cli', binary,
    discovery: {
      models: { mode: 'json-file', cacheFile: file, mapping: { values: ['config.active'] } },
      usage: { mode: 'print-command', args: ['print'], format: 'tsv', mapping: { label: '0', remainingPercent: '1' } },
    },
  })
  const models = await runRegisteredCliQuery({ cliId: tpl.id, kind: 'models' })
  expect(models).toMatchObject({ models: [{ id: 'x-model' }] })
  expect(JSON.stringify(models)).not.toContain('hidden')
  expect(await runRegisteredCliQuery({ cliId: tpl.id, kind: 'usage' })).toMatchObject({
    windows: [{ label: 'weekly', remainingPercent: 1 }],
  })
})

it('rejects missing configKey for config-override MCP and images on non-ACP drivers', () => {
  expect(() => parseCliAdapterTemplate({
    ...example,
    id: 'codex-no-key',
    protocol: 'codex-app-server',
    mcp: { mode: 'config-override' },
    operations: {
      fork: { mode: 'rpc-method', rpcMethod: 'thread/fork' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
  }, 'custom')).toThrow(/configKey/u)

  expect(() => parseCliAdapterTemplate({
    ...example,
    id: 'codex-images',
    protocol: 'codex-app-server',
    capabilities: { ...example.capabilities, images: true },
    mcp: { mode: 'config-override', configKey: 'mcp_servers.counter' },
    operations: {
      fork: { mode: 'rpc-method', rpcMethod: 'thread/fork' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
  }, 'custom')).toThrow(/Image prompts/u)

  expect(() => parseCliAdapterTemplate({
    ...example,
    id: 'claude-images',
    protocol: 'claude-stream-json',
    capabilities: { ...example.capabilities, images: true },
    mcp: { mode: 'cli-flag', flag: '--mcp-config' },
    operations: {
      fork: { mode: 'transcript-replay' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
  }, 'custom')).toThrow(/Image prompts/u)
})

it('bundles bridge skill and template example for packaged builds', () => {
  const pkgPath = join(join(import.meta.dirname, '..'), 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { files?: string[] }
  expect(pkg.files).toContain('skills')
  expect(pkg.files).toContain('src')
  expect(existsSync(join(join(import.meta.dirname, '..'), 'skills/counter-cli-bridge/SKILL.md'))).toBe(true)
  expect(CUSTOM_CLI_SCHEMA.templateExample).toEqual(example)
})

it('rejects unrecognized plain-text quota output across both query and sidebar without caching it', async () => {
  const { binary, service } = fixture(`
    const arg = process.argv[2]
    if (arg === 'models') console.log(JSON.stringify({ models: [{ id: 'm1', name: 'M1' }] }))
    else if (arg === 'usage') console.log('Please login first')
    else console.log('1.0.0')
  `)
  const tpl = saveUserCliTemplate({
    schemaVersion: 1,
    id: 'unauth-text-cli',
    name: 'Unauth Text CLI',
    binary,
    versionArgs: ['--version'],
    protocol: 'acp-stdio',
    launchArgs: ['acp'],
    capabilities: { usageSupported: true, nativeTools: true, httpMcp: false, systemPromptAppend: true, images: false },
    discovery: {
      models: { mode: 'subcommand', args: ['models'], format: 'json' },
      usage: { mode: 'subcommand', args: ['usage'], format: 'text' },
    },
    operations: {
      fork: { mode: 'transcript-replay' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
    mcp: { mode: 'none' },
  })
  service.setExtras({
    cliSources: [{
      id: tpl.id,
      name: tpl.name,
      command: binary,
      executablePath: binary,
      version: '1.0.0',
      modelQuery: 'models',
      usageQuery: 'usage',
      models: ['m1'],
      origin: 'custom',
      driver: 'acp-http-mcp',
    }],
    apiQuotaByProvider: {},
  })
  const first = await runRegisteredCliQuery({ cliId: tpl.id, kind: 'usage' })
  const second = await runRegisteredCliQuery({ cliId: tpl.id, kind: 'usage' })
  expect(first).toMatchObject({ ok: false })
  expect(second).toMatchObject({ ok: false })
  const snapshots = await service.refreshAll(true)
  expect(snapshots[0]?.status).toBe('unavailable')
})

it('preserves 0 balance without total as 0% remaining, handles 1% vs 0.01, and rejects missing selected models on update', async () => {
  const { binary, service } = fixture(`
    const arg = process.argv[2]
    if (arg === 'models') console.log(JSON.stringify({ models: [{ id: 'm1', name: 'M1' }] }))
    else if (arg === 'usage') console.log(JSON.stringify({
      groups: {
        core: [{ label: 'Hourly', used: 0.99, resetAt: '2027-01-01T00:00:00Z' }],
        wallet: [{ label: 'Credits', balance: 0, unit: 'USD' }],
      }
    }))
    else if (arg === 'usage-fail') process.exitCode = 2
    else console.log('2.0.0')
  `)
  const tpl = {
    schemaVersion: 1,
    id: 'quota-edge-cli',
    name: 'Quota Edge CLI',
    binary,
    versionArgs: ['--version'],
    protocol: 'acp-stdio',
    launchArgs: ['acp'],
    capabilities: { usageSupported: true, nativeTools: true, httpMcp: false, systemPromptAppend: true, images: false },
    discovery: {
      models: { mode: 'subcommand', args: ['models'], format: 'json' },
      usage: {
        mode: 'subcommand',
        args: ['usage'],
        format: 'json',
        mapping: {
          mode: 'windows',
          groupsPath: 'groups',
          label: 'label',
          usedPercent: 'used',
          percentScale: 'fraction',
          remaining: 'balance',
          unit: 'unit',
          resetAt: 'resetAt',
        },
      },
    },
    operations: {
      fork: { mode: 'transcript-replay' },
      rewind: { mode: 'truncate-replay' },
      compact: { mode: 'prompt-handoff' },
      setModel: { mode: 'route-state' },
      setEffort: { mode: 'route-state' },
    },
    mcp: { mode: 'none' },
  }
  const saved = await validateAndSaveCustomCli(service, { name: tpl.name, command: binary, templateJson: JSON.stringify(tpl) })
  expect(saved.ok).toBe(true)
  const snap = (await service.refreshAll(true))[0]
  expect(snap?.status).toBe('ok')
  expect(snap?.windows[0]).toMatchObject({ group: 'core', remainingPercent: 1 })
  expect(snap?.windows[1]).toMatchObject({ group: 'wallet', remainingPercent: 0 })

  // Non-zero exit keeps prior snapshot as stale instead of failing silently as ok.
  saveUserCliTemplate({ ...tpl, discovery: { ...tpl.discovery, usage: { ...tpl.discovery.usage, args: ['usage-fail'] } } })
  expect((await service.refreshAll(true))[0]?.status).toBe('stale')

  // Reject update if previously selected model is absent from live discovery.
  service.setExtras({
    cliSources: service.getExtras().cliSources.map(s => ({ ...s, models: ['removed-model'] })),
    apiQuotaByProvider: {},
  })
  const rejected = await validateAndSaveCustomCli(service, { name: tpl.name, command: binary, templateJson: JSON.stringify(tpl) })
  expect(rejected.ok).toBe(false)
})
