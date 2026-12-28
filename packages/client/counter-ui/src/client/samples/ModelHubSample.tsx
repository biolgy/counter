import * as React from 'react'
import { CheckCircle2, Globe, KeyRound, Plus, Terminal, Trash2, Wrench } from 'lucide-react'
import { Badge } from '../components/ui/badge.tsx'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card.tsx'
import { Input } from '../components/ui/input.tsx'
import { Label } from '../components/ui/label.tsx'
import { Separator } from '../components/ui/separator.tsx'
import { Switch } from '../components/ui/switch.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.tsx'

interface ConfiguredModelSource {
  readonly id: string
  readonly name: string
  readonly kind: 'API' | 'CLI'
  readonly endpointOrCommand: string
  readonly modelsSummary: string
  readonly status: 'ready' | 'untested'
  readonly quotaEnabled: boolean
}

const SAMPLE_CONFIGS: readonly ConfiguredModelSource[] = [
  {
    id: 'openai-gateway',
    name: 'OpenAI Compatible Gateway',
    kind: 'API',
    endpointOrCommand: 'https://api.openai.com/v1',
    modelsSummary: 'gpt-5.4 · gpt-5.4-mini',
    status: 'ready',
    quotaEnabled: true,
  },
  {
    id: 'anthropic-main',
    name: 'Anthropic Direct',
    kind: 'API',
    endpointOrCommand: 'https://api.anthropic.com',
    modelsSummary: 'claude-sonnet-4-6',
    status: 'ready',
    quotaEnabled: false,
  },
  {
    id: 'codex-local',
    name: 'Codex CLI',
    kind: 'CLI',
    endpointOrCommand: '/usr/local/bin/codex --json',
    modelsSummary: 'CLI 自管模型列表',
    status: 'untested',
    quotaEnabled: false,
  },
]

/**
 * Interactive P1.4 sample of the redesigned Counter Model Hub:
 * - Top section: existing configured sources (API & CLI) with actions
 * - Bottom section: Switch Tab between `API` (reusing third-party API form fields with shadcn/ui)
 *   and `CLI` (dedicated CLI configuration form), both with optional quota query toggle.
 * @returns Rendered Model Hub sample.
 */
