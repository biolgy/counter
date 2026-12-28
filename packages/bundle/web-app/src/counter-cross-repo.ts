/**
 * Cross-repository parallel execution planner, global pre-check gate, and staged
 * patch integration coordinator with per-repo recovery manifests (§04 M3).
 *
 * Guarantees:
 * - Resolves mounted subdirectories of the same Git repository to one canonical `repoKey`
 *   so they automatically share conflict detection.
 * - Downgrades non-Git repositories and overlapping scopes (including shared root manifests
 *   and unspecified write scopes) to serial execution.
 * - Runs global `git apply --check` across ALL repositories before mutating ANY workspace.
 * - Preserves `.patch` artifacts and `recovery-manifest.json` on pre-check or partial failure
 *   so only failed repositories need retrying.
 * @module @deepseek-ai/dsh-web-app/counter-cross-repo
 */

import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  integrateSnapshotPatchesSafely,
  type ExtractedBranchPatch,
} from './counter-worktree-isolation.ts'

const execFileAsync = promisify(execFile)

/** Branch descriptor submitted to {@link planCrossRepoExecution}. */
export interface CrossRepoBranchInput {
  readonly branchId: string
  readonly title: string
  readonly targetMountId: string
  readonly targetAlias: string
  readonly targetRoot: string
  readonly writeScope: readonly string[]
}

/** Resolved branch plan enriched with canonical repository identity and repo-relative scope. */
export interface CrossRepoBranchPlan extends CrossRepoBranchInput {
  readonly repoKey: string
  readonly gitTopLevel?: string
  readonly isGitRepo: boolean
  readonly repoRelativeWriteScope: readonly string[]
}

/** Conflict discovered between two branches sharing the same canonical repository. */
export interface CrossRepoConflict {
  readonly repoKey: string
  readonly branchA: string
  readonly branchB: string
  readonly reason: string
}

/** Complete preflight isolation plan for one cross-repo parallel batch. */
export interface CrossRepoExecutionPlan {
  readonly canRunParallel: boolean
  readonly branches: readonly CrossRepoBranchPlan[]
  readonly repoGroups: Readonly<Record<string, readonly CrossRepoBranchPlan[]>>
  readonly sharedRepoConflicts: readonly CrossRepoConflict[]
  readonly serialFallbackReasons: readonly string[]
}

/** One repository's extracted patch batch aligned to its frozen baseline snapshot commit. */
export interface CrossRepoRepoPatchBatch {
  readonly repoKey: string
  readonly alias: string
  readonly targetRoot: string
  readonly baseSnapshotCommit: string
  readonly expectedHead?: string
  readonly expectedBranch?: string
  readonly patches: readonly ExtractedBranchPatch[]
}

/** Per-repo outcome returned by {@link coordinateCrossRepoApply}. */
export interface CrossRepoRepoApplyOutcome {
  readonly repoKey: string
  readonly alias: string
  readonly targetRoot: string
  readonly status: 'applied' | 'skipped' | 'conflict' | 'failed'
  readonly appliedBranchIds: readonly string[]
  readonly conflictBranchIds: readonly string[]
  readonly preservedPatchFiles: readonly string[]
  readonly message: string
}

/** Durable recovery record returned after global pre-check or staged cross-repo apply. */
export interface CrossRepoRecoveryRecord {
  readonly batchId: string
  readonly createdAt: number
  readonly status: 'applied' | 'precheck_failed' | 'partial_failed'
  readonly repos: readonly CrossRepoRepoApplyOutcome[]
  readonly recoveryDir?: string
  readonly recoveryManifestPath?: string
  readonly retryableRepos: readonly string[]
}

const SHARED_MANIFEST_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'poetry.lock',
  'uv.lock',
  '.gitignore',
])

function sha256Short(text: string, len = 12): string {
  return createHash('sha256').update(text).digest('hex').slice(0, len)
}

function normalizePosix(raw: string): string {
  const posix = raw.trim().replaceAll('\\', '/').replace(/^\.\/+/u, '').replace(/\/+$/u, '')
  return posix === '' || posix === '.' ? '.' : posix
}

function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizePosix(aRaw)
  const b = normalizePosix(bRaw)
  if (a === '.' || b === '.') return true
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function isSharedManifest(raw: string): boolean {
  const norm = normalizePosix(raw)
  if (norm === '.') return true
  const base = norm.split('/').pop()?.toLowerCase() ?? ''
  return SHARED_MANIFEST_FILES.has(base)
}

