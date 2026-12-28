/** Counter API and CLI sources, settings, quotas and removal confirmation. */
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Badge,
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel,
  Button,
  Card,
  CardContent,
  Plug,
  Terminal,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@counter/ui/client'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from './slot-contract.ts'
import { deriveKeyRef, PI_AI_ADAPTER_NS, PI_AI_PROFILE_PATH, protocolChoices } from './store.ts'
import type { ModelsSettingsStore, ProviderRow } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import { CounterApiForm, type ApiFormInitialValues, type CounterApiModelEntry } from './CounterApiForm.tsx'
import { CounterCliEditor, CounterCliPanel } from './CounterCliPanel.tsx'
import {
  defaultQuotaConfig,
  fetchModelHubExtrasFromHost,
  loadModelHubExtras, hasAnyExtras,
  persistModelHubExtrasToHost,
  type CliModelSourceConfig,
  type ModelHubExtrasState,
  type QuotaQueryConfig,
} from './counter-model-hub-storage.ts'
import type { en } from './locales.ts'

/** Injected dependencies of {@link ModelsSection} (slot `inject`). */
export interface ModelsSectionInjected {
  controller: ModelsSettingsStore
  hooks: {
    snapshot: ModelsSettingsStore['store']
  }
  operations: ModelsOperations
  schema: SettingsSchemaOperations
  t: (key: keyof typeof en) => string
  onOpenCliBridge?: (commandHint?: string) => void
}

type ModelsChildSlots = 'settings.models.provider-card' | 'settings.models.footer'
type ModelsRenderSlot = PropsRenderSlots<ModelsChildSlots>['renderSlot']

/** Props delivered by the slot outlet. */
export type ModelsSectionProps =
  Partial<InjectFace<ModelsSectionInjected>>
  & PropsRenderSlots<ModelsChildSlots>
  & { readonly close?: () => void }
type ModelsSectionFace = InjectFace<ModelsSectionInjected>

/** Provider identity shared by row actions and confirmation copy. */
export interface ProviderIdentity {
  provider: string
  displayName: string
}

interface EditorTarget extends ProviderIdentity {
  settingsNs: string
  settingsPath: readonly string[]
  credentialRef?: string
}

function readPathValue(root: unknown, path: readonly string[]): Record<string, unknown> | undefined {
  let cursor: unknown = root
  for (const segment of path) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return typeof cursor === 'object' && cursor !== null && !Array.isArray(cursor)
    ? cursor as Record<string, unknown>
    : undefined
}

function parseSavedModels(raw: unknown): CounterApiModelEntry[] {
  if (!Array.isArray(raw)) return []
  const models: CounterApiModelEntry[] = []
  for (const item of raw) {
    if (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>)['id'] === 'string') {
      const rec = item as Record<string, unknown>
      const rawEfforts = rec['reasoningEfforts']
      let reasoningEfforts: false | Readonly<Record<string, string | null>> | undefined
      if (rawEfforts === false) reasoningEfforts = false
      else if (typeof rawEfforts === 'object' && rawEfforts !== null && !Array.isArray(rawEfforts)) {
        reasoningEfforts = rawEfforts as Readonly<Record<string, string | null>>
      }
      const rawInput = rec['input']
      const input = Array.isArray(rawInput)
        ? rawInput.filter((value): value is 'text' | 'image' => value === 'text' || value === 'image')
        : undefined
      models.push({
        ...rec,
        id: rec['id'] as string,
        ...typeof rec['name'] === 'string' ? { name: rec['name'] } : {},
        ...typeof rec['contextWindow'] === 'number' ? { contextWindow: rec['contextWindow'] } : {},
        ...typeof rec['maxTokens'] === 'number' ? { maxTokens: rec['maxTokens'] } : {},
        ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
        ...input === undefined || input.length === 0 ? {} : { input },
      })
    }
  }
  return models
}

function targetOf(row: ProviderRow): EditorTarget {
  const managedRef = deriveKeyRef(row.entry.provider)
  const credentialRef = row.apiKeyEnv === managedRef
    && row.credential?.configured === true
    && row.credential.writable
    ? managedRef
    : undefined
  return {
    provider: row.entry.provider,
    displayName: row.entry.displayName,
    settingsNs: row.entry.settingsNs,
    settingsPath: row.entry.settingsPath,
    ...credentialRef === undefined ? {} : { credentialRef },
  }
}

