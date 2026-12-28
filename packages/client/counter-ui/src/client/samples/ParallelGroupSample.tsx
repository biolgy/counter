import * as React from 'react'
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Clock, Layers } from 'lucide-react'
import { Badge } from '../components/ui/badge.tsx'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent, CardHeader } from '../components/ui/card.tsx'
import { Progress } from '../components/ui/progress.tsx'

/** Status of one parallel branch in a delegated group. */
export interface ParallelBranchItem {
  readonly id: string
  readonly title: string
  readonly role: string
  readonly status: 'done' | 'failed' | 'running' | 'queued'
  readonly duration: string
  readonly note?: string
}

/** Props for {@link ParallelGroupSample}. */
export interface ParallelGroupSampleProps {
  /** Group title shown on the summary row. */
  title: string
  /** Branch execution records. */
  branches: readonly ParallelBranchItem[]
  /** Initial expanded state. */
  defaultExpanded?: boolean
}

/**
 * Collapsible parallel subtask group displaying completion progress, branch statuses,
 * durations, and failure reasons without flooding the main conversation.
 * @param props - Group title, branch records, and initial expansion state.
 * @returns Rendered parallel group card.
 */
export function ParallelGroupSample({
  title,
  branches,
  defaultExpanded = true,
}: ParallelGroupSampleProps): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(defaultExpanded)
  const completedCount = branches.filter(item => item.status === 'done').length
  const failedCount = branches.filter(item => item.status === 'failed').length
  const ratio = branches.length > 0 ? Math.round((completedCount / branches.length) * 100) : 0

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 h-7 px-2 text-xs font-semibold"
            onClick={() => setExpanded(prev => !prev)}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <Layers className="size-3.5 text-muted-foreground" />
            <span>{title}</span>
          </Button>
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary" className="tabular-nums">
              已完成 {completedCount}/{branches.length}
            </Badge>
            {failedCount > 0 && (
              <Badge variant="destructive" className="tabular-nums">
                失败 {failedCount}
              </Badge>
            )}
          </div>
        </div>
        <Progress value={ratio} className="h-1.5" aria-label={`并行进度 ${String(completedCount)}/${String(branches.length)}`} />
      </CardHeader>
      {expanded && (
        <CardContent className="flex flex-col gap-2 px-4">
          {branches.map(branch => (
            <div
              key={branch.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs"
            >
              <div className="flex items-start gap-2 min-w-0">
                {branch.status === 'done' && <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" />}
                {branch.status === 'failed' && <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />}
                {(branch.status === 'running' || branch.status === 'queued') && (
                  <Clock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-muted-foreground">{branch.id}</span>
                    <span className="font-medium text-foreground">{branch.title}</span>
                    <Badge variant="outline" className="text-[11px]">{branch.role}</Badge>
                  </div>
                  {branch.note !== undefined && (
                    <p className="mt-0.5 text-muted-foreground">{branch.note}</p>
                  )}
                </div>
              </div>
              <span className="font-mono text-muted-foreground tabular-nums shrink-0">{branch.duration}</span>
            </div>
          ))}
        </CardContent>
      )}
    </Card>
  )
}
