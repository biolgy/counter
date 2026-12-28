/**
 * Git worktree isolation, write-scope conflict analysis, automatic single-writer downgrade,
 * and non-destructive patch integration for Counter parallel tasks (`develop.md` §4.2 & R09).
 *
 * Guarantees:
 * - Never executes `git reset`, `git checkout --`, or destructive cleanups on the user's working tree.
 * - Detects overlapping path prefixes, shared lockfiles/root manifests, symlinks, non-Git workspaces,
 *   and intersections with uncommitted user modifications, automatically downgrading to serial execution.
 * - When integrating patches, preserves every branch patch artifact on conflict without overwriting user edits.
 * @module @deepseek-ai/dsh-web-app/counter-worktree-isolation
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Minimal branch write-scope descriptor consumed by {@link planWriteIsolation}. */
export interface WriteScopeBranchSpec {
  readonly id: string
  readonly writeScope: readonly string[]
}

/** Snapshot of Git repository & dirty-file state for a workspace root. */
export interface GitWorkspaceStatus {
  readonly isGitRepo: boolean
  readonly gitRoot: string | null
  readonly headCommit: string | null
  readonly dirtyPaths: readonly string[]
}

/** Pairwise write-scope overlap discovered between two candidate parallel branches. */
export interface WriteScopeOverlap {
  readonly branchA: string
  readonly branchB: string
  readonly reason: string
}

/** Execution isolation strategy computed prior to launching parallel branches. */
export type WriteIsolationStrategy = 'read_only_parallel' | 'worktree_parallel' | 'serial_downgrade'

/** Complete preflight isolation plan for a parallel branch set. */
export interface WriteIsolationPlan {
  readonly strategy: WriteIsolationStrategy
  readonly writeBranchIds: readonly string[]
  readonly readOnlyBranchIds: readonly string[]
  readonly scopeOverlaps: readonly WriteScopeOverlap[]
  readonly dirtyOverlaps: readonly string[]
  readonly reasons: readonly string[]
  readonly git: GitWorkspaceStatus
}

/** Live handle for one detached temporary Git worktree. */
export interface IsolatedWorktreeHandle {
  readonly branchId: string
  readonly worktreePath: string
  readonly baseCommit: string
  cleanup(): Promise<void>
}

/** Patch extracted from one isolated worktree relative to its baseline commit. */
export interface ExtractedBranchPatch {
  readonly branchId: string
  readonly patch: string
  readonly touchedFiles: readonly string[]
  readonly outOfScopeFiles: readonly string[]
}

