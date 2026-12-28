/**
 * One-time migration helpers that classify legacy Counter Markdown documents into Timeline 4.0
 * phases, tasks, classified assets, and chronological history/acceptance events.
 * @module @counter/project/timeline-import
 */

import { parseMarkdownBlocks, summarizeTimelineBlocks } from './timeline-content.ts'
import {
  TimelineValidationError,
  type TimelineAssetCategory,
  type TimelineAssetKind,
  type TimelineAssetPlacement,
  type TimelineContentBlock,
} from './types.ts'

/** One historical Git commit fed into the migration to seed implementation-timeline events. */
export interface TimelineHistoryCommit {
  readonly hash: string
  readonly occurredAt: string
  readonly subject: string
  readonly body?: string
}

/** Classified roadmap phase metadata extracted from the legacy development document. */
export interface TimelineImportPhase {
  readonly key: string
  readonly title: string
  readonly summary: string
  readonly prerequisite: string
  readonly exitCriteria: string
  readonly sortOrder: number
}

/** Classified roadmap task extracted from checklist or first-batch table rows. */
export interface TimelineImportTask {
  readonly id: string
  readonly title: string
  readonly goal: string
  readonly acceptance: readonly string[]
  readonly phase: string
  readonly sortOrder: number
  readonly dependsOn: readonly string[]
  readonly status: 'done' | 'planned'
  readonly gitCheckpoint: string | null
  readonly phaseSortOrder: number
}

/** Classified Timeline asset extracted from one document section or subsection. */
export interface TimelineImportAsset {
  readonly id: string
  readonly title: string
  readonly kind: TimelineAssetKind
  readonly category: TimelineAssetCategory
  readonly placement: TimelineAssetPlacement
  readonly scope: string
  readonly summary: string
  readonly body: readonly TimelineContentBlock[]
  readonly bindTaskIds: readonly string[]
}

/** Explicit history, execution, or acceptance event seeded from docs/commits/task completion. */
export interface TimelineImportEvent {
  readonly id: string
  readonly kind: 'history' | 'acceptance'
  readonly title: string
  readonly summary: string
  readonly occurredAt: string
  readonly phase: string
  readonly taskId: string | null
  readonly assetId: string | null
  readonly roleId: string | null
  readonly gitRev: string | null
  readonly status: string | null
}

/** Complete classified seed produced from legacy Markdown documents and commit history. */
export interface TimelineDocSeed {
  readonly phases: readonly TimelineImportPhase[]
  readonly tasks: readonly TimelineImportTask[]
  readonly assets: readonly TimelineImportAsset[]
  readonly events: readonly TimelineImportEvent[]
}

interface AssetSpec {
  readonly id: string
  readonly kind: TimelineAssetKind
  readonly category: TimelineAssetCategory
  readonly placement?: TimelineAssetPlacement
  readonly scope?: string
  readonly summary: string
  readonly bindTaskIds?: readonly string[]
}

const DEVELOP_PREAMBLE_SPEC: AssetSpec = {
  id: 'product-charter',
  kind: 'rule',
  category: 'product-rules',
  placement: 'global',
  scope: 'project',
  summary: '用户在主对话中推进项目；首个交付目标是设计样板、批注、定稿、开发实现与重启追溯的完整闭环。',
}

