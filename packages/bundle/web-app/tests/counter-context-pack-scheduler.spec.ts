/**
 * Phase 5 (§06) acceptance tests:
 * - Dynamic Context Pack clause fidelity, exclusions/conflicts, soft budget & hard-budget non-truncation.
 * - Automatic UI design & pending annotation bundling for UI write scopes.
 * - Delta delivery, asset invalidation, compaction visibility reset & independent evidence tracking.
 * - Subagent v3 automatic Context Pack prompt enrichment (zero extra LLM calls).
 * - Deterministic zero-LLM advisory scheduler candidates & anti-thrash guards.
 * - Numeric-only compact `run_command` telemetry.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore, parseMarkdownBlocks } from '@counter/project'
import {
  extractExplicitClauses,
  formatDynamicContextPackPrompt,
  isUiWriteScope,
  resolveDynamicContextPack,
  SessionContextDeliveryLedger,
} from '../src/counter-context-pack.ts'
import {
  getCommandPathTelemetry,
  recordCommandPathMetric,
  resetCommandPathTelemetry,
} from '../src/counter-run-command.ts'
import {
  evaluateScheduleCandidates,
  hasOverlappingWriteScope,
  ScheduleDecisionRecorder,
} from '../src/counter-scheduler.ts'
import { buildSubagentBranchPrompt } from '../src/counter-subagent-v3.ts'

describe('Phase 5 (§06) Context Pack, advisory scheduler, and command telemetry', () => {
  it('preserves explicit clauses and table rows, respects conflicts/exclusions, and never truncates hard rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-pack-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const bodyText = [
        'Intro paragraph explaining context.',
        '- MUST keep API backwards compatible.',
        '| Field | Rule |',
        '| id | immutable UUID |',
      ].join('\n')
      expect(extractExplicitClauses(bodyText, 'short summary')).toContain('MUST keep API backwards compatible.')
      expect(extractExplicitClauses(bodyText, 'short summary')).toContain('| id | immutable UUID |')
      expect(extractExplicitClauses(bodyText, 'short summary')).not.toContain('Intro paragraph')

      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'rule-break',
        type: 'rule',
        placement: 'global',
        scope: 'global',
        title: 'Breaking Migration',
        summary: 'Allow breaking schema changes',
        body: parseMarkdownBlocks('- NEVER keep deprecated v1 fields.'),
        requestId: 'req-rule-break',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'rule-compat',
        type: 'rule',
        placement: 'global',
        scope: 'global',
        title: 'Backwards Compatibility',
        summary: 'short summary',
        body: parseMarkdownBlocks(bodyText),
        conflictsWith: ['rule-break'],
        requestId: 'req-rule-compat',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'lib-big',
        type: 'reference',
        placement: 'library',
        scope: 'api',
        title: 'Large API Guide',
        summary: 'Long reference guide '.repeat(40),
        requestId: 'req-lib-big',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'lib-small',
        type: 'reference',
        placement: 'library',
        scope: 'api',
        title: 'Small API Spec',
        summary: 'Compact api overview',
        requestId: 'req-lib-small',
        actor: 'main',
        sourceRef: 'test',
      })

      const task = store.createTask({
        projectId: project.id,
        title: 'Update API contract',
        goal: 'Keep contract stable',
        acceptance: ['All contract tests pass'],
        writeScope: ['src/server/api.ts'],
        requestId: 'req-task-api',
        actor: 'main',
        sourceRef: 'test',
      })

      const pack = resolveDynamicContextPack(store, {
        projectId: project.id,
        taskId: task.id,
        writeScope: ['src/server/api.ts'],
        softBudgetTokens: 40,
        hardBudgetTokens: 10,
      })
      expect(pack.uiTargetDetected).toBe(false)
      expect(pack.hardItems.some(i => i.id === 'asset:rule-compat' && i.text.includes('immutable UUID'))).toBe(true)
      expect(pack.hardItems.some(i => i.id === `acceptance:${task.id}`)).toBe(true)
      expect(pack.conflicts.length).toBeGreaterThan(0)
      expect(pack.hardBudgetExceeded).toBeDefined()
      expect(pack.hardBudgetExceeded?.requiredTokens).toBeGreaterThan(10)
      // Hard items must remain intact even when over budget.
      expect(pack.hardItems.length).toBe(3)
      // Soft budget drops oversized library docs and reports truncation count.
      expect(pack.softTruncatedCount).toBeGreaterThanOrEqual(1)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('auto-bundles confirmed UI designs and pending annotations when writeScope touches UI files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-pack-ui-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      expect(isUiWriteScope(['src/components/Button.tsx'])).toBe(true)
      expect(isUiWriteScope(['src/styles/main.css'])).toBe(true)
      expect(isUiWriteScope(['src/server/api.ts'])).toBe(false)

      const published = store.publishDesignVersion({
        projectId: project.id,
        title: 'Button System',
        mode: 'style',
        ownerRoleId: 'main',
        summary: 'Minimal monochrome button tokens',
        code: 'export default function Demo() { return null }',
        demoDataJson: '{}',
        states: ['idle', 'hover'],
        constraints: ['Use 1px hairline border', 'Never drop focus ring'],
        dependencies: [],
        buildStatus: 'ready',
        requestId: 'req-design-pub',
        actor: 'main',
        sourceRef: 'test',
      })
      store.confirmDesignVersion({
        projectId: project.id,
        designId: published.draft.id,
        version: published.version.version,
        requestId: 'req-design-confirm',
        actor: 'main',
        sourceRef: 'test',
      })
      store.addDesignAnnotation({
        projectId: project.id,
        designId: published.draft.id,
        targetVersion: published.version.version,
        stableId: 'btn-primary-pin',
        elementLabel: 'Primary Button',
        domPath: '.btn-primary',
        relX: 0.5,
        relY: 0.5,
        relW: 0.2,
        relH: 0.1,
        comment: 'Increase horizontal padding on mobile',
        requestId: 'req-design-note',
        actor: 'user',
        sourceRef: 'test',
      })

      const uiPack = resolveDynamicContextPack(store, {
        projectId: project.id,
        writeScope: ['src/components/Button.tsx'],
      })
      expect(uiPack.uiTargetDetected).toBe(true)
      const designItem = uiPack.hardItems.find(i => i.kind === 'design')
      expect(designItem).toBeDefined()
      expect(designItem?.text).toContain('Use 1px hairline border')
      expect(designItem?.text).toContain('Increase horizontal padding on mobile')

      const backendPack = resolveDynamicContextPack(store, {
        projectId: project.id,
        writeScope: ['src/server/api.ts'],
      })
      expect(backendPack.uiTargetDetected).toBe(false)
      expect(backendPack.hardItems.some(i => i.kind === 'design')).toBe(false)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports delta delivery, invalidation, compaction visibility reset, and subagent prompt enrichment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-pack-delta-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'rule-sec',
        type: 'rule',
        placement: 'global',
        scope: 'global',
        title: 'Security Gate',
        summary: 'Validate all inputs',
        body: parseMarkdownBlocks('- MUST validate all untrusted payloads.'),
        requestId: 'req-sec-v1',
        actor: 'main',
        sourceRef: 'test',
      })

      const ledger = new SessionContextDeliveryLedger()
      const first = resolveDynamicContextPack(store, { projectId: project.id })
      expect(first.delta.mode).toBe('full')
      ledger.recordDelivery('sess-1', 'main', first)

      const second = resolveDynamicContextPack(store, {
        projectId: project.id,
        previousManifest: ledger.getManifest('sess-1', 'main'),
      })
      expect(second.delta.mode).toBe('delta')
      expect(second.delta.added).toHaveLength(0)
      expect(second.delta.updated).toHaveLength(0)
      expect(formatDynamicContextPackPrompt(second, { deltaOnly: true })).toBe('')

      // Update rule version -> delta reports only the updated rule.
      store.applyConstraintChange({
        projectId: project.id,
        assetId: 'rule-sec',
        type: 'rule',
        placement: 'global',
        scope: 'global',
        title: 'Security Gate',
        summary: 'Validate all inputs strictly',
        body: parseMarkdownBlocks('- MUST reject unvalidated payloads.'),
        expectedVersion: 1,
        requestId: 'req-sec-v2',
        actor: 'main',
        sourceRef: 'test',
      })
      ledger.invalidateAsset('rule-sec')
      const third = resolveDynamicContextPack(store, {
        projectId: project.id,
        previousManifest: ledger.getManifest('sess-1', 'main'),
      })
      expect(third.delta.added.some(i => i.id === 'asset:rule-sec' && i.version === 2)).toBe(true)

      ledger.markRuleChecked('sess-1', 'asset:rule-sec')
      const evidence = ledger.getEvidence('sess-1')
      expect(evidence.deliveredIds).toContain('asset:rule-sec')
      expect(evidence.checkedRuleIds).toEqual(['asset:rule-sec'])
      expect(evidence.userConfirmedIds).toContain('asset:rule-sec')

      ledger.resetVisibility('sess-1', 'compaction')
      expect(ledger.getManifest('sess-1', 'main')).toBeUndefined()

      // Subagent v3 helper injects Timeline rules directly without extra LLM calls.
      const enriched = buildSubagentBranchPrompt(store, project.id, {
        prompt: 'Implement endpoint handler',
        writeScope: ['src/api/handler.ts'],
      })
      expect(enriched).toContain('MUST reject unvalidated payloads.')
      expect(enriched).toContain('Implement endpoint handler')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('produces deterministic advisory schedule candidates respecting scope, isolation, and switch cost caps', () => {
    const roles = [
      { roleId: 'main', kind: 'main' as const, name: 'Main', responsibility: 'Coordinate', switchCostTier: 'same' as const },
      { roleId: 'atlas', kind: 'atlas' as const, name: 'Atlas', responsibility: 'Locate code', switchCostTier: 'low' as const },
      { roleId: 'reviewer', kind: 'specialist' as const, name: 'Reviewer', responsibility: 'Code review & audit', switchCostTier: 'zero' as const },
    ]

    expect(hasOverlappingWriteScope([['src/a.ts'], ['src/b.ts']])).toBe(false)
    expect(hasOverlappingWriteScope([['src/a'], ['src/a/sub.ts']])).toBe(true)
    expect(hasOverlappingWriteScope([['src/a.ts'], []])).toBe(true)

    const userRole = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      userExplicitRoleId: 'reviewer',
      currentRoleId: 'main',
      tasks: [],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
    })
    expect(userRole.candidates[0]?.action).toBe('respect-user-role')

    const unfamiliar = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      hasUnfamiliarScope: true,
      priorAtlasEscalations: 0,
    })
    expect(unfamiliar.candidates[0]?.action).toBe('atlas-locate')

    const cappedAtlas = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      hasUnfamiliarScope: true,
      priorAtlasEscalations: 1,
    })
    expect(cappedAtlas.candidates[0]?.action).toBe('direct-main')

    const parallel = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [
        { id: 't1', title: 'UI', status: 'ready', dependsOn: [], writeScope: ['src/ui'] },
        { id: 't2', title: 'API', status: 'ready', dependsOn: [], writeScope: ['src/api'] },
      ],
      roles,
      availableConcurrencySlots: 3,
      worktreeIsolationAvailable: true,
    })
    expect(parallel.candidates[0]?.action).toBe('fork-parallel')

    const serialOverlap = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'turn-start',
      currentRoleId: 'main',
      tasks: [
        { id: 't1', title: 'A', status: 'ready', dependsOn: [], writeScope: ['src/shared.ts'] },
        { id: 't2', title: 'B', status: 'ready', dependsOn: [], writeScope: ['src/shared.ts'] },
      ],
      roles,
      availableConcurrencySlots: 3,
      worktreeIsolationAvailable: false,
    })
    expect(serialOverlap.candidates[0]?.action).toBe('serial-main')
    expect(serialOverlap.candidates[0]?.blockedReasons).toEqual([
      'worktree_isolation_unavailable',
      'overlapping_write_scope',
    ])

    const specialist = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'stage-end',
      currentRoleId: 'main',
      tasks: [
        { id: 't-rev', title: 'Review diff', status: 'ready', dependsOn: [], writeScope: [], kind: 'review' },
      ],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      recentSwitchCountInPhase: 0,
    })
    expect(specialist.candidates.some(c => c.action === 'subagent-specialist' && c.targetRoleId === 'reviewer')).toBe(true)
    expect(specialist.candidates.some(c => c.action === 'switch-role' && c.targetRoleId === 'reviewer')).toBe(true)

    const stage = {
      projectId: 'p1', phase: 'stage-end' as const, currentRoleId: 'main', availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      roles: [...roles, {
        roleId: 'builder', kind: 'specialist' as const, name: 'Builder', responsibility: '开发', switchCostTier: 'phase' as const,
      }],
    }
    const transition = evaluateScheduleCandidates({
      ...stage, tasks: [{ id: 'impl', title: 'code', status: 'ready', dependsOn: [], writeScope: [], kind: 'implementation' }],
    })
    expect(transition.candidates.find(c => c.action === 'switch-role')?.targetRoleId).toBe('builder')
    expect(evaluateScheduleCandidates({ ...stage, tasks: [] }).candidates.some(c => c.action === 'switch-role')).toBe(false)
    const antiThrash = evaluateScheduleCandidates({
      projectId: 'p1',
      phase: 'stage-end',
      currentRoleId: 'main',
      tasks: [],
      roles,
      availableConcurrencySlots: 2,
      worktreeIsolationAvailable: true,
      recentSwitchCountInPhase: 2,
    })
    expect(antiThrash.candidates.some(c => c.action === 'switch-role')).toBe(false)

    const recorder = new ScheduleDecisionRecorder()
    recorder.record('p1', parallel, 'sess-1')
    expect(recorder.list('p1')).toHaveLength(1)
    expect(recorder.list('other')).toHaveLength(0)
  })

  it('tracks numeric-only compact run_command telemetry accurately', () => {
    resetCommandPathTelemetry()
    recordCommandPathMetric({
      mode: 'compact',
      kind: 'test',
      ok: true,
      spilled: true,
      rawBytes: 10_000,
      returnedBytes: 120,
    })
    recordCommandPathMetric({
      mode: 'raw',
      kind: 'git_diff',
      ok: false,
      spilled: false,
      rawBytes: 500,
      returnedBytes: 500,
    })
    const snapshot = getCommandPathTelemetry()
    expect(snapshot).toEqual({
      totalCalls: 2,
      compactCalls: 1,
      rawCalls: 1,
      successCount: 1,
      failureCount: 1,
      spilledLogCount: 1,
      rawBytesTotal: 10_500,
      returnedBytesTotal: 620,
      savedBytesTotal: 9_880,
      byKind: { test: 1, git_diff: 1 },
    })
    resetCommandPathTelemetry()
    expect(getCommandPathTelemetry().totalCalls).toBe(0)
  })
})
