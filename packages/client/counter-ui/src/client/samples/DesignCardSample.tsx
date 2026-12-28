import type * as React from 'react'
import { ExternalLink, Layers, MessageSquarePlus, Sparkles } from 'lucide-react'
import { Badge } from '../components/ui/badge.tsx'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../components/ui/card.tsx'

/** Props for {@link DesignCardSample}. */
export interface DesignCardSampleProps {
  /** Design artifact title. */
  title: string
  /** Mode of the design deliverable. */
  mode: 'Style' | 'Page' | 'Motion'
  /** Current draft version label (e.g. v3). */
  version: string
  /** Lifecycle status of the design artifact. */
  state: '草稿' | '修改中' | '已定稿'
  /** Count of annotations attached to this version. */
  annotationCount: number
  /** Short summary of what changed in this version. */
  summary: string
}

/**
 * Conversation-inline UI Design card showing preview thumbnail placeholder, mode, version,
 * lifecycle badge, and detail-page entry.
 * @param props - Design metadata and change summary.
 * @returns Rendered design card.
 */
export function DesignCardSample({
  title,
  mode,
  version,
  state,
  annotationCount,
  summary,
}: DesignCardSampleProps): React.JSX.Element {
  let stateVariant: 'success' | 'warning' | 'secondary' = 'secondary'
  if (state === '已定稿') stateVariant = 'success'
  else if (state === '修改中') stateVariant = 'warning'

  return (
    <Card className="overflow-hidden gap-3 py-4">
      <CardHeader className="px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="size-4 text-muted-foreground shrink-0" />
            <CardTitle className="truncate">{title}</CardTitle>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant="outline">{mode}</Badge>
            <Badge variant="secondary" className="font-mono">{version}</Badge>
            <Badge variant={stateVariant}>{state}</Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-4">
        <div className="rounded-lg border border-border bg-muted/50 p-4">
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <div className="flex items-center gap-2">
              <div className="h-2.5 w-20 rounded-full bg-foreground/20" />
              <div className="h-2.5 w-10 rounded-full bg-foreground/10" />
            </div>
            <div className="h-6 w-16 rounded-md bg-primary/80" />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <div className="rounded-md border border-border bg-card p-2.5">
              <div className="h-2 w-14 rounded-full bg-foreground/20" />
              <div className="mt-2 h-2 w-full rounded-full bg-muted-foreground/20" />
            </div>
            <div className="rounded-md border border-border bg-card p-2.5">
              <div className="h-2 w-12 rounded-full bg-foreground/20" />
              <div className="mt-2 h-2 w-4/5 rounded-full bg-muted-foreground/20" />
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed">{summary}</p>
      </CardContent>
      <CardFooter className="justify-between gap-2 border-t border-border pt-3 px-4">
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <MessageSquarePlus className="size-3.5" />
          {annotationCount} 条批注 · <Layers className="size-3.5" /> 保留最近 5 版
        </span>
        <Button type="button" variant="outline" size="sm">
          打开 UI Design 详情
          <ExternalLink className="size-3.5" />
        </Button>
      </CardFooter>
    </Card>
  )
}