/** Outcome of integrating isolated branch patches into the user's workspace. */
export interface PatchIntegrationResult {
  readonly interrupted?: boolean
  readonly ok: boolean
  readonly appliedBranchIds: readonly string[]
  readonly conflictBranchIds: readonly string[]
  readonly dirtyConflictPaths: readonly string[]
  readonly preservedPatchFiles: readonly string[]
  readonly message: string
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

function normalizeScopePath(raw: string): string {
  const posix = raw.trim().replaceAll('\\', '/')
  const stripped = posix.replace(/^\.\//u, '').replace(/\/+$/u, '')
  return stripped === '' || stripped === '.' ? '.' : stripped
}

function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeScopePath(aRaw)
  const b = normalizeScopePath(bRaw)
  if (a === '.' || b === '.') return true
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function isSharedManifestScope(pathRaw: string): boolean {
  const norm = normalizeScopePath(pathRaw)
  if (norm === '.') return true
  const base = norm.split('/').pop()?.toLowerCase() ?? ''
  return SHARED_MANIFEST_FILES.has(base)
}

async function runGit(cwd: string, args: readonly string[], timeoutMs = 15_000, signal?: AbortSignal): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> {
  try {
    const res = await execFileAsync('git', [...args], {
      cwd,
      ...signal ? { signal, killSignal: 'SIGKILL' as const } : {},
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { ok: true, stdout: res.stdout, stderr: res.stderr }
  } catch (error: unknown) {
    const err = error as { readonly stdout?: string; readonly stderr?: string; readonly message?: string }
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : (err.message ?? String(error)),
    }
  }
}

/**
 * Inspect whether `workspaceRoot` is inside a Git repository, read its `HEAD` commit,
 * and list all uncommitted/untracked dirty paths relative to the workspace root.
 * @param workspaceRoot - Absolute workspace directory path.
 * @returns Git status snapshot (never mutates the working tree).
 */
export async function inspectGitWorkspace(workspaceRoot: string): Promise<GitWorkspaceStatus> {
  if (!existsSync(workspaceRoot)) {
    return { isGitRepo: false, gitRoot: null, headCommit: null, dirtyPaths: [] }
  }
  const inside = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, gitRoot: null, headCommit: null, dirtyPaths: [] }
  }
  const topRes = await runGit(workspaceRoot, ['rev-parse', '--show-toplevel'])
  const gitRoot = topRes.ok && topRes.stdout.trim() !== '' ? topRes.stdout.trim() : null

  const headRes = await runGit(workspaceRoot, ['rev-parse', '--verify', 'HEAD'])
  const headCommit = headRes.ok && headRes.stdout.trim() !== '' ? headRes.stdout.trim() : null

  const statusRes = await runGit(workspaceRoot, ['status', '--porcelain=v1', '-z', '-uall', '--', '.'])
  if (!statusRes.ok) throw new Error(`Cannot inspect working tree: ${statusRes.stderr}`)
  const dirtyPaths: string[] = []
  const entries = statusRes.stdout.split('\0')
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!entry) continue
    dirtyPaths.push(entry.slice(3))
    if (/[RC]/u.test(entry.slice(0, 2))) {
      const original = entries[++i]
      if (original) dirtyPaths.push(original)
    }
  }
  return { isGitRepo: true, gitRoot, headCommit, dirtyPaths }
}

/**
 * Analyze branch write scopes against repository topology, symlinks, shared manifests,
 * and uncommitted user edits to choose a safe execution strategy (R09).
 * @param workspaceRoot - Absolute workspace root.
 * @param branches - Candidate branches in the parallel group.
 * @returns Deterministic isolation plan (`read_only_parallel`, `worktree_parallel`, or `serial_downgrade`).
 */
