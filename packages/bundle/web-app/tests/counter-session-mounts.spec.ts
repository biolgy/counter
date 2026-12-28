/**
 * Phase 4 (§04 M0 + M1 + §05) acceptance tests:
 * - M0 schema compatibility (v16 baseline + synthetic v18 newer-schema preservation).
 * - M1 session-attached read-only mounts (`counter/session-mounts`), zero DB re-ownership.
 * - Ancestor, duplicate, sensitive-file, and symlink-escape containment guards.
 * - Multi-directory Atlas queries (`mount: '*'`, `mount: 'backend'`, `@backend/...`),
 *   duplicate filenames, nested Git repos, non-Git fallback, and secondary Timeline isolation.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore, migrateDatabaseWithBackup } from '@counter/project'
import { runFullAtlasQuery } from '../src/counter-atlas-timeline.ts'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'
import {
  attachSessionMount,
  EMPTY_SESSION_MOUNTS_MANIFEST,
  findLatestSessionMounts,
  listMountFiles,
  readMountFileRange,
  removeSessionMount,
  resolveMountReference,
} from '../src/counter-session-mounts.ts'

function initGitRepo(dir: string, filename: string, content: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, filename), content, 'utf8')
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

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

describe('Phase 4 multi-directory M0 compatibility and M1 read-only mounts', () => {
  it('opens v16 DBs cleanly and preserves synthetic v18 newer-schema data without mutating schema_meta', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m0-db-'))
    const dbPath = join(dir, 'counter.db')
    try {
      const storeV16 = new CounterProjectStore(dbPath)
      const proj = storeV16.ensureProjectByRoot(join(dir, 'primary'))
      expect(storeV16.getProject(proj.id)?.id).toBe(proj.id)
      storeV16.close()

      // Simulate a reverted v18 database containing an unknown `project_folders` table.
      const rawDb = new DatabaseSync(dbPath)
      rawDb.exec(`
        INSERT INTO schema_meta (version, name, applied_at)
        VALUES (18, 'multi-directory-legacy-experiment', '2026-12-01T00:00:00Z');
        CREATE TABLE project_folders (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          path TEXT NOT NULL
        );
        INSERT INTO project_folders (id, project_id, path)
        VALUES ('pf-1', '${proj.id}', '/tmp/legacy-extra');
      `)
      rawDb.close()

      const migrationResult = migrateDatabaseWithBackup(dbPath)
      expect(migrationResult.ok).toBe(true)
      expect(migrationResult.fromVersion).toBe(18)
      expect(migrationResult.toVersion).toBe(18)
      expect(migrationResult.newerSchemaWarning).toContain('v18')

      const reopened = new CounterProjectStore(dbPath)
      expect(reopened.getProject(proj.id)?.id).toBe(proj.id)
      reopened.close()

      const verifyDb = new DatabaseSync(dbPath)
      const versions = verifyDb.prepare('SELECT MAX(version) AS v FROM schema_meta').get() as { v: number }
      const folderRows = verifyDb.prepare('SELECT id, path FROM project_folders').all() as Array<{ id: string; path: string }>
      verifyDb.close()
      expect(versions.v).toBe(18)
      expect(folderRows).toEqual([{ id: 'pf-1', path: '/tmp/legacy-extra' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('attaches/removes read-only mounts without re-owning projects and blocks primary/ancestor/duplicate aliases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m1-attach-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      mkdirSync(primary, { recursive: true })
      mkdirSync(backend, { recursive: true })
      store.ensureProjectByRoot(primary)
      expect(store.listProjects().length).toBe(1)

      const attached = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })
      expect(attached.manifest.revision).toBe(1)
      expect(attached.mount.access).toBe('read-only')
      expect(attached.mount.alias).toBe('backend')
      expect(store.listProjects().length).toBe(1)

      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: primary }))
        .toThrow(/primary project directory/iu)
      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: dir }))
        .toThrow(/ancestor/iu)
      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: backend, alias: 'other' }))
        .toThrow(/already attached/iu)
      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: dir, alias: 'primary' }))
        .toThrow(/ancestor|Invalid mount alias/iu)

      const extra = join(dir, 'shared')
      mkdirSync(extra, { recursive: true })
      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: extra, alias: 'BACKEND' }))
        .toThrow(/already attached/iu)
      expect(() => attachSessionMount(attached.manifest, { primaryRoot: primary, dirPath: extra, alias: 'primary' }))
        .toThrow(/Invalid mount alias/iu)

      const removed = removeSessionMount(attached.manifest, { alias: 'backend' })
      expect(removed.manifest.revision).toBe(2)
      expect(removed.manifest.mounts).toHaveLength(0)
      expect(removed.removed.mountId).toBe(attached.mount.mountId)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('disambiguates duplicate filenames across primary and attached mounts with zero single-dir regression', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m1-dup-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      mkdirSync(join(primary, 'src'), { recursive: true })
      mkdirSync(join(backend, 'src'), { recursive: true })
      writeFileSync(join(primary, 'src', 'index.ts'), 'export function sharedToken() { return "frontend-value" }\n', 'utf8')
      writeFileSync(join(backend, 'src', 'index.ts'), 'export function sharedToken() { return "backend-value" }\n', 'utf8')
      const project = store.ensureProjectByRoot(primary)

      const { manifest } = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })

      // Single-dir default stays scoped to primary only.
      const singleDir = runFullAtlasQuery(store, { projectId: project.id, op: 'search', query: 'sharedToken' })
      expect(singleDir.evidence.map(e => e.path)).toEqual(['src/index.ts'])

      const searchAll = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'search',
        query: 'sharedToken',
        mount: '*',
        attachedMounts: manifest.mounts,
      })
      expect(searchAll.evidence.map(e => e.path)).toEqual(['src/index.ts', '@backend/src/index.ts'])
      expect(searchAll.evidence[1]?.mountAlias).toBe('backend')

      const symbolsAll = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'symbol_find',
        symbol: 'sharedToken',
        mount: '*',
        attachedMounts: manifest.mounts,
      })
      expect(symbolsAll.evidence.map(e => e.path)).toEqual(['src/index.ts', '@backend/src/index.ts'])

      const frontRead = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'read_range',
        path: 'src/index.ts',
        attachedMounts: manifest.mounts,
      })
      const backRead = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'read_range',
        path: '@backend/src/index.ts',
        attachedMounts: manifest.mounts,
      })
      expect(frontRead.evidence[0]?.snippet).toContain('frontend-value')
      expect(backRead.evidence[0]?.snippet).toContain('backend-value')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tracks distinct nested Git repos and uncommitted edits and falls back gracefully on non-Git dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m1-git-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(primary, 'packages-backend')
      const docs = join(dir, 'plain-docs')
      initGitRepo(primary, 'app.ts', 'export const app = 1\n')
      initGitRepo(backend, 'api.ts', 'export const api = 1\n')
      mkdirSync(docs, { recursive: true })
      writeFileSync(join(docs, 'note.ts'), 'export const note = "hello"\n', 'utf8')

      writeFileSync(join(primary, 'app.ts'), 'export const app = 2\n', 'utf8')
      writeFileSync(join(backend, 'api.ts'), 'export const api = 2\n', 'utf8')

      const project = store.ensureProjectByRoot(primary)
      const first = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })
      const second = attachSessionMount(first.manifest, {
        primaryRoot: primary,
        dirPath: docs,
        alias: 'docs',
      })
      expect(first.mount.repoId).toMatch(/^git:/u)
      expect(first.mount.checkoutId).toBeTruthy()
      expect(second.mount.repoId).toBeUndefined()
      expect(second.mount.checkoutId).toBeUndefined()

      const backendChanges = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'git_changes',
        mount: 'backend',
        attachedMounts: second.manifest.mounts,
      })
      expect(backendChanges.evidence.some(e => e.path === '@backend/git:status' && e.snippet.includes('api.ts'))).toBe(true)
      expect(backendChanges.evidence.some(e => e.snippet.includes('app.ts'))).toBe(false)

      const docsChanges = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'git_changes',
        mount: 'docs',
        attachedMounts: second.manifest.mounts,
      })
      expect(docsChanges.summary).toContain('not a Git repository')
      expect(docsChanges.evidence[0]?.path).toBe('@docs/note.ts')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks symlink escapes and sensitive files across resolver, reads, listing, and Atlas scans', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m1-sec-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      const outside = join(dir, 'outside-secret.ts')
      mkdirSync(primary, { recursive: true })
      mkdirSync(backend, { recursive: true })
      writeFileSync(outside, 'export const leaked = "TOP_SECRET"\n', 'utf8')
      writeFileSync(join(backend, '.env'), 'SECRET=1\n', 'utf8')
      writeFileSync(join(backend, 'secret.pem'), 'KEY\n', 'utf8')
      writeFileSync(join(backend, 'safe.ts'), 'export const safe = true\n', 'utf8')
      symlinkSync(outside, join(backend, 'escape.ts'))

      const project = store.ensureProjectByRoot(primary)
      const { manifest, mount } = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })

      expect(() => resolveMountReference({
        primaryRoot: primary,
        manifest,
        referencePath: '@backend/escape.ts',
      })).toThrow(/escapes mount boundary/iu)

      expect(() => resolveMountReference({
        primaryRoot: primary,
        manifest,
        referencePath: '@backend/.env',
      })).toThrow(/sensitive path/iu)

      expect(() => resolveMountReference({
        primaryRoot: primary,
        manifest,
        referencePath: '@backend/secret.pem',
      })).toThrow(/sensitive path/iu)

      expect(() => runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'read_range',
        path: '@backend/escape.ts',
        attachedMounts: manifest.mounts,
      })).toThrow(/escapes mount boundary/iu)

      const files = listMountFiles(mount)
      expect(files.map(f => f.relativePath)).toEqual(['safe.ts'])

      const search = runFullAtlasQuery(store, {
        projectId: project.id,
        op: 'search',
        query: 'TOP_SECRET',
        mount: 'backend',
        attachedMounts: manifest.mounts,
      })
      expect(search.evidence).toHaveLength(0)

      const safeResolved = resolveMountReference({
        primaryRoot: primary,
        manifest,
        referencePath: '@backend/safe.ts',
      })
      expect(readMountFileRange(safeResolved).snippet).toContain('safe = true')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects stale references after removal and isolates secondary project Timelines and MCP atlas_query', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m1-iso-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      mkdirSync(primary, { recursive: true })
      mkdirSync(backend, { recursive: true })
      writeFileSync(join(backend, 'server.ts'), 'export const srv = "ok"\n', 'utf8')
      const frontProj = store.ensureProjectByRoot(primary)
      const backProj = store.ensureProjectByRoot(backend)
      store.createTask({
        projectId: backProj.id,
        title: 'Private Backend Secret Task',
        goal: 'Should never leak into frontend Atlas queries',
        acceptance: [],
        requestId: 'req-back-task-1',
        actor: 'main',
        sourceRef: 'test',
      })

      const attached = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })
      const removed = removeSessionMount(attached.manifest, { alias: 'backend' })

      const reconstructed = findLatestSessionMounts([
        { type: 'counter/session-mounts', data: attached.manifest },
        { type: 'counter/session-mounts', data: removed.manifest },
      ])
      expect(reconstructed.revision).toBe(2)
      expect(reconstructed.mounts).toHaveLength(0)

      expect(() => resolveMountReference({
        primaryRoot: realpathSync(primary),
        manifest: removed.manifest,
        referencePath: '@backend/server.ts',
      })).toThrow(/not found or was removed/iu)

      expect(() => runFullAtlasQuery(store, {
        projectId: frontProj.id,
        op: 'task_lookup',
        mount: 'backend',
        attachedMounts: attached.manifest.mounts,
      })).toThrow(/Timeline queries are scoped to the primary project only/iu)

      expect(() => runFullAtlasQuery(store, {
        projectId: frontProj.id,
        op: 'anchor_resolve',
        mount: '*',
        attachedMounts: attached.manifest.mounts,
      })).toThrow(/Timeline queries are scoped to the primary project only/iu)

      const { registry, handler } = createCounterMcpServer(store, {
        getSessionMounts: sid => sid === 'sess-front' ? attached.manifest.mounts : [],
      })
      const token = registry.issueToken({ projectId: frontProj.id, roleId: 'atlas', sessionId: 'sess-front' })
      const okRes = await invokeMcp(handler, token, 'tools/call', {
        name: 'atlas_query',
        arguments: { op: 'search', query: 'srv', mount: 'backend' },
      })
      const okPayload = JSON.parse(((okRes['result'] as { content: Array<{ text: string }> }).content[0]?.text) ?? '{}') as {
        readonly ok: boolean
        readonly evidence: ReadonlyArray<{ readonly path: string }>
      }
      expect(okPayload.ok).toBe(true)
      expect(okPayload.evidence[0]?.path).toBe('@backend/server.ts')

      const deniedRes = await invokeMcp(handler, token, 'tools/call', {
        name: 'atlas_query',
        arguments: { op: 'task_lookup', mount: 'backend' },
      })
      expect((deniedRes['result'] as { isError?: boolean }).isError).toBe(true)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
