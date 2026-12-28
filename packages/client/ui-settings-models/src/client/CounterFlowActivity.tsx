/** Project-scoped execution history. Evidence is fetched only for the selected attempt. */
import { useEffect, useState, type ReactNode } from 'react'
import { Badge, Button, Card, ChevronDown, Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from '@counter/ui/client'
import type { en } from './locales.ts'

interface Attempt {
  id: string
  taskId: string
  title: string
  role: string
  model?: string
  attempt: number
  created: string
  updated: string
  status: string
  state: string
  summary: string
  feedback?: string
  previousRunId?: string
  version?: number
  mode?: string
  pending?: boolean
  integrated?: boolean
  verification?: boolean
  isolation?: string
  groupId?: string
  issues?: string[]
  actual?: string[]
  declared?: string[]
  outside?: string[]
  checks?: { command: string; exitCode: number | null; callId: string }[]
}

/** Bounded Host read model for the two activity tabs. */
export interface ActivityFeed {
  readonly activity?: Attempt[]
  readonly groups?: {
    groupId: string
    title: string
    isolation: string
    status: string
    branches: { id: string; runId?: string; title: string; status: string; dependsOn: string[] }[]
  }[]
}

type Translate = (key: keyof typeof en) => string
const labels: Record<string, keyof typeof en> = {
  unconfirmed_claim: 'flowMismatch', missing_report: 'flowNoReport', missing_source: 'flowNoSource', missing_ref: 'flowNoRef',
  missing_design: 'flowNoDesign', stale_changes: 'flowStale', baseline_unavailable: 'flowNoBaseline', prior_incomplete: 'flowNoPrior',
  diff_unavailable: 'flowNoPatch', worktree_parallel: 'flowSeparate',
  developer: 'flowRoleDeveloper', research: 'flowRoleResearch', 'ui-designer': 'flowRoleUiDesigner', plugin: 'flowRolePlugin',
  assistant: 'flowRoleAssistant', git: 'flowRoleGit', running: 'flowDelegateStatusRunning', queued: 'flowQueued', succeeded: 'flowFinished', failed: 'flowDelegateStatusFailed',
  cancelled: 'flowDelegateStatusCancelled', blocked: 'timelineTaskStatusBlocked', done: 'timelineTaskStatusDone',
  pending_review: 'timelineTaskStatusPendingReview', missing_diff: 'flowNoDiff', missing_verification: 'flowNoChecks',
  verification_failed: 'flowBadChecks', out_of_scope: 'flowOutside', shared_checkout: 'flowUncertain',
  preexisting_edits: 'flowUncertain', clarify: 'flowClarify', supplement: 'flowSupplement', rework: 'flowRework',
}
function label(t: Translate, key: string): string {
  const name = labels[key]
  return name ? t(name) : key
}

function Evidence({ root, item, t }: { root: string; item: Attempt; t: Translate }): ReactNode {
  const [detail, setDetail] = useState<string>()
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ root, taskId: item.taskId, runId: item.id })
    void fetch('/api/counter/flow?' + params.toString(), { signal: controller.signal }).then(async (res) => {
      const data = await res.json() as {
        ok: boolean
        diff?: string
        report?: string
        pack?: { acceptance: string[]; constraints: string[]; objective: string; writeScope: string[] }
      }
      if (!data.ok) throw new Error()
      const pack = data.pack
      if (!controller.signal.aborted) setDetail([
        pack && t('timelineTaskGoalLabel') + ' · ' + pack.objective,
        pack?.acceptance.length && [t('timelineAcceptanceHeading'), ...pack.acceptance].join('\n'),
        pack?.writeScope.length && [t('timelineScope'), ...pack.writeScope].join('\n'),
        pack?.constraints.length && [t('timelineActiveConstraints'), ...pack.constraints].join('\n'),
        data.report, data.diff,
      ].filter(Boolean).join('\n\n'))
    }).catch(() => { if (!controller.signal.aborted) setDetail(t('flowUnavailable')) })
    return () => { controller.abort() }
  }, [root, item.id, t])
  return <pre className="max-h-96 overflow-auto rounded-lg bg-muted p-4 font-mono text-xs whitespace-pre-wrap">{detail ?? '…'}</pre>
}

/**
 * Render attempts independently of the editable role map.
 * @param props - Snapshot, workspace root, Host actions and Main draft bridge.
 * @returns A branch queue or reviewable delivery history.
 */