export async function planWriteIsolation(
  workspaceRoot: string,
  branches: readonly WriteScopeBranchSpec[],
): Promise<WriteIsolationPlan> {
  const git = await inspectGitWorkspace(workspaceRoot)
  const writeBranches = branches.filter(b => b.writeScope.length > 0)
  const readOnlyBranchIds = branches.filter(b => b.writeScope.length === 0).map(b => b.id)
  const writeBranchIds = writeBranches.map(b => b.id)

  if (writeBranches.length === 0) {
    return {
      strategy: 'read_only_parallel',
      writeBranchIds: [],
      readOnlyBranchIds,
      scopeOverlaps: [],
      dirtyOverlaps: [],
      reasons: [],
      git,
    }
  }

  const reasons: string[] = []
  const scopeOverlaps: WriteScopeOverlap[] = []
  const dirtyOverlapSet = new Set<string>()
  const canonicalRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot)

  // Check symlink escapes, shared lockfiles, and realpath aliases inside write scopes.
  const resolvedPathsByBranch = new Map<string, string[]>()
  for (const branch of writeBranches) {
    const resolvedList: string[] = []
    for (const rawScope of branch.writeScope) {
      const norm = normalizeScopePath(rawScope)
      if (isAbsolute(rawScope) || norm.startsWith('..')) {
        reasons.push(`Branch "${branch.id}" declares writeScope "${rawScope}" outside workspace root; downgraded to serial.`)
      }
      const absCandidate = resolve(canonicalRoot, norm === '.' ? '' : norm)
      if (existsSync(absCandidate)) {
        try {
          const stat = lstatSync(absCandidate)
          const real = realpathSync(absCandidate)
          const relReal = relative(canonicalRoot, real).replaceAll('\\', '/')
          if (relReal.startsWith('..') || isAbsolute(relReal)) {
            reasons.push(`Branch "${branch.id}" writeScope "${rawScope}" resolves via symlink outside workspace; downgraded to serial.`)
          } else if (stat.isSymbolicLink()) {
            reasons.push(`Branch "${branch.id}" writeScope "${rawScope}" traverses a symlink; downgraded to serial.`)
            resolvedList.push(normalizeScopePath(relReal))
          } else {
            resolvedList.push(normalizeScopePath(relReal))
          }
        } catch {
          resolvedList.push(norm)
        }
      } else {
        resolvedList.push(norm)
      }
    }
    resolvedPathsByBranch.set(branch.id, resolvedList)
  }

  // Pairwise write-scope overlap and shared lockfile checks.
  for (let i = 0; i < writeBranches.length; i += 1) {
    const a = writeBranches[i]
    if (a === undefined) continue
    const aPaths = resolvedPathsByBranch.get(a.id) ?? a.writeScope.map(normalizeScopePath)
    for (let j = i + 1; j < writeBranches.length; j += 1) {
      const b = writeBranches[j]
      if (b === undefined) continue
      const bPaths = resolvedPathsByBranch.get(b.id) ?? b.writeScope.map(normalizeScopePath)
      let recorded = false
      for (const pa of aPaths) {
        for (const pb of bPaths) {
          if (pathsOverlap(pa, pb)) {
            scopeOverlaps.push({
              branchA: a.id,
              branchB: b.id,
              reason: `Overlapping writeScope ("${pa}" vs "${pb}")`,
            })
            recorded = true
            break
          }
          if (isSharedManifestScope(pa) && isSharedManifestScope(pb)) {
            scopeOverlaps.push({
              branchA: a.id,
              branchB: b.id,
              reason: `Shared root/lockfile manifest ("${pa}" and "${pb}")`,
            })
            recorded = true
            break
          }
        }
        if (recorded) break
      }
    }
  }
  if (scopeOverlaps.length > 0) {
    reasons.push(
      `Detected ${String(scopeOverlaps.length)} write-scope overlap(s): `
      + scopeOverlaps.map(o => `${o.branchA}↔${o.branchB} (${o.reason})`).join('; '),
    )
  }

  // Check uncommitted user edits against every write branch scope (R09).
  for (const dirty of git.dirtyPaths) {
    for (const branch of writeBranches) {
      const scopes = resolvedPathsByBranch.get(branch.id) ?? branch.writeScope.map(normalizeScopePath)
      if (scopes.some(scope => pathsOverlap(scope, dirty))) {
        dirtyOverlapSet.add(dirty)
      }
    }
  }
  const dirtyOverlaps = [...dirtyOverlapSet]
  if (dirtyOverlaps.length > 0) {
    reasons.push(
      `Uncommitted user edits overlap writeScope (${dirtyOverlaps.slice(0, 5).join(', ')}); `
      + 'downgraded to single-writer mode to protect uncommitted changes.',
    )
  }

  if (writeBranches.length > 1) {
    if (!git.isGitRepo || git.headCommit === null) {
      reasons.push('Workspace is not a Git repository with a baseline commit; downgraded write branches to single-writer serial mode.')
    }
  }

  // Single write branch can run directly in serial mode without extra worktree overhead,
  // while multiple disjoint write branches on a clean Git repo use isolated temporary worktrees.
  const canUseWorktree = writeBranches.length > 1
    && git.isGitRepo
    && git.headCommit !== null
    && reasons.length === 0

  return {
    strategy: canUseWorktree ? 'worktree_parallel' : 'serial_downgrade',
    writeBranchIds,
    readOnlyBranchIds,
    scopeOverlaps,
    dirtyOverlaps,
    reasons,
    git,
  }
}