export function ModelHubSample(): React.JSX.Element {
  const [apiQuotaEnabled, setApiQuotaEnabled] = React.useState(false)
  const [cliQuotaEnabled, setCliQuotaEnabled] = React.useState(false)

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>现有模型源配置</CardTitle>
              <CardDescription>Flow 角色仅引用此处已保存且通过校验的模型源；凭据存放在本地受限文件。</CardDescription>
            </div>
            <Badge variant="secondary">{SAMPLE_CONFIGS.length} 个来源</Badge>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-2.5">
          {SAMPLE_CONFIGS.map(source => (
            <div
              key={source.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <span className="mt-0.5 inline-flex size-7 items-center justify-center rounded-md bg-secondary text-secondary-foreground shrink-0">
                  {source.kind === 'API' ? <Globe className="size-3.5" /> : <Terminal className="size-3.5" />}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">{source.name}</span>
                    <Badge variant="outline">{source.kind}</Badge>
                    {source.status === 'ready' ? (
                      <Badge variant="success">
                        <CheckCircle2 className="size-3" />
                        已连通
                      </Badge>
                    ) : (
                      <Badge variant="secondary">未测试</Badge>
                    )}
                    {source.quotaEnabled && <Badge variant="secondary">已配额度查询</Badge>}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground font-mono truncate">
                    {source.endpointOrCommand} · {source.modelsSummary}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button type="button" variant="outline" size="sm">测试</Button>
                <Button type="button" variant="ghost" size="sm">编辑</Button>
                <Button type="button" variant="ghost" size="icon" aria-label={`删除 ${source.name}`}>
                  <Trash2 className="size-3.5 text-muted-foreground" />
                </Button>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>新增模型源</CardTitle>
          <CardDescription>切换 API 或 CLI 标签配置新来源；额度查询为可选项，不配置不影响正常使用。</CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="api">
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger value="api">
                <Globe />
                API
              </TabsTrigger>
              <TabsTrigger value="cli">
                <Terminal />
                CLI
              </TabsTrigger>
            </TabsList>

            <TabsContent value="api" className="mt-3 flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-api-name">来源名称</Label>
                  <Input id="counter-api-name" defaultValue="OpenAI Compatible" placeholder="例如：OpenAI / Anthropic / 自建网关" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-api-protocol">协议类型</Label>
                  <Input id="counter-api-protocol" defaultValue="openai-completions" placeholder="openai-completions / anthropic-messages" />
                </div>
                <div className="flex flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="counter-api-url">Base URL</Label>
                  <Input id="counter-api-url" defaultValue="https://api.openai.com/v1" placeholder="https://..." />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-api-key">
                    <KeyRound className="size-3" />
                    API Key（写入本地受限凭据文件）
                  </Label>
                  <Input id="counter-api-key" type="password" defaultValue="sk-demo-placeholder" placeholder="sk-..." />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-api-models">模型 ID（支持发现或手动填写）</Label>
                  <Input id="counter-api-models" defaultValue="gpt-5.4, gpt-5.4-mini" placeholder="model-id-1, model-id-2" />
                </div>
              </div>

              <Separator />

              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">额度查询（可选）</div>
                    <div className="text-[11px] text-muted-foreground">
                      开启后可在侧栏底部展示剩余额度或估算成本；关闭则仅隐藏额度条。
                    </div>
                  </div>
                  <Switch
                    id="counter-api-quota"
                    checked={apiQuotaEnabled}
                    onCheckedChange={setApiQuotaEnabled}
                    aria-label="开启 API 额度查询"
                  />
                </div>
                {apiQuotaEnabled && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="counter-api-quota-url">额度查询端点（可选）</Label>
                      <Input id="counter-api-quota-url" placeholder="留空则按单价估算成本" />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="counter-api-price">参考单价（每百万 Token）</Label>
                      <Input id="counter-api-price" placeholder="例如：输入 $2.5 / 输出 $10" />
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm">测试连通性</Button>
                <Button type="button" size="sm">
                  <Plus className="size-3.5" />
                  保存 API 来源
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="cli" className="mt-3 flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <Wrench className="size-3.5" />
                  仅扫描常见 CLI 安装位置与受支持版本，不自动执行自定义命令。
                </span>
                <Button type="button" variant="outline" size="sm">检测本机 CLI</Button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-cli-name">工具名称</Label>
                  <Input id="counter-cli-name" defaultValue="Codex CLI" placeholder="Claude Code / Codex CLI / Gemini CLI" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="counter-cli-bin">可执行文件路径</Label>
                  <Input id="counter-cli-bin" defaultValue="/usr/local/bin/codex" placeholder="/usr/local/bin/..." />
                </div>
                <div className="flex flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="counter-cli-args">启动参数（与可执行文件分开保存）</Label>
                  <Input id="counter-cli-args" defaultValue="exec --json" placeholder="例如：--output-format stream-json" />
                </div>
              </div>

              <Separator />

              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">额度与用量解析（可选）</div>
                    <div className="text-[11px] text-muted-foreground">
                      开启后优先读取受支持的结构化用量输出，不支持时自动降级。
                    </div>
                  </div>
                  <Switch
                    id="counter-cli-quota"
                    checked={cliQuotaEnabled}
                    onCheckedChange={setCliQuotaEnabled}
                    aria-label="开启 CLI 额度解析"
                  />
                </div>
                {cliQuotaEnabled && (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="counter-cli-quota-cmd">用量查询子命令（可选）</Label>
                    <Input id="counter-cli-quota-cmd" placeholder="例如：usage --json" />
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm">探测能力</Button>
                <Button type="button" size="sm">
                  <Plus className="size-3.5" />
                  保存 CLI 来源
                </Button>
              </div>
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  )
}