/** Stable visible and accessible identity for one provider target. */
export function providerTargetLabel(target: ProviderIdentity): string {
  return target.provider === target.displayName
    ? target.provider
    : `${target.displayName} (${target.provider})`
}

/** Replace the one provider placeholder in localized destructive-action copy. */
export function providerCopy(template: string, target: ProviderIdentity): string {
  return template.replace('{provider}', () => providerTargetLabel(target))
}

async function removeProviderProfile(
  operations: ModelsOperations,
  controller: ModelsSettingsStore,
  target: EditorTarget,
): Promise<{ message: string; credentialRemoved: boolean } | undefined> {
  if (target.credentialRef !== undefined) {
    const removed = await operations.removeCredential(target.credentialRef)
    if (removed !== undefined) return { message: removed, credentialRemoved: false }
  }
  const written = await operations.writeSettings(
    target.settingsNs,
    [{ op: 'unset', path: [...target.settingsPath] }],
    undefined,
  )
  if (written.kind !== 'written') return { message: written.message, credentialRemoved: target.credentialRef !== undefined }
  await controller.load()
  return undefined
}

/**
 * Render the Counter Model Hub section.
 * @param props - Slot-delivered injected dependencies.
 * @returns Rendered Model Hub section or `null` while uninjected.
 */
export function ModelsSection(props: ModelsSectionProps): ReactNode {
  const { controller, useSnapshot, operations, schema, t, onOpenCliBridge, close, renderSlot } = props
  if (
    controller === undefined || useSnapshot === undefined || operations === undefined
    || schema === undefined || t === undefined
  ) return null
  const handleOpenCliBridge = onOpenCliBridge === undefined
    ? undefined
    : (commandHint?: string): void => {
      close?.()
      onOpenCliBridge(commandHint)
    }
  const injected: ModelsSectionFace = {
    controller,
    useSnapshot,
    operations,
    schema,
    t,
    ...handleOpenCliBridge === undefined ? {} : { onOpenCliBridge: handleOpenCliBridge },
  }
  return <Loaded injected={injected} renderSlot={renderSlot} />
}