/** Anonymous snapshot commit capturing HEAD + staged/unstaged/untracked working tree without touching HEAD or branches. */
export interface WorkingTreeSnapshot {
  readonly snapshotCommit: string
  readonly baseHeadCommit: string
  readonly hasDirtyState: boolean
  readonly dirtyPaths: readonly string[]
}

async function runGitWithEnv(
  cwd: string,
  args: readonly string[],
  envOverrides: Readonly<Record<string, string>>,
  timeoutMs = 15_000,
): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> {
  try {
    const res = await execFileAsync('git', [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...envOverrides },
    })
    return { ok: true, stdout: res.stdout, stderr: res.stderr }
  } catch (error: unknown) {
    const err = error as { readonly stdout?: string; readonly stderr?: string; readonly message?: string }
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : (err.message ?? String(error)),
    }
  }
}

/**
 * Capture the live working tree (HEAD + staged + unstaged + non-ignored untracked files)
 * into an anonymous detached commit object using a temporary `GIT_INDEX_FILE`.
 * Never modifies the user's real branch, `HEAD`, or staging index.
 * @param workspaceRoot - Host Git workspace directory.
 * @returns Snapshot commit metadata; throws if not a Git repo with a commit.
 */
export async function createWorkingTreeSnapshotCommit(workspaceRoot: string): Promise<WorkingTreeSnapshot> {
  const status = await inspectGitWorkspace(workspaceRoot)
  if (!status.isGitRepo || status.headCommit === null) {
    throw new Error('Workspace is not a Git repository with a baseline HEAD commit.')
  }
  if (status.dirtyPaths.length === 0) {
    return {
      snapshotCommit: status.headCommit,
      baseHeadCommit: status.headCommit,
      hasDirtyState: false,
      dirtyPaths: [],
    }
  }

  const tempDir = join(tmpdir(), `counter-snap-${randomUUID().slice(0, 8)}`)
  mkdirSync(tempDir, { recursive: true })
  const tempIndex = join(tempDir, 'index')
  try {
    const readTree = await runGitWithEnv(workspaceRoot, ['read-tree', status.headCommit], { GIT_INDEX_FILE: tempIndex })
    if (!readTree.ok) {
      throw new Error(`Failed to initialize snapshot index: ${readTree.stderr.trim()}`)
    }
    const addAll = await runGitWithEnv(workspaceRoot, ['add', '-A'], { GIT_INDEX_FILE: tempIndex })
    if (!addAll.ok) {
      throw new Error(`Failed to stage working tree snapshot: ${addAll.stderr.trim()}`)
    }
    const writeTree = await runGitWithEnv(workspaceRoot, ['write-tree'], { GIT_INDEX_FILE: tempIndex })
    if (!writeTree.ok || writeTree.stdout.trim() === '') {
      throw new Error(`Failed to write snapshot tree: ${writeTree.stderr.trim()}`)
    }
    const treeSha = writeTree.stdout.trim()
    const commitRes = await runGit(workspaceRoot, [
      'commit-tree',
      treeSha,
      '-p',
      status.headCommit,
      '-m',
      'counter-fork-snapshot',
    ])
    if (!commitRes.ok || commitRes.stdout.trim() === '') {
      throw new Error(`Failed to create snapshot commit: ${commitRes.stderr.trim()}`)
    }
    return {
      snapshotCommit: commitRes.stdout.trim(),
      baseHeadCommit: status.headCommit,
      hasDirtyState: true,
      dirtyPaths: status.dirtyPaths,
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Integrate incremental patches extracted relative to a {@link WorkingTreeSnapshot} commit.
 * Unrelated pre-existing dirty files remain untouched; if two branches collide on the same file
 * or a patch fails to apply cleanly, all patches are preserved to disk without partial overwrites.
 * @param workspaceRoot - Target user Git workspace root.
 * @param patches - Incremental branch patches extracted against the snapshot commit.
 * @param preserveDir - Optional directory for saving conflict `.patch` artifacts.
 * @param blockReason - Preserve the batch without merging if a branch failed or exceeded scope.
 * @param signal - Cancellation stops an active apply and preserves patches for inspection.
 * @returns Structured patch integration result.
 */
export async function integrateSnapshotPatchesSafely(
  workspaceRoot: string,
  patches: readonly ExtractedBranchPatch[],
  preserveDir?: string,
  blockReason?: string,
  signal?: AbortSignal,
): Promise<PatchIntegrationResult> {
  const nonEmpty = patches.filter(p => p.patch.trim() !== '')
  if (nonEmpty.length === 0) {
    return {
      ok: true,
      appliedBranchIds: [],
      conflictBranchIds: [],
      dirtyConflictPaths: [],
      preservedPatchFiles: [],
      message: 'No file changes produced by parallel fork branches.',
    }
  }

  const preserveAll = (): string[] => {
    const outDir = preserveDir ?? join(tmpdir(), `counter-fork-conflicts-${randomUUID().slice(0, 8)}`)
    mkdirSync(outDir, { recursive: true, mode: 0o700 })
    const saved: string[] = []
    for (const item of nonEmpty) {
      const safeName = `${String(saved.length)}-${item.branchId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 80)}`
      const file = join(outDir, `${safeName}.patch`)
      writeFileSync(file, item.patch, { mode: 0o600 })
      saved.push(file)
    }
    return saved
  }

  const blocked = blockReason ?? (nonEmpty.some(p => p.outOfScopeFiles.length > 0)
    ? 'A branch changed files outside its declared scope.' : undefined)
  if (blocked !== undefined) {
    return {
      ok: false,
      appliedBranchIds: [],
      conflictBranchIds: nonEmpty.map(p => p.branchId),
      dirtyConflictPaths: [],
      preservedPatchFiles: preserveAll(),
      message: blocked,
    }
  }

  // Detect cross-branch file collisions before touching the user workspace.
  const seenFiles = new Map<string, string>()
  const conflictBranches = new Set<string>()
  for (const item of nonEmpty) {
    for (const file of item.touchedFiles) {
      const owner = seenFiles.get(file)
      if (owner !== undefined && owner !== item.branchId) {
        conflictBranches.add(owner)
        conflictBranches.add(item.branchId)
      } else {
        seenFiles.set(file, item.branchId)
      }
    }
  }
  if (conflictBranches.size > 0) {
    const preservedPatchFiles = preserveAll()
    return {
      ok: false,
      appliedBranchIds: [],
      conflictBranchIds: [...conflictBranches],
      dirtyConflictPaths: [],
      preservedPatchFiles,
      message:
        `Parallel fork branches touched the same file(s) (${[...conflictBranches].join(', ')}); `
        + `preserved ${String(preservedPatchFiles.length)} patch file(s) without overwriting the workspace.`,
    }
  }

  const checkDir = join(tmpdir(), `counter-snap-apply-${randomUUID().slice(0, 8)}`)
  mkdirSync(checkDir, { recursive: true, mode: 0o700 })
  const tempPatchFiles: { readonly branchId: string; readonly filePath: string }[] = []
  try {
    for (const item of nonEmpty) {
      const filePath = join(checkDir, `${String(tempPatchFiles.length)}.patch`)
      writeFileSync(filePath, item.patch, { mode: 0o600 })
      tempPatchFiles.push({ branchId: item.branchId, filePath })
      const check = await runGit(workspaceRoot, ['apply', '--check', '--whitespace=nowarn', filePath])
      if (!check.ok) {
        conflictBranches.add(item.branchId)
      }
    }

    if (conflictBranches.size > 0) {
      const preservedPatchFiles = preserveAll()
      return {
        ok: false,
        appliedBranchIds: [],
        conflictBranchIds: [...conflictBranches],
        dirtyConflictPaths: [],
        preservedPatchFiles,
        message:
          `Snapshot patch dry-run failed for branch(es): ${[...conflictBranches].join(', ')}. `
          + `Preserved ${String(preservedPatchFiles.length)} patch file(s); workspace left unchanged.`,
      }
    }

    // A single git apply avoids leaving the first branch applied if a later patch fails.
    const appliedBranchIds = tempPatchFiles.map(entry => entry.branchId)
    const started = !signal?.aborted
    const apply = started
      ? await runGit(workspaceRoot, ['apply', '--whitespace=nowarn', ...tempPatchFiles.map(entry => entry.filePath)], 15_000, signal)
      : { ok: false, stderr: 'Cancelled before merge' }
    if (signal?.aborted) {
      return {
        ok: false,
        interrupted: started,
        appliedBranchIds: apply.ok ? appliedBranchIds : [],
        conflictBranchIds: [],
        dirtyConflictPaths: [],
        preservedPatchFiles: preserveAll(),
        message: started ? 'Permission changed during git apply. Inspect the working tree before retrying.' : 'Cancelled before merge.',
      }
    }
    if (!apply.ok) {
      return {
        ok: false,
        appliedBranchIds: [],
        conflictBranchIds: appliedBranchIds,
        dirtyConflictPaths: [],
        preservedPatchFiles: preserveAll(),
        message: `Snapshot merge stopped: ${apply.stderr.trim()}. Patches preserved.`,
      }
    }

    return {
      ok: true,
      appliedBranchIds,
      conflictBranchIds: [],
      dirtyConflictPaths: [],
      preservedPatchFiles: [],
      message: `Merged ${String(appliedBranchIds.length)} parallel fork patch(es) cleanly.`,
    }
  } finally {
    rmSync(checkDir, { recursive: true, force: true })
  }
}

/**
 * Create a detached temporary Git worktree anchored to `baseCommit` for one isolated write branch.
 * @param workspaceRoot - Host Git workspace path.
 * @param branchId - Logical parallel branch identifier.
 * @param baseCommit - Verified `HEAD` commit hash.
 * @returns Live handle with deterministic `cleanup()`.
 */
export async function createIsolatedWorktree(
  workspaceRoot: string,
  branchId: string,
  baseCommit: string,
): Promise<IsolatedWorktreeHandle> {
  const slug = branchId.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').slice(0, 24) || 'branch'
  const repoHash = createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 8)
  const worktreePath = join(tmpdir(), `counter-wt-${repoHash}-${slug}-${randomUUID().slice(0, 8)}`)

  const added = await runGit(workspaceRoot, ['worktree', 'add', '--detach', worktreePath, baseCommit])
  if (!added.ok) {
    throw new Error(`Failed to create isolated git worktree for "${branchId}": ${added.stderr.trim()}`)
  }

  let cleaned = false
  return {
    branchId,
    worktreePath,
    baseCommit,
    async cleanup(): Promise<void> {
      if (cleaned) return
      cleaned = true
      await runGit(workspaceRoot, ['worktree', 'remove', '--force', worktreePath])
      if (existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true })
      }
    },
  }
}

