/** Version-addressed desktop design studio with isolated previews and pinned annotations. */
import { bindDesignPreviewTheme } from './design-preview-theme.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  Dialog, DialogContent, DialogDescription, DialogTitle, Layers, Monitor, Tablet, Smartphone, Columns2, Eye, EyeOff, Trash2, Textarea,
  Badge,
  Button,
  Card,
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  ToggleGroup,
  ToggleGroupItem,
} from '@counter/ui/client'
import { COUNTER_CONFIRM_DESIGN_EVENT, COUNTER_OPEN_DESIGN_EVENT, openCounterDesignDetail, takePendingDesign } from './CounterDesignCard.tsx'
import { en } from './locales.ts'

/** Tab kind and stable key for registering UI Design in `ctx.sidebarRightTabs`. */
export const COUNTER_DESIGN_KIND = 'design'
export const COUNTER_DESIGN_TAB_ID = '@counter/sidebar-design'

type DesignMode = 'style' | 'page' | 'motion'
type ViewportKind = 'desktop' | 'tablet' | 'mobile'
type InteractionMode = 'interact' | 'annotate'

interface DesignDraftDto {
  readonly projectId: string
  readonly id: string
  readonly title: string
  readonly mode: DesignMode
  readonly ownerRoleId: string
  readonly latestVersion: number
  readonly confirmedVersion: number | null
  readonly updatedAt: string
}

interface DesignDraftListItemDto {
  readonly draft: DesignDraftDto
  readonly latestReadyVersion: number | null
  readonly latestSummary: string
  readonly latestBuildStatus: 'ready' | 'error' | null
  readonly draftAnnotationCount: number
  readonly openAnnotationCount: number
}

interface DesignVersionSummaryDto {
  readonly version: number
  readonly summary: string
  readonly states: readonly string[]
  readonly constraints: readonly string[]
  readonly buildStatus: 'ready' | 'error'
  readonly buildError: string | null
  readonly hash: string
  readonly authorRoleId: string
  readonly taskReferenced: boolean
  readonly confirmed: boolean
  readonly createdAt: string
}

interface DesignAnnotationDto {
  readonly id: string
  readonly targetVersion: number
  readonly pinNumber: number
  readonly stableId: string
  readonly elementLabel: string
  readonly domPath: string
  readonly relX: number
  readonly relY: number
  readonly relW: number
  readonly relH: number
  readonly comment: string
  readonly status: 'draft' | 'submitted' | 'resolved' | 'retarget_needed'
  readonly resolvedInVersion: number | null
}

interface DesignDetailDto {
  readonly draft: DesignDraftDto
  readonly latestReadyVersion: number | null
  readonly versions: readonly DesignVersionSummaryDto[]
  readonly annotations: readonly DesignAnnotationDto[]
}

interface PreviewResponseDto {
  readonly key?: string
  readonly ok: boolean
  readonly requestedVersion?: number
  readonly renderedVersion?: number
  readonly buildStatus?: 'ready' | 'error'
  readonly buildError?: string | null
  readonly html?: string | null
  readonly error?: string
}

interface PendingPinDraft {
  readonly mode: 'create' | 'edit'
  readonly annotationId?: string
  readonly pinNumber: number
  readonly stableId: string
  readonly elementLabel: string
  readonly domPath: string
  readonly relX: number
  readonly relY: number
  readonly relW: number
  readonly relH: number
  readonly initialComment: string
}

/** Props passed by the right-sidebar tab slot runtime. */
export interface CounterDesignPanelProps {
  readonly sessionId?: string
  readonly useSessions?: (selector: (state: unknown) => unknown) => unknown
  readonly t?: (key: keyof typeof en) => string
}

function defaultTranslate(key: keyof typeof en): string {
  return en[key]
}

function selectWorkspaceRoot(state: unknown, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || typeof state !== 'object' || state === null) return undefined
  const rec = state as Record<string, unknown>
  const byId = rec['byId'] ?? rec['sessions']
  if (typeof byId === 'object' && byId !== null) {
    const entry = (byId as Record<string, unknown>)[sessionId]
    if (typeof entry === 'object' && entry !== null) {
      const e = entry as Record<string, unknown>
      const pv = e['projectionValues']
      if (typeof pv === 'object' && pv !== null) {
        const wd = (pv as Record<string, unknown>)['workingDirectory']
        if (typeof wd === 'string' && wd !== '') return wd
      }
      if (typeof e['cwd'] === 'string' && e['cwd'] !== '') return e['cwd']
      if (typeof e['workingDirectory'] === 'string' && e['workingDirectory'] !== '') return e['workingDirectory']
    }
  }
  return undefined
}

/** Compact geometric icon for the UI Design right-sidebar tab & guide entry. */
export function CounterDesignIcon({ className }: { readonly className?: string }): ReactNode {
  return <Layers className={cn('size-4 shrink-0', className)} />
}

/** Tab chip title rendered in `sidebar.right.pane.tab.title` with right breathing room before `×`. */
export function CounterDesignTabTitle({ t = defaultTranslate }: { readonly t?: (key: keyof typeof en) => string }): ReactNode {
  return (
    <>
      <CounterDesignIcon className="size-3.5 shrink-0" />
      <span className="pr-5">{t('designTabTitle')}</span>
    </>
  )
}

/**
 * Keep the originating workspace mounted while inspecting a project-scoped design.
 * @param props - Active project, retained Main session, translations and draft bridge.
 * @returns A modal workbench with focus restoration on dismiss.
 */
