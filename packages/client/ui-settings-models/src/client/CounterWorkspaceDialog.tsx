/**
 * Unified P8 Create / Edit Multi-Folder Workspace Dialog (`counter-ui-root` + shadcn/ui Dialog).
 * Follows Counter's Quiet Instrument design language (`.counter/p8-design.md`):
 * warm paper / graphite surface, generous spacing, single hairline-divided source folder list,
 * inline optional `@alias` input before each folder name, primary designation, and native OS
 * multi-folder selection.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Folder,
  FolderOpen,
  Monitor,
  Plus,
  X,
  cn,
} from '@counter/ui/client'
import type { ModelsKey } from './locales.ts'

export const COUNTER_REQUEST_ADD_WORKSPACE_EVENT = 'counter:request-add-workspace'
export const COUNTER_REQUEST_EDIT_WORKSPACE_EVENT = 'counter:request-edit-workspace'
export const COUNTER_WORKSPACE_FOLDERS_CHANGED_EVENT = 'counter:workspace-folders-changed'

export interface EditWorkspaceEventDetail {
  readonly workspaceId: string
  readonly path: string
  readonly displayTitle: string
}

interface FolderDraft {
  readonly path: string
  readonly alias: string
  readonly primary: boolean
  readonly access: 'read-only' | 'read-write'
}

interface StoredFolderEntry {
  readonly path: string
  readonly alias?: string
  readonly primary: boolean
  readonly access: 'read-only' | 'read-write'
}

export interface CounterWorkspaceDialogProps {
  readonly translate: (key: ModelsKey) => string
  readonly onWorkspaceCreated?: (workspaceId: string) => void
}

function folderBasename(dirPath: string): string {
  const parts = dirPath.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? dirPath
}

export function CounterWorkspaceDialog({
  translate,
  onWorkspaceCreated,
}: CounterWorkspaceDialogProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'create' | 'edit'>('create')
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [titleTouched, setTitleTouched] = useState(false)
  const [folders, setFolders] = useState<readonly FolderDraft[]>([])
  const loadId = useRef(0)
  const revision = useRef(0)
  const [foldersReady, setFoldersReady] = useState(true)
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const openCreate = useCallback((): void => {
    loadId.current++
    setFoldersReady(true)
    setMode('create')
    setWorkspaceId(null)
    setTitle('')
    setTitleTouched(false)
    setFolders([])
    setError(null)
    setOpen(true)
  }, [])

  const openEdit = useCallback(async (detail: EditWorkspaceEventDetail): Promise<void> => {
    const requestId = ++loadId.current
    setFoldersReady(false)
    setMode('edit')
    setWorkspaceId(detail.workspaceId)
    setTitle(detail.displayTitle)
    setTitleTouched(true)
    setError(null)
    setFolders([])
    setOpen(true)

    try {
      const res = await fetch('/api/counter/workspaces/folders', {
        headers: { accept: 'application/json' },
      })
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean
        revisions?: Record<string, number>
        byWorkspaceId?: Record<string, readonly StoredFolderEntry[]>
      } | null
      if (loadId.current !== requestId) return
      if (!res.ok || payload?.ok !== true || !payload.byWorkspaceId) throw new Error(translate('wsDialogLoadFailed'))
      revision.current = payload.revisions?.[detail.workspaceId] ?? 0
      const stored = payload.byWorkspaceId[detail.workspaceId]
      if (stored !== undefined && stored.length > 0) {
        setFolders(stored.map((item, idx) => ({
          path: item.path,
          alias: item.alias ?? '',
          primary: item.primary || (idx === 0 && !stored.some(s => s.primary)),
          access: item.primary ? 'read-write' : (item.access === 'read-write' ? 'read-write' : 'read-only'),
        })))
      } else {
        setFolders([{ path: detail.path, alias: '', primary: true, access: 'read-write' }])
      }
      setFoldersReady(true)
    } catch {
      if (loadId.current === requestId) setError(translate('wsDialogLoadFailed'))
    }
  }, [translate])

  useEffect(() => {
    const onRequestAdd = (event: Event): void => {
      event.preventDefault()
      openCreate()
    }
    const onRequestEdit = (event: Event): void => {
      const detail = (event as CustomEvent<EditWorkspaceEventDetail>).detail
      if (!detail.workspaceId || !detail.path) return
      event.preventDefault()
      void openEdit(detail)
    }
    window.addEventListener(COUNTER_REQUEST_ADD_WORKSPACE_EVENT, onRequestAdd)
    window.addEventListener(COUNTER_REQUEST_EDIT_WORKSPACE_EVENT, onRequestEdit)
    return () => {
      window.removeEventListener(COUNTER_REQUEST_ADD_WORKSPACE_EVENT, onRequestAdd)
      window.removeEventListener(COUNTER_REQUEST_EDIT_WORKSPACE_EVENT, onRequestEdit)
    }
  }, [openCreate, openEdit])

  const handleAddFolders = async (): Promise<void> => {
    setPicking(true)
    setError(null)
    try {
      const res = await fetch('/api/counter/session-mounts/pick-directories', {
        method: 'POST',
        headers: { accept: 'application/json' },
      })
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean
        paths?: unknown
        error?: string
      } | null
      if (!res.ok || payload?.ok !== true) {
        setError(payload?.error ?? `HTTP ${String(res.status)}`)
        return
      }
      const picked = Array.isArray(payload.paths)
        ? payload.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        : []
      if (picked.length === 0) return

      setFolders((prev) => {
        const existingPaths = new Set(prev.map(item => item.path))
        const appended: FolderDraft[] = []
        for (const dirPath of picked) {
          if (existingPaths.has(dirPath)) continue
          existingPaths.add(dirPath)
          const isFirst = prev.length === 0 && appended.length === 0
          appended.push({
            path: dirPath,
            alias: '',
            primary: isFirst,
            access: 'read-write',
          })
        }
        const next = [...prev, ...appended]
        if (!titleTouched && title.trim() === '' && next[0] !== undefined) {
          setTitle(folderBasename(next[0].path))
        }
        return next
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPicking(false)
    }
  }

  const updateAlias = (index: number, raw: string): void => {
    const cleaned = raw.replace(/^@+/u, '')
    setError(null)
    setFolders(prev => prev.map((item, idx) => (idx === index ? { ...item, alias: cleaned } : item)))
  }

  const setPrimary = (index: number): void => {
    if (folders[index]?.access === 'read-only') {
      setError(translate('wsDialogPrimaryNeedsWrite'))
      return
    }
    setError(null)
    setFolders((prev) => {
      const chosen = prev[index]
      if (chosen === undefined) return prev
      const rest = prev.filter((_, idx) => idx !== index).map(item => ({
        ...item,
        primary: false,
      }))
      return [{ ...chosen, primary: true, access: 'read-write' }, ...rest]
    })
  }

  const setAccess = (index: number, access: FolderDraft['access']): void => {
    setError(null)
    setFolders(prev => prev.map((item, idx) => {
      if (idx !== index || item.primary) return item
      return {
        ...item,
        access,
      }
    }))
  }

  const removeFolder = (index: number): void => {
    if (folders[index]?.primary && folders.length > 1 && !folders.some((f, i) => i !== index && f.access === 'read-write')) {
      setError(translate('wsDialogPrimaryNeedsWrite'))
      return
    }
    setError(null)
    setFolders((prev) => {
      const remaining = prev.filter((_, idx) => idx !== index)
      if (remaining.length > 0 && !remaining.some(item => item.primary)) {
        const next = remaining.find(item => item.access === 'read-write')
        if (!next) return prev
        return [{ ...next, primary: true }, ...remaining.filter(item => item !== next)]
      }
      return remaining
    })
  }

  const handleSubmit = async (): Promise<void> => {
    if (!foldersReady || folders.length === 0 || picking || saving) return
    setSaving(true)
    setError(null)
    try {
      const endpoint = mode === 'create' ? '/api/counter/workspaces/create' : '/api/counter/workspaces/update'
      const method = mode === 'create' ? 'POST' : 'PUT'
      const body = {
        ...mode === 'edit' && workspaceId !== null ? { workspaceId, expectedRevision: revision.current } : {},
        title: title.trim() || folderBasename(folders[0]?.path ?? ''),
        folders: folders.map(item => ({
          path: item.path,
          ...item.alias.trim() === '' ? {} : { alias: item.alias.trim() },
          primary: item.primary,
          access: item.primary ? 'read-write' : item.access,
        })),
      }
      const res = await fetch(endpoint, {
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean
        error?: string
        workspace?: { workspaceId: string }
        folders?: readonly StoredFolderEntry[]
      } | null
      if (!res.ok || payload?.ok !== true) {
        if (res.status === 409) {
          setFoldersReady(false)
          setError(translate('wsDialogConflict'))
        } else setError(payload?.error ?? `HTTP ${String(res.status)}`)
        return
      }
      const savedId = payload.workspace?.workspaceId ?? workspaceId
      window.dispatchEvent(new CustomEvent(COUNTER_WORKSPACE_FOLDERS_CHANGED_EVENT, {
        detail: { workspaceId: savedId, folders: payload.folders ?? [] },
      }))
      setOpen(false)
      if (mode === 'create' && savedId !== null) {
        onWorkspaceCreated?.(savedId)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving) setOpen(next) }}>
      <DialogContent
        className="counter-ui-root sm:max-w-[540px] gap-5 rounded-2xl border border-border bg-card p-6 text-card-foreground shadow-xl"
      >
        <DialogHeader className="space-y-0 pb-1">
          <DialogTitle className="text-[18px] font-semibold tracking-tight text-foreground">
            {mode === 'create' ? translate('wsDialogCreateTitle') : translate('wsDialogEditTitle')}
          </DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          {/* Section 1: Workspace Name */}
          <div className="flex flex-col gap-2">
            <label htmlFor="counter-ws-name" className="text-[13px] font-medium text-foreground">
              {translate('wsDialogNameLabel')}
            </label>
            <div className="flex h-11 items-center rounded-xl border border-border bg-background transition-colors focus-within:border-foreground/35">
              <div className="flex h-full w-11 shrink-0 items-center justify-center border-r border-border/80 text-muted-foreground">
                <Folder className="size-4" aria-hidden="true" />
              </div>
              <input
                id="counter-ws-name"
                type="text"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value)
                  setTitleTouched(true)
                }}
                placeholder={translate('wsDialogNamePlaceholder')}
                className="h-full min-w-0 flex-1 bg-transparent px-3.5 text-sm text-foreground placeholder:text-muted-foreground/70 outline-none"
              />
            </div>
          </div>

          {/* Section 2: Source Folders */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-foreground">
                {translate('wsDialogFoldersLabel')}
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Monitor className="size-3.5" aria-hidden="true" />
                <span>{translate('wsDialogLocalDevice')}</span>
              </span>
            </div>

            {folders.length > 1 && (
              <p className="text-xs leading-5 text-muted-foreground">{translate('wsDialogAccessHint')}</p>
            )}
            {mode === 'edit' && <p className="text-xs text-muted-foreground">{translate('wsDialogPolicyChange')}</p>}
            <div className="overflow-hidden rounded-xl border border-border bg-background divide-y divide-border/70">
              {folders.map((folder, index) => {
                const name = folderBasename(folder.path)
                const writable = folder.primary || folder.access === 'read-write'
                return (
                  <div
                    key={folder.path}
                    className="group flex min-h-12 items-center gap-2.5 px-3.5 py-2 transition-colors hover:bg-muted/25"
                  >
                    <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />

                    {/* Inline optional @alias input before folder name */}
                    <div className="flex h-7 w-[104px] shrink-0 items-center rounded-md border border-border/80 bg-muted/35 px-2 transition-colors focus-within:border-foreground/35 focus-within:bg-background">
                      <span className="select-none font-mono text-xs text-muted-foreground">@</span>
                      <input
                        type="text"
                        value={folder.alias}
                        onChange={(e) => { updateAlias(index, e.target.value) }}
                        aria-label={`${name} ${translate('wsDialogAliasPlaceholder')}`}
                        className="w-full min-w-0 bg-transparent pl-0.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/55 outline-none"
                      />
                    </div>

                    <span
                      className="min-w-0 flex-1 truncate text-sm text-foreground"
                      title={folder.path}
                    >
                      {name}
                    </span>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {folder.primary ? (
                        <span className="inline-flex h-6 items-center rounded-full border border-border bg-muted/50 px-2.5 text-xs text-muted-foreground">
                          {translate('wsDialogPrimary')}
                        </span>
                      ) : (
                        <>
                          <select
                            aria-label={name}
                            value={folder.access}
                            onChange={(event) => { setAccess(index, event.currentTarget.value === 'read-write' ? 'read-write' : 'read-only') }}
                            className={cn(
                              'h-7 cursor-pointer rounded-md border bg-background px-1.5 text-xs focus-visible:ring-2 focus-visible:ring-ring',
                              writable ? 'border-signal/35 text-signal' : 'border-border text-foreground',
                            )}
                          >
                            <option value="read-only">{translate('mountsReadOnly')}</option>
                            <option value="read-write">{translate('mountsReadWrite')}</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => { setPrimary(index) }}
                            className="inline-flex h-6 items-center rounded-full px-2 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 focus:opacity-100"
                          >
                            {translate('wsDialogSetPrimary')}
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        onClick={() => { removeFolder(index) }}
                        aria-label={translate('mountsRemove')}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )
              })}

              <button
                type="button"
                disabled={!foldersReady || picking || saving}
                onClick={() => { void handleAddFolders() }}
                className="flex h-12 w-full items-center gap-2.5 px-3.5 text-left text-sm text-foreground transition-colors hover:bg-muted/40 disabled:opacity-50"
              >
                <span className="relative inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                  <FolderOpen className="size-4" aria-hidden="true" />
                  <Plus className="absolute -right-1 -bottom-0.5 size-2.5" aria-hidden="true" />
                </span>
                <span>{translate('wsDialogAddFolder')}</span>
              </button>
            </div>
          </div>

          {error !== null && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>

        <div className="flex justify-end pt-1">
          <Button
            type="button"
            disabled={!foldersReady || folders.length === 0 || picking || saving}
            onClick={() => { void handleSubmit() }}
            className="h-9 rounded-full px-5 text-sm font-medium"
          >
            {saving
              ? translate('applying')
              : (mode === 'create' ? translate('wsDialogCreateSubmit') : translate('hubSave'))}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
