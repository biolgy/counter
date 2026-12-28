/**
 * Phase 6 (§04 M2 + M3) acceptance tests:
 * - Opt-in directed write authorization on session mounts without creating secondary projects.
 * - Shared canonical `repoKey` conflict detection across two subdirectory mounts of one Git repo.
 * - Non-Git concurrent write downgrade to serial execution.
 * - Cross-repo frozen baseline, global pre-check (zero mutation on failure), staged apply,
 *   dirty-file preservation, and durable `recovery-manifest.json` artifacts.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import {
  coordinateCrossRepoApply,
  planCrossRepoExecution,
  resolveCanonicalRepoKey,
} from '../src/counter-cross-repo.ts'
import {
  attachSessionMount,
  EMPTY_SESSION_MOUNTS_MANIFEST,
  findLatestSessionMounts,
  removeSessionMount,
  resolveDirectedWriteTarget,
  setSessionMountAccess,
} from '../src/counter-session-mounts.ts'

function initGitRepo(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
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

describe('Phase 6 (§04 M2 directed writes & M3 cross-repo coordination)', () => {
  it('enforces explicit opt-in write authorization while keeping a single primary project', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m2-auth-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const primary = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      mkdirSync(primary, { recursive: true })
      mkdirSync(backend, { recursive: true })
      store.ensureProjectByRoot(primary)

      const attached = attachSessionMount(EMPTY_SESSION_MOUNTS_MANIFEST, {
        primaryRoot: primary,
        dirPath: backend,
        alias: 'backend',
      })
      expect(attached.mount.access).toBe('read-only')
      expect(() => resolveDirectedWriteTarget({
        primaryRoot: primary,
        manifest: attached.manifest,
        targetMount: 'backend',
      })).toThrow(/read-only/iu)

      const promoted = setSessionMountAccess(attached.manifest, { alias: 'backend' }, 'read-write')
      expect(promoted.manifest.revision).toBe(2)
      expect(promoted.mount.access).toBe('read-write')

      const reconstructed = findLatestSessionMounts([
        { type: 'counter/session-mounts', data: attached.manifest },
        { type: 'counter/session-mounts', data: promoted.manifest },
      ])
      const target = resolveDirectedWriteTarget({
        primaryRoot: primary,
        manifest: reconstructed,
        targetMount: 'backend',
      })
      expect(target.kind).toBe('mount')
      expect(target.executionRoot).toBe(realpathSync(backend))
      expect(store.listProjects()).toHaveLength(1)

      const revoked = setSessionMountAccess(promoted.manifest, { mountId: attached.mount.mountId }, 'read-only')
      expect(() => resolveDirectedWriteTarget({
        primaryRoot: primary,
        manifest: revoked.manifest,
        targetMount: 'backend',
      })).toThrow(/read-only/iu)

      const removed = removeSessionMount(promoted.manifest, { alias: 'backend' })
      expect(() => resolveDirectedWriteTarget({
        primaryRoot: primary,
        manifest: removed.manifest,
        targetMount: 'backend',
      })).toThrow(/not found or was removed/iu)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects shared-repo conflicts across two subdirectory mounts and downgrades non-Git repos', () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m3-shared-'))
    try {
      const mono = join(dir, 'monorepo')
      const pkgA = join(mono, 'packages', 'a')
      const pkgB = join(mono, 'packages', 'b')
      initGitRepo(mono, {
        'packages/a/src/a.ts': 'export const a = 1\n',
        'packages/a/package.json': '{}\n',
        'packages/b/src/b.ts': 'export const b = 1\n',
        'packages/b/package.json': '{}\n',
      })
      const keyA = resolveCanonicalRepoKey(pkgA)
      const keyB = resolveCanonicalRepoKey(pkgB)
      expect(keyA.isGitRepo).toBe(true)
      expect(keyA.repoKey).toBe(keyB.repoKey)

      const disjoint = planCrossRepoExecution([
        { branchId: 'b1', title: 'A', targetMountId: 'm-a', targetAlias: 'a', targetRoot: pkgA, writeScope: ['src/a.ts'] },
        { branchId: 'b2', title: 'B', targetMountId: 'm-b', targetAlias: 'b', targetRoot: pkgB, writeScope: ['src/b.ts'] },
      ])
      expect(disjoint.canRunParallel).toBe(true)
      expect(disjoint.sharedRepoConflicts).toHaveLength(0)

      const sharedManifest = planCrossRepoExecution([
        { branchId: 'b1', title: 'A', targetMountId: 'm-a', targetAlias: 'a', targetRoot: pkgA, writeScope: ['package.json'] },
        { branchId: 'b2', title: 'B', targetMountId: 'm-b', targetAlias: 'b', targetRoot: pkgB, writeScope: ['package.json'] },
      ])
      expect(sharedManifest.canRunParallel).toBe(false)
      expect(sharedManifest.sharedRepoConflicts.length).toBeGreaterThan(0)

      const unspecified = planCrossRepoExecution([
        { branchId: 'b1', title: 'A', targetMountId: 'm-a', targetAlias: 'a', targetRoot: pkgA, writeScope: [] },
        { branchId: 'b2', title: 'B', targetMountId: 'm-b', targetAlias: 'b', targetRoot: pkgB, writeScope: ['src/b.ts'] },
      ])
      expect(unspecified.canRunParallel).toBe(false)
      expect(unspecified.sharedRepoConflicts.length).toBeGreaterThan(0)

      const plain = join(dir, 'plain-dir')
      mkdirSync(plain, { recursive: true })
      const nonGit = planCrossRepoExecution([
        { branchId: 'n1', title: 'N1', targetMountId: 'm-n', targetAlias: 'plain', targetRoot: plain, writeScope: ['a.ts'] },
        { branchId: 'n2', title: 'N2', targetMountId: 'm-n', targetAlias: 'plain', targetRoot: plain, writeScope: ['b.ts'] },
      ])
      expect(nonGit.canRunParallel).toBe(false)
      expect(nonGit.serialFallbackReasons.some(r => /not a Git repository/iu.test(r))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs global pre-check before mutating any repo, preserves dirty edits, and writes recovery manifests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-m3-apply-'))
    try {
      const frontend = join(dir, 'frontend')
      const backend = join(dir, 'backend')
      initGitRepo(frontend, {
        'app.ts': 'export const app = 1\n',
        'dirty-ui.ts': 'export const ui = 1\n',
      })
      initGitRepo(backend, {
        'api.ts': 'export const api = 1\n',
        'dirty-srv.ts': 'export const srv = 1\n',
      })
      // Unrelated uncommitted user edits must stay untouched.
      writeFileSync(join(frontend, 'dirty-ui.ts'), 'export const ui = "user-edit"\n', 'utf8')
      writeFileSync(join(backend, 'dirty-srv.ts'), 'export const srv = "user-edit"\n', 'utf8')

      const frontKey = resolveCanonicalRepoKey(frontend).repoKey
      const backKey = resolveCanonicalRepoKey(backend).repoKey

      // 1. Conflicting backend patch + valid frontend patch -> NEITHER repo is modified!
      const recoveryDir = join(dir, 'recovery-conflict')
      const conflictRes = await coordinateCrossRepoApply(
        [
          {
            repoKey: frontKey,
            alias: 'frontend',
            targetRoot: frontend,
            baseSnapshotCommit: 'HEAD',
            patches: [{
              branchId: 'f1',
              patch: makeSimplePatch('app.ts', 'export const app = 1', 'export const app = 2'),
              touchedFiles: ['app.ts'],
              outOfScopeFiles: [],
            }],
          },
          {
            repoKey: backKey,
            alias: 'backend',
            targetRoot: backend,
            baseSnapshotCommit: 'HEAD',
            patches: [{
              branchId: 'b1',
              patch: makeSimplePatch('api.ts', 'export const api = 999', 'export const api = 2'),
              touchedFiles: ['api.ts'],
              outOfScopeFiles: [],
            }],
          },
        ],
        { preserveDir: recoveryDir },
      )
      expect(conflictRes.status).toBe('precheck_failed')
      expect(conflictRes.retryableRepos).toEqual(['backend'])
      expect(readFileSync(join(frontend, 'app.ts'), 'utf8')).toBe('export const app = 1\n')
      expect(readFileSync(join(backend, 'api.ts'), 'utf8')).toBe('export const api = 1\n')
      expect(conflictRes.recoveryManifestPath).toBeDefined()
      expect(existsSync(conflictRes.recoveryManifestPath ?? '')).toBe(true)

      // 2. Out-of-scope backend edit -> rejected globally without touching frontend or backend.
      const oosDir = join(dir, 'recovery-oos')
      const oosRes = await coordinateCrossRepoApply(
        [
          {
            repoKey: frontKey,
            alias: 'frontend',
            targetRoot: frontend,
            baseSnapshotCommit: 'HEAD',
            patches: [{
              branchId: 'f1',
              patch: makeSimplePatch('app.ts', 'export const app = 1', 'export const app = 2'),
              touchedFiles: ['app.ts'],
              outOfScopeFiles: [],
            }],
          },
          {
            repoKey: backKey,
            alias: 'backend',
            targetRoot: backend,
            baseSnapshotCommit: 'HEAD',
            patches: [{
              branchId: 'b1',
              patch: makeSimplePatch('api.ts', 'export const api = 1', 'export const api = 2'),
              touchedFiles: ['api.ts', 'other.ts'],
              outOfScopeFiles: ['other.ts'],
            }],
          },
        ],
        { preserveDir: oosDir },
      )
      expect(oosRes.status).toBe('precheck_failed')
      expect(readFileSync(join(frontend, 'app.ts'), 'utf8')).toBe('export const app = 1\n')
      expect(readFileSync(join(backend, 'api.ts'), 'utf8')).toBe('export const api = 1\n')

      // 3. Clean patches across both repos -> both applied, uncommitted user edits preserved!
      const applied = await coordinateCrossRepoApply([
        {
          repoKey: frontKey,
          alias: 'frontend',
          targetRoot: frontend,
          baseSnapshotCommit: 'HEAD',
          patches: [{
            branchId: 'f1',
            patch: makeSimplePatch('app.ts', 'export const app = 1', 'export const app = 2'),
            touchedFiles: ['app.ts'],
            outOfScopeFiles: [],
          }],
        },
        {
          repoKey: backKey,
          alias: 'backend',
          targetRoot: backend,
          baseSnapshotCommit: 'HEAD',
          patches: [{
            branchId: 'b1',
            patch: makeSimplePatch('api.ts', 'export const api = 1', 'export const api = 2'),
            touchedFiles: ['api.ts'],
            outOfScopeFiles: [],
          }],
        },
      ])
      expect(applied.status).toBe('applied')
      expect(applied.retryableRepos).toEqual([])
      expect(readFileSync(join(frontend, 'app.ts'), 'utf8')).toBe('export const app = 2\n')
      expect(readFileSync(join(backend, 'api.ts'), 'utf8')).toBe('export const api = 2\n')
      expect(readFileSync(join(frontend, 'dirty-ui.ts'), 'utf8')).toBe('export const ui = "user-edit"\n')
      expect(readFileSync(join(backend, 'dirty-srv.ts'), 'utf8')).toBe('export const srv = "user-edit"\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
