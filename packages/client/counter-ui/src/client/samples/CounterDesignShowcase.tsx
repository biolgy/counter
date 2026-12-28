import * as React from 'react'
import { Monitor, Moon, Smartphone, Sun } from 'lucide-react'
import { counterMark } from '../brand.tsx'
import { Badge, Checkbox, Task, TaskContent, TaskItem, TaskTrigger, Textarea } from '../primitives.ts'
import { Button } from '../components/ui/button.tsx'
import { Separator } from '../components/ui/separator.tsx'
import { Switch } from '../components/ui/switch.tsx'
import { Label } from '../components/ui/label.tsx'
import { cn } from '../lib/utils.ts'
import { DesignCardSample } from './DesignCardSample.tsx'
import { ModelHubSample } from './ModelHubSample.tsx'
import { OnboardingBannerSample } from './OnboardingBannerSample.tsx'
import { ParallelGroupSample, type ParallelBranchItem } from './ParallelGroupSample.tsx'
import { QuotaBarSample } from './QuotaBarSample.tsx'
import { RoleMessageSample } from './RoleMessageSample.tsx'

const SAMPLE_BRANCHES: readonly ParallelBranchItem[] = [
  { id: 'B1', title: '创建侧栏容器组件', role: 'Developer', status: 'done', duration: '12.4s' },
  { id: 'B2', title: '接入额度数据适配器', role: 'Developer', status: 'done', duration: '9.8s' },
  { id: 'B3', title: '校验离线过期与零余额分支', role: 'Developer', status: 'failed', duration: '6.1s', note: '单测断言未覆盖 balance-only 分支，等待重试' },
  { id: 'B4', title: '编写窄窗口响应式样式', role: 'Developer', status: 'done', duration: '8.2s' },
  { id: 'B5', title: '补充无障碍键盘焦点测试', role: 'Developer', status: 'queued', duration: '—' },
]

/**
 * Interactive P1.3 / P1.4 Counter design system showcase.
 * Supports toggling Light/Dark theme, narrow-viewport simulation, and reduced-motion mode.
 * @returns Rendered showcase page.
 */
export function CounterDesignShowcase(): React.JSX.Element {
  const [dark, setDark] = React.useState(false)
  const [narrow, setNarrow] = React.useState(false)
  const [reducedMotion, setReducedMotion] = React.useState(false)

  return (
    <div
      data-counter-theme={dark ? 'dark' : 'light'}
      className={cn(
        'counter-ui-root min-h-screen w-full transition-colors duration-[var(--counter-motion-panel)]',
        dark && 'dark',
        reducedMotion && 'counter-reduced-motion',
      )}
    >
      <div className={cn('mx-auto flex flex-col gap-6 px-5 py-6', narrow ? 'max-w-[420px]' : 'max-w-5xl')}>
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex size-8 items-center justify-center rounded-lg bg-card text-card-foreground">
              {counterMark}
            </span>
            <div>
              <h1 className="text-sm font-semibold tracking-tight">Counter Design System · shadcn/ui</h1>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" size="sm" onClick={() => { setDark(prev => !prev) }}>
              {dark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
              {dark ? '浅色主题' : '深色主题'}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => { setNarrow(prev => !prev) }}>
              {narrow ? <Monitor className="size-3.5" /> : <Smartphone className="size-3.5" />}
              {narrow ? '宽屏视图' : '窄窗口视图'}
            </Button>
            <div className="flex items-center gap-2">
              <Switch id="showcase-reduced-motion" checked={reducedMotion} onCheckedChange={setReducedMotion} />
              <Label htmlFor="showcase-reduced-motion">减少动效</Label>
            </div>
          </div>
        </header>

        <Task className="min-w-0 rounded-xl border bg-card p-3">
          <TaskTrigger title="Timeline · 交接检查" />
          <TaskContent>
            <TaskItem className="flex items-center gap-2 py-1">
              <Checkbox id="showcase-constraints" defaultChecked />
              <Label htmlFor="showcase-constraints">核对任务约束</Label>
            </TaskItem>
            <TaskItem className="space-y-2">
              <Label htmlFor="showcase-evidence">验证记录</Label>
              <Textarea id="showcase-evidence" rows={2} />
            </TaskItem>
          </TaskContent>
        </Task>

        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">01 · 首次使用引导</h2>
            <Badge variant="outline">可跳过 · 减少动效</Badge>
          </div>
          <OnboardingBannerSample />
        </section>

        <Separator />

        <section className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">02 · 角色消息、上下文圆环与并行组</h2>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <RoleMessageSample
              roleName="Developer"
              instanceId="dev-01"
              status="done"
              contextPercent={42}
              summary="已完成侧栏底部额度组件实现与单测，剩余比例与仅余额分支均已按规范对齐。"
              references={['asset:ui-rules@2', 'design:sidebar@4', 'anchor:sidebar-footer@3']}
            />
            <RoleMessageSample
              roleName="UI Designer"
              instanceId="ui-02"
              status="running"
              contextPercent={84}
              estimated
              summary="正在根据批注“减小添加按钮高度，保留字号”生成首页 v4 样板..."
              references={['design:home@3', 'note:ann-19']}
            />
          </div>
          <ParallelGroupSample title="并行子任务 · 侧栏额度与测试" branches={SAMPLE_BRANCHES} />
        </section>

        <Separator />

        <section className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">03 · UI Design 对话卡</h2>
          <DesignCardSample
            title="读书清单首页 · 空状态与列表切换"
            mode="Page"
            version="v3"
            state="已定稿"
            annotationCount={2}
            summary="保留低饱和卡片方向，减小“添加书籍”按钮高度至 32px，补充加载态与窄窗口单列布局。"
          />
        </section>

        <Separator />

        <section className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">04 · 侧栏底部唯一额度组件（全状态覆盖）</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <QuotaBarSample sourceLabel="OpenAI Gateway" state={{ kind: 'ratio', remainingPercent: 76, label: '76%', cycle: '本月周期' }} />
            <QuotaBarSample sourceLabel="Anthropic Direct" state={{ kind: 'ratio', remainingPercent: 12, label: '6 / 50 次', cycle: '今日额度' }} />
            <QuotaBarSample sourceLabel="预付费账户" state={{ kind: 'balance-only', amountText: '¥128.42' }} />
            <QuotaBarSample sourceLabel="自建兼容网关" state={{ kind: 'estimated-cost', costText: '约 $0.42' }} />
            <QuotaBarSample sourceLabel="OpenAI Gateway" state={{ kind: 'stale', lastValueText: '64%', updatedAt: '14:20', remainingPercent: 64 }} />
            <QuotaBarSample sourceLabel="离线来源" state={{ kind: 'unavailable' }} />
            <QuotaBarSample sourceLabel="测试账户" state={{ kind: 'zero', label: '0%' }} />
          </div>
        </section>

        <Separator />

        <section className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">05 · Model Hub（顶部现有配置 + 下方 API / CLI Switch Tab）</h2>
          <ModelHubSample />
        </section>
      </div>
    </div>
  )
}