/**
 * Resolve a directory to its canonical repository identity (`git:<hash>` or `non-git:<hash>`).
 * Two subdirectories of the same Git repository always yield the exact same `repoKey`.
 */
export function resolveCanonicalRepoKey(dirPath: string): {
  readonly repoKey: string
  readonly isGitRepo: boolean
  readonly gitTopLevel?: string
} {
  const canonicalDir = existsSync(dirPath) ? realpathSync(dirPath) : resolve(dirPath)
  try {
    const toplevelRaw = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim()
    if (toplevelRaw === '') throw new Error('empty toplevel')
    const gitTopLevel = existsSync(toplevelRaw) ? realpathSync(toplevelRaw) : resolve(toplevelRaw)
    // Linked worktrees share objects but have distinct HEADs, indexes and files.
    // Only folders within the same checkout can share a snapshot and merge target.
    const repoIdentity = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: canonicalDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    }).trim()
    return {
      repoKey: `git:${sha256Short(repoIdentity)}`,
      isGitRepo: true,
      gitTopLevel,
    }
  } catch {
    return {
      repoKey: `non-git:${sha256Short(canonicalDir)}`,
      isGitRepo: false,
    }
  }
}

function toRepoRelativeScopes(
  targetRoot: string,
  gitTopLevel: string | undefined,
  writeScope: readonly string[],
): readonly string[] {
  const canonicalTarget = existsSync(targetRoot) ? realpathSync(targetRoot) : resolve(targetRoot)
  const subdirOffset = gitTopLevel !== undefined
    ? normalizePosix(relative(gitTopLevel, canonicalTarget))
    : '.'
  if (writeScope.length === 0) return [subdirOffset]
  return writeScope.map((raw) => {
    const norm = normalizePosix(raw)
    if (subdirOffset === '.' || norm === '.') return subdirOffset === '.' ? norm : subdirOffset
    return `${subdirOffset}/${norm}`
  })
}

/**
 * Group candidate cross-repo branches by canonical repository identity and reject
 * shared-repository conflicts or unisolated non-Git concurrent writes.
 */
export function planCrossRepoExecution(branches: readonly CrossRepoBranchInput[]): CrossRepoExecutionPlan {
  const planned: CrossRepoBranchPlan[] = []
  const repoGroups: Record<string, CrossRepoBranchPlan[]> = {}
  const sharedRepoConflicts: CrossRepoConflict[] = []
  const serialFallbackReasons: string[] = []

  for (const branch of branches) {
    if (branch.writeScope.some(path => !path.trim() || isAbsolute(path) || normalizePosix(path).split('/').includes('..'))) {
      serialFallbackReasons.push(`Write scope must stay within ${branch.targetAlias}.`)
    }
    const identity = resolveCanonicalRepoKey(branch.targetRoot)
    const repoRelativeWriteScope = toRepoRelativeScopes(branch.targetRoot, identity.gitTopLevel, branch.writeScope)
    const item: CrossRepoBranchPlan = {
      ...branch,
      repoKey: identity.repoKey,
      isGitRepo: identity.isGitRepo,
      ...identity.gitTopLevel === undefined ? {} : { gitTopLevel: identity.gitTopLevel },
      repoRelativeWriteScope,
    }
    planned.push(item)
    const group = repoGroups[item.repoKey] ?? []
    group.push(item)
    repoGroups[item.repoKey] = group
  }

  for (const [repoKey, group] of Object.entries(repoGroups)) {
    const first = group[0]
    if (first === undefined) continue
    if (!first.isGitRepo) {
      serialFallbackReasons.push(
        `Repository "${first.targetAlias}" is not a Git repository; concurrent writes require serial execution.`,
      )
      continue
    }
    if (group.length < 2) continue
    for (let i = 0; i < group.length; i += 1) {
      const a = group[i]
      if (a === undefined) continue
      for (let j = i + 1; j < group.length; j += 1) {
        const b = group[j]
        if (b === undefined) continue
        if (a.writeScope.length === 0 || b.writeScope.length === 0) {
          const reason = `Unspecified writeScope on shared repository "${repoKey}" (${a.targetAlias} vs ${b.targetAlias})`
          sharedRepoConflicts.push({ repoKey, branchA: a.branchId, branchB: b.branchId, reason })
          serialFallbackReasons.push(reason)
          continue
        }
        let conflicted = false
        for (const pa of a.repoRelativeWriteScope) {
          for (const pb of b.repoRelativeWriteScope) {
            if (pathsOverlap(pa, pb)) {
              const reason = `Overlapping paths on shared repository "${repoKey}": "${pa}" vs "${pb}"`
              sharedRepoConflicts.push({ repoKey, branchA: a.branchId, branchB: b.branchId, reason })
              serialFallbackReasons.push(reason)
              conflicted = true
              break
            }
            if (isSharedManifest(pa) && isSharedManifest(pb)) {
              const reason = `Shared manifest files on repository "${repoKey}": "${pa}" and "${pb}"`
              sharedRepoConflicts.push({ repoKey, branchA: a.branchId, branchB: b.branchId, reason })
              serialFallbackReasons.push(reason)
              conflicted = true
              break
            }
          }
          if (conflicted) break
        }
      }
    }
  }

  return {
    canRunParallel: serialFallbackReasons.length === 0 && sharedRepoConflicts.length === 0,
    branches: planned,
    repoGroups,
    sharedRepoConflicts,
    serialFallbackReasons,
  }
}