function Loaded({ injected, renderSlot }: { injected: ModelsSectionFace; renderSlot: ModelsRenderSlot }): ReactNode {
  const { controller, operations, schema, t, onOpenCliBridge } = injected
  const state = injected.useSnapshot(value => value)

  const [hasReadySnapshot, setHasReadySnapshot] = useState(state.status === 'ready')
  if (state.status === 'ready' && !hasReadySnapshot) setHasReadySnapshot(true)
  if (state.status === 'error' && hasReadySnapshot) setHasReadySnapshot(false)

  const [editingProvider, setEditingProvider] = useState<string | undefined>(undefined)
  const [editingCliId, setEditingCliId] = useState<string | undefined>(undefined)
  const [deleteTarget, setDeleteTarget] = useState<EditorTarget | undefined>(undefined)
  const [deleting, setDeleting] = useState(false)
  const [deleteFailure, setDeleteFailure] = useState<string | undefined>(undefined)
  const [legacy] = useState(loadModelHubExtras)
  const [extras, setExtras] = useState<ModelHubExtrasState>({ cliSources: [], apiQuotaByProvider: {} })
  const [sync, setSync] = useState<'loading' | 'failed' | 'ready' | 'saving'>('loading')
  const [retryExtras, setRetryExtras] = useState<ModelHubExtrasState>()
  const [hubTab, setHubTab] = useState<'api' | 'cli'>('api')
  // Keep in-progress forms local to this dialog. CLI discovery starts only after its first selection.
  const [visitedCli, setVisitedCli] = useState(false)
  const changeHubTab = useCallback((value: string) => {
    if (value !== 'api' && value !== 'cli') return
    if (value === 'cli') setVisitedCli(true)
    setHubTab(value)
  }, [])

  useEffect(() => {
    if (sync !== 'loading') return
    let cancelled = false
    void fetchModelHubExtrasFromHost().then((loaded) => {
      if (cancelled) return
      if (loaded) setExtras(loaded)
      setSync(loaded ? 'ready' : 'failed')
    })
    return () => { cancelled = true }
  }, [sync])

  const commitExtras = useCallback((next: ModelHubExtrasState): void => {
    setSync('saving')
    void persistModelHubExtrasToHost(next).then((saved) => {
      if (saved) setExtras(saved)
      setRetryExtras(saved ? undefined : next)
      setSync('ready')
    })
  }, [])

  const updateApiQuota = useCallback((provider: string, nextQuota: QuotaQueryConfig): void => {
    const previous = extras.apiQuotaByProvider[provider]
    if (!previous && !nextQuota.enabled) return
    if (JSON.stringify(previous) === JSON.stringify(nextQuota)) return
    commitExtras({
      ...extras,
      apiQuotaByProvider: {
        ...extras.apiQuotaByProvider,
        [provider]: nextQuota,
      },
    })
  }, [commitExtras, extras])

  const upsertCliSource = useCallback((source: CliModelSourceConfig): void => {
    const remaining = extras.cliSources.filter(item => item.id !== source.id)
    commitExtras({
      ...extras,
      cliSources: [...remaining, source],
    })
  }, [commitExtras, extras])

  const removeCliSource = useCallback((id: string): void => {
    commitExtras({
      ...extras,
      cliSources: extras.cliSources.filter(item => item.id !== id),
    })
  }, [commitExtras, extras])

  const closeDelete = useCallback((): void => {
    if (deleting) return
    setDeleteTarget(undefined)
    setDeleteFailure(undefined)
  }, [deleting])

  const confirmDelete = useCallback((): void => {
    if (deleteTarget === undefined || deleting) return
    const snapshot = controller.store.getSnapshot()
    if (!snapshot.writable || snapshot.status !== 'ready') return
    const deletingProvider = deleteTarget.provider
    setDeleting(true)
    setDeleteFailure(undefined)
    void removeProviderProfile(operations, controller, deleteTarget)
      .then((failure) => {
        if (failure !== undefined) {
          if (failure.credentialRemoved) {
            const { credentialRef: _removed, ...remaining } = deleteTarget
            setDeleteTarget(remaining)
            setDeleteFailure(t('deleteKeyRemoved').replace('{reason}', () => failure.message))
            void controller.load()
          } else {
            setDeleteFailure(failure.message)
          }
          return
        }
        if (deletingProvider in extras.apiQuotaByProvider) {
          const rest: Record<string, QuotaQueryConfig> = {}
          for (const [k, v] of Object.entries(extras.apiQuotaByProvider)) {
            if (k !== deletingProvider) rest[k] = v
          }
          commitExtras({ ...extras, apiQuotaByProvider: rest })
        }
        setDeleteTarget(undefined)
      })
      .finally(() => { setDeleting(false) })
  }, [commitExtras, controller, deleteTarget, deleting, extras, operations, t])

  if (state.status === 'idle') void controller.load()
  if (state.status === 'error') {
    const errorText = state.error ?? ''
    return (
      <div className="counter-ui-root flex flex-col gap-3 py-2">
        <p className="text-xs text-destructive">{`${t('loadFailed')}: ${errorText}`}</p>
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => { void controller.load() }}>
          {t('retry')}
        </Button>
      </div>
    )
  }
  if (!hasReadySnapshot && state.status !== 'ready') {
    return (
      <div className="counter-ui-root py-2">
        <h2 className="text-base font-semibold tracking-tight text-foreground">{t('hubTitle')}</h2>
      </div>
    )
  }

  const locked = !state.writable || state.status !== 'ready'
  const readOnly = locked || sync !== 'ready' || retryExtras !== undefined
  const piAi: SettingsNamespaceView | undefined = state.namespaces.get(PI_AI_ADAPTER_NS)
  const protocols = piAi === undefined ? [] : protocolChoices(piAi, PI_AI_PROFILE_PATH, schema)
  const visibleConfigured = state.rows.filter(row => row.configured)
  const totalSources = visibleConfigured.length + extras.cliSources.length

  return (
    <section className="counter-ui-transparent @container flex min-w-0 flex-col gap-7">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-2xl font-semibold tracking-tight">{t('hubTitle')}</h2>
        <Badge variant="secondary" className="tabular-nums">
          {t('hubSourcesCount').replace('{count}', String(totalSources))}
        </Badge>
      </header>
      <div className="flex min-w-0 flex-col gap-4">
        {!state.writable && <p role="status" className="text-sm text-muted-foreground">{t('readOnly')}</p>}
        {state.credentialError !== null && <p role="alert" className="text-sm text-destructive">{state.credentialError}</p>}
        {sync === 'failed' && (
          <div role="alert" className="flex items-center justify-between gap-2 text-sm">
            {t('hubSyncFailed')}
            <Button variant="outline" size="sm" onClick={() => { setSync('loading') }}>{t('retry')}</Button>
          </div>
        )}
        {retryExtras && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
            {t('hubSaveFailed')}
            <Button size="sm" disabled={locked || sync === 'saving'} onClick={() => { commitExtras(retryExtras) }}>{t('retry')}</Button>
            <Button variant="outline" size="sm" disabled={sync === 'saving'} onClick={() => {
              setRetryExtras(undefined)
              setSync('loading')
            }}>{t('cancel')}</Button>
          </div>
        )}
        {!readOnly && !hasAnyExtras(extras) && hasAnyExtras(legacy) && (
          <Button className="self-start" variant="outline" size="sm" onClick={() => { commitExtras(legacy) }}>
            {t('hubImport')}
          </Button>
        )}
        {visibleConfigured.map((row) => {
          const target = targetOf(row)
          const namespace = state.namespaces.get(target.settingsNs)
          if (namespace === undefined) return null
          const open = editingProvider === row.entry.provider
          const credentialConfigured = row.credential?.configured === true
          const credentialMissing = !credentialConfigured
            && row.apiKeyEnv !== undefined
            && row.credential?.configured === false
          const quota = extras.apiQuotaByProvider[row.entry.provider] ?? defaultQuotaConfig()
          const rawProfile = readPathValue(namespace.value, target.settingsPath)
          const initialForm: ApiFormInitialValues = {
            provider: row.entry.provider,
            settingsNs: target.settingsNs,
            settingsPath: target.settingsPath,
            displayName: typeof rawProfile?.['displayName'] === 'string' ? rawProfile['displayName'] : row.entry.displayName,
            protocol: typeof rawProfile?.['api'] === 'string' ? rawProfile['api'] : (protocols[0] ?? 'openai-completions'),
            baseURL: typeof rawProfile?.['baseURL'] === 'string' ? rawProfile['baseURL'] : (row.entry.defaultBaseURL ?? ''),
            ...row.apiKeyEnv === undefined ? {} : { apiKeyEnv: row.apiKeyEnv },
            hasStoredKey: credentialConfigured,
            models: parseSavedModels(rawProfile?.['models']),
            quota,
          }

          return (
            <div
              key={row.entry.provider}
              className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="text-sm font-medium text-foreground truncate">{row.entry.displayName}</span>
                  <Badge variant="outline">{t('hubTabApi')}</Badge>
                  <Badge variant="success" className="tabular-nums">
                    {`${String(initialForm.models.length)} ${t('models')}`}
                  </Badge>
                  {credentialConfigured ? (
                    <Badge variant="secondary">{t('credentialConfigured')}</Badge>
                  ) : null}
                  {!credentialConfigured && credentialMissing ? (
                    <Badge variant="warning">{t('credentialMissing')}</Badge>
                  ) : null}
                  {quota.enabled ? <Badge variant="secondary">{t('hubQuotaBadge')}</Badge> : null}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {open ? null : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={providerCopy(t('editProvider'), target)}
                      disabled={state.status !== 'ready' || sync !== 'ready'}
                      onClick={() => { setEditingProvider(row.entry.provider) }}
                    >
                      {t('edit')}
                    </Button>
                  )}
                  {row.removable ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={providerCopy(t('removeProvider'), target)}
                      className="text-destructive hover:text-destructive"
                      disabled={readOnly}
                      onClick={() => {
                        setDeleteFailure(undefined)
                        setDeleteTarget(target)
                      }}
                    >
                      {t('remove')}
                    </Button>
                  ) : null}
                </div>
              </div>

              {renderSlot('settings.models.provider-card', {
                provider: row.entry, configured: row.configured, keyConfigured: credentialConfigured,
              }, { entryKey: row.adapterNs })}
              {open ? (
                <div className="border-t border-border pt-3">
                  <CounterApiForm
                    key={JSON.stringify([target.settingsNs, target.settingsPath])}
                    keyReadOnly={state.credentialError !== null || (row.credential ?? row.derivedCredential)?.writable === false}
                    initial={initialForm}
                    takenRoutes={state.rows.map(item => item.entry.provider)}
                    protocols={protocols}
                    revision={namespace.revision}
                    operations={operations}
                    readOnly={readOnly}
                    t={t}
                    onCancel={() => { setEditingProvider(undefined) }}
                    onSaved={(provider, _displayName, nextQuota) => {
                      updateApiQuota(provider, nextQuota)
                      setEditingProvider(undefined)
                      void controller.load()
                    }}
                  />
                </div>
              ) : null}
            </div>
          )
        })}

        {extras.cliSources.map((cli) => {
          const open = editingCliId === cli.id
          return (
            <div
              key={cli.id}
              className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-sm font-medium text-foreground truncate">{cli.name}</span>
                  {cli.version !== null ? (
                    <span className="text-[11px] font-mono text-muted-foreground tabular-nums truncate">{cli.version}</span>
                  ) : null}
                  <Badge variant="success" className="tabular-nums">
                    {`${String(cli.models.length)} ${t('models')}`}
                  </Badge>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {open ? null : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={readOnly}
                      onClick={() => {
                        setEditingProvider(undefined)
                        setEditingCliId(cli.id)
                      }}
                    >
                      {t('edit')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    disabled={readOnly}
                    onClick={() => {
                      if (open) setEditingCliId(undefined)
                      removeCliSource(cli.id)
                    }}
                  >
                    {t('remove')}
                  </Button>
                </div>
              </div>

              {open && !readOnly ? (
                <div className="border-t border-border pt-3">
                  <CounterCliEditor
                    initial={cli}
                    t={t}
                    onCancel={() => { setEditingCliId(undefined) }}
                    onSave={(nextCli) => {
                      upsertCliSource(nextCli)
                      setEditingCliId(undefined)
                    }}
                    {...onOpenCliBridge === undefined ? {} : { onOpenCliBridge }}
                  />
                </div>
              ) : null}
            </div>
          )
        })}
        {totalSources > 0 && <Separator />}
        <Tabs className="grid min-w-0 items-start gap-4 @[680px]:grid-cols-[124px_minmax(0,1fr)]"
          value={locked ? 'api' : hubTab} onValueChange={changeHubTab}>
          <TabsList className="w-full @[680px]:sticky @[680px]:top-0">
            <TabsTrigger value="api" className="px-2 data-[state=active]:[&_svg]:text-signal"><Plug />{t('hubTabApi')}</TabsTrigger>
            <TabsTrigger value="cli" disabled={readOnly} className="px-2 data-[state=active]:[&_svg]:text-signal">
              <Terminal />{t('hubTabCli')}</TabsTrigger>
          </TabsList>

          <TabsContent forceMount value="api" className="min-w-0 data-[state=inactive]:hidden">
            <Card className="gap-0 shadow-none"><CardContent className="px-4">
              <CounterApiForm
                takenRoutes={state.rows.map(row => row.entry.provider)}
                protocols={protocols}
                revision={piAi?.revision}
                operations={operations}
                readOnly={readOnly || piAi === undefined || protocols.length === 0}
                keyReadOnly={state.credentialError !== null}
                t={t}
                onSaved={(provider, _displayName, quota) => {
                  if (quota.enabled) updateApiQuota(provider, quota)
                  void controller.load()
                }}
              />
            </CardContent></Card>
          </TabsContent>

          <TabsContent forceMount value="cli" className="min-w-0 data-[state=inactive]:hidden">
            <Card className="gap-0 shadow-none"><CardContent className="px-4">
              {visitedCli && !readOnly && <CounterCliPanel
                savedSources={extras.cliSources}
                t={t}
                onSave={upsertCliSource}
                {...onOpenCliBridge === undefined ? {} : { onOpenCliBridge }}
              />}
            </CardContent></Card>
          </TabsContent>
        </Tabs>
        {renderSlot('settings.models.footer', {})}
      </div>

      <AlertDialog open={deleteTarget !== undefined} onOpenChange={(open) => { if (!open) closeDelete() }}>
        {deleteTarget && (
          <AlertDialogContent className="counter-ui-root">
            <AlertDialogHeader>
              <AlertDialogTitle>{providerCopy(t('deleteTitle'), deleteTarget)}</AlertDialogTitle>
              <AlertDialogDescription>
                {providerCopy(deleteTarget.credentialRef === undefined
                  ? t('deleteDescription')
                  : t('deleteDescriptionWithCredential'), deleteTarget)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {deleteFailure && <p role="alert" className="text-sm text-destructive">{deleteFailure}</p>}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>{t('cancel')}</AlertDialogCancel>
              <Button variant="destructive" disabled={deleting || readOnly} onClick={confirmDelete}>
                {providerCopy(deleting ? t('deleting') : t('deleteConfirm'), deleteTarget)}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </section>
  )
}