export function DesignStudio({ root, sessionId, t, request }: {
  root: string
  sessionId: string
  t: typeof defaultTranslate
  request: (text: string) => boolean
}): ReactNode {
  const [selection, select] = useState<ReturnType<typeof takePendingDesign>>()
  const origin = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const open = (): void => {
      const target = takePendingDesign()
      if (!target || (target.projectRoot && target.projectRoot !== root)) return
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      select(target)
    }
    open()
    window.addEventListener(COUNTER_OPEN_DESIGN_EVENT, open)
    const onQuickConfirm = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ designId?: string; version?: number; hash?: string; projectRoot?: string } | null>
      ).detail
      if (!detail?.designId || detail.version === undefined) return
      if (detail.projectRoot && detail.projectRoot !== root) return
      const payload: Record<string, unknown> = {
        designId: detail.designId,
        version: detail.version,
        ...detail.hash === undefined ? {} : { hash: detail.hash },
      }
      request(t('designConfirmText') + '\n' + JSON.stringify(payload))
    }
    window.addEventListener(COUNTER_CONFIRM_DESIGN_EVENT, onQuickConfirm)
    return () => {
      window.removeEventListener(COUNTER_OPEN_DESIGN_EVENT, open)
      window.removeEventListener(COUNTER_CONFIRM_DESIGN_EVENT, onQuickConfirm)
    }
  }, [root, request, t])
  return <Dialog open={!!selection} onOpenChange={(open) => { if (!open) select(undefined) }}>
    <DialogContent data-design-studio="" closeLabel={t('close')} className="counter-ui-root flex h-[94dvh] w-[96vw] max-w-none flex-col gap-0 overflow-hidden rounded-2xl bg-background p-0 sm:max-w-none"
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        origin.current?.focus({ preventScroll: true })
        requestAnimationFrame(() => { window.dispatchEvent(new Event('counter:design-closed')) })
      }}>
      <DialogTitle className="sr-only">{t('designTabTitle')}</DialogTitle>
      <DialogDescription className="sr-only">{t('designGuideDescription')}</DialogDescription>
      {selection && <DesignWorkspace key={selection.designId + '@' + String(selection.version)} sessionId={sessionId}
        initial={selection} workspaceRoot={root} t={t} request={(text) => {
          if (!request(text)) return false
          origin.current = null
          select(undefined)
          return true
        }} />}
    </DialogContent>
  </Dialog>
}

/**
 * Project library for the existing sidebar entry. Every row opens its own latest version.
 * @param props - Session access and localized labels.
 * @returns A collection of explicitly addressed drafts.
 */
export function CounterDesignLibrary({ sessionId, useSessions, t = defaultTranslate }: CounterDesignPanelProps): ReactNode {
  const root = useSessions?.(state => selectWorkspaceRoot(state, sessionId)) as string | undefined
  const [items, setItems] = useState<readonly DesignDraftListItemDto[]>([])
  useEffect(() => {
    setItems([])
    if (!root) return
    let sequence = 0
    const refresh = (): void => {
      const current = ++sequence
      void fetch('/api/counter/designs?' + new URLSearchParams({ root }).toString()).then(async (response) => {
        const data = await response.json() as { drafts?: DesignDraftListItemDto[] }
        if (current === sequence) setItems(data.drafts ?? [])
      }).catch(() => {})
    }
    refresh()
    const events = typeof EventSource !== 'undefined' ? new EventSource('/api/counter/flow/events') : undefined
    events?.addEventListener('flow-updated', refresh)
    return () => {
      ++sequence
      events?.close()
    }
  }, [root])
  return <div className="counter-ui-transparent h-full w-full min-w-0 overflow-y-auto overflow-x-hidden">
    <div className="flex w-full min-w-0 flex-col px-5 py-4">
      <p className="mb-3 font-mono text-[11px] tracking-wide text-muted-foreground">{items.length ? t('designShowDrafts') : t('designEmptyHint')}</p>
      {items.length > 0 && (
        <div className="flex w-full min-w-0 flex-col divide-y divide-border/50 border-y border-border/50">
          {items.map(({ draft, latestSummary }) => (
            <Button
              key={draft.id}
              variant="ghost"
              className="group h-auto w-full min-w-0 justify-start gap-3 rounded-none bg-transparent px-1 py-3.5 text-left font-normal whitespace-normal shadow-none hover:bg-foreground/[0.03]"
              onClick={() => { openCounterDesignDetail(draft.id, draft.latestVersion, root) }}
            >
              <Layers className="mt-0.5 size-4 shrink-0 self-start text-signal/85" />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="block truncate text-[13.5px] font-medium tracking-[-0.01em] text-foreground">{draft.title}</span>
                <span className="line-clamp-2 break-words text-[12px] leading-relaxed text-muted-foreground">{latestSummary}</span>
              </span>
              <Badge variant="secondary" className="shrink-0 self-start font-mono text-[10.5px] font-normal tabular-nums text-muted-foreground">
                v{draft.latestVersion}
              </Badge>
            </Button>
          ))}
        </div>
      )}
    </div>
  </div>
}

function modeBadgeText(mode: DesignMode, t: (key: keyof typeof en) => string): string {
  if (mode === 'style') return t('designModeStyle')
  if (mode === 'motion') return t('designModeMotion')
  return t('designModePage')
}

/** Right-sidebar UI Design detail & Figure-1 multi-pin annotation panel. */
export function CounterDesignPanel({
  sessionId,
  useSessions,
  t = defaultTranslate,
}: CounterDesignPanelProps): ReactNode {
  const workspaceRoot = useSessions?.(state => selectWorkspaceRoot(state, sessionId)) as string | undefined

  return <DesignWorkspace key={workspaceRoot} sessionId={sessionId} workspaceRoot={workspaceRoot} t={t} />
}