async function runGitCheck(cwd: string, filePath: string): Promise<{ readonly ok: boolean; readonly stderr: string }> {
  try {
    await execFileAsync('git', ['apply', '--check', '--whitespace=nowarn', filePath], {
      cwd,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { ok: true, stderr: '' }
  } catch (error: unknown) {
    const err = error as { readonly stderr?: string; readonly message?: string }
    return {
      ok: false,
      stderr: typeof err.stderr === 'string' && err.stderr.trim() !== ''
        ? err.stderr.trim()
        : (err.message ?? String(error)),
    }
  }
}

function writeRecoveryArtifacts(
  recoveryDir: string,
  batches: readonly CrossRepoRepoPatchBatch[],
  manifestData: Record<string, unknown>,
): {
  checkpoint(data: Record<string, unknown>): void
  readonly manifestPath: string
  readonly patchFilesByRepo: ReadonlyMap<string, readonly string[]>
} {
  mkdirSync(recoveryDir, { recursive: true, mode: 0o700 })
  const patchFilesByRepo = new Map<string, string[]>()
  for (const [index, batch] of batches.entries()) {
    const saved: string[] = []
    for (const patch of batch.patches) {
      if (patch.patch.trim() === '') continue
      const safeAlias = batch.alias.replace(/[^a-z0-9_-]+/giu, '-')
      const safeBranch = patch.branchId.replace(/[^a-z0-9_-]+/giu, '-')
      const filePath = join(recoveryDir, `${String(index)}-${String(saved.length)}-${safeAlias}-${safeBranch.slice(0, 80)}.patch`)
      writeFileSync(filePath, patch.patch, { mode: 0o600 })
      saved.push(filePath)
    }
    patchFilesByRepo.set(batch.repoKey, saved)
  }
  const manifestPath = join(recoveryDir, 'recovery-manifest.json')
  const artifacts = batches.map(({ patches: _patches, ...batch }) => ({
    ...batch, patchFiles: patchFilesByRepo.get(batch.repoKey) ?? [],
  }))
  const checkpoint = (data: Record<string, unknown>) => {
    const temp = manifestPath + '.tmp'
    writeFileSync(temp, JSON.stringify({ ...manifestData, ...data, artifacts }, null, 2), { mode: 0o600 })
    renameSync(temp, manifestPath)
  }
  checkpoint({})
  return { manifestPath, patchFilesByRepo, checkpoint }
}

async function changedCheckout(batch: CrossRepoRepoPatchBatch): Promise<boolean> {
  if (batch.expectedHead === undefined) return false
  try {
    const identity = resolveCanonicalRepoKey(batch.targetRoot)
    if (identity.repoKey !== batch.repoKey || identity.gitTopLevel !== realpathSync(batch.targetRoot)) return true
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], {
      cwd: batch.targetRoot, timeout: 5_000,
    })
    const [head, branch] = stdout.trim().split('\n')
    return head !== batch.expectedHead || (batch.expectedBranch !== undefined && branch !== batch.expectedBranch)
  } catch {
    return true
  }
}

/**
 * Globally pre-check ALL repository patch batches before mutating ANY workspace,
 * then apply patches per repository with durable recovery manifests on failure (§04 M3).
 */
