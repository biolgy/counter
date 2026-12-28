/**
 * Comprehensive real-machine E2E acceptance suite simulating 8 colloquial novice-user
 * development scenarios across the entire Counter stack:
 * 1. Novice attaches backend repo read-only ("帮我连上后端看看接口，千万别动后端文件")
 * 2. Novice edits UI button respecting specs & annotations ("改下登录按钮样式，别忘了之前定好的规范和批注")
 * 3. Novice picks same-name `/review` ("/review 帮我瞅瞅刚改的登录逻辑")
 * 4. Novice backgrounds slow task, asks follow-up, simulates disconnect & Host restart ("放后台跑，我先问别的")
 * 5. Novice edits frontend + backend safely with dirty drafts + M4 preset reuse ("两个仓互不干扰同时改")
 * 6. Novice runs noisy tests without log spam ("帮我跑下测试过没过，别刷屏")
 * 7. Novice lets Counter suggest how to split work (advisory scheduler)
 * 8. Real live OpenCode v2.6.7 ACP v1 + loopback HTTP MCP + colloquial Chinese prompt + fork + cleanup
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { CounterProjectStore, parseMarkdownBlocks } from '@counter/project'
import { CounterAcpSession } from '../src/counter-acp-session.ts'
import { runFullAtlasQuery } from '../src/counter-atlas-timeline.ts'
import { resolveCliExecutable } from '../src/counter-cli-detect.ts'
import { assembleCliPromptText } from '../src/counter-cli-llm-adapter.ts'
import { summarizeCommandResult } from '../src/counter-command-summary.ts'
import {
  formatDynamicContextPackPrompt,
  resolveDynamicContextPack,
  SessionContextDeliveryLedger,
} from '../src/counter-context-pack.ts'
import { coordinateCrossRepoApply, resolveCanonicalRepoKey } from '../src/counter-cross-repo.ts'
import { authorizeMcpHostToolCall } from '../src/counter-flow-service.ts'
import { CounterAsyncJobHub } from '../src/counter-mcp-jobs.ts'
import { createCounterMcpServer, type CounterMcpSessionGrant } from '../src/counter-mcp-server.ts'
import {
  applyMountPresetToSession,
  listMountPresets,
  saveMountPreset,
} from '../src/counter-mount-presets.ts'
import {
  getCommandPathTelemetry,
  recordCommandPathMetric,
  resetCommandPathTelemetry,
} from '../src/counter-run-command.ts'
import { evaluateScheduleCandidates } from '../src/counter-scheduler.ts'
import {
  attachSessionMount,
  EMPTY_SESSION_MOUNTS_MANIFEST,
  resolveDirectedWriteTarget,
  resolveMountReference,
  setSessionMountAccess,
} from '../src/counter-session-mounts.ts'
import { buildUnifiedSlashCatalog, resolveSlashSelection } from '../src/counter-slash-router.ts'
import { buildSubagentBranchPrompt } from '../src/counter-subagent-v3.ts'

const OPENCODE_BIN = resolveCliExecutable('opencode')
  ?? [join(homedir(), '.opencode/bin/opencode')].find(p => existsSync(p))
  ?? null
const FREE_MODEL = 'opencode/deepseek-v4.1-flash-free'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function initGitRepo(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'novice@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Novice Dev'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function makeSimplePatch(filePath: string, oldLine: string, newLine: string): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    '@@ -1 +1 @@',
    `-${oldLine}`,
    `+${newLine}`,
    '',
  ].join('\n')
}

async function invokeMcp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly body: Record<string, unknown>; readonly emitCloseBeforeFinish: () => void }> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
  req.method = 'POST'
  req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }

  const listeners = new Map<string, Array<() => void>>()
  let rawBody = ''
  const res = {
    once: (event: string, fn: () => void) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return res
    },
    writeHead: () => res,
    end: (chunk?: string | Buffer) => {
      rawBody += chunk ? String(chunk) : ''
      for (const fn of listeners.get('finish') ?? []) fn()
    },
  } as unknown as ServerResponse

  await handler(req, res)
  return {
    body: rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {},
    emitCloseBeforeFinish: () => {
      for (const fn of listeners.get('close') ?? []) fn()
    },
  }
}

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
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'counter-e2e-cleanup', version: '0.1.0' },
      },
    })}\n`)
  })
}

describe('Real-machine novice-user E2E acceptance suite', () => {
  it('Scenario 1: 新手“帮我连上后端看看接口，千万别动后端文件” (M1 read-only mount + security)', () => {
    const root = makeTempDir('counter-e2e-s1-')
    const frontend = join(root, 'frontend')
    const backend = join(root, 'backend')
    const outsideSecret = join(root, 'secret.txt')
    initGitRepo(frontend, { 'src/index.ts': 'export function loginApi() { return "/fe-login" }\n' })
    initGitRepo(backend, {
      'src/index.ts': 'export function loginApi() { return "/api/v1/login" }\n',
      '.env': 'DB_PASS=super-secret\n',
    })
    writeFileSync(outsideSecret, 'OUTSIDE_DATA', 'utf8')
    symlinkSync(outsideSecret, join(backend, 'leak.ts'))

    const store = new CounterProjectStore(join(root, 'counter.db'))
    try {
      const feProj = store.ensureProjectByRoot(frontend)
      const beProj = store.ensureProjectByRoot(backend)
      store.createTask({
        projectId: beProj.id,
        title: 'Backend private roadmap item',
        goal: 'Must never appear in frontend Atlas lookups',
        acceptance: [],
        requestId: 'req-s1-be',
        actor: 'main',
        sourceRef: 'e2e',
      })

      const attached = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: frontend,
        dirPath: backend,
        alias: 'backend',
      })
      expect(attached.mount.access).toBe('read-only')
      expect(() => resolveDirectedWriteTarget({
        primaryRoot: frontend,
        manifest: attached.manifest,
        targetMount: 'backend',
      })).toThrow(/read-only/iu)

      const hits = runFullAtlasQuery(store, {
        projectId: feProj.id,
        op: 'search',
        query: 'loginApi',
        mount: '*',
        attachedMounts: attached.manifest.mounts,
      })
      expect(hits.evidence.map(e => e.path)).toEqual(['src/index.ts', '@backend/src/index.ts'])

      expect(() => resolveMountReference({
        primaryRoot: frontend,
        manifest: attached.manifest,
        referencePath: '@backend/.env',
      })).toThrow(/sensitive/iu)
      expect(() => resolveMountReference({
        primaryRoot: frontend,
        manifest: attached.manifest,
        referencePath: '@backend/leak.ts',
      })).toThrow(/escapes mount boundary/iu)
      expect(() => runFullAtlasQuery(store, {
        projectId: feProj.id,
        op: 'task_lookup',
        mount: 'backend',
        attachedMounts: attached.manifest.mounts,
      })).toThrow(/primary project only/iu)
    } finally {
      store.close()
    }
  })

  it('Scenario 2: 新手“改下登录按钮样式，别忘了之前定好的规范和批注” (Context Pack + UI Design + delta)', () => {
    const root = makeTempDir('counter-e2e-s2-')
    const store = new CounterProjectStore(join(root, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(root)
      store.applyConstraintChange({
        projectId: proj.id,
        assetId: 'ui-tokens',
        type: 'rule',
        placement: 'global',
        scope: 'ui',
        title: 'Design Token Rules',
        summary: 'short summary',
        body: parseMarkdownBlocks([
          'Background note.',
          '- MUST use hairline 1px border.',
          '| Token | Value |',
          '| --radius | 8px |',
        ].join('\n')),
        requestId: 'req-s2-rule',
        actor: 'main',
        sourceRef: 'e2e',
      })
      const design = store.publishDesignVersion({
        projectId: proj.id,
        title: 'Login Button',
        mode: 'style',
        ownerRoleId: 'main',
        summary: 'Quiet login CTA',
        code: 'export default function LoginBtn() { return null }',
        demoDataJson: '{}',
        states: ['idle', 'loading'],
        constraints: ['Keep accessible focus ring'],
        dependencies: [],
        buildStatus: 'ready',
        requestId: 'req-s2-design',
        actor: 'main',
        sourceRef: 'e2e',
      })
      store.confirmDesignVersion({
        projectId: proj.id,
        designId: design.draft.id,
        version: design.version.version,
        requestId: 'req-s2-confirm',
        actor: 'main',
        sourceRef: 'e2e',
      })
      store.addDesignAnnotation({
        projectId: proj.id,
        designId: design.draft.id,
        targetVersion: design.version.version,
        stableId: 'login-cta',
        elementLabel: 'Submit',
        domPath: 'button.login-submit',
        relX: 0.5,
        relY: 0.5,
        relW: 0.3,
        relH: 0.1,
        comment: '移动端按钮高度加到 44px',
        requestId: 'req-s2-ann',
        actor: 'user',
        sourceRef: 'e2e',
      })

      const ledger = new SessionContextDeliveryLedger()
      const first = resolveDynamicContextPack(store, {
        projectId: proj.id,
        writeScope: ['src/components/LoginButton.tsx'],
        hardBudgetTokens: 5,
      })
      expect(first.uiTargetDetected).toBe(true)
      expect(first.hardBudgetExceeded).toBeDefined()
      const firstText = formatDynamicContextPackPrompt(first)
      expect(firstText).toContain('MUST use hairline 1px border.')
      expect(firstText).toContain('| --radius | 8px |')
      expect(firstText).toContain('Keep accessible focus ring')
      expect(firstText).toContain('移动端按钮高度加到 44px')

      ledger.recordDelivery('sess-s2', 'main', first)
      const second = resolveDynamicContextPack(store, {
        projectId: proj.id,
        writeScope: ['src/components/LoginButton.tsx'],
        previousManifest: ledger.getManifest('sess-s2', 'main'),
      })
      expect(formatDynamicContextPackPrompt(second, { deltaOnly: true })).toBe('')

      const enrichedSubagentPrompt = buildSubagentBranchPrompt(store, proj.id, {
        prompt: '把登录按钮改好看一点',
        writeScope: ['src/components/LoginButton.tsx'],
      })
      expect(enrichedSubagentPrompt).toContain('移动端按钮高度加到 44px')
      expect(enrichedSubagentPrompt).toContain('把登录按钮改好看一点')

      ledger.resetVisibility('sess-s2', 'compaction')
      expect(ledger.getManifest('sess-s2', 'main')).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('Scenario 3: 新手“/review 帮我瞅瞅刚改的登录逻辑” (source-preserving slash + char-0 + MCP auth)', () => {
    const catalog = buildUnifiedSlashCatalog({
      activeProvider: 'cli:opencode',
      catalogRevision: 1,
      cliCommands: [{ name: 'review', description: 'Native CLI review', provider: 'cli:opencode' }],
      pluginTools: [{ name: 'review', description: 'Team security review', extensionId: 'team' }],
    })
    const cliPick = resolveSlashSelection({
      selection: { scope: 'current-session', owner: 'cli', kind: 'cli-command', provider: 'cli:opencode', actionId: 'review' },
      activeProvider: 'cli:opencode',
      catalogRevision: 1,
      entries: catalog.entries,
    })
    expect(cliPick.ok && cliPick.mode === 'cli-native' && cliPick.serializedText === '/review').toBe(true)

    const replayPrompt = assembleCliPromptText({
      rawTranscript: 'User:\n/review src/login.ts\n帮我瞅瞅刚改的登录逻辑',
      latestUserText: '/review src/login.ts\n帮我瞅瞅刚改的登录逻辑',
      canSendDelta: false,
      prependSystemInstructions: 'COUNTER RULES',
      advertisedCommands: ['review'],
    })
    expect(replayPrompt.startsWith('/review src/login.ts')).toBe(true)

    const counterPick = resolveSlashSelection({
      selection: { scope: 'current-session', owner: 'counter', kind: 'counter-tool', extensionId: 'team', actionId: 'review' },
      activeProvider: 'cli:opencode',
      catalogRevision: 1,
      entries: catalog.entries,
      getToolSchema: () => ({ type: 'object', properties: { file: { type: 'string' } } }),
    })
    expect(counterPick.ok && counterPick.serializedText.includes('without running counter_plugin_list')).toBe(true)

    const switched = resolveSlashSelection({
      selection: { scope: 'current-session', owner: 'cli', kind: 'cli-command', provider: 'cli:codex', actionId: 'review' },
      activeProvider: 'cli:opencode',
      catalogRevision: 1,
      entries: catalog.entries,
    })
    expect(switched.ok).toBe(false)

    const grant: CounterMcpSessionGrant = {
      projectId: 'p1',
      roleId: 'main',
      sessionId: 's3',
      origin: 'main',
      allowedAtlasOps: [],
      capabilities: new Set(),
      createdAt: 0,
    }
    expect(authorizeMcpHostToolCall({ grant, name: 'bash', via: 'plugin-gateway' }).allowed).toBe(false)
    expect(authorizeMcpHostToolCall({ grant, name: 'flow_read', via: 'plugin-gateway' }).allowed).toBe(false)
  })

  it('Scenario 4: 新手“放后台跑，我先问别的” (durable jobs + queued attach + disconnect + restart reconcile)', async () => {
    const root = makeTempDir('counter-e2e-s4-')
    const jobsDir = join(root, 'mcp-jobs')
    const store = new CounterProjectStore(join(root, 'counter.db'))
    const attached: string[] = []
    let queued = true
    const hub = new CounterAsyncJobHub({
      storeDir: jobsDir,
      hasQueuedInput: () => queued,
      canNotify: () => !queued,
      onAttachToQueued: (jobs) => {
        for (const j of jobs) attached.push(j.jobId)
      },
      onUnclaimed: () => {},
    })
    try {
      const proj = store.ensureProjectByRoot(root)
      const scope = { projectId: proj.id, sessionId: 'sess-s4' }

      // Bounded fast task finishes inline with 0 wakeups.
      const fastJob = hub.start(scope, 'atlas', async () => ({ resultText: 'fast-hit' }), { holdNotification: true })
      const fastOutcome = await hub.waitForInlineOrDetach(scope, fastJob.jobId, 2_000)
      expect(fastOutcome?.mode).toBe('inline')
      expect(fastOutcome?.job.resultText).toBe('fast-hit')

      // Slow task detaches, user queues follow-up -> attached without extra wakeup turn.
      const slowJob = hub.start(
        scope,
        'subagent',
        async () => {
          await new Promise(resolve => setTimeout(resolve, 60))
          return { resultText: 'bg-done' }
        },
        { deliveryPolicy: 'attach_next' },
      )
      await new Promise(resolve => setTimeout(resolve, 420))
      expect(attached).toContain(slowJob.jobId)
      expect(hub.listBySession('sess-s4').length).toBeGreaterThanOrEqual(2)

      // Premature HTTP close releases inline job back to background cleanly.
      const { registry, handler } = createCounterMcpServer(store, { jobHub: hub })
      const token = registry.issueToken({ projectId: proj.id, roleId: 'main', sessionId: 'sess-s4' })
      const call = await invokeMcp(handler, token, 'tools/call', {
        name: 'job_status',
        arguments: { jobId: fastJob.jobId },
      })
      expect(call.body['result']).toBeDefined()
      call.emitCloseBeforeFinish()

      // Simulated Host restart reconciles persisted running job -> interrupted.
      queued = false
      let resolveHang: (() => void) | undefined
      const hangJob = hub.start(scope, 'subagent', () => new Promise((resolve) => {
        resolveHang = () => { resolve({ resultText: 'late' }) }
      }))
      const restartedHub = new CounterAsyncJobHub({ storeDir: jobsDir })
      expect(restartedHub.get(scope, hangJob.jobId)?.status).toBe('interrupted')
      resolveHang?.()
      restartedHub.dispose()
    } finally {
      hub.dispose()
      store.close()
    }
  })

  it('Scenario 5: 新手“两个仓互不干扰同时改，有冲突千万别弄丢草稿” + M4 预设复用', async () => {
    const root = makeTempDir('counter-e2e-s5-')
    const frontend = join(root, 'frontend')
    const backend = join(root, 'backend')
    const presetsDir = join(root, 'mount-presets')
    initGitRepo(frontend, { 'ui.ts': 'export const ui = 1\n', 'draft-ui.ts': 'export const d = 1\n' })
    initGitRepo(backend, { 'api.ts': 'export const api = 1\n', 'draft-api.ts': 'export const d = 1\n' })
    writeFileSync(join(frontend, 'draft-ui.ts'), 'export const d = "unsaved-ui"\n', 'utf8')
    writeFileSync(join(backend, 'draft-api.ts'), 'export const d = "unsaved-api"\n', 'utf8')

    const store = new CounterProjectStore(join(root, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(frontend)
      const attached = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: frontend,
        dirPath: backend,
        alias: 'backend',
      })
      const promoted = setSessionMountAccess(attached.manifest, { alias: 'backend' }, 'read-write')
      expect(resolveDirectedWriteTarget({
        primaryRoot: frontend,
        manifest: promoted.manifest,
        targetMount: 'backend',
      }).kind).toBe('mount')

      const frontKey = resolveCanonicalRepoKey(frontend).repoKey
      const backKey = resolveCanonicalRepoKey(backend).repoKey

      // Conflict batch modifies neither repo and writes recovery manifest.
      const conflict = await coordinateCrossRepoApply(
        [
          {
            repoKey: frontKey,
            alias: 'frontend',
            targetRoot: frontend,
            baseSnapshotCommit: 'HEAD',
            patches: [{ branchId: 'f1', patch: makeSimplePatch('ui.ts', 'export const ui = 1', 'export const ui = 2'), touchedFiles: ['ui.ts'], outOfScopeFiles: [] }],
          },
          {
            repoKey: backKey,
            alias: 'backend',
            targetRoot: backend,
            baseSnapshotCommit: 'HEAD',
            patches: [{ branchId: 'b1', patch: makeSimplePatch('api.ts', 'export const api = 999', 'export const api = 2'), touchedFiles: ['api.ts'], outOfScopeFiles: [] }],
          },
        ],
        { preserveDir: join(root, 'recovery') },
      )
      expect(conflict.status).toBe('precheck_failed')
      expect(readFileSync(join(frontend, 'ui.ts'), 'utf8')).toBe('export const ui = 1\n')
      expect(readFileSync(join(backend, 'api.ts'), 'utf8')).toBe('export const api = 1\n')
      expect(existsSync(conflict.recoveryManifestPath ?? '')).toBe(true)

      // Clean batch applies both while keeping uncommitted drafts intact.
      const ok = await coordinateCrossRepoApply([
        {
          repoKey: frontKey,
          alias: 'frontend',
          targetRoot: frontend,
          baseSnapshotCommit: 'HEAD',
          patches: [{ branchId: 'f1', patch: makeSimplePatch('ui.ts', 'export const ui = 1', 'export const ui = 2'), touchedFiles: ['ui.ts'], outOfScopeFiles: [] }],
        },
        {
          repoKey: backKey,
          alias: 'backend',
          targetRoot: backend,
          baseSnapshotCommit: 'HEAD',
          patches: [{ branchId: 'b1', patch: makeSimplePatch('api.ts', 'export const api = 1', 'export const api = 2'), touchedFiles: ['api.ts'], outOfScopeFiles: [] }],
        },
      ])
      expect(ok.status).toBe('applied')
      expect(readFileSync(join(frontend, 'draft-ui.ts'), 'utf8')).toBe('export const d = "unsaved-ui"\n')
      expect(readFileSync(join(backend, 'draft-api.ts'), 'utf8')).toBe('export const d = "unsaved-api"\n')

      // M4 preset saves combo, restores into a new session strictly as read-only, skips missing paths.
      const preset = saveMountPreset(presetsDir, proj.id, {
        name: '前后端联调',
        entries: [
          { alias: 'backend', rootPath: backend },
          { alias: 'missing', rootPath: join(root, 'does-not-exist') },
        ],
      })
      expect(listMountPresets(presetsDir, proj.id)).toHaveLength(1)
      const applied = applyMountPresetToSession(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: frontend,
        preset,
      })
      expect(applied.applied).toHaveLength(1)
      expect(applied.applied[0]?.access).toBe('read-only')
      expect(applied.skipped).toHaveLength(1)
      expect(applied.skipped[0]?.alias).toBe('missing')
    } finally {
      store.close()
    }
  })

  it('Scenario 6: 新手“帮我跑下测试过没过，别刷屏” (real command compaction & telemetry)', () => {
    resetCommandPathTelemetry()
    const noisyPass = execFileSync(
      process.execPath,
      ['-e', 'for (let i = 0; i < 80; i++) console.log("ok line " + i); console.log("Test Files  1 passed (1)\\nTests  12 passed (12)")'],
      { encoding: 'utf8' },
    )
    const passSummary = summarizeCommandResult({
      kind: 'test',
      command: 'pnpm test',
      exitCode: 0,
      stdout: noisyPass,
      stderr: '',
      durationMs: 120,
      timedOut: false,
      cancelled: false,
      maxOutputChars: 1_200,
    })
    recordCommandPathMetric({
      mode: 'compact',
      kind: passSummary.kind,
      ok: passSummary.ok,
      spilled: true,
      rawBytes: Buffer.byteLength(noisyPass, 'utf8'),
      returnedBytes: Buffer.byteLength(passSummary.summary, 'utf8'),
    })
    expect(passSummary.ok).toBe(true)
    expect(passSummary.summary.length).toBeLessThan(noisyPass.length)

    const failSummary = summarizeCommandResult({
      kind: 'test',
      command: 'pnpm test',
      exitCode: 1,
      stdout: 'FAIL src/login.spec.ts\nAssertionError: expected 200 to be 401\n',
      stderr: '',
      durationMs: 95,
      timedOut: false,
      cancelled: false,
      maxOutputChars: 1_200,
    })
    expect(failSummary.ok).toBe(false)
    expect(failSummary.highlights.join('\n')).toContain('AssertionError')

    const telemetry = getCommandPathTelemetry()
    expect(telemetry.totalCalls).toBe(1)
    expect(telemetry.savedBytesTotal).toBeGreaterThan(0)
  })

  it('Scenario 7: 新手让 AI 决定怎么分工 (advisory scheduler across novice prompts)', () => {
    const roles = [
      { roleId: 'main', kind: 'main' as const, name: 'Main', responsibility: 'Lead', switchCostTier: 'same' as const },
      { roleId: 'atlas', kind: 'atlas' as const, name: 'Atlas', responsibility: 'Locate', switchCostTier: 'low' as const },
      { roleId: 'reviewer', kind: 'specialist' as const, name: 'Reviewer', responsibility: 'Code review', switchCostTier: 'zero' as const },
    ]
    const simple = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [{ id: 't1', title: 'Fix typo', status: 'ready', dependsOn: [], writeScope: ['README.md'] }],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
    })
    expect(simple.candidates[0]?.action).toBe('direct-main')

    const parallel = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [
        { id: 't1', title: 'Login UI', status: 'ready', dependsOn: [], writeScope: ['src/ui'] },
        { id: 't2', title: 'Login API', status: 'ready', dependsOn: [], writeScope: ['src/api'] },
      ],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
    })
    expect(parallel.candidates[0]?.action).toBe('fork-parallel')

    const review = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'stage-end',
      currentRoleId: 'main',
      tasks: [{ id: 't3', title: 'Check diff', status: 'ready', dependsOn: [], writeScope: [], kind: 'review' }],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      recentSwitchCountInPhase: 0,
    })
    expect(review.candidates.some(c => c.action === 'subagent-specialist' && c.targetRoleId === 'reviewer')).toBe(true)
  })

  it.skipIf(!OPENCODE_BIN)(
    '@live-cli Scenario 8: 真机 OpenCode v2.6.7 ACP v1 + 回环 HTTP MCP + 新手口语中文联调',
    async () => {
      if (OPENCODE_BIN === null) return
      const runtimeDir = makeTempDir('counter-e2e-oc-')
      const projDir = makeTempDir('counter-e2e-oc-proj-')
      const store = new CounterProjectStore(join(runtimeDir, 'counter.db'))
      const proj = store.ensureProjectByRoot(projDir)
      const { registry, handler } = createCounterMcpServer(store)
      const server = createServer((req, res) => {
        void handler(req, res)
      })
      const createdIds: string[] = []
      let session: CounterAcpSession | undefined
      try {
        await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
        const addr = server.address() as AddressInfo
        const mcpUrl = `http://127.0.0.1:${String(addr.port)}/api/counter/mcp`
        const token = registry.issueToken({ projectId: proj.id, roleId: 'main', sessionId: 'sess-e2e-oc' })

        session = await CounterAcpSession.open({
          executablePath: OPENCODE_BIN,
          args: ['acp'],
          cwd: projDir,
          model: FREE_MODEL,
          mcpUrl,
          mcpToken: token,
          requestTimeoutMs: 30_000,
        })
        createdIds.push(session.sessionId)

        const reply = await session.prompt(
          '你先调用一下 counter_ping 工具（token 填 "novice-ok"）帮我看看连接通不通，然后用一句话告诉我结果。',
        )
        expect(reply.text.trim().length).toBeGreaterThan(0)

        const forkedId = await session.forkSession({ cwd: projDir, mcpUrl, mcpToken: token })
        createdIds.push(forkedId)
        expect(forkedId).not.toBe(session.sessionId)

        const timeline = registry.getTimeline('sess-e2e-oc')
        expect(timeline.some(t => t.method === 'initialize' && t.protocolVersion === '2025-11-25')).toBe(true)
        expect(timeline.some(t => t.method === 'tools/list' && t.outcome === 'ok')).toBe(true)
      } finally {
        await session?.dispose().catch(() => undefined)
        server.close()
        registry.dispose()
        store.close()
        await deleteOpencodeSessions(OPENCODE_BIN, projDir, createdIds)
      }
    },
    45_000,
  )
})