/**
 * Extract a unified patch (including newly created files) from a temporary isolated worktree
 * and verify whether every touched file stayed within its declared `writeScope`.
 * @param worktreePath - Isolated worktree directory.
 * @param baseCommit - Baseline commit hash.
 * @param branchId - Logical branch identifier.
 * @param writeScope - Declared allowed workspace-relative write paths.
 * @returns Extracted patch text, touched paths, and any out-of-scope file paths.
 */
export async function extractWorktreePatch(
  worktreePath: string,
  baseCommit: string,
  branchId: string,
  writeScope: readonly string[],
): Promise<ExtractedBranchPatch> {
  // Stage all modifications inside the temporary isolated worktree only (never touches user workspace).
  const stage = await runGit(worktreePath, ['add', '-A'])
  if (!stage.ok) throw new Error(`Failed staging branch ${branchId}: ${stage.stderr}`)
  // Include both sides of a rename so moving a file outside writeScope cannot
  // hide the deletion. NUL delimiters preserve Unicode, whitespace and newlines.
  const args = ['diff', '--cached', '--no-renames', '--no-ext-diff']
  const namesRes = await runGit(worktreePath, [...args, '--name-only', '-z', baseCommit])
  if (!namesRes.ok) throw new Error(`Cannot list branch changes: ${namesRes.stderr}`)
  const touchedFiles = namesRes.stdout.split('\0').filter(Boolean)
  const normalizedScopes = writeScope.map(normalizeScopePath)
  const outOfScopeFiles = normalizedScopes.length === 0
    ? []
    : touchedFiles.filter(file => !normalizedScopes.some(scope =>
      scope === '.' || file === scope || file.startsWith(`${scope}/`),
    ))

  const diffRes = await runGit(worktreePath, [...args, '--binary', baseCommit])
  if (!diffRes.ok) throw new Error(`Cannot extract branch patch: ${diffRes.stderr}`)
  const patch = diffRes.stdout

  return {
    branchId,
    patch,
    touchedFiles,
    outOfScopeFiles,
  }
}

