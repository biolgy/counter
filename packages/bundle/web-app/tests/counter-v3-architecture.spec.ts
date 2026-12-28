/**
 * Counter v3 architecture verification tests:
 * 1. SQLite v15 -> v16 migration, `developer` -> `coder` binding migration,
 *    `session_active_roles`, `role_handoffs`, and `project_handoffs` CRUD.
 * 2. Non-destructive working-tree snapshot commits, isolated worktree creation,
 *    incremental patch extraction, clean merge, and collision patch preservation.
 * 3. `sanitizeAtlasOutput` 1,500-char cap and large fenced code block folding.
 * 4. `refreshProjectHandoff` deterministic `<= 1,500 tokens` digest.
 * 5. `CLI_PROVIDER_REGISTRY` builtin `forkSpec` & `compactSpec` invariants.
 * 6. Live `agy acp` native `session/fork` check (including worktree `cwd` test).
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  BUILTIN_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  CounterProjectStore,
  DEFAULT_COUNTER_FLOW_ROLES,
  migrateDatabaseWithBackup,
} from '@counter/project'
import { CounterAcpSession } from '../src/counter-acp-session.ts'
import { sanitizeAtlasOutput, MAX_ATLAS_OUTPUT_CHARS } from '../src/counter-atlas-scout.ts'
import { CLI_PROVIDER_REGISTRY, resolveCliExecutable, validateAndSaveCustomCli, type CliModelHubExtrasStoreLike } from '../src/counter-cli-detect.ts'
import { ActiveDelegationTracker } from '../src/counter-flow-delegation.ts'
import { MAX_HANDOFF_TOKENS, refreshProjectHandoff } from '../src/counter-handoff.ts'
import { registerCounterRoleHandoff } from '../src/counter-role-handoff.ts'
import { summarizeCommandResult } from '../src/counter-command-summary.ts'
import { registerCounterRunCommandTool } from '../src/counter-run-command.ts'
import { requireCounterMainCapability } from '../src/counter-role-policy.ts'
import { syncTodosToTimeline } from '../src/counter-timeline-autosync.ts'
import {
  createIsolatedWorktree,
  createWorkingTreeSnapshotCommit,
  extractWorktreePatch,
  integrateSnapshotPatchesSafely,
} from '../src/counter-worktree-isolation.ts'

describe('Counter v3 Schema v16 & default 5 roles', () => {
  it('migrates v15 -> v16 smoothly, carries forward developer bindings to coder, and persists handoffs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v16-'))
    const dbPath = join(dir, 'counter.db')
    try {
      // Seed at v15 with a legacy `developer` binding.
      const v15Migrations = BUILTIN_MIGRATIONS.filter(m => m.version <= 15)
      const seed = migrateDatabaseWithBackup(dbPath, v15Migrations)
      expect(seed.ok).toBe(true)
      expect(seed.toVersion).toBe(15)

      const raw = new DatabaseSync(dbPath)
      const now = new Date().toISOString()
      raw.prepare('INSERT INTO projects (id, root, description, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('proj-1', dir, 'test', now, now)
      raw.prepare(`
        INSERT INTO ai_bindings (project_id, target_id, provider, model, context_window, context_window_max, threshold_ratio, reasoning_effort, revision, updated_at)
        VALUES ('proj-1', 'developer', 'openkodo', 'deepseek-v4.1-flash-1214', 300000, 0, 0.9, 'high', 2, ?)
      `).run(now)
      raw.close()

      // Run full migration to v16.
      expect(CURRENT_SCHEMA_VERSION).toBe(16)
      const upgraded = migrateDatabaseWithBackup(dbPath, BUILTIN_MIGRATIONS)
      expect(upgraded.ok).toBe(true)
      expect(upgraded.fromVersion).toBe(15)
      expect(upgraded.toVersion).toBe(16)
      expect(upgraded.backupPath).not.toBeNull()

      const store = new CounterProjectStore(dbPath)
      const flow = store.getFlowState('proj-1')
      expect(flow.bindings['coder']?.model).toBe('deepseek-v4.1-flash-1214')
      expect(flow.bindings['coder']?.reasoningEffort).toBe('high')

      const active = store.setSessionActiveRole('sess-1', 'proj-1', 'coder')
      expect(active.roleId).toBe('coder')
      expect(store.getSessionActiveRole('sess-1')?.roleId).toBe('coder')

      const recorded = store.recordRoleHandoff({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        fromRoleId: 'main',
        toRoleId: 'coder',
        fromRoleName: 'Main',
        toRoleName: 'Coder',
        fromModel: 'openkodo/model-a',
        toModel: 'openkodo/model-b',
        compacted: true,
        summarySeq: 42,
        beforeTokens: 48_000,
        afterTokens: 1_800,
        summaryPreview: 'Plan finalized; implement API routes.',
      })
      const list = store.listSessionRoleHandoffs('sess-1')
      expect(list).toHaveLength(1)
      expect(list[0]?.id).toBe(recorded.id)
      expect(list[0]?.summarySeq).toBe(42)

      const savedDigest = store.upsertProjectHandoff('proj-1', '## Handoff\n- OK', 12)
      expect(store.getProjectHandoff('proj-1')?.digestMarkdown).toBe(savedDigest.digestMarkdown)
      store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defines the streamlined 5 default roles with full-capability non-Atlas roles', () => {
    const ids = DEFAULT_COUNTER_FLOW_ROLES.map(r => r.roleId)
    expect(ids).toEqual(['main', 'coder', 'ui-designer', 'research', 'atlas'])
    for (const role of DEFAULT_COUNTER_FLOW_ROLES) {
      if (role.roleId === 'atlas') {
        expect(role.kind).toBe('atlas')
        expect(role.tools).not.toContain('fs')
      } else {
        expect(role.tools).toContain('fs')
        expect(role.tools).toContain('shell')
        expect(role.tools).toContain('web')
        expect(role.tools).toContain('ui-design')
        expect(role.tools).toContain('flow.parallel')
      }
    }
    // Task-relay invariant: non-Atlas roles keep full capabilities even with minimal declared tags; Atlas stays read-only.
    const minimalResearch = {
      roleId: 'research',
      kind: 'specialist' as const,
      name: 'Research',
      responsibility: 'Research',
      tools: ['web', 'atlas.query'],
      sortOrder: 3,
    }
    expect(() => requireCounterMainCapability(
      { role: minimalResearch, flow: {} as never, project: {} as never, projectRoot: '/tmp', agentPreset: undefined, binding: undefined, source: 'main' },
      'flow.revise',
      'flow_revise',
    )).not.toThrow()
    const atlasRole = { ...minimalResearch, roleId: 'atlas', kind: 'atlas' as const, tools: ['atlas.read'] }
    expect(() => requireCounterMainCapability(
      { role: atlasRole, flow: {} as never, project: {} as never, projectRoot: '/tmp', agentPreset: undefined, binding: undefined, source: 'main' },
      'flow.revise',
      'flow_revise',
    )).toThrow(/Atlas/)
  })
})

describe('Counter v3 snapshot worktree isolation', () => {
  it('captures uncommitted edits into snapshot worktrees, merges disjoint edits, and preserves conflicts', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'counter-snap-repo-'))
    const preserveDir = join(repo, '.conflict-patches')
    try {
      const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
      git('init')
      git('config', 'user.email', 'test@counter.local')
      git('config', 'user.name', 'Counter Test')
      writeFileSync(join(repo, 'base.txt'), 'v1\n', 'utf8')
      git('add', 'base.txt')
      git('commit', '-m', 'init')

      // Uncommitted edit in live working tree (must be visible inside forked worktrees!).
      writeFileSync(join(repo, 'base.txt'), 'v1-dirty-baseline\n', 'utf8')
      writeFileSync(join(repo, 'untracked-baseline.txt'), 'hello\n', 'utf8')
      const headBefore = git('rev-parse', 'HEAD')

      const snapshot = await createWorkingTreeSnapshotCommit(repo)
      expect(snapshot.hasDirtyState).toBe(true)
      expect(snapshot.snapshotCommit).not.toBe(headBefore)
      expect(git('rev-parse', 'HEAD')).toBe(headBefore) // HEAD untouched!

      const wtA = await createIsolatedWorktree(repo, 'a1', snapshot.snapshotCommit)
      const wtB = await createIsolatedWorktree(repo, 'a2', snapshot.snapshotCommit)
      try {
        expect(readFileSync(join(wtA.worktreePath, 'base.txt'), 'utf8')).toBe('v1-dirty-baseline\n')
        expect(readFileSync(join(wtB.worktreePath, 'untracked-baseline.txt'), 'utf8')).toBe('hello\n')

        writeFileSync(join(wtA.worktreePath, 'a1.txt'), 'from a1\n', 'utf8')
        writeFileSync(join(wtB.worktreePath, 'a2.txt'), 'from a2\n', 'utf8')

        const patchA = await extractWorktreePatch(wtA.worktreePath, snapshot.snapshotCommit, 'a1', ['a1.txt'])
        const patchB = await extractWorktreePatch(wtB.worktreePath, snapshot.snapshotCommit, 'a2', ['a2.txt'])
        const blocked = await integrateSnapshotPatchesSafely(repo, [patchA, patchB], preserveDir, 'Branch failed')
        expect(blocked.ok).toBe(false)
        expect(blocked.preservedPatchFiles).toHaveLength(2)
        expect(existsSync(join(repo, 'a1.txt'))).toBe(false)
        const scoped = await extractWorktreePatch(wtA.worktreePath, snapshot.snapshotCommit, 'scope', ['other.txt'])
        const denied = await integrateSnapshotPatchesSafely(repo, [scoped], preserveDir)
        expect(denied.ok).toBe(false)
        expect(denied.preservedPatchFiles).toHaveLength(1)
        const cancelled = await integrateSnapshotPatchesSafely(repo, [patchA, patchB], preserveDir, undefined, AbortSignal.abort())
        expect(cancelled.ok).toBe(false)
        expect(existsSync(join(repo, 'a2.txt'))).toBe(false)
        const merged = await integrateSnapshotPatchesSafely(repo, [patchA, patchB], preserveDir)
        expect(merged.ok).toBe(true)
        expect(merged.appliedBranchIds).toEqual(['a1', 'a2'])
        expect(readFileSync(join(repo, 'a1.txt'), 'utf8')).toBe('from a1\n')
        expect(readFileSync(join(repo, 'a2.txt'), 'utf8')).toBe('from a2\n')
        expect(readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('v1-dirty-baseline\n')

        // Now verify cross-branch collision preserves patches and leaves workspace untouched.
        writeFileSync(join(wtA.worktreePath, 'shared.txt'), 'A\n', 'utf8')
        writeFileSync(join(wtB.worktreePath, 'shared.txt'), 'B\n', 'utf8')
        const cA = await extractWorktreePatch(wtA.worktreePath, snapshot.snapshotCommit, 'a1', ['shared.txt', 'a1.txt'])
        const cB = await extractWorktreePatch(wtB.worktreePath, snapshot.snapshotCommit, 'a2', ['shared.txt', 'a2.txt'])
        const collision = await integrateSnapshotPatchesSafely(repo, [cA, cB], preserveDir)
        expect(collision.ok).toBe(false)
        expect(collision.preservedPatchFiles.length).toBe(2)
        expect(existsSync(join(repo, 'shared.txt'))).toBe(false)
      } finally {
        await wtA.cleanup()
        await wtB.cleanup()
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('Counter v3 atlas, handoff digest & CLI specs', () => {
  it('folds oversized fenced code blocks and hard-caps Atlas output at 1,500 chars', () => {
    const bigBlock = '```ts\n' + Array.from({ length: 25 }, (_, i) => `export const x${i} = ${i}`).join('\n') + '\n```'
    const folded = sanitizeAtlasOutput(`Hit src/a.ts:1-25\n${bigBlock}`)
    expect(folded).toContain('code block omitted: 25 lines')
    expect(folded.length).toBeLessThanOrEqual(MAX_ATLAS_OUTPUT_CHARS)

    const link = '[policies/shipping.js:1](<file:///tmp/test project/policies/shipping.js#L1>)'
    expect(sanitizeAtlasOutput(link + ' charge: n>99')).toBe('policies/shipping.js:1 charge: n>99')
    const longProse = 'path/to/file.ts:10-20 — handles state\n'.repeat(100)
    const capped = sanitizeAtlasOutput(longProse)
    expect(capped.length).toBeLessThanOrEqual(MAX_ATLAS_OUTPUT_CHARS)
    expect(capped).toContain('truncated at 1500 chars')
  })

  it('builds deterministic project handoff digest within 1,500 estimated tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-handoff-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      const digest = await refreshProjectHandoff(store, proj.id)
      expect(digest.tokenEstimate).toBeLessThanOrEqual(MAX_HANDOFF_TOKENS)
      expect(digest.digestMarkdown).toContain('## Project Handoff')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('declares forkSpec and compactSpec on every builtin CLI whitelist entry', () => {
    const agy = CLI_PROVIDER_REGISTRY.find(e => e.id === 'antigravity-cli')
    const claude = CLI_PROVIDER_REGISTRY.find(e => e.id === 'claude-code')
    const codex = CLI_PROVIDER_REGISTRY.find(e => e.id === 'codex-cli')
    expect(agy?.forkSpec).toEqual({ mode: 'acp-native', rpcMethod: 'session/fork' })
    expect(claude?.forkSpec.mode).toBe('cli-flag')
    expect(codex?.forkSpec).toEqual({ mode: 'rpc-method', rpcMethod: 'thread/fork' })
    expect(codex?.compactSpec).toEqual({ mode: 'rpc-method', rpcMethod: 'thread/compact/start' })
  })

  it('validates and persists custom CLI forkSpec/compactSpec with safe defaults', async () => {
    let state = { cliSources: [] as never[], apiQuotaByProvider: {} }
    const fakeStore: CliModelHubExtrasStoreLike = {
      getExtras: () => state,
      setExtras: (raw) => {
        state = raw as typeof state
        return state
      },
    }
    const explicit = await validateAndSaveCustomCli(fakeStore, {
      id: 'my-custom-cli',
      name: 'My Custom CLI',
      command: process.execPath,
      models: ['custom-model-1'],
      forkSpec: { mode: 'cli-flag', argsTemplate: ['--resume', '{{sessionId}}', '--fork'] },
      compactSpec: { mode: 'slash-command', command: '/compact' },
    })
    expect(explicit.ok).toBe(true)
    if (explicit.ok) {
      expect(explicit.source.forkSpec).toEqual({ mode: 'cli-flag', argsTemplate: ['--resume', '{{sessionId}}', '--fork'] })
      expect(explicit.source.compactSpec).toEqual({ mode: 'slash-command', command: '/compact' })
    }

    const fallback = await validateAndSaveCustomCli(fakeStore, {
      id: 'my-fallback-cli',
      name: 'Fallback CLI',
      command: process.execPath,
      models: ['custom-model-2'],
    })
    expect(fallback.ok).toBe(true)
    if (fallback.ok) {
      expect(fallback.source.forkSpec).toEqual({ mode: 'transcript-replay' })
      expect(fallback.source.compactSpec).toEqual({ mode: 'prompt-handoff' })
    }
  })

  it('handles switch_role same-model short-circuit, short-history skip, and cross-model compactNow handoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-handoff-exec-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      store.configureAI({
        projectId: proj.id,
        targetId: 'coder',
        provider: 'openkodo',
        model: 'model-coder',
        reasoningEffort: 'high',
        expectedRevision: store.getFlowState(proj.id).bindings['coder']?.revision ?? 0,
        requestId: 'cfg-coder-1',
        actor: 'test',
        sourceRef: 'test',
      })
      store.configureAI({
        projectId: proj.id,
        targetId: 'research',
        provider: 'openkodo',
        model: 'model-main',
        reasoningEffort: 'high',
        expectedRevision: store.getFlowState(proj.id).bindings['research']?.revision ?? 0,
        requestId: 'cfg-research-1',
        actor: 'test',
        sourceRef: 'test',
      })

      let compactCalls = 0
      let tokenCount = 12_000
      let currentModel = { provider: 'openkodo', model: 'model-main', reasoningEffort: 'high' }
      const followups: unknown[] = []
      const statusListeners: Array<(payload: { agent: unknown; status: string }) => void> = []
      const registeredTools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()

      const fakeCtx = {
        logger: { warn: () => undefined, info: () => undefined },
        webServer: { register: () => () => undefined },
        effect: (fn: () => unknown) => { fn() },
        inject: (deps: string[], fn: (subCtx: unknown) => void) => {
          if (deps.includes('agents')) {
            fn({
              on: (name: string, cb: (payload: { agent: unknown; status: string }) => void) => {
                if (name === 'agent/status') statusListeners.push(cb)
              },
            })
          }
          if (deps.includes('tools')) {
            fn({
              effect: (register: () => unknown) => { register() },
              tools: {
                register: (tool: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => {
                  registeredTools.set(tool.name, tool)
                  return () => undefined
                },
              },
            })
          }
        },
        get: (name: string) => {
          if (name === 'tokenMeter') return { measure: () => ({ totalTokens: tokenCount }) }
          if (name === 'compaction') {
            return {
              compactNow: async () => {
                compactCalls += 1
                tokenCount = 1_400
                return { summarySeq: 77 }
              },
            }
          }
          return undefined
        },
      }

      const tracker = new ActiveDelegationTracker()
      registerCounterRoleHandoff(fakeCtx as never, store, tracker, () => undefined)
      const switchTool = registeredTools.get('switch_role')
      expect(switchTool).toBeDefined()

      const transitions: unknown[] = []
      const fakeAgent = {
        id: 'sess-switch-1',
        options: { ...currentModel },
        session: {
          id: 'sess-switch-1',
          header: { origin: 'main', cwd: dir },
          append: (type: string, data: unknown) => { transitions.push({ type, data }) },
          eventAt: () => ({ type: 'compaction/summary', data: { summary: [{ type: 'text', text: 'Done planning; start coding.' }] } }),
        },
        model: {
          current: () => currentModel,
          select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
            currentModel = { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort ?? 'high' }
          },
        },
        followup: (msg: unknown) => { followups.push(msg) },
      }

      const settleIdle = async (): Promise<void> => {
        for (const cb of statusListeners) cb({ agent: fakeAgent, status: 'idle' })
        await new Promise(resolve => setTimeout(resolve, 40))
      }

      // 1) Same model/effort -> applies immediately in-place (no compaction, no extra wakeup, one visible transition)
      const sameRes = await switchTool!.execute({ roleId: 'research', handoffNote: 'stay warm' }, { agent: fakeAgent }) as { appliedInPlace?: boolean; costTier?: string }
      expect(sameRes.appliedInPlace).toBe(true)
      expect(sameRes.costTier).toBe('same')
      expect(compactCalls).toBe(0)
      expect(store.getSessionActiveRole('sess-switch-1')?.roleId).toBe('research')
      expect(followups.length).toBe(0)

      expect(transitions).toMatchObject([{ type: 'counter/role-switch', data: { id: store.listSessionRoleHandoffs('sess-switch-1')[0]?.id } }])

      // 1b) Tier 0: same provider + same model, reasoning effort change only -> immediate in-place, 0 compaction, 0 wakeup
      currentModel = { provider: 'openkodo', model: 'model-main', reasoningEffort: 'low' }
      const tier0Res = await switchTool!.execute({ roleId: 'research', handoffNote: 'boost effort' }, { agent: fakeAgent }) as { appliedInPlace?: boolean; costTier?: string }
      expect(tier0Res.appliedInPlace).toBe(true)
      expect(tier0Res.costTier).toBe('zero')
      expect(compactCalls).toBe(0)
      expect(currentModel.reasoningEffort).toBe('high')
      expect(followups.length).toBe(0)
      expect(transitions[1]).toMatchObject({ type: 'counter/role-switch', data: { fromEffort: 'low', toEffort: 'high' } })

      // A later in-place choice must supersede a scheduled transition from the same turn.
      await switchTool!.execute({ roleId: 'coder' }, { agent: fakeAgent })
      await switchTool!.execute({ roleId: 'research' }, { agent: fakeAgent })
      await settleIdle()
      expect(currentModel.model).toBe('model-main')
      expect(followups).toHaveLength(0)

      expect(transitions).toHaveLength(2)

      // 2) Short history (< 32K) same-provider model change (Tier 1) -> skips compaction but switches model
      tokenCount = 3_000
      await switchTool!.execute({ roleId: 'coder', handoffNote: 'small ctx' }, { agent: fakeAgent })
      await settleIdle()
      expect(compactCalls).toBe(0)
      expect(currentModel.model).toBe('model-coder')
      expect(store.listSessionRoleHandoffs('sess-switch-1')[2]?.compacted).toBe(false)

      // 3) Large history (>= 32K) same-provider model change (Tier 1) -> compacts, switches model, persists summarySeq & preview
      currentModel = { provider: 'openkodo', model: 'model-main', reasoningEffort: 'high' }
      tokenCount = 36_000
      await switchTool!.execute({ roleId: 'coder', handoffNote: 'implement feature' }, { agent: fakeAgent })
      await settleIdle()
      expect(compactCalls).toBe(1)
      expect(currentModel.model).toBe('model-coder')
      const lastHandoff = store.listSessionRoleHandoffs('sess-switch-1')[3]
      expect(lastHandoff?.compacted).toBe(true)
      expect(lastHandoff?.summarySeq).toBe(77)
      expect(lastHandoff?.beforeTokens).toBe(36_000)
      expect(lastHandoff?.afterTokens).toBe(1_400)
      expect(lastHandoff?.summaryPreview).toContain('Done planning; start coding.')
      expect(followups.length).toBe(2)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports native ACP session/fork on local agy CLI when installed (including worktree cwd)', async () => {
    const agyPath = resolveCliExecutable('agy')
    if (agyPath === null) return
    const dir = mkdtempSync(join(tmpdir(), 'counter-agy-fork-'))
    const wtDir = join(dir, 'wt')
    mkdirSync(wtDir, { recursive: true })
    let session: CounterAcpSession | undefined
    try {
      session = await CounterAcpSession.open({
        executablePath: agyPath,
        cwd: dir,
        requestTimeoutMs: 25_000,
      })
      expect(session.supportsSessionFork).toBe(true)
      const forkedId = await session.forkSession({ cwd: wtDir })
      expect(forkedId).not.toBe('')
      expect(forkedId).not.toBe(session.sessionId)
    } finally {
      await session?.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 35_000)

  it('catches masked failures with exitCode 0 and preserves full short compact output', () => {
    const maskedFail = summarizeCommandResult({
      kind: 'test',
      command: 'node --test | head -60',
      exitCode: 0,
      stdout: 'ok 1 - works\nnot ok 2 - rounding bug\nAssertionError: expected 10 to equal 11\n# pass 24\n# fail 2\n',
      stderr: '',
      durationMs: 95,
      maxOutputChars: 4_000,
    })
    expect(maskedFail.ok).toBe(false)
    expect(maskedFail.status).toBe('failed')
    expect(maskedFail.highlights.join('\n')).toContain('not ok 2 - rounding bug')
    expect(maskedFail.highlights.join('\n')).toContain('AssertionError')

    const shortRun = summarizeCommandResult({
      kind: 'run',
      command: 'node scripts/demo.js',
      exitCode: 0,
      stdout: Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n'),
      stderr: '',
      durationMs: 25,
      maxOutputChars: 1_200,
    })
    expect(shortRun.ok).toBe(true)
    expect(shortRun.truncated).toBe(false)
    expect(shortRun.highlights.length).toBe(14)
    expect(shortRun.highlights[0]).toBe('line 1')
  })

  it('enforces pipefail and parameterized outputMode (compact vs raw) in run_command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-runcmd-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const registeredTools = new Map<string, { execute(args: unknown, exec: unknown): Promise<Record<string, unknown>> }>()
      const fakeCtx = {
        inject: (deps: string[], fn: (subCtx: unknown) => void) => {
          if (deps.includes('tools')) {
            fn({
              effect: (register: () => unknown) => { register() },
              tools: {
                register: (tool: { name: string; execute(args: unknown, exec: unknown): Promise<Record<string, unknown>> }) => {
                  registeredTools.set(tool.name, tool)
                  return () => undefined
                },
              },
            })
          }
        },
      }
      registerCounterRunCommandTool(fakeCtx as never, store, new ActiveDelegationTracker())
      const runTool = registeredTools.get('run_command')!
      const fakeAgent = { id: 'sess-cmd', session: { id: 'sess-cmd', header: { origin: 'main', cwd: dir } } }
      const abort = new AbortController()

      // 1) pipefail: upstream exit 1 masked by `| cat` must fail
      const piped = await runTool.execute(
        { command: `${JSON.stringify(process.execPath)} -e "console.log('boom'); process.exit(1)" | cat`, kind: 'run' },
        { agent: fakeAgent, signal: abort.signal },
      )
      expect(piped['ok']).toBe(false)
      expect(piped['exitCode']).not.toBe(0)
      expect(String(piped['output'])).toContain('boom')

      // 2) Test command with exit 0 but NO parsed counts must NOT blank output
      const uncounted = await runTool.execute(
        { command: `${JSON.stringify(process.execPath)} -e "console.log('custom test runner finished ok')"`, kind: 'test' },
        { agent: fakeAgent, signal: abort.signal },
      )
      expect(uncounted['ok']).toBe(true)
      expect(String(uncounted['output'])).toContain('custom test runner finished ok')

      // 3) Verified test pass collapses cleanly to one line with counts
      const counted = await runTool.execute(
        { command: `${JSON.stringify(process.execPath)} -e "console.log('# pass 26\\n# fail 0')"`, kind: 'test', outputMode: 'compact' },
        { agent: fakeAgent, signal: abort.signal },
      )
      expect(counted['ok']).toBe(true)
      expect(String(counted['summary'])).toContain('26 passed, 0 failed')
      expect(counted['output']).toBe('')

      const failed = await runTool.execute(
        { command: `${JSON.stringify(process.execPath)} -e "for(let i=0;i<400;i++) console.log(i===200?'Error: quantity out of range':'build progress '+i); process.exitCode=1"`, kind: 'test' },
        { agent: fakeAgent, signal: abort.signal },
      )
      expect(failed['ok']).toBe(false)
      const logPath = String(failed['logPath'])
      try {
        expect(readFileSync(logPath, 'utf8')).toContain('build progress 100')
      } finally {
        if (typeof failed['logPath'] === 'string') rmSync(logPath, { force: true })
      }
      expect(String(failed['output'])).toContain('quantity out of range')
      expect(String(failed['output'])).not.toContain('build progress 100')

      // 4) outputMode: 'raw' returns verbatim output even for long lines
      const rawOut = await runTool.execute(
        { command: `${JSON.stringify(process.execPath)} -e "for (let i = 1; i <= 30; i++) console.log('row-' + i)"`, kind: 'run', outputMode: 'raw' },
        { agent: fakeAgent, signal: abort.signal },
      )
      expect(rawOut['ok']).toBe(true)
      expect(rawOut['truncated']).toBe(false)
      expect(String(rawOut['output'])).toContain('row-1')
      expect(String(rawOut['output'])).toContain('row-30')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('mirrors native todo_write lists idempotently into Timeline tasks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-todo-sync-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      const c1 = syncTodosToTimeline(store, proj.id, [
        { content: 'Implement auth', status: 'in_progress' },
        { content: 'Write unit tests', status: 'pending' },
      ])
      expect(c1).toBe(2)
      let tasks = store.getTimelineSnapshot(proj.id).tasks.map(n => ({ title: n.task.title, status: n.task.status }))
      expect(tasks).toEqual(expect.arrayContaining([
        { title: 'Implement auth', status: 'running' },
        { title: 'Write unit tests', status: 'ready' },
      ]))

      // Idempotent second call with zero changes
      expect(syncTodosToTimeline(store, proj.id, [
        { content: 'Implement auth', status: 'in_progress' },
        { content: 'Write unit tests', status: 'pending' },
      ])).toBe(0)

      // Status transitions update existing tasks without duplicating rows
      expect(syncTodosToTimeline(store, proj.id, [
        { content: 'Implement auth', status: 'completed' },
        { content: 'Write unit tests', status: 'in_progress' },
      ])).toBe(2)
      tasks = store.getTimelineSnapshot(proj.id).tasks.map(n => ({ title: n.task.title, status: n.task.status }))
      expect(tasks).toHaveLength(2)
      expect(tasks).toEqual(expect.arrayContaining([
        { title: 'Implement auth', status: 'done' },
        { title: 'Write unit tests', status: 'running' },
      ]))
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
