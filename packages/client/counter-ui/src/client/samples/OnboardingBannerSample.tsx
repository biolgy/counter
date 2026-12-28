import * as React from 'react'
import { ArrowRight, Compass, X } from 'lucide-react'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent } from '../components/ui/card.tsx'

/** Props for {@link OnboardingBannerSample}. */
export interface OnboardingBannerSampleProps {
  /** Actionable next steps presented to first-time users. */
  steps?: readonly string[]
}

const DEFAULT_STEPS: readonly string[] = [
  '1. 在 Model Hub 配置一个可用的 API 或 CLI 模型源',
  '2. 选择项目目录，并在主对话中提出你的首个想法',
]

/**
 * Dismissible first-run guidance showing only currently actionable steps (develop.md P1.4).
 * Respects reduced-motion settings and can be skipped at any time.
 * @param props - Optional custom step list.
 * @returns Rendered onboarding banner, or a compact restore control once skipped.
 */
export function OnboardingBannerSample({ steps = DEFAULT_STEPS }: OnboardingBannerSampleProps): React.JSX.Element {
  const [dismissed, setDismissed] = React.useState(false)

  if (dismissed) {
    return (
      <div className="flex items-center justify-between rounded-lg border border-dashed border-border px-3.5 py-2 text-xs text-muted-foreground">
        <span>首次使用引导已跳过</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setDismissed(false)}>
          重新显示
        </Button>
      </div>
    )
  }

  return (
    <Card className="py-4">
      <CardContent className="flex flex-col gap-3 px-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <Compass className="size-4 text-primary shrink-0" />
            <span className="text-sm font-semibold text-foreground">快速开始</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => setDismissed(true)}
          >
            跳过引导
            <X className="size-3.5" />
          </Button>
        </div>
        <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
          {steps.map(step => (
            <li key={step} className="flex items-center gap-2">
              <ArrowRight className="size-3 shrink-0 text-primary" />
              <span>{step}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}