const DEVELOP_H3_SPECS: Readonly<Record<string, AssetSpec>> = {
  '1.1': {
    id: 'rule-main-collaboration',
    kind: 'rule',
    category: 'product-rules',
    placement: 'global',
    scope: 'project',
    summary: '主对话、Timeline、Flow、UI Design 与设置的写入职责分层；Timeline 面板保持只读。',
  },
  '1.2': {
    id: 'rule-conversation-changes',
    kind: 'rule',
    category: 'product-rules',
    placement: 'global',
    scope: 'project',
    summary: '用户话语按讨论、明确决定、角色变更与设计调整映射为受控变更，并仅询问影响结果的互斥点。',
  },
  '2.1': {
    id: 'arch-foundation-composition',
    kind: 'architecture',
    category: 'architecture',
    placement: 'library',
    scope: 'project',
    summary: 'Counter 使用 Electron 桌面壳层与独立 Profile/Bundle 复用 Harness 核心运行时和插件组合。',
  },
  '2.2': {
    id: 'arch-harness-reuse-boundaries',
    kind: 'architecture',
    category: 'architecture',
    placement: 'library',
    scope: 'project',
    summary: '明确复用、替换与保留的上游 Harness 能力边界，避免重复实现基础运行时。',
  },
  '2.3': {
    id: 'arch-service-calls-events',
    kind: 'architecture',
    category: 'architecture',
    placement: 'library',
    scope: 'project',
    summary: '服务调用、SSE 事件、持久化与模型写入的职责边界。',
  },
  '3.1': {
    id: 'arch-storage-locations',
    kind: 'architecture',
    category: 'data-model',
    placement: 'library',
    scope: 'project',
    summary: 'Counter 运行数据、counter.db、凭据与会话数据的隔离存储位置。',
  },
  '3.2': {
    id: 'arch-entities-primary-keys',
    kind: 'architecture',
    category: 'data-model',
    placement: 'library',
    scope: 'project',
    summary: '项目数据核心实体的主键、版本与引用关系。',
  },
  '3.3': {
    id: 'arch-separate-states',
    kind: 'architecture',
    category: 'data-model',
    placement: 'library',
    scope: 'project',
    summary: '任务状态、执行尝试状态与资产版本状态独立管理，不互相替代。',
  },
  '3.4': {
    id: 'arch-legacy-recovery',
    kind: 'architecture',
    category: 'data-model',
    placement: 'library',
    scope: 'project',
    summary: '旧目录归属检测、迁移前自动备份、失败回滚与恢复策略。',
  },
}
const DEVELOP_H3_SPECS_CONTINUED: Readonly<Record<string, AssetSpec>> = {
  '4.1': {
    id: 'spec-default-flow-roles',
    kind: 'spec',
    category: 'flow',
    placement: 'library',
    scope: 'project',
    summary: '默认 Flow 固定 Main 与常驻 Atlas，并配置 Developer、UI Designer、Plugin、Git、Research 等职能角色。',
  },
  '4.2': {
    id: 'spec-delegation-parallel',
    kind: 'spec',
    category: 'flow',
    placement: 'library',
    scope: 'project',
    summary: '委派链、并行分支、写作用域、并发槽位与上下文预算的约束。',
  },
  '4.3': {
    id: 'spec-runtime-config-changes',
    kind: 'spec',
    category: 'flow',
    placement: 'library',
    scope: 'project',
    summary: '运行中修改 Flow 结构或 AI 配置时的版本、恢复与稳定角色身份语义。',
  },
  '5.1': {
    id: 'spec-context-pack-layers',
    kind: 'spec',
    category: 'context-pack',
    placement: 'library',
    scope: 'project',
    summary: 'L0 任务标题、L1 任务约束与 L2 按需引用的三层 Context Pack 读取协议。',
  },
  '5.2': {
    id: 'spec-context-pack-assembly',
    kind: 'spec',
    category: 'context-pack',
    placement: 'library',
    scope: 'project',
    summary: 'Context Pack 组装顺序、硬约束预算拦截与不可丢弃任何硬约束的规则。',
  },
  '5.3': {
    id: 'spec-context-pack-handoff-example',
    kind: 'spec',
    category: 'context-pack',
    placement: 'library',
    scope: 'project',
    summary: '一次完整任务交接包的字段与内容示例。',
  },
  '5.4': {
    id: 'spec-context-pack-metrics',
    kind: 'spec',
    category: 'context-pack',
    placement: 'library',
    scope: 'project',
    summary: '交接质量、预算占用、重试与执行结果度量指标。',
  },
  '6.1': {
    id: 'spec-timeline-view',
    kind: 'spec',
    category: 'timeline',
    placement: 'library',
    scope: 'project',
    summary: 'Timeline 4.0 四区蓝图：顶部总览、就近资产列、右侧计划与按时间顺序的实现轴；全局约束仅标题抽屉，仅针对性约束连线，仅自身高亮。',
  },
  '6.2': {
    id: 'spec-constraint-change-matrix',
    kind: 'spec',
    category: 'timeline',
    placement: 'library',
    scope: 'project',
    summary: '约束变更对 planned、running、pending_review、done 与排除任务的 §6.2 影响矩阵。',
  },
  '6.3': {
    id: 'spec-atlas-query-paths',
    kind: 'spec',
    category: 'atlas',
    placement: 'library',
    scope: 'project',
    summary: 'Atlas 九项只读查询路径、项目边界隔离、权限与失效处理。',
  },
  '6.4': {
    id: 'spec-task-anchors',
    kind: 'spec',
    category: 'atlas',
    placement: 'library',
    scope: 'project',
    summary: '任务完成后记录代码锚点，并在代码变动时验证、重定位或标记待定位。',
  },
}
const DEVELOP_H3_SPECS_CONTINUED_2: Readonly<Record<string, AssetSpec>> = {
  '7.1': {
    id: 'spec-ui-design-workflow',
    kind: 'spec',
    category: 'ui-design',
    placement: 'library',
    scope: 'project',
    summary: '从讨论风格到样板、批注、定稿和重新分派的 UI Design 工作流。',
  },
  '7.2': {
    id: 'spec-design-annotations-reassign',
    kind: 'spec',
    category: 'ui-design',
    placement: 'library',
    scope: 'project',
    summary: '连续多点批注、批量发送、版本对比与角色缺失后的重新分派。',
  },
  '7.3': {
    id: 'rule-ui-design-preview-isolation',
    kind: 'rule',
    category: 'ui-design',
    placement: 'targeted',
    scope: 'module:ui-design',
    summary: 'UI Design 预览运行在零权限隔离沙箱中，不能读取宿主文件或模型凭据。',
    bindTaskIds: ['P5.1', 'P5.2'],
  },
  '8.1': {
    id: 'spec-model-hub-structure',
    kind: 'spec',
    category: 'model-hub',
    placement: 'library',
    scope: 'project',
    summary: 'Model Hub 顶部配置列表与 API/CLI 双 Tab 结构，以及模型源探测、凭据与额度配置。',
  },
  '8.2': {
    id: 'rule-context-compaction',
    kind: 'rule',
    category: 'model-hub',
    placement: 'targeted',
    scope: 'module:flow,module:model-hub',
    summary: '上下文上限取模型窗口与用户档位的较小值，压缩阈值和上下文圆环实时一致。',
    bindTaskIds: ['P4A.2', 'P4B.2'],
  },
  '8.3': {
    id: 'rule-quota-widget-spec',
    kind: 'rule',
    category: 'model-hub',
    placement: 'targeted',
    scope: 'module:sidebar,module:quota',
    summary: '全站仅保留一套侧栏底部剩余额度进度条与折叠圆环，按唯一状态机展示且不虚构比例。',
    bindTaskIds: ['P3A.3', 'P3B.3'],
  },
  '11.1': {
    id: 'spec-p5-acceptance-flow',
    kind: 'spec',
    category: 'acceptance',
    placement: 'library',
    scope: 'project',
    summary: 'P5 从全新用户目录与空工作目录到设计定稿、开发实现和重启追溯的九步真机验收流程。',
  },
  '11.2': {
    id: 'rule-acceptance-boundary-cases',
    kind: 'rule',
    category: 'acceptance',
    placement: 'global',
    scope: 'project',
    summary: '必须覆盖的 R01–R15 边界用例与对应通过条件。',
  },
  '11.3': {
    id: 'spec-acceptance-evidence',
    kind: 'spec',
    category: 'acceptance',
    placement: 'library',
    scope: 'project',
    summary: '每次验收需记录的提交、系统、模型源、用例、命令、截图与未通过原因。',
  },
}

