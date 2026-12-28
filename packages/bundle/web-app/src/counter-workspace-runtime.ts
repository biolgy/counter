/** Project identity stays fixed. Execution roots are selected per operation, never by changing the session cwd. */
import type { Session } from '@deepseek-ai/dsh-session'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CounterRoleContext, CounterRoleBinding } from './counter-role-policy.ts'
import { EMPTY_SESSION_MOUNTS_MANIFEST, isAncestorPath, resolveDirectedWriteTarget, type SessionMountsManifest } from './counter-session-mounts.ts'
import { formatWorkspaceContext, mergeWorkspaceFoldersIntoSessionMounts, type WorkspaceFolderEntry } from './counter-workspace-folders.ts'

export type WorkspaceRuntime = ReturnType<typeof projectWorkspace>
export type ResolveExecution = (session: Session, inspectGit?: boolean) => WorkspaceRuntime

/** Capture the latest grants for one operation. A former primary retains its identity, never its old permissions. */
export function projectWorkspace(input: {
  readonly projectRoot: string
  readonly folders: readonly WorkspaceFolderEntry[] | undefined
  readonly own: SessionMountsManifest
  readonly binding: CounterRoleBinding | undefined
  readonly worker: boolean
  readonly inspectGit: boolean
  readonly restricted: boolean
  readonly grantSignal?: AbortSignal
}) {
  const { projectRoot, folders, binding, worker } = input
  const anchor = folders?.find(f => f.path === projectRoot)
  const detached = folders !== undefined && !anchor
  const effective = anchor && !anchor.primary ? folders?.map(f => ({ ...f, primary: f === anchor })) : folders
  const manifest = mergeWorkspaceFoldersIntoSessionMounts(effective, input.own, input.inspectGit)
  const executionRoot = binding?.executionRoot ?? projectRoot
  const assigned = binding?.assignedMount
  const target = assigned && manifest.mounts.find(m => m.mountId === assigned.mountId && m.rootPath === assigned.rootPath)
  const restricted = input.restricted || detached || anchor?.access === 'read-only' || (!!assigned && target?.access !== 'read-write')
  const protectedRoots = new Set(manifest.mounts.filter(m => m.access === 'read-only').map(m => m.rootPath))
  if (restricted) {
    protectedRoots.add(executionRoot)
    protectedRoots.add(projectRoot)
    if (assigned) protectedRoots.add(assigned.rootPath)
    for (const m of manifest.mounts) protectedRoots.add(m.rootPath)
  }
  let context = formatWorkspaceContext(projectRoot, manifest.mounts, anchor?.alias)
  if (worker && binding?.executionRoot && (assigned || manifest.mounts.length)) {
    for (const m of manifest.mounts) if (m.rootPath !== executionRoot) protectedRoots.add(m.rootPath)
    if (!isAncestorPath(projectRoot, executionRoot)) protectedRoots.add(projectRoot)
    context = [
      `Assigned cwd ${JSON.stringify(executionRoot)} (${restricted ? 'read-only, stop edits' : 'only writable workspace root'}). Use relative paths here. Do not delegate.`,
      ...manifest.mounts.map(m => m === target
        ? `@${m.alias} is the assigned repo. Use cwd, including when isolated in a worktree.`
        : `@${m.alias} is reference only via workspace_read.`),
    ].join('\n')
  } else if (restricted) {
    context = ['Read-only session. Do not edit or delegate writes.', ...manifest.mounts.map(m =>
      `@${m.alias} is reference only via workspace_read.`)].join('\n')
  }
  const readOnlyRoots = [...protectedRoots].sort()
  function selectTarget(targetMount?: string) {
    if (restricted) throw new ToolArgsError(['Workspace session is read-only. Check the workspace and session permissions.'])
    if (targetMount !== undefined && (typeof targetMount !== 'string' || !targetMount.trim().replace(/^@/u, ''))) {
      throw new ToolArgsError(['Specify a writable targetMount alias or omit it for the current directory.'])
    }
    if (worker && targetMount !== undefined) throw new ToolArgsError(['Workers must use their assigned cwd. Omit targetMount.'])
    try {
      const selected = resolveDirectedWriteTarget({
        primaryRoot: executionRoot, manifest, inspectGit: input.inspectGit,
        ...targetMount === undefined ? {} : { targetMount },
      })
      const roots = new Set(readOnlyRoots)
      if (selected.kind === 'mount') {
        if (!isAncestorPath(projectRoot, selected.executionRoot)) roots.add(projectRoot)
        for (const m of manifest.mounts) if (m.mountId !== selected.mountId) roots.add(m.rootPath)
      }
      return { ...selected, grantSignal: input.grantSignal, readOnlyRoots: [...roots].sort() }
    } catch (error) {
      throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
    }
  }
  return { projectRoot, executionRoot, manifest, restricted, context, readOnlyRoots, selectTarget, grantSignal: input.grantSignal }
}

/** Resolve an existing directory at launch time, including symlink containment. */
export function resolveCommandCwd(root: string, cwd?: string): string {
  const base = realpathSync(root)
  const path = cwd?.trim() ? resolve(base, cwd) : base
  if (isAncestorPath(base, path)) {
    const canonical = realpathSync(path)
    if (isAncestorPath(base, canonical) && statSync(canonical).isDirectory()) return canonical
  }
  throw new ToolArgsError([`Command cwd "${path}" escapes workspace root or is not a directory.`])
}

export const commandTargetParameter = {
  type: 'string',
  description: 'Optional writable workspace alias for this operation, e.g. "api". Use relative paths there. Workers omit this.',
} as const

/** Pin a pipeline to the selected identity. Re-read grants before each process spawn. */
export function selectCommandTarget(
  session: Session, role: CounterRoleContext, resolveWorkspace: ResolveExecution | undefined, targetMount?: string,
) {
  if (targetMount !== undefined && (role.binding?.verificationOnly || !role.role?.tools.includes('shell'))) {
    throw new ToolArgsError(['This role cannot select a shell execution target.'])
  }
  const current = () => (resolveWorkspace?.(session) ?? projectWorkspace({
    projectRoot: role.projectRoot, binding: role.binding, worker: session.header.origin === 'subagent',
    folders: undefined, own: EMPTY_SESSION_MOUNTS_MANIFEST, inspectGit: false, restricted: false,
  })).selectTarget(targetMount)
  const target = current()
  return {
    ...target,
    revalidate() {
      target.grantSignal?.throwIfAborted()
      const next = current()
      if (target.mountId !== next.mountId || target.executionRoot !== next.executionRoot) {
        throw new ToolArgsError(['Workspace target changed. Start a new command.'])
      }
      return next
    },
  }
}