export function FlowActivity({ focus, feed, root, delivery, action, saving, request, t }: {
  focus: string | null | undefined
  feed: ActivityFeed
  root: string
  delivery: boolean
  saving: boolean
  t: Translate
  action: (path: string, body: Record<string, string>) => Promise<void>
  request: ((text: string) => boolean) | undefined
}): ReactNode {
  const [now, setNow] = useState(Date.now)
  const [error, setError] = useState(false)
  const all = feed.activity ?? []
  const groups = delivery ? [] : feed.groups ?? []
  const active = (item: Attempt): boolean => ['running', 'queued', 'waiting_input'].includes(item.status)
  const ticking = !delivery && all.some(active)
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [ticking])
  const items = delivery ? all.filter(item => !active(item)).sort((a, b) => Number(b.id === focus) - Number(a.id === focus)) : all
  if (!items.length && !groups.length) return <div className="grid h-full place-items-center text-sm text-muted-foreground">
    {t(delivery ? 'flowNoDelivery' : 'flowNoRuns')}
  </div>
  return <div className="mx-auto flex max-w-4xl flex-col gap-4 p-5 text-sm [overflow-wrap:anywhere]">
    {error && <p role="alert">{t('flowUnavailable')}</p>}
    {groups.map(group => <Card className="gap-3 p-4 shadow-none" key={group.groupId}>
      <div className="flex flex-wrap items-center gap-2"><strong>{group.title}</strong><Badge variant="outline">{label(t, group.isolation)}</Badge>
        {group.status === 'running' && <Button className="ml-auto" size="sm" variant="outline" disabled={saving}
          onClick={() => { void action('parallel/cancel', { groupId: group.groupId }) }}>{t('flowDelegateCancel')}</Button>}
      </div>
      {group.branches.map(branch => <div key={branch.id} className="flex flex-wrap items-center gap-2 border-t pt-2 text-xs">
        <Badge variant="secondary">{label(t, branch.status)}</Badge>{branch.title}
        <span className="text-muted-foreground">{branch.dependsOn.join(' · ')}</span>
        {branch.status === 'failed' && group.status !== 'running' && <Button className="ml-auto" variant="ghost" size="sm" disabled={saving}
          onClick={() => { void action('parallel/retry', { groupId: group.groupId, branchId: branch.id }) }}>{t('parallelRetryBranch')}</Button>}
      </div>)}
    </Card>)}
    {items.map((item) => {
      const latest = all.find(run => run.taskId === item.taskId)?.id === item.id
      const duration = Math.max(0, (active(item) ? now : Date.parse(item.updated)) - Date.parse(item.created))
      const blocked = !!item.issues?.length || item.integrated === false
      return <Collapsible key={item.id} defaultOpen={delivery && item === items[0]}>
        <Card className="gap-3 rounded-2xl p-4 shadow-none">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant={blocked ? 'destructive' : 'secondary'}>{blocked ? t('flowNeedsWork') : label(t, item.status)}</Badge>
            {latest && item.state !== item.status && <span>{label(t, item.state)}</span>}
            {item.mode && item.mode !== 'initial' && <span>{label(t, item.mode)}</span>}
            <span>{label(t, item.role)} · #{item.attempt} {item.model} {item.version && 'v' + String(item.version)}</span>
            <time className="ml-auto tabular-nums">{new Date(item.created).toLocaleString()} · {(duration / 1000).toFixed(1)}s</time>
          </div>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="group h-auto w-full justify-between p-0 text-left text-base whitespace-normal">
              {item.title}<ChevronDown className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
            </Button>
          </CollapsibleTrigger>
          {item.pending && <p>{t('flowAwaiting')}</p>}
          {item.integrated === false && <p className="text-destructive">{t('flowConflict')}</p>}
          {item.issues?.length ? <p className="text-xs text-destructive">{item.issues.map(issue => label(t, issue)).join(' · ')}</p> : null}
          {active(item) && !groups.some(group => group.branches.some(b => b.runId === item.id)) &&
            <Button className="self-start" size="sm" variant="outline" disabled={saving}
              onClick={() => { void action('run/cancel', { runId: item.id }) }}>{t('flowDelegateCancel')}</Button>}
          <CollapsibleContent data-counter-disclosure="">
            <div className="flex min-w-0 flex-col gap-3 border-t pt-3 text-xs leading-relaxed">
              <p className="text-muted-foreground">{item.isolation === 'worktree_parallel' ? t('flowSeparate') : t('flowShared')} · {root}</p>
              <p className="font-mono text-muted-foreground">{item.taskId} · {item.previousRunId && item.previousRunId + ' → '}{item.id}</p>
              {item.feedback && <p className="border-l-2 border-signal pl-3">{item.feedback}</p>}
              <p className="whitespace-pre-wrap">{item.summary}</p>
              {item.actual && <p><strong>{t('flowActual')}</strong>　{item.actual.join(', ') || t('flowDelegateNoFiles')}</p>}
              {!!item.declared?.length && <p>{t('flowDeclared')}　{item.declared.join(', ')}</p>}
              {!!item.outside?.length && <p className="text-destructive">{t('flowOutside')}　{item.outside.join(', ')}</p>}
              {item.checks?.map(check => <code key={check.callId} className={cn('rounded bg-muted px-2 py-1', check.exitCode !== 0 && 'text-destructive')}>
                [{check.exitCode ?? '?'}] {check.command}
              </code>)}
              {delivery && <Collapsible>
                <CollapsibleTrigger asChild><Button variant="outline" size="sm">{t('timelineEvidence')} · {t('flowDelegatePackLabel')}</Button></CollapsibleTrigger>
                <CollapsibleContent data-counter-disclosure=""><Evidence root={root} item={item} t={t} /></CollapsibleContent>
              </Collapsible>}
              {latest && delivery && request && !item.pending && item.state !== 'done' && <div className="flex flex-wrap gap-2">
                {['clarify', 'supplement', 'rework'].filter(mode => mode !== 'supplement' || item.verification !== false)
                  .map(mode => <Button key={mode} variant={mode === 'rework' ? 'default' : 'secondary'} size="sm"
                    onClick={() => { setError(!request(t('flowRequest') + '\n' + JSON.stringify({
                      mode, taskId: item.taskId, previousRunId: item.id, roleId: item.role, issues: item.issues,
                    }))) }}>{label(t, mode)}</Button>)}
              </div>}
            </div>
          </CollapsibleContent>
        </Card>
      </Collapsible>
    })}
  </div>
}