function DesignWorkspace({ sessionId, workspaceRoot, t, initial, request }: {
  initial?: ReturnType<typeof takePendingDesign>
  request?: (text: string) => boolean
  sessionId: string | undefined
  workspaceRoot: string | undefined
  t: typeof defaultTranslate
}): ReactNode {
  const [drafts, setDrafts] = useState<readonly DesignDraftListItemDto[]>([])
  const [selectedDesignId, setSelectedDesignId] = useState(initial?.designId ?? '')
  const [missing, setMissing] = useState(false)
  const [zoom, setZoom] = useState('fit')
  const [reference, setReference] = useState<number>()
  const [confirm, setConfirm] = useState<'restore' | 'clear'>()
  const [working, setWorking] = useState(false)
  const surface = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [loadedDetail, setDetail] = useState<DesignDetailDto | null>(null)
  const detail = loadedDetail?.draft.id === selectedDesignId ? loadedDetail : null
  const [selectedVersion, setSelectedVersion] = useState<number | null>(initial?.version ?? null)
  const [loaded, setPreview] = useState<PreviewResponseDto | null>(null)
  const [compared, setComparePreview] = useState<PreviewResponseDto | null>(null)

  const [viewport, setViewport] = useState<ViewportKind>('desktop')
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('interact')
  const [compareEnabled, setCompareEnabled] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [showPins, setShowPins] = useState(true)

  const [pendingPin, setPendingPin] = useState<PendingPinDraft | null>(null)
  const [pinComment, setPinComment] = useState('')
  const [savingPin, setSavingPin] = useState(false)
  const [submittingBatch, setSubmittingBatch] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const bindMainPreview = useCallback((frame: HTMLIFrameElement | null) => {
    iframeRef.current = frame
    const unbind = bindDesignPreviewTheme(frame)
    return () => {
      unbind?.()
      iframeRef.current = null
    }
  }, [])

  const draftSeq = useRef(0)
  const detailSeq = useRef(0)
  const loadDrafts = useCallback(async (): Promise<void> => {
    const request = ++draftSeq.current
    try {
      const params = new URLSearchParams()
      if (workspaceRoot !== undefined && workspaceRoot !== '') params.set('root', workspaceRoot)
      const res = await fetch(`/api/counter/designs?${params.toString()}`, { cache: 'no-store' })
      if (!res.ok) return
      const payload = (await res.json()) as { ok?: boolean; drafts?: DesignDraftListItemDto[] }
      if (payload.ok !== true || !Array.isArray(payload.drafts)) return
      if (request !== draftSeq.current) return
      const items = payload.drafts
      setDrafts(items)
      setSelectedDesignId(current => current || items[0]?.draft.id || '')
    } catch {
      // Non-fatal: transient network error on local host.
    }
  }, [workspaceRoot])

  const loadDetail = useCallback(async (designId: string): Promise<void> => {
    const request = ++detailSeq.current
    if (designId === '') {
      setDetail(null)
      return
    }
    try {
      const params = new URLSearchParams({ designId })
      if (selectedVersion !== null) params.set('version', String(selectedVersion))
      if (workspaceRoot !== undefined && workspaceRoot !== '') params.set('root', workspaceRoot)
      const res = await fetch(`/api/counter/design?${params.toString()}`, { cache: 'no-store' })
      const payload = (await res.json()) as { ok?: boolean; detail?: DesignDetailDto }
      if (request !== detailSeq.current) return
      if (!res.ok || !payload.ok || payload.detail?.draft.id !== designId
        || (selectedVersion !== null && !payload.detail.versions.some(ver => ver.version === selectedVersion))) {
        setMissing(true)
        return
      }
      setMissing(false)
      setDetail(payload.detail)
      setSelectedVersion(prev => prev ?? payload.detail?.draft.latestVersion ?? null)
    } catch {
      if (request === detailSeq.current) setMissing(true)
    }
  }, [workspaceRoot, selectedVersion])

  const loadPreview = useCallback(async (designId: string, version: number, signal: AbortSignal): Promise<void> => {
    if (designId === '' || version <= 0) return
    try {
      const params = new URLSearchParams({
        designId,
        version: String(version),
        reducedMotion: reducedMotion ? '1' : '0',
      })
      if (workspaceRoot !== undefined && workspaceRoot !== '') params.set('root', workspaceRoot)
      const res = await fetch(`/api/counter/design/preview?${params.toString()}`, { cache: 'no-store', signal })
      if (!res.ok) throw new Error()
      const payload = (await res.json()) as PreviewResponseDto
      if (signal.aborted) return
      setRuntimeError(null)
      if (!payload.ok || (payload.requestedVersion !== undefined && payload.requestedVersion !== version)) throw new Error()
      setPreview({ ...payload, key: designId + '@' + String(version) })
    } catch {
      if (!signal.aborted) setPreview({ ok: false, key: designId + '@' + String(version) })
    }
  }, [reducedMotion, workspaceRoot])

  // Initial load + listen for `CounterDesignCard` open events.
  useEffect(() => {
    void loadDrafts()
    return () => { draftSeq.current++ }
  }, [loadDrafts])

  useEffect(() => {
    if (initial || typeof window === 'undefined') return
    const onOpenDesign = (ev?: Event): void => {
      const d = takePendingDesign()
        ?? (ev as CustomEvent<{ designId?: string; version?: number; projectRoot?: string }> | undefined)?.detail
      if (d?.projectRoot && workspaceRoot && d.projectRoot !== workspaceRoot) return
      if (typeof d?.designId === 'string' && d.designId !== '') {
        setSelectedDesignId(d.designId)
        setSelectedVersion(d.version ?? null)
        setPendingPin(null)
        setStatusNotice(null)
        void loadDrafts()
      }
    }
    onOpenDesign()
    window.addEventListener(COUNTER_OPEN_DESIGN_EVENT, onOpenDesign)
    return () => { window.removeEventListener(COUNTER_OPEN_DESIGN_EVENT, onOpenDesign) }
  }, [initial, loadDrafts, workspaceRoot])

  // Subscribe to Host SSE so newly published versions & revisions update live.
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    const es = new EventSource('/api/counter/flow/events')
    const onUpdated = (ev: MessageEvent): void => {
      try {
        const data = JSON.parse(String(ev.data)) as { reason?: string }
        if (typeof data.reason === 'string' && data.reason.startsWith('design_')) {
          void loadDrafts()
          if (selectedDesignId !== '') void loadDetail(selectedDesignId)
        }
      } catch {
        // Ignore malformed SSE keepalives.
      }
    }
    es.addEventListener('flow-updated', onUpdated)
    return () => {
      es.removeEventListener('flow-updated', onUpdated)
      es.close()
    }
  }, [loadDrafts, loadDetail, selectedDesignId])

  useEffect(() => {
    void loadDetail(selectedDesignId)
    return () => { detailSeq.current++ }
  }, [selectedDesignId, loadDetail])

  const activeVersion = selectedVersion ?? detail?.draft.latestVersion ?? null
  const activeVerMeta = detail?.versions.find(ver => ver.version === activeVersion)
  const identity = selectedDesignId + '@' + String(activeVersion)
  const preview = loaded?.key === identity ? loaded : null
  const activeIdentity = useRef(identity)
  useEffect(() => {
    activeIdentity.current = identity
    setPendingPin(null)
    setPinComment('')
    setInteractionMode('interact')
    setStatusNotice(null)
    setConfirm(undefined)
  }, [identity])
  useEffect(() => {
    const node = surface.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { setWidth(node.clientWidth) })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [!!detail, missing])


  useEffect(() => {
    setPreview(null)
    setRuntimeError(null)
    if (selectedDesignId === '' || activeVersion === null) return
    const controller = new AbortController()
    void loadPreview(selectedDesignId, activeVersion, controller.signal)
    return () => { controller.abort() }
  }, [selectedDesignId, activeVersion, loadPreview])

  // Load previous version when Compare mode is active.
  const compareVersion = useMemo(() => {
    if (!compareEnabled || detail === null || activeVersion === null) return null
    const others = detail.versions.filter(v => v.version !== activeVersion && v.buildStatus === 'ready')
    return others.find(v => v.version === reference)?.version ?? others[0]?.version ?? null
  }, [compareEnabled, detail, activeVersion, reference])

  const compareKey = selectedDesignId + '@' + String(compareVersion)
  const comparePreview = compared?.key === compareKey ? compared : null
  useEffect(() => {
    setComparePreview(null)
    if (compareVersion === null || selectedDesignId === '') {
      return
    }
    let cancelled = false
    const params = new URLSearchParams({
      designId: selectedDesignId,
      version: String(compareVersion),
      reducedMotion: reducedMotion ? '1' : '0',
    })
    if (workspaceRoot !== undefined && workspaceRoot !== '') params.set('root', workspaceRoot)
    void fetch(`/api/counter/design/preview?${params.toString()}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((payload: PreviewResponseDto | null) => {
        if (cancelled) return
        const matches = payload?.html && (!payload.renderedVersion || payload.renderedVersion === compareVersion)
        setComparePreview(matches ? { ...payload, key: compareKey } : { ok: false, key: compareKey })
      })
      .catch(() => { if (!cancelled) setComparePreview({ ok: false, key: compareKey }) })
    return () => { cancelled = true }
  }, [compareKey, compareVersion, selectedDesignId, reducedMotion, workspaceRoot])

  const currentVersionDraftAnnotations = useMemo(() => {
    if (detail === null || activeVersion === null) return []
    return detail.annotations.filter(a => a.targetVersion === activeVersion && a.status === 'draft')
  }, [detail, activeVersion])

  // Sync interact/annotate mode, reduced motion, and Figure-1 numbered pins into the sandboxed iframe.
  const postToIframe = useCallback((message: Record<string, unknown>): void => {
    iframeRef.current?.contentWindow?.postMessage({ channel: 'counter-design-host', ...message }, '*')
  }, [])

  useEffect(() => {
    postToIframe({ type: 'set-mode', mode: interactionMode })
  }, [interactionMode, postToIframe, preview?.html])

  useEffect(() => {
    postToIframe({ type: 'set-reduced-motion', enabled: reducedMotion })
  }, [reducedMotion, postToIframe, preview?.html])

  useEffect(() => {
    const pinDescriptors = currentVersionDraftAnnotations.map(a => ({
      id: a.id,
      pinNumber: a.pinNumber,
      stableId: a.stableId,
      domPath: a.domPath,
      relX: a.relX,
      relY: a.relY,
      active: pendingPin?.annotationId === a.id,
    }))
    postToIframe({ type: 'set-pins', pins: pinDescriptors, showPins })
  }, [currentVersionDraftAnnotations, pendingPin?.annotationId, showPins, postToIframe, preview?.html])

  // Listen to strictly validated `postMessage` events from the sandboxed preview iframe.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onMessage = (ev: MessageEvent): void => {
      if (ev.source !== iframeRef.current?.contentWindow) return
      const msg = ev.data as Record<string, unknown> | null
      if (msg === null || typeof msg !== 'object' || msg['channel'] !== 'counter-design-preview') return
      if (msg['designId'] !== selectedDesignId || msg['version'] !== activeVersion) return
      const type = msg['type']
      if (type === 'runtime-error' && typeof msg['message'] === 'string') {
        setRuntimeError(msg['message'])
        return
      }
      if (runtimeError || pendingPin || !preview?.html || (preview.renderedVersion && preview.renderedVersion !== activeVersion)) return
      if (type === 'select-element' && interactionMode === 'annotate') {
        const nextPinNumber = (currentVersionDraftAnnotations.reduce((m, a) => Math.max(m, a.pinNumber), 0)) + 1
        setPendingPin({
          mode: 'create',
          pinNumber: nextPinNumber,
          stableId: typeof msg['stableId'] === 'string' ? msg['stableId'] : `pin-${String(nextPinNumber)}`,
          elementLabel: typeof msg['elementLabel'] === 'string' ? msg['elementLabel'] : 'Element',
          domPath: typeof msg['domPath'] === 'string' ? msg['domPath'] : '',
          relX: typeof msg['relX'] === 'number' ? msg['relX'] : 0.5,
          relY: typeof msg['relY'] === 'number' ? msg['relY'] : 0.5,
          relW: typeof msg['relW'] === 'number' ? msg['relW'] : 0.1,
          relH: typeof msg['relH'] === 'number' ? msg['relH'] : 0.05,
          initialComment: '',
        })
        setPinComment('')
        return
      }
      if (type === 'pin-click' && typeof msg['annotationId'] === 'string') {
        const found = currentVersionDraftAnnotations.find(a => a.id === msg['annotationId'])
        if (found !== undefined) {
          setPendingPin({
            mode: 'edit',
            annotationId: found.id,
            pinNumber: found.pinNumber,
            stableId: found.stableId,
            elementLabel: found.elementLabel,
            domPath: found.domPath,
            relX: found.relX,
            relY: found.relY,
            relW: found.relW,
            relH: found.relH,
            initialComment: found.comment,
          })
          setPinComment(found.comment)
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [interactionMode, currentVersionDraftAnnotations, selectedDesignId, activeVersion, runtimeError, pendingPin, preview])

  const writePins = async (options: RequestInit): Promise<void> => {
    const response = await fetch('/api/counter/design/annotations', options)
    const body = await response.json() as { ok?: boolean; deleted?: boolean }
    if (!response.ok || !body.ok || body.deleted === false) throw new Error(t('designFailure'))
  }

  const handleSavePin = async (): Promise<void> => {
    if (pendingPin === null || detail === null || activeVersion === null) return
    const trimmed = pinComment.trim()
    if (trimmed === '') return
    setSavingPin(true)
    try {
      if (pendingPin.mode === 'edit' && pendingPin.annotationId !== undefined) {
        await writePins({
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            root: workspaceRoot,
            annotationId: pendingPin.annotationId,
            comment: trimmed,
          }),
        })
      } else {
        await writePins({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            root: workspaceRoot,
            designId: detail.draft.id,
            targetVersion: activeVersion,
            stableId: pendingPin.stableId,
            elementLabel: pendingPin.elementLabel,
            domPath: pendingPin.domPath,
            relX: pendingPin.relX,
            relY: pendingPin.relY,
            relW: pendingPin.relW,
            relH: pendingPin.relH,
            comment: trimmed,
          }),
        })
      }
      if (activeIdentity.current !== identity) return
      setPendingPin(null)
      setPinComment('')
      await loadDetail(detail.draft.id)
    } catch {
      setStatusNotice(t('designFailure'))
    } finally {
      setSavingPin(false)
    }
  }

  const handleDeletePendingPin = async (): Promise<void> => {
    if (pendingPin === null || detail === null) return
    if (pendingPin.mode === 'edit' && pendingPin.annotationId !== undefined) {
      await writePins({
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: workspaceRoot, annotationId: pendingPin.annotationId }),
      })
      await loadDetail(detail.draft.id)
    }
    setPendingPin(null)
    setPinComment('')
  }

  const handleClearAllPins = async (): Promise<void> => {
    if (detail === null || activeVersion === null) return
    await writePins({
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: workspaceRoot, designId: detail.draft.id, targetVersion: activeVersion }),
    })
    setPendingPin(null)
    setPinComment('')
    await loadDetail(detail.draft.id)
  }

  const copyPrompt = async (text: string, success: string): Promise<void> => {
    setStatusNotice(null)
    try {
      await navigator.clipboard.writeText(text)
      setStatusNotice(success)
    } catch {
      setStatusNotice(t('designCopyFailed').replace('{prompt}', () => text))
    }
  }

  const handleSubmitBatch = async (): Promise<void> => {
    if (detail === null || activeVersion === null || currentVersionDraftAnnotations.length === 0) return
    setSubmittingBatch(true)
    setStatusNotice(null)
    try {
      const res = await fetch('/api/counter/design/annotations/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          root: workspaceRoot,
          designId: detail.draft.id,
          targetVersion: activeVersion,
          sessionId, handoffMain: true,
        }),
      })
      const payload = (await res.json()) as {
        ok?: boolean
        route?: 'direct-role' | 'handoff-main-l0'
        batchId?: string
        taskId?: string
        roleName?: string
        l0Title?: string
        packId?: string
        error?: string
      }
      if (!res.ok || payload.ok !== true) {
        setStatusNotice(payload.error ?? t('designFailure'))
        return
      }
      setPendingPin(null)
      setInteractionMode('interact')
      await loadDetail(detail.draft.id)
      if (payload.route === 'direct-role') {
        const displayRole = payload.roleName === 'UI Designer' ? t('flowRoleUiDesigner') : (payload.roleName ?? t('flowRoleUiDesigner'))
        setStatusNotice(t('designDirectDispatched').replace('{role}', displayRole))
      } else {
        send(t('designReviseText'), {
          taskId: payload.taskId, packId: payload.packId, designId: selectedDesignId, deliverable: 'design',
          parentVersion: activeVersion, resolveBatchId: payload.batchId,
        })
      }
    } catch {
      setStatusNotice(t('designFailure'))
    } finally {
      setSubmittingBatch(false)
    }
  }

  const send = (label: string, input: Record<string, unknown>): void => {
    const text = label + '\n' + JSON.stringify(input)
    if (!request?.(text)) void copyPrompt(text, label === t('designConfirmText') ? t('designConfirmCopied') : t('designCopied'))
  }

  const run = async (action: () => Promise<void>): Promise<void> => {
    setWorking(true)
    setConfirm(undefined)
    try {
      await action()
    } catch {
      setStatusNotice(t('designFailure'))
    } finally {
      setWorking(false)
    }
  }

  const restore = async (): Promise<void> => {
    const response = await fetch('/api/counter/design/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: workspaceRoot, designId: selectedDesignId, version: activeVersion,
        expectedVersion: detail?.draft.latestVersion }),
    })
    const body = await response.json() as { ok?: boolean; version?: number }
    if (!response.ok || !body.ok || !body.version) throw new Error()
    if (identity !== activeIdentity.current) return
    setCompareEnabled(false)
    setSelectedVersion(body.version)
    void loadDrafts()
  }

  if (missing) return <div className="grid h-full place-items-center text-sm" role="alert">{t('designMissing')}</div>
  if (drafts.length === 0 || detail === null) {
    return (
      <div className="counter-ui-transparent flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <CounterDesignIcon className="size-7 text-muted-foreground/50" />
        <div className="text-[13px] font-medium text-foreground">{t('designEmptyTitle')}</div>
        <p className="max-w-[260px] text-[12px] leading-relaxed text-muted-foreground">{t('designEmptyHint')}</p>
      </div>
    )
  }

  const busy = savingPin || working || submittingBatch
  const ready = activeVerMeta?.buildStatus === 'ready' && !!preview?.html && !runtimeError
    && (!preview.renderedVersion || preview.renderedVersion === activeVersion)
  const assetRefs = ['design:' + identity]
  const size = { desktop: 1280, tablet: 768, mobile: 390 }[viewport]
  const split = !!compareVersion && width >= 740
  const cell = Math.max(220, (width - 40 - (split ? 20 : 0)) / (split ? 2 : 1))
  const scale = zoom === 'fit' ? Math.min(1, cell / size) : Number(zoom)
  const frameStyle = { width: size, height: String(100 / scale) + '%', zoom: scale }
  const otherVersions = detail.versions.filter(item => item.version !== activeVersion && item.buildStatus === 'ready')


  return (
    <div className="counter-ui-transparent @container relative flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-2 py-3 pr-14 pl-4">
        <Layers className="size-4 shrink-0 text-signal" />
        <Select value={selectedDesignId} disabled={busy || !!pendingPin} onValueChange={(id) => {
          setSelectedDesignId(id)
          setSelectedVersion(null)
          setReference(undefined)
          setCompareEnabled(false)
        }}>
          <SelectTrigger size="sm" aria-label={t('designShowDrafts')} className="w-auto max-w-44 border-none shadow-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {drafts.map(({ draft }) => <SelectItem key={draft.id} value={draft.id}>{draft.title}</SelectItem>)}
          </SelectContent>
        </Select>
        <Badge variant="outline" className="hidden @[560px]:flex">{modeBadgeText(detail.draft.mode, t)}</Badge>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <Select value={String(activeVersion)} disabled={busy || !!pendingPin}
            onValueChange={(value) => { setSelectedVersion(Number(value)) }}>
            <SelectTrigger size="sm" className="w-auto" aria-label={t('designVersion')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {detail.versions.map(ver => <SelectItem key={ver.version} value={String(ver.version)}>
                v{ver.version} {ver.confirmed ? t('designStatusConfirmed') : ver.taskReferenced ? t('designReferencedBadge') : ''}
                {ver.buildStatus === 'error' && t('designStatusError')}
              </SelectItem>)}
            </SelectContent>
          </Select>
          {otherVersions.length > 0 && <Button size="sm" variant={compareEnabled ? 'secondary' : 'ghost'} aria-pressed={compareEnabled}
            onClick={() => { setCompareEnabled(value => !value) }}><Columns2 />{t('designCompare')}</Button>}
          {ready && activeVersion !== detail.draft.latestVersion && <Button size="sm" variant="ghost" disabled={busy || !!pendingPin}
            onClick={() => { setConfirm('restore') }}>{t('designRestore')}</Button>}
        </div>
      </div>
      <Separator />
      {/* Build fallback or runtime error banner */}
      {preview?.buildStatus === 'error' && (
        <div className="border-b border-rose-200/70 bg-rose-50/70 px-3.5 py-2 text-[11.5px] text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
          <div className="font-medium">
            {preview.renderedVersion !== undefined && preview.renderedVersion !== preview.requestedVersion
              ? t('designFallbackBanner')
                .replace('{version}', String(preview.requestedVersion ?? activeVersion ?? 1))
                .replace('{fallback}', String(preview.renderedVersion))
              : t('designStatusError')}
          </div>
          {preview.buildError !== null && preview.buildError !== undefined && (
            <div className="mt-0.5 font-mono text-[11px] opacity-90">{preview.buildError}</div>
          )}
        </div>
      )}
      {runtimeError !== null && (
        <div className="border-b border-amber-200/70 bg-amber-50/70 px-3.5 py-1.5 font-mono text-[11px] text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
          {runtimeError}
        </div>
      )}
      {statusNotice !== null && (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3.5 py-1.5 text-[11.5px] text-foreground">
          <span role="status" className="select-text [overflow-wrap:anywhere]">{statusNotice}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => { setStatusNotice(null) }}>
            {t('close')}
          </Button>
        </div>
      )}

      <div ref={surface} className="relative min-h-0 flex-1 bg-muted/40 bg-[radial-gradient(var(--counter-border)_0.8px,transparent_0.8px)] bg-size-[16px_16px]">
        <div className={cn('grid h-full min-h-0 gap-5 p-5 pb-24 @[680px]:pb-20', compareVersion && (split ? 'grid-cols-2' : 'grid-rows-2'))}>
          {compareVersion && <div className="flex min-h-0 min-w-0 flex-col gap-2">
            <div className="flex h-8 items-center gap-3 text-xs text-muted-foreground">
              <Select value={String(compareVersion)} onValueChange={(value) => { setReference(Number(value)) }}>
                <SelectTrigger size="sm" className="w-auto bg-background" aria-label={t('designBefore')}><SelectValue /></SelectTrigger>
                <SelectContent>{otherVersions.map(ver => <SelectItem key={ver.version} value={String(ver.version)}>
                  {t('designBefore')} · v{ver.version}</SelectItem>)}</SelectContent>
              </Select>
              <span className="truncate">{otherVersions.find(item => item.version === compareVersion)?.summary}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="mx-auto h-full overflow-clip rounded-xl bg-background shadow-md ring-1 ring-border" style={{ width: size * scale }}>
                {comparePreview?.html ? <iframe key={String(compareVersion)} ref={bindDesignPreviewTheme}
                  title={detail.draft.title + ' v' + String(compareVersion)} sandbox="allow-scripts"
                  srcDoc={comparePreview.html} className="block max-w-none border-0 bg-white" style={frameStyle} />
                  : <span role="status">{comparePreview ? t('designFailure') : '…'}</span>}
              </div>
            </div>
          </div>}
          <div className="relative flex min-h-0 min-w-0 flex-col gap-2">
            <div className="flex h-8 items-center gap-3 text-xs text-muted-foreground">
              <Badge className="shrink-0">v{activeVersion}</Badge>
              <span className="truncate">{activeVerMeta?.summary}</span>
              <span className="ml-auto shrink-0 font-mono text-[11px]">{size} px · {Math.round(scale * 100)}%</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="mx-auto h-full overflow-clip rounded-xl bg-background shadow-md ring-1 ring-border" style={{ width: size * scale }}>
                {preview?.html !== null && preview?.html !== undefined ? (
                  <iframe
                    key={identity}
                    ref={bindMainPreview}
                    title={detail.draft.title}
                    sandbox="allow-scripts"
                    srcDoc={preview.html}
                    onLoad={() => {
                      postToIframe({ type: 'set-mode', mode: interactionMode })
                      postToIframe({ type: 'set-reduced-motion', enabled: reducedMotion })
                      postToIframe({
                        type: 'set-pins',
                        pins: currentVersionDraftAnnotations.map(a => ({
                          id: a.id,
                          pinNumber: a.pinNumber,
                          stableId: a.stableId,
                          domPath: a.domPath,
                          relX: a.relX,
                          relY: a.relY,
                          active: pendingPin?.annotationId === a.id,
                        })),
                        showPins,
                      })
                    }}
                    className="block max-w-none border-0 bg-white" style={frameStyle}
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center text-[12px] text-muted-foreground">
                    {preview ? t('designStatusError') : '…'}
                  </div>
                )}
              </div>
            </div>
            {/* Figure-1 floating pin editor bubble */}
            {pendingPin !== null && (
              <div className="motion-safe:animate-in fade-in-0 zoom-in-95 absolute right-2 top-3 z-30 w-[290px] max-w-full duration-150">
                <Card className="gap-2.5 border-border/80 bg-popover p-3 shadow-lg">
                  <div className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                    <Badge className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-signal p-0 font-mono text-[10.5px] font-semibold text-white hover:bg-signal">
                      {pendingPin.pinNumber}
                    </Badge>
                    <span className="truncate font-medium text-foreground">{pendingPin.elementLabel}</span>
                  </div>
                  <Textarea
                    value={pinComment}
                    onChange={(e) => { setPinComment(e.target.value) }}
                    placeholder={t('designPinPlaceholder')}
                    rows={3}
                    autoFocus
                    className="min-h-20 resize-none text-[12.5px] leading-relaxed"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      {pendingPin.mode === 'edit' && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-[11.5px] text-muted-foreground hover:text-destructive"
                          onClick={() => { void run(handleDeletePendingPin) }}
                        >
                          {t('remove')}
                        </Button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2.5 text-[11.5px]"
                        onClick={() => { setPendingPin(null); setPinComment('') }}
                      >
                        {t('designPinCancel')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || pinComment.trim() === ''}
                        className="h-7 rounded-full px-3 text-[11.5px]"
                        onClick={() => { void handleSavePin() }}
                      >
                        {t('designPinSave')}
                      </Button>
                    </div>
                  </div>
                </Card>
              </div>
            )}
          </div>
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-2">
          <Card className="pointer-events-auto flex max-w-full flex-row flex-wrap items-center justify-center gap-1 rounded-2xl bg-card/95 p-1.5 shadow-lg backdrop-blur-xl">
            <ToggleGroup type="single" size="sm" value={viewport} onValueChange={(value) => {
              if (value) setViewport(value as ViewportKind)
            }}>
              {([['desktop', 'designDesktop', Monitor], ['tablet', 'designTablet', Tablet], ['mobile', 'designMobile', Smartphone]] as const)
                .map(([id, text, Icon]) => <ToggleGroupItem key={id} value={id} aria-label={t(text)} title={t(text)}>
                  <Icon />
                </ToggleGroupItem>)}
            </ToggleGroup>
            <Select value={zoom} onValueChange={setZoom}>
              <SelectTrigger size="sm" aria-label={t('designZoom')} className="w-21 border-none shadow-none"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="fit">{t('designFit')}</SelectItem>
                {[50, 75, 100, 125, 150].map(value => <SelectItem key={value} value={String(value / 100)}>{value}%</SelectItem>)}
              </SelectContent>
            </Select>
            <Separator orientation="vertical" className="hidden h-5 @[600px]:block" />
            <ToggleGroup type="single" size="sm" value={interactionMode} disabled={!ready || busy}
              onValueChange={(value) => { if (value) setInteractionMode(value as InteractionMode) }}>
              <ToggleGroupItem value="interact">{t('designModeInteract')}</ToggleGroupItem>
              <ToggleGroupItem value="annotate">{t('designModeAnnotate')}</ToggleGroupItem>
            </ToggleGroup>
            {detail.draft.mode === 'motion' && <>
              <Button size="sm" variant="ghost" onClick={() => { postToIframe({ type: 'replay' }) }}>{t('designReplay')}</Button>
              <Button size="sm" variant={reducedMotion ? 'secondary' : 'ghost'} aria-pressed={reducedMotion}
                onClick={() => { setReducedMotion(value => !value) }}>{t('designReducedMotion')}</Button>
            </>}
            {currentVersionDraftAnnotations.length > 0 && <>
              <Button variant="ghost" size="icon" className="size-8" aria-label={t('designPinToggleShow')} aria-pressed={showPins}
                onClick={() => { setShowPins(value => !value) }}>{showPins ? <Eye /> : <EyeOff />}</Button>
              <Button variant="ghost" size="icon" className="size-8" aria-label={t('designPinClearAll')} disabled={busy}
                onClick={() => { setConfirm('clear') }}><Trash2 /></Button>
              <Button size="sm" disabled={busy || !ready || !!pendingPin} onClick={() => { void handleSubmitBatch() }}>
                {t('designHandoff')} · {currentVersionDraftAnnotations.length}
              </Button>
            </>}
          </Card>
        </div>
      </div>
      <AlertDialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(undefined) }}>
        <AlertDialogContent className="counter-ui-root">
          <AlertDialogHeader>
            <AlertDialogTitle>{t(confirm === 'restore' ? 'designRestore' : 'designPinClearAll')} · v{activeVersion}</AlertDialogTitle>
            <AlertDialogDescription>{confirm === 'restore' ? t('designRestoreHint') : detail.draft.title}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('designPinCancel')}</AlertDialogCancel>
            <Button onClick={() => { void run(confirm === 'restore' ? restore : handleClearAllPins) }}>
              {t(confirm === 'restore' ? 'designRestore' : 'designPinClearAll')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Separator className="bg-border/60" />

      {/* Minimal footer bar: annotation history popover + R01-safe confirm trigger */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[11.5px]">
        <div className="flex min-w-0 items-center gap-2">
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-[11.5px] text-muted-foreground hover:text-foreground">
                {t('designAnnotationsHistory').replace('{count}', String(detail.annotations.length))}
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={8} className="w-[300px] p-0">
              <div className="px-3 py-2 text-[12px] font-medium text-popover-foreground">
                {t('designAnnotationsHistory').replace('{count}', String(detail.annotations.length))}
              </div>
              <Separator className="bg-border/60" />
              <ScrollArea className="max-h-[240px]">
                <div className="flex flex-col divide-y divide-border/50">
                  {detail.annotations.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[11.5px] text-muted-foreground">—</div>
                  ) : detail.annotations.map(ann => (
                    <div key={ann.id} className="px-3 py-2 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-foreground">
                          {`#${String(ann.pinNumber)} · ${ann.elementLabel}`}
                        </span>
                        <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[9.5px] font-normal">
                          {`v${String(ann.targetVersion)} · ${t(({ draft: 'designSaved', submitted: 'designSent', resolved: 'designRevised', retarget_needed: 'designRetarget' } as const)[ann.status])}`}
                        </Badge>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{ann.comment}</p>
                    </div>
                  ))}
                </div>
              </ScrollArea>
            </PopoverContent>
          </Popover>

        </div>
        {ready && !activeVerMeta.confirmed && <Button size="sm" disabled={busy || !!pendingPin || !!currentVersionDraftAnnotations.length}
          onClick={() => { send(t('designConfirmText'), { designId: selectedDesignId, version: activeVersion, hash: activeVerMeta.hash }) }}>
          {t('designConfirmAction')}
        </Button>}
        {ready && activeVerMeta.confirmed && <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="hidden @[600px]:flex">{t('designStatusConfirmed')}</Badge>
          <Button size="sm" variant="outline" onClick={() => { send(t('designReviewText'), { assetRefs, hash: activeVerMeta.hash }) }}>
            {t('designReview')}
          </Button>
          <Button size="sm" onClick={() => { send(t('designImplementText'), { assetRefs, hash: activeVerMeta.hash }) }}>
            {t('designImplement')}
          </Button>
        </div>}
      </div>
    </div>
  )
}
