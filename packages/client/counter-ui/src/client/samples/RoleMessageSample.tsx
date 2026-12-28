import type * as React from 'react'
import { Bot, CheckCircle2, Loader2, ShieldAlert } from 'lucide-react'
import { Badge } from '../components/ui/badge.tsx'
import { Card, CardContent, CardHeader } from '../components/ui/card.tsx'
import { ContextRing } from './ContextRing.tsx'

/** Execution status of a role message header. */
export type RoleInstanceStatus = 'running' | 'done' | 'blocked'

/** Props for {@link RoleMessageSample}. */
export interface RoleMessageSampleProps {
  /** Role display name (e.g. Main, Developer, UI Designer). */
  roleName: string
  /** Instance identifier (e.g. dev-02). */
  instanceId: string
  /** Current execution status of this role instance. */
  status: RoleInstanceStatus
  /** Context usage percent; omit if unknown. */
  contextPercent?: number
  /** Whether the context percentage is estimated. */
  estimated?: boolean
  /** Message body text. */
  summary: string
  /** Referenced constraint or artifact tags. */
  references?: readonly string[]
}

const STATUS_META: Record<RoleInstanceStatus, { label: string; variant: 'secondary' | 'success' | 'warning' }> = {
  running: { label: '执行中', variant: 'secondary' },
  done: { label: '已回报', variant: 'success' },
  blocked: { label: '待确认', variant: 'warning' },
}

/**
 * Static P1.4 sample of a Counter role message showing role badge, instance status,
 * context-window ring, and referenced constraints.
 * @param props - Role metadata, status, context usage, and summary.
 * @returns Rendered role message card.
 */
export function RoleMessageSample({
  roleName,
  instanceId,
  status,
  contextPercent,
  estimated,
  summary,
  references = [],
}: RoleMessageSampleProps): React.JSX.Element {
  const meta = STATUS_META[status]
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex size-6 items-center justify-center rounded-md bg-secondary text-secondary-foreground shrink-0">
            <Bot className="size-3.5" />
          </span>
          <span className="text-sm font-semibold truncate">{roleName}</span>
          <span className="text-xs text-muted-foreground font-mono">{instanceId}</span>
          <Badge variant={meta.variant}>
            {status === 'running' && <Loader2 className="size-3 animate-spin" />}
            {status === 'done' && <CheckCircle2 className="size-3" />}
            {status === 'blocked' && <ShieldAlert className="size-3" />}
            {meta.label}
          </Badge>
        </div>
        <ContextRing
          {...(contextPercent !== undefined ? { percent: contextPercent } : {})}
          {...(estimated !== undefined ? { estimated } : {})}
        />
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5 px-4">
        <p className="text-sm text-foreground leading-relaxed">{summary}</p>
        {references.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {references.map(ref => (
              <Badge key={ref} variant="outline" className="font-mono text-[11px] text-muted-foreground">
                {ref}
              </Badge>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