export async function coordinateCrossRepoApply(
  batches: readonly CrossRepoRepoPatchBatch[],
  options: { readonly preserveDir?: string; readonly blockReason?: string; readonly signal?: AbortSignal } = {},
): Promise<CrossRepoRecoveryRecord> {
  const batchId = `xrepo-${randomUUID().slice(0, 8)}`
  const createdAt = Date.now()
  const nonEmptyBatches = batches.filter(b => b.patches.some(p => p.patch.trim() !== ''))
  if (nonEmptyBatches.length === 0) {
    return {
      batchId,
      createdAt,
      status: 'applied',
      repos: batches.map(b => ({
        repoKey: b.repoKey,
        alias: b.alias,
        targetRoot: b.targetRoot,
        status: 'skipped',
        appliedBranchIds: [],
        conflictBranchIds: [],
        preservedPatchFiles: [],
        message: 'No file changes produced.',
      })),
      retryableRepos: [],
    }
  }

  const recoveryDir = options.preserveDir ?? join(tmpdir(), `counter-xrepo-recovery-${batchId}`)
  const precheckDir = join(tmpdir(), `counter-xrepo-check-${batchId}`)
  mkdirSync(precheckDir, { recursive: true, mode: 0o700 })

  const precheckFailures: Array<{
    readonly batch: CrossRepoRepoPatchBatch
    readonly conflictBranchIds: readonly string[]
    readonly reason: string
  }> = []

  try {
    if (options.blockReason !== undefined && options.blockReason.trim() !== '') {
      for (const batch of nonEmptyBatches) {
        precheckFailures.push({
          batch,
          conflictBranchIds: batch.patches.map(p => p.branchId),
          reason: options.blockReason.trim(),
        })
      }
    } else {
      for (const batch of nonEmptyBatches) {
        const activePatches = batch.patches.filter(p => p.patch.trim() !== '')
        if (await changedCheckout(batch)) {
          precheckFailures.push({
            batch, conflictBranchIds: activePatches.map(p => p.branchId), reason: 'Checkout or branch changed during execution.',
          })
          continue
        }
        const outOfScope = activePatches.filter(p => p.outOfScopeFiles.length > 0)
        if (outOfScope.length > 0) {
          precheckFailures.push({
            batch,
            conflictBranchIds: outOfScope.map(p => p.branchId),
            reason: `Out-of-scope edits detected in ${outOfScope.map(p => p.branchId).join(', ')}.`,
          })
          continue
        }
        const seenFiles = new Map<string, string>()
        const collidingBranches = new Set<string>()
        for (const p of activePatches) {
          for (const f of p.touchedFiles) {
            const owner = seenFiles.get(f)
            if (owner !== undefined && owner !== p.branchId) {
              collidingBranches.add(owner)
              collidingBranches.add(p.branchId)
            } else {
              seenFiles.set(f, p.branchId)
            }
          }
        }
        if (collidingBranches.size > 0) {
          precheckFailures.push({
            batch,
            conflictBranchIds: [...collidingBranches],
            reason: `Branches touched the same file(s) in "${batch.alias}".`,
          })
          continue
        }
        const badChecks: string[] = []
        const reasons: string[] = []
        for (const p of activePatches) {
          const checkFile = join(precheckDir, `${batch.alias.replace(/[^a-z0-9_-]+/giu, '-')}-${p.branchId.replace(/[^a-z0-9_-]+/giu, '-')}.patch`)
          writeFileSync(checkFile, p.patch, { mode: 0o600 })
          const check = await runGitCheck(batch.targetRoot, checkFile)
          if (!check.ok) {
            badChecks.push(p.branchId)
            reasons.push(check.stderr)
          }
        }
        if (badChecks.length > 0) {
          precheckFailures.push({
            batch,
            conflictBranchIds: badChecks,
            reason: `git apply --check failed in "${batch.alias}": ${reasons.join('; ')}`,
          })
        }
      }
    }
  } finally {
    rmSync(precheckDir, { recursive: true, force: true })
  }

  if (precheckFailures.length > 0) {
    const failureByRepo = new Map(precheckFailures.map(f => [f.batch.repoKey, f]))
    const retryableRepos = precheckFailures.map(f => f.batch.alias)
    const { manifestPath, patchFilesByRepo } = writeRecoveryArtifacts(recoveryDir, nonEmptyBatches, {
      batchId,
      createdAt,
      status: 'precheck_failed',
      retryableRepos,
      failures: precheckFailures.map(f => ({
        repoKey: f.batch.repoKey,
        alias: f.batch.alias,
        conflictBranchIds: f.conflictBranchIds,
        reason: f.reason,
      })),
    })
    const repos: CrossRepoRepoApplyOutcome[] = batches.map((b) => {
      const fail = failureByRepo.get(b.repoKey)
      const saved = patchFilesByRepo.get(b.repoKey) ?? []
      if (fail !== undefined) {
        return {
          repoKey: b.repoKey,
          alias: b.alias,
          targetRoot: b.targetRoot,
          status: 'conflict',
          appliedBranchIds: [],
          conflictBranchIds: fail.conflictBranchIds,
          preservedPatchFiles: saved,
          message: fail.reason,
        }
      }
      return {
        repoKey: b.repoKey,
        alias: b.alias,
        targetRoot: b.targetRoot,
        status: 'skipped',
        appliedBranchIds: [],
        conflictBranchIds: [],
        preservedPatchFiles: saved,
        message: 'Skipped because another repository failed global pre-check; workspace untouched.',
      }
    })
    return {
      batchId,
      createdAt,
      status: 'precheck_failed',
      repos,
      recoveryDir,
      recoveryManifestPath: manifestPath,
      retryableRepos,
    }
  }

  // Phase 2: All repositories passed global pre-check; apply per repo with individual recovery records.
  const repos: CrossRepoRepoApplyOutcome[] = []
  const retryableRepos: string[] = []
  // Journal the entire batch before the first write. An unfinished repository must be inspected, never replayed blindly.
  const journal = writeRecoveryArtifacts(recoveryDir, nonEmptyBatches, { batchId, createdAt, status: 'applying', repos })
  let hasFailure = false
  for (const batch of batches) {
    const activePatches = batch.patches.filter(p => p.patch.trim() !== '')
    if (activePatches.length === 0) {
      repos.push({
        repoKey: batch.repoKey,
        alias: batch.alias,
        targetRoot: batch.targetRoot,
        status: 'skipped',
        appliedBranchIds: [],
        conflictBranchIds: [],
        preservedPatchFiles: [],
        message: 'No file changes produced.',
      })
      continue
    }
    const stop = hasFailure ? 'Skipped after a previous repository failed.'
      : await changedCheckout(batch) ? 'Checkout or branch changed after pre-check.' : undefined
    if (!stop && !options.signal?.aborted) journal.checkpoint({ repos, inFlight: batch.repoKey })
    const result = await integrateSnapshotPatchesSafely(
      batch.targetRoot,
      activePatches,
      join(recoveryDir, String(repos.length)),
      stop,
      options.signal,
    )
    if (result.ok) {
      repos.push({
        repoKey: batch.repoKey,
        alias: batch.alias,
        targetRoot: batch.targetRoot,
        status: 'applied',
        appliedBranchIds: result.appliedBranchIds,
        conflictBranchIds: [],
        preservedPatchFiles: [],
        message: result.message,
      })
    } else {
      hasFailure = true
      if (!result.interrupted) retryableRepos.push(batch.alias)
      repos.push({
        repoKey: batch.repoKey,
        alias: batch.alias,
        targetRoot: batch.targetRoot,
        status: result.conflictBranchIds.length > 0 ? 'conflict' : 'failed',
        appliedBranchIds: result.appliedBranchIds,
        conflictBranchIds: result.conflictBranchIds,
        preservedPatchFiles: result.preservedPatchFiles,
        message: result.message,
      })
    }
    journal.checkpoint({ repos, retryableRepos })
  }

  if (hasFailure || options.signal?.aborted) {
    const { manifestPath } = journal
    journal.checkpoint({ status: 'partial_failed', retryableRepos, repos })
    return {
      batchId,
      createdAt,
      status: 'partial_failed',
      repos,
      recoveryDir,
      recoveryManifestPath: manifestPath,
      retryableRepos,
    }
  }

  if (options.preserveDir) journal.checkpoint({ status: 'applied', repos })
  else rmSync(recoveryDir, { recursive: true, force: true })
  return {
    batchId,
    createdAt,
    status: 'applied',
    repos,
    retryableRepos: [],
  }
}