/**
 * Integrate extracted branch patches into `workspaceRoot` without ever resetting or overwriting
 * uncommitted user edits (R09). If any patch conflicts with uncommitted user edits or fails a
 * clean dry-run check, ALL patches are preserved to disk and the user's working tree stays untouched.
 * @param workspaceRoot - Target user Git workspace root.
 * @param patches - Ordered branch patches to integrate.
 * @param preserveDir - Directory where conflict patch artifacts should be saved when integration stops.
 * @returns Structured integration result naming applied branches, conflicts, and preserved patch files.
 */
export async function integratePatchesSafely(
  workspaceRoot: string,
  patches: readonly ExtractedBranchPatch[],
  preserveDir?: string,
  signal?: AbortSignal,
): Promise<PatchIntegrationResult> {
  const nonEmpty = patches.filter(p => p.patch.trim() !== '')
  if (nonEmpty.length === 0) {
    return {
      ok: true,
      appliedBranchIds: [],
      conflictBranchIds: [],
      dirtyConflictPaths: [],
      preservedPatchFiles: [],
      message: 'No file changes produced by parallel branches.',
    }
  }

  const preserveAll = (): string[] => {
    const outDir = preserveDir ?? join(tmpdir(), `counter-patches-${randomUUID().slice(0, 8)}`)
    mkdirSync(outDir, { recursive: true, mode: 0o700 })
    const saved: string[] = []
    for (const item of nonEmpty) {
      const safeName = item.branchId.replace(/[^a-z0-9_-]+/giu, '-')
      const file = join(outDir, `${safeName}.patch`)
      writeFileSync(file, item.patch, { mode: 0o600 })
      saved.push(file)
    }
    return saved
  }

  // 1. Protect uncommitted user edits: abort integration if any patch touches a dirty file (R09).
  const currentGit = await inspectGitWorkspace(workspaceRoot)
  const dirtyConflictPaths: string[] = []
  const conflictBranches = new Set<string>()
  for (const item of nonEmpty) {
    for (const touched of item.touchedFiles) {
      if (currentGit.dirtyPaths.some(dirty => pathsOverlap(dirty, touched))) {
        dirtyConflictPaths.push(touched)
        conflictBranches.add(item.branchId)
      }
    }
  }
  if (dirtyConflictPaths.length > 0) {
    const preservedPatchFiles = preserveAll()
    return {
      ok: false,
      appliedBranchIds: [],
      conflictBranchIds: [...conflictBranches],
      dirtyConflictPaths: [...new Set(dirtyConflictPaths)],
      preservedPatchFiles,
      message:
        `Integration halted to protect uncommitted user edits on: ${[...new Set(dirtyConflictPaths)].join(', ')}. `
        + `Preserved ${String(preservedPatchFiles.length)} branch patch(es) without modifying your working tree.`,
    }
  }

  // All writers share the same collision checks, cancellable batch apply and recovery path.
  return integrateSnapshotPatchesSafely(workspaceRoot, nonEmpty, preserveDir, undefined, signal)
}