const DEVELOP_SECTION_SPECS: Readonly<Record<string, AssetSpec>> = {
  '09': {
    id: 'spec-command-concurrency-tools',
    kind: 'spec',
    category: 'commands',
    placement: 'library',
    scope: 'project',
    summary: '命令摘要、并发效率工具以及长输出与非零退出时的诚实报告规则。',
  },
  appendix: {
    id: 'reference-upstream-entrypoints',
    kind: 'reference',
    category: 'upstream',
    placement: 'library',
    scope: 'project',
    summary: '上游 Harness 架构、插件、工具、主题与配置文档的核对入口及参考提交。',
  },
}
const DEVELOP_SPECS: Readonly<Record<string, AssetSpec>> = {
  ...DEVELOP_H3_SPECS,
  ...DEVELOP_H3_SPECS_CONTINUED,
  ...DEVELOP_H3_SPECS_CONTINUED_2,
}

const DESIGN_SYSTEM_INTRO_SPEC: AssetSpec = {
  id: 'design-language-tech-stack',
  kind: 'design-language',
  category: 'design-system',
  placement: 'global',
  scope: 'project',
  summary: 'Counter 全站统一采用 shadcn/ui、Tailwind CSS v4 与 Radix UI，封装于 @counter/ui。',
}

const DESIGN_SYSTEM_SECTION_SPECS: Readonly<Record<string, AssetSpec>> = {
  '1': {
    id: 'arch-design-system-replacement',
    kind: 'architecture',
    category: 'design-system',
    placement: 'library',
    scope: 'project',
    summary: 'P1–P6 已接通 Tailwind 与 @counter/ui；P7–P8 继续替换残留原生 UI 组件并最终移除 --dsw-* 样式层。',
  },
  '2': {
    id: 'design-language-semantic-tokens',
    kind: 'design-language',
    category: 'design-system',
    placement: 'global',
    scope: 'project',
    summary: '所有 Counter 变量统一使用 --counter-* 前缀并通过 @theme inline 映射为 shadcn 工具类，支持三种暗色主题触发方式。',
  },
  '3': {
    id: 'design-language-typography-radius',
    kind: 'design-language',
    category: 'design-system',
    placement: 'global',
    scope: 'project',
    summary: '正文 14px/1.5、辅助说明 12px；圆角以 10px 为基准派生 6/8/14px；卡片使用 1px 边框与极轻阴影。',
  },
  '4': {
    id: 'design-language-focus-motion-responsive',
    kind: 'design-language',
    category: 'design-system',
    placement: 'global',
    scope: 'project',
    summary: '键盘控件统一 focus-visible ring-2；状态过渡 150ms 并响应减少动效；窄窗口自动换行、单列与截断。',
  },
  '5': {
    id: 'reference-design-system-inventory',
    kind: 'reference',
    category: 'design-system',
    placement: 'library',
    scope: 'project',
    summary: '基础原语、Model Hub、额度组件、Flow、UI Design、Timeline 界面清单与 P1.4 静态样例。',
  },
}

