/**
 * Counter v3.1 verification tests:
 * 1. `queryTimelineView` progressive disclosure (`overview`, `tasks`, `assets`, `library` -> `asset_detail`, `architecture`).
 * 2. `confirmDesignVersion` (`mode: 'style'` -> global `design-language`; `mode: 'page'` -> `bindTaskIds`) & no `unverified`.
 * 3. `buildCounterGlobalConstraintsDigest` injects ONLY confirmed global constraints (never library or targeted rules).
 * 4. `buildAtlasPromptPrefix` append-only L1 index (>40 features preserved, >300 domain rollup, library + design catalog).
 * 5. `recordExplicitFeature` + `expandFeaturesByDomain`.
 * 6. `resolveAcpImageBlocks` + `CounterCliLlmAdapter` `inputModalities: ['text', 'image']`.
 * 7. Expanded HTTP MCP tools (`timeline_read` views, `project_apply_change` v3 actions, `design_publish` / `design_confirm`).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { buildAtlasPromptPrefix } from '../src/counter-atlas-scout.ts'
import { queryTimelineView } from '../src/counter-atlas-timeline.ts'
import { CounterCliLlmAdapter, formatReplayWithBoundary, resolveAcpImageBlocks } from '../src/counter-cli-llm-adapter.ts'
import { recordExplicitFeature } from '../src/counter-feature-indexer.ts'
import { buildCounterGlobalConstraintsDigest } from '../src/counter-flow-tools.ts'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'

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

describe('Counter v3.1 Timeline, Prompt, Atlas, Design & CLI Image Upgrades', () => {
  it('persists confirmed style designs as global design-language constraints and avoids unverified completion status', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v31-style-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      const task = store.createTask({
        id: 'task-page-1',
        projectId: proj.id,
        title: 'Build dashboard page',
        goal: 'Implement dashboard layout',
        acceptance: ['Matches approved page design'],
        phase: 'UI',
        requestId: 'req-task-1',
        actor: 'main',
        sourceRef: 'test',
      })
      store.updateTaskStatus({
        projectId: proj.id,
        taskId: task.id,
        expectedRevision: task.revision,
        status: 'done',
        requestId: 'req-task-done',
        actor: 'main',
        sourceRef: 'test',
      })

      const styleDraft = store.publishDesignVersion({
        projectId: proj.id,
        title: 'Linear Warm Neutral System',
        mode: 'style',
        ownerRoleId: 'ui-designer',
        ownerSessionId: 'sess-1',
        summary: 'Warm neutral surface, 8px radius, indigo accent',
        code: 'export default function Demo() { return <div>Style</div> }',
        demoDataJson: '{}',
        states: ['light', 'dark'],
        constraints: ['Primary accent #4F46E5', 'Card radius 8px', '4px spacing grid'],
        dependencies: ['react', 'tailwindcss'],
        buildStatus: 'ready',
        compiledJs: 'export default function Demo(){return null}',
        compiledCss: '',
        requestId: 'pub-style-1',
        actor: 'ui-designer',
        sourceRef: 'test',
      })

      const confirmedStyle = store.confirmDesignVersion({
        projectId: proj.id,
        designId: styleDraft.draft.id,
        version: styleDraft.version.version,
        requestId: 'conf-style-1',
        actor: 'ui-designer',
        sourceRef: 'test',
      })
      expect(confirmedStyle.asset.type).toBe('design-language')
      expect(confirmedStyle.asset.category).toBe('design-system')
      expect(confirmedStyle.asset.placement).toBe('global')
      expect(confirmedStyle.asset.body.length).toBe(1)

      // Confirm a page design bound to a specific task
      const pageDraft = store.publishDesignVersion({
        projectId: proj.id,
        title: 'Dashboard Page',
        mode: 'page',
        ownerRoleId: 'ui-designer',
        ownerSessionId: 'sess-1',
        summary: 'Three-column metrics dashboard',
        code: 'export default function Page() { return <div>Page</div> }',
        demoDataJson: '{}',
        states: ['populated'],
        constraints: [],
        dependencies: ['react'],
        buildStatus: 'ready',
        compiledJs: 'export default function Page(){return null}',
        compiledCss: '',
        requestId: 'pub-page-1',
        actor: 'ui-designer',
        sourceRef: 'test',
      })
      const confirmedPage = store.confirmDesignVersion({
        projectId: proj.id,
        designId: pageDraft.draft.id,
        version: pageDraft.version.version,
        bindTaskIds: [task.id],
        requestId: 'conf-page-1',
        actor: 'ui-designer',
        sourceRef: 'test',
      })
      expect(confirmedPage.asset.type).toBe('design')
      expect(confirmedPage.asset.placement).toBe('design')

      const snapshot = store.getTimelineSnapshot(proj.id)
      expect(snapshot.assetSections.globalConstraints.some(a => a.id === `design:${styleDraft.draft.id}`)).toBe(true)
      const completionEvents = snapshot.implementationTimeline.filter(e => e.id === `completion:${task.id}`)
      expect(completionEvents[0]?.status).toBe('done')
      expect(snapshot.implementationTimeline.some(e => e.status === 'unverified')).toBe(false)
      const taskNode = snapshot.tasks.find(t => t.task.id === task.id)
      expect(taskNode?.bindings.some(b => b.assetId === `design:${pageDraft.draft.id}`)).toBe(true)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('injects ONLY confirmed global constraints into Main background and supports 2-step library timeline_read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v31-prompt-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      const t1 = store.createTask({
        id: 'task-auth',
        projectId: proj.id,
        title: 'Implement OAuth login',
        goal: 'Support PKCE login flow',
        acceptance: [],
        phase: 'Auth',
        requestId: 'req-t1',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: proj.id,
        assetId: 'rule-strict-ts',
        type: 'rule',
        placement: 'global',
        title: 'Strict TypeScript',
        scope: 'project',
        summary: 'No implicit any or unchecked type assertions.',
        requestId: 'c-global-1',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: proj.id,
        assetId: 'rule-auth-pkce',
        type: 'rule',
        placement: 'targeted',
        title: 'OAuth PKCE only',
        scope: 'task:task-auth',
        summary: 'Require S256 code challenge for task-auth.',
        bindTaskIds: [t1.id],
        requestId: 'c-targeted-1',
        actor: 'main',
        sourceRef: 'test',
      })
      store.applyConstraintChange({
        projectId: proj.id,
        assetId: 'spec-oauth-protocol',
        type: 'spec',
        placement: 'library',
        category: 'architecture',
        title: 'OAuth 2.1 Protocol Spec',
        scope: 'project',
        summary: 'Detailed token refresh and revocation sequence.',
        body: [{ kind: 'paragraph', text: 'Full OAuth 2.1 specification body with token rotation details.' }],
        requestId: 'c-lib-1',
        actor: 'main',
        sourceRef: 'test',
      })

      // Background digest must include global constraint ONLY (never targeted or library!)
      const digest = buildCounterGlobalConstraintsDigest(store, proj.id)
      expect(digest).toContain('rule-strict-ts')
      expect(digest).not.toContain('rule-auth-pkce')
      expect(digest).not.toContain('spec-oauth-protocol')

      // 2-step library read via queryTimelineView
      const libList = queryTimelineView(store, proj.id, { view: 'library', query: 'OAuth' })
      expect(libList.text).toContain('spec-oauth-protocol')
      expect(libList.text).not.toContain('token rotation details')

      const libDetail = queryTimelineView(store, proj.id, { view: 'asset_detail', assetId: 'spec-oauth-protocol' })
      expect(libDetail.text).toContain('Full OAuth 2.1 specification body with token rotation details.')

      // Task inspection highlights task-specific bindings separately from global constraints
      const taskView = queryTimelineView(store, proj.id, { view: 'tasks', taskId: t1.id })
      expect(taskView.text).toContain('rule-auth-pkce')
      expect(taskView.text).toContain('Inherited global constraints: 1')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scales Atlas L1 prefix past 40 features, rolls up >300 features by domain, and includes library & designs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v31-atlas-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      writeFileSync(join(dir, 'sample.ts'), 'export function runSampleFlow() { return 1 }\n', 'utf8')
      const explicit = recordExplicitFeature(store, proj.id, dir, {
        featureId: 'auth-login',
        domain: 'auth',
        title: 'Auth Login Chain',
        summary: 'Handles login request and JWT minting',
        callChain: 'POST /login -> runSampleFlow -> issueToken',
        files: ['sample.ts'],
      })
      expect(explicit.entryPoints[0]?.symbols).toContain('runSampleFlow')

      // Seed 55 features (> old 40 hard cap) + 1 library doc
      for (let i = 1; i <= 55; i += 1) {
        store.upsertFeatureImplementation(proj.id, {
          featureId: `feat-${String(i).padStart(3, '0')}`,
          domain: i <= 30 ? 'billing' : 'search',
          title: `Feature ${String(i)}`,
          summary: `Handles workflow ${String(i)}`,
          entryPoints: [],
        })
      }
      store.applyConstraintChange({
        projectId: proj.id,
        assetId: 'ref-search-ranking',
        type: 'reference',
        placement: 'library',
        title: 'Search Ranking Reference',
        scope: 'project',
        summary: 'BM25 + vector hybrid scoring formula.',
        requestId: 'lib-rank-1',
        actor: 'main',
        sourceRef: 'test',
      })

      const prefix56 = buildAtlasPromptPrefix(store, proj.id)
      expect(prefix56).toContain('feat-001')
      expect(prefix56).toContain('feat-055')
      expect(prefix56).toContain('ref-search-ranking')

      // Expand by domain deterministically
      const billing = store.expandFeaturesByDomain(proj.id, 'billing')
      expect(billing.length).toBe(30)

      // Push over 300 features -> switches to domain rollup cleanly
      for (let i = 56; i <= 310; i += 1) {
        store.upsertFeatureImplementation(proj.id, {
          featureId: `feat-${String(i).padStart(3, '0')}`,
          domain: 'analytics',
          title: `Analytics ${String(i)}`,
          summary: `Metric ${String(i)}`,
          entryPoints: [],
        })
      }
      const prefix311 = buildAtlasPromptPrefix(store, proj.id)
      expect(prefix311).toContain('L1 Architecture Domains')
      expect(prefix311).toContain('[analytics] (255 features)')
      expect(prefix311).toContain('atlas_expand({ domain: "..." })')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards image attachments for CLI adapter and advertises multimodal inputModalities', async () => {
    const adapter = new CounterCliLlmAdapter(() => [{
      id: 'agy',
      name: 'Antigravity CLI',
      command: 'agy',
      models: ['gemini-3-pro'],
    }], undefined, { cursorFilePath: null })
    const models = await adapter.listModels('cli:agy')
    expect(models[0]?.inputModalities).toEqual(['text', 'image'])
    const resolved = await adapter.resolveModel('cli:agy', 'gemini-3-pro')
    expect(resolved.inputModalities).toEqual(['text', 'image'])

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
    const blocks = await resolveAcpImageBlocks([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this screenshot?' },
          {
            type: 'image',
            attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 100, height: 100 } as never,
          },
          {
            type: 'image',
            offloaded: true,
            attachment: { attachmentId: 'img-2', mediaType: 'image/png', width: 100, height: 100 } as never,
          },
        ],
      },
    ], {
      readImageRequest: async (_ref, target) => {
        // Mirror LocalAttachmentStore validateTarget() strictly so key mismatches fail tests.
        if (!Number.isSafeInteger(target.width) || target.width <= 0) throw new Error('width must be positive integer')
        if (!Number.isSafeInteger(target.height) || target.height <= 0) throw new Error('height must be positive integer')
        if (target.imageTargetBytes > target.maxImageBytes) throw new Error('imageTargetBytes > maxImageBytes')
        return { data: pngBytes, mediaType: 'image/png' }
      },
    })
    expect(blocks).toEqual([
      { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
    ])

    const fallbackBlocks = await resolveAcpImageBlocks([
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'img-3', mediaType: 'image/webp', width: 10, height: 10 } as never },
        ],
      },
    ], {
      readImageRequest: async () => { throw new Error('projection unavailable') },
      readImage: async () => ({ data: pngBytes, ref: { mediaType: 'image/webp' } }),
    })
    expect(fallbackBlocks).toEqual([
      { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/webp' },
    ])

    const hugeHistory = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `Turn ${String(i)}: ` + 'x'.repeat(5_000) }],
    }))
    const replayed = formatReplayWithBoundary([
      ...hugeHistory,
      { role: 'user', content: [{ type: 'text', text: 'FINAL_USER_QUESTION' }] },
    ] as never)
    expect(replayed).toContain('FINAL_USER_QUESTION')
    expect(replayed).toContain('omitted to stay within replay budget')
    expect(replayed.length).toBeLessThan(90_000)
  })

  it('exposes expanded v3 tools over Counter HTTP MCP (design_publish, design_confirm, timeline_read views, project_apply_change)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-v31-mcp-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const proj = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store)
      const mainToken = registry.issueToken({ projectId: proj.id, roleId: 'main' })

      const listRes = await invokeMcp(handler, mainToken, 'tools/list')
      const names = ((listRes['result'] as { tools: Array<{ name: string }> }).tools).map(t => t.name)
      expect(names).toEqual(expect.arrayContaining(['design_publish', 'design_confirm', 'project_apply_change', 'timeline_read']))

      // Create task & record architecture over MCP
      const created = await invokeMcp(handler, mainToken, 'tools/call', {
        name: 'project_apply_change',
        arguments: { action: 'create_task', taskId: 'mcp-t1', title: 'MCP Task', goal: 'Verify MCP creation', phase: 'MCP' },
      })
      expect((created['result'] as { isError?: boolean }).isError).toBeUndefined()

      const arch = await invokeMcp(handler, mainToken, 'tools/call', {
        name: 'project_apply_change',
        arguments: { action: 'record_architecture', featureId: 'mcp-arch', domain: 'mcp', title: 'MCP Bridge', summary: 'Loopback HTTP MCP' },
      })
      expect((arch['result'] as { isError?: boolean }).isError).toBeUndefined()

      // Progressive-disclosure timeline_read over MCP
      const archRead = await invokeMcp(handler, mainToken, 'tools/call', {
        name: 'timeline_read',
        arguments: { view: 'architecture', query: 'MCP Bridge' },
      })
      const archText = ((archRead['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '')
      expect(archText).toContain('mcp-arch')
      expect(archText).toContain('Loopback HTTP MCP')

      // Publish & confirm style design over MCP
      const pub = await invokeMcp(handler, mainToken, 'tools/call', {
        name: 'design_publish',
        arguments: {
          title: 'MCP Style',
          mode: 'style',
          summary: 'Clean monochrome style',
          code: 'export default function Demo() { return <div className="p-4">Hi</div> }',
          constraints: ['Monochrome palette'],
        },
      })
      const pubParsed = JSON.parse(((pub['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}')) as { designId: string; version: number; buildStatus: string }
      expect(pubParsed.buildStatus).toBe('ready')

      const conf = await invokeMcp(handler, mainToken, 'tools/call', {
        name: 'design_confirm',
        arguments: { designId: pubParsed.designId, version: pubParsed.version },
      })
      const confParsed = JSON.parse(((conf['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}')) as { type: string; placement: string }
      expect(confParsed.type).toBe('design-language')
      expect(confParsed.placement).toBe('global')

      registry.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