interface MarkdownSection {
  readonly heading: string
  readonly lines: readonly string[]
}

function splitByHeading(lines: readonly string[], pattern: RegExp): MarkdownSection[] {
  const sections: MarkdownSection[] = []
  let currentHeading = ''
  let currentLines: string[] = []
  for (const line of lines) {
    const match = pattern.exec(line)
    if (match !== null) {
      if (currentHeading !== '' || currentLines.some(item => item.trim() !== '')) {
        sections.push({ heading: currentHeading, lines: currentLines })
      }
      currentHeading = (match[1] ?? '').trim()
      currentLines = []
      continue
    }
    currentLines.push(line)
  }
  if (currentHeading !== '' || currentLines.some(item => item.trim() !== '')) {
    sections.push({ heading: currentHeading, lines: currentLines })
  }
  return sections
}

function stripTitleLine(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n')
  if (lines.length > 0 && /^#\s+/u.test(lines[0] ?? '')) lines.shift()
  return lines
}

function makeAsset(spec: AssetSpec, title: string, bodyLines: readonly string[]): TimelineImportAsset {
  const body = parseMarkdownBlocks(bodyLines.join('\n'))
  const fallback = title
  return {
    id: spec.id,
    title,
    kind: spec.kind,
    category: spec.category,
    placement: spec.placement ?? 'library',
    scope: spec.scope ?? 'project',
    summary: spec.summary || summarizeTimelineBlocks(body, fallback),
    body,
    bindTaskIds: spec.bindTaskIds ?? [],
  }
}

function h3TitleKey(heading: string): { readonly key: string; readonly title: string } | undefined {
  const match = /^(\d+\.\d+)\s+(.+)$/u.exec(heading)
  if (match === null) return undefined
  return { key: match[1] ?? '', title: (match[2] ?? '').trim() }
}

function parseDevelopAssetSections(sections: readonly MarkdownSection[]): TimelineImportAsset[] {
  const assets: TimelineImportAsset[] = []
  for (const section of sections) {
    if (section.heading === '') {
      const preamble = section.lines.filter(line => line.trim() !== '')
      if (preamble.length > 0) {
        assets.push(makeAsset(DEVELOP_PREAMBLE_SPEC, '产品定位、首个交付目标与阅读顺序', section.lines))
      }
      continue
    }
    const h2Match = /^(\d+[A-Z]?)\s*·\s*(.+)$/u.exec(section.heading)
    const appendixMatch = /^附录\s*·\s*(.+)$/u.exec(section.heading)
    if (appendixMatch !== null) {
      const spec = DEVELOP_SECTION_SPECS['appendix']
      if (spec === undefined) throw new TimelineValidationError('Missing appendix asset mapping')
      assets.push(makeAsset(spec, (appendixMatch[1] ?? '').trim(), section.lines))
      continue
    }
    if (h2Match === null) {
      throw new TimelineValidationError(`Unrecognized develop.md section heading: ${section.heading}`)
    }
    const sectionKey = h2Match[1] ?? ''
    if (sectionKey === '10' || sectionKey === '12') continue
    const directSpec = DEVELOP_SECTION_SPECS[sectionKey]
    if (directSpec !== undefined) {
      const preambleText = section.lines.filter(line => line.trim() !== '').join('\n')
      if (section.lines.some(line => /^###\s+/u.test(line))) {
        throw new TimelineValidationError(`Section ${sectionKey} unexpectedly contains subsections`)
      }
      assets.push(makeAsset(directSpec, (h2Match[2] ?? '').trim(), [preambleText]))
      continue
    }
    const h3Sections = splitByHeading(section.lines, /^###\s+(.+)$/u)
    const firstHeading = h3Sections[0]?.heading ?? ''
    if (h3Sections.length > 0 && firstHeading === '') {
      const lost = (h3Sections[0]?.lines ?? []).filter(line => line.trim() !== '')
      if (lost.length > 0) {
        throw new TimelineValidationError(`Section ${sectionKey} has unmapped intro content before its subsections`)
      }
    }
    for (const h3 of h3Sections) {
      if (h3.heading === '') continue
      const parsed = h3TitleKey(h3.heading)
      if (parsed === undefined) {
        throw new TimelineValidationError(`Unrecognized develop.md subsection heading: ${h3.heading}`)
      }
      const spec = DEVELOP_SPECS[parsed.key]
      if (spec === undefined) {
        throw new TimelineValidationError(`Missing asset classification for develop.md subsection ${parsed.key}`)
      }
      assets.push(makeAsset(spec, parsed.title, h3.lines))
    }
  }
  return assets
}

function parseDesignSystemSections(markdown: string): TimelineImportAsset[] {
  const lines = stripTitleLine(markdown)
  const h2Sections = splitByHeading(lines, /^##\s+(.+)$/u)
  const assets: TimelineImportAsset[] = []
  for (const section of h2Sections) {
    if (section.heading === '') {
      const intro = section.lines.filter(line => line.trim() !== '')
      if (intro.length > 0) {
        assets.push(makeAsset(DESIGN_SYSTEM_INTRO_SPEC, '全站 UI 技术栈', intro))
      }
      continue
    }
    const headingMatch = /^(\d+)\.\s+(.+)$/u.exec(section.heading)
    if (headingMatch === null) {
      throw new TimelineValidationError(`Unrecognized design-system.md section heading: ${section.heading}`)
    }
    const key = headingMatch[1] ?? ''
    const spec = DESIGN_SYSTEM_SECTION_SPECS[key]
    if (spec === undefined) {
      throw new TimelineValidationError(`Missing asset classification for design-system.md section ${key}`)
    }
    assets.push(makeAsset(spec, (headingMatch[2] ?? '').trim(), section.lines))
  }
  return assets
}

interface PhaseCommitInfo {
  readonly hash: string
  readonly occurredAt: string
}

function buildPhaseCommitMap(history: readonly TimelineHistoryCommit[]): Map<string, PhaseCommitInfo> {
  const map = new Map<string, PhaseCommitInfo>()
  const sorted = [...history].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  for (const commit of sorted) {
    if (/^docs\b/iu.test(commit.subject)) continue
    const upper = commit.subject.toUpperCase()
    const matches = new Set<string>()
    for (const match of upper.matchAll(/\bP(\d+[A-Z]?)\b/gu)) {
      matches.add(`P${match[1] ?? ''}`)
    }
    for (const token of matches) {
      map.set(token, { hash: commit.hash, occurredAt: commit.occurredAt })
    }
  }
  return map
}

function normalizeRowsForTable(lines: readonly string[]): string[][] {
  const rows: string[][] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue
    const cells = trimmed.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(cell => cell.trim())
    if (cells.every(cell => /^:?-{2,}:?$/u.test(cell))) continue
    rows.push(cells)
  }
  return rows
}

interface RawRoadmapTask {
  readonly id: string
  readonly title: string
  readonly checked: boolean
}

function parseRoadmapSections(
  lines: readonly string[],
  history: readonly TimelineHistoryCommit[],
  fallbackOccurredAt: string,
): {
  readonly phases: TimelineImportPhase[]
  readonly tasks: TimelineImportTask[]
  readonly events: TimelineImportEvent[]
} {
  const phaseCommitMap = buildPhaseCommitMap(history)
  const h3Sections = splitByHeading(lines, /^###\s+(.+)$/u)
  const phases: TimelineImportPhase[] = []
  const tasks: TimelineImportTask[] = []
  const events: TimelineImportEvent[] = []
  let phaseOrder = 0

  for (const section of h3Sections) {
    if (section.heading === '') {
      const planText = section.lines.join('\n').trim()
      if (planText !== '') {
        phases.push({
          key: '__plan__',
          title: '开发路线说明',
          summary: planText,
          prerequisite: '',
          exitCriteria: '',
          sortOrder: -1,
        })
      }
      continue
    }
    if (section.heading.includes('当前基线')) {
      const latest = [...history].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1)
      const syncCommit = history.find(commit => /sync P1-P6 baseline/iu.test(commit.subject)) ?? latest
      events.push({
        id: 'history:baseline-handoff',
        kind: 'history',
        title: section.heading,
        summary: section.lines.join('\n').trim() || section.heading,
        occurredAt: syncCommit?.occurredAt ?? fallbackOccurredAt,
        phase: '',
        taskId: null,
        assetId: null,
        roleId: 'main',
        gitRev: syncCommit?.hash ?? null,
        status: null,
      })
      continue
    }
    const phaseMatch = /^(P\d+[A-Z]?)\b/u.exec(section.heading)
    if (phaseMatch === null) {
      throw new TimelineValidationError(`Unrecognized roadmap subsection heading: ${section.heading}`)
    }
    const phaseCode = phaseMatch[1] ?? ''
    const phaseKey = section.heading.trim()
    phaseOrder += 1
    let prerequisite = ''
    let exitCriteria = ''
    let mode: 'none' | 'prerequisite' | 'exit' = 'none'
    const summaryLines: string[] = []
    const rawTasks: RawRoadmapTask[] = []
    for (const rawLine of section.lines) {
      const trimmed = rawLine.trim()
      if (trimmed === '') {
        mode = 'none'
        continue
      }
      const prerequisiteMatch = /^\*\*前置\*\*\s*(.*)$/u.exec(trimmed)
      if (prerequisiteMatch !== null) {
        prerequisite = (prerequisiteMatch[1] ?? '').trim()
        mode = 'prerequisite'
        continue
      }
      const exitMatch = /^\*\*退出条件\*\*\s*(.*)$/u.exec(trimmed)
      if (exitMatch !== null) {
        exitCriteria = (exitMatch[1] ?? '').trim()
        mode = 'exit'
        continue
      }
      const bulletMatch = /^- \[([ xX])\]\s+(\S+)\s+(.+)$/u.exec(trimmed)
      if (bulletMatch !== null) {
        rawTasks.push({
          id: bulletMatch[2] ?? '',
          title: (bulletMatch[3] ?? '').trim(),
          checked: (bulletMatch[1] ?? '').toLowerCase() === 'x',
        })
        mode = 'none'
        continue
      }
      if (mode === 'prerequisite') {
        prerequisite = `${prerequisite} ${trimmed}`.trim()
      } else if (mode === 'exit') {
        exitCriteria = `${exitCriteria} ${trimmed}`.trim()
      } else {
        summaryLines.push(trimmed)
      }
    }
    phases.push({
      key: phaseKey,
      title: phaseKey,
      summary: summaryLines.join('\n'),
      prerequisite,
      exitCriteria,
      sortOrder: phaseOrder,
    })
    const alias = phaseCode === 'P3B' ? 'P3A' : phaseCode
    const commit = phaseCommitMap.get(phaseCode) ?? phaseCommitMap.get(alias)
    const baseTime = new Date(commit?.occurredAt ?? fallbackOccurredAt)
    const baseMs = Number.isNaN(baseTime.getTime()) ? 0 : baseTime.getTime()
    rawTasks.forEach((rawTask, taskIndex) => {
      const status: TimelineImportTask['status'] = rawTask.checked ? 'done' : 'planned'
      const sortOrder = phaseOrder * 1000 + taskIndex * 10
      tasks.push({
        id: rawTask.id,
        title: rawTask.title,
        goal: rawTask.title,
        acceptance: exitCriteria !== '' ? [exitCriteria] : [],
        phase: phaseKey,
        sortOrder,
        dependsOn: [],
        status,
        gitCheckpoint: rawTask.checked ? (commit?.hash ?? null) : null,
        phaseSortOrder: phaseOrder,
      })
      if (rawTask.checked) {
        events.push({
          id: `acceptance:${rawTask.id}`,
          kind: 'acceptance',
          title: `Accepted ${rawTask.id}: ${rawTask.title}`,
          summary: `Completed ${rawTask.id} (${phaseCode}).`,
          occurredAt: new Date(baseMs + (taskIndex + 1) * 1000).toISOString(),
          phase: phaseKey,
          taskId: rawTask.id,
          assetId: null,
          roleId: 'main',
          gitRev: commit?.hash ?? null,
          status: 'accepted',
        })
      }
    })
  }
  return { phases, tasks, events }
}

function parseFirstBatchSection(
  sectionLines: readonly string[],
  history: readonly TimelineHistoryCommit[],
  fallbackOccurredAt: string,
): {
  readonly phase: TimelineImportPhase
  readonly tasks: readonly TimelineImportTask[]
  readonly events: readonly TimelineImportEvent[]
} {
  const rows = normalizeRowsForTable(sectionLines)
  const dataRows = rows.filter(row => row.length >= 3 && row[0] !== '顺序')
  const narrative = sectionLines
    .filter(line => !line.trim().startsWith('|'))
    .map(line => line.trim())
    .filter(line => line !== '')
    .join('\n')
  const phaseKey = 'P0 · 第一批开发任务'
  const sortedHistory = [...history].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  const baseCommit = sortedHistory[0]
  const baseMsValue = new Date(baseCommit?.occurredAt ?? fallbackOccurredAt).getTime()
  const baseMs = Number.isNaN(baseMsValue) ? 0 : baseMsValue
  const tasks: TimelineImportTask[] = []
  const events: TimelineImportEvent[] = []
  dataRows.forEach((row, index) => {
    const order = (row[0] ?? '').trim()
    const workItem = (row[1] ?? '').trim()
    const deliverable = (row[2] ?? '').trim()
    const numeric = Number.parseInt(order, 10)
    const taskId = `P0.${String(Number.isNaN(numeric) ? index + 1 : numeric)}`
    const taskTitle = workItem
    tasks.push({
      id: taskId,
      title: taskTitle,
      goal: taskTitle,
      acceptance: deliverable === '' ? [] : [`交付物：${deliverable}`],
      phase: phaseKey,
      sortOrder: index * 10,
      dependsOn: [],
      status: 'done',
      gitCheckpoint: baseCommit?.hash ?? null,
      phaseSortOrder: 0,
    })
    events.push({
      id: `acceptance:${taskId}`,
      kind: 'acceptance',
      title: `Accepted ${taskId}: ${taskTitle}`,
      summary: deliverable === '' ? `Completed ${taskId} (${phaseKey}).` : `交付物：${deliverable}`,
      occurredAt: new Date(baseMs + (index + 1) * 1000).toISOString(),
      phase: phaseKey,
      taskId,
      assetId: null,
      roleId: 'main',
      gitRev: baseCommit?.hash ?? null,
      status: 'accepted',
    })
  })
  return {
    phase: {
      key: phaseKey,
      title: phaseKey,
      summary: narrative,
      prerequisite: '',
      exitCriteria: '',
      sortOrder: 0,
    },
    tasks,
    events,
  }
}

/**
 * Classify and structure the legacy development and design-system Markdown into a Timeline 4.0 seed.
 * Unknown sections fail loud so no content is silently dropped during migration.
 * @param input - Legacy Markdown texts, commit history, and fallback timestamp for undated events.
 * @returns Classified phases, tasks, assets, and chronological events.
 */
export function buildCounterTimelineSeed(input: {
  readonly developMarkdown: string
  readonly designSystemMarkdown: string
  readonly history: readonly TimelineHistoryCommit[]
  readonly fallbackOccurredAt?: string
}): TimelineDocSeed {
  const sortedHistory = [...input.history].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  const fallbackOccurredAt = input.fallbackOccurredAt
    ?? sortedHistory[0]?.occurredAt
    ?? '1970-01-01T00:00:00.000Z'
  const developLines = stripTitleLine(input.developMarkdown)
  const developSections = splitByHeading(developLines, /^##\s+(.+)$/u)
  const assets = parseDevelopAssetSections(developSections)
  assets.push(...parseDesignSystemSections(input.designSystemMarkdown))

  const phases: TimelineImportPhase[] = []
  const tasks: TimelineImportTask[] = []
  const events: TimelineImportEvent[] = []

  for (const section of developSections) {
    const match = /^(\d+[A-Z]?)\s*·\s*(.+)$/u.exec(section.heading)
    if (match === null) continue
    if (match[1] === '10') {
      const roadmap = parseRoadmapSections(section.lines, input.history, fallbackOccurredAt)
      phases.push(...roadmap.phases)
      tasks.push(...roadmap.tasks)
      events.push(...roadmap.events)
    } else if (match[1] === '12') {
      const firstBatch = parseFirstBatchSection(section.lines, input.history, fallbackOccurredAt)
      phases.push(firstBatch.phase)
      tasks.push(...firstBatch.tasks)
      events.push(...firstBatch.events)
    }
  }

  const phaseByCode = new Map<string, string>()
  for (const phase of phases) {
    const codeMatch = /^(P\d+[A-Z]?)\b/u.exec(phase.title)
    if (codeMatch !== null) phaseByCode.set(codeMatch[1] ?? '', phase.title)
  }
  for (const commit of sortedHistory) {
    const upper = commit.subject.toUpperCase()
    const tokenMatch = /\bP(\d+[A-Z]?)\b/u.exec(upper)
    const phase = tokenMatch === null ? '' : (phaseByCode.get(`P${tokenMatch[1] ?? ''}`) ?? '')
    events.push({
      id: `history:${commit.hash}`,
      kind: 'history',
      title: commit.subject,
      summary: commit.body?.trim() || `Commit ${commit.hash}: ${commit.subject}`,
      occurredAt: commit.occurredAt,
      phase,
      taskId: null,
      assetId: null,
      roleId: null,
      gitRev: commit.hash,
      status: null,
    })
  }

  const assetIds = new Set<string>()
  for (const asset of assets) {
    if (assetIds.has(asset.id)) throw new TimelineValidationError(`Duplicate Timeline asset id: ${asset.id}`)
    assetIds.add(asset.id)
  }
  const taskIds = new Set<string>()
  for (const task of tasks) {
    if (taskIds.has(task.id)) throw new TimelineValidationError(`Duplicate Timeline task id: ${task.id}`)
    taskIds.add(task.id)
  }

  phases.sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key))
  tasks.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
  events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id))
  return { phases, tasks, assets, events }
}
