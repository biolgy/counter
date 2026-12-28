/**
 * `@counter/ui/client` — Counter shadcn/ui primitives, Tailwind CSS v4 theme bridge,
 * and P1.4 design-system showcase samples.
 * @module @counter/ui/client
 */

import './styles/counter-ui.css'

/** The loader registers this module before the settings client requests its exports. */
export function apply(): void {}

export * from './primitives.ts'

export { ContextRing, type ContextRingProps } from './samples/ContextRing.tsx'
export { RoleMessageSample, type RoleInstanceStatus, type RoleMessageSampleProps } from './samples/RoleMessageSample.tsx'
export { ParallelGroupSample, type ParallelBranchItem, type ParallelGroupSampleProps } from './samples/ParallelGroupSample.tsx'
export { DesignCardSample, type DesignCardSampleProps } from './samples/DesignCardSample.tsx'
export { QuotaBarSample, type QuotaBarSampleProps, type QuotaDisplayState } from './samples/QuotaBarSample.tsx'
export { ModelHubSample } from './samples/ModelHubSample.tsx'
export { OnboardingBannerSample, type OnboardingBannerSampleProps } from './samples/OnboardingBannerSample.tsx'
export { CounterDesignShowcase } from './samples/CounterDesignShowcase.tsx'

export { ChartContainer, type ChartConfig } from './components/ui/chart.tsx'
export { PolarAngleAxis, RadialBar, RadialBarChart } from 'recharts'
export { Clock3, Gauge, GitBranch, History, MessageSquare, Pin, Workflow, RefreshCw, Settings2 } from 'lucide-react'
export {
  ArrowUpRight, BookOpen, Boxes, Circle, CircleCheck, CircleDashed, CirclePause, CircleX, FileText, Filter,
  GitCommitHorizontal, GitFork, Layers, LayoutDashboard, ListTree, Search, TriangleAlert, UserRound,
} from 'lucide-react'
export { Canvas } from './components/ai-elements/canvas.tsx'
export {
  Panel as CanvasPanel, Position, MarkerType, useReactFlow, useViewport, getViewportForBounds, useStore as useCanvasStore,
  type Edge as CanvasEdge, type Node as CanvasNode,
} from '@xyflow/react'
export { Pie, PieChart } from 'recharts'
export { Plus, Minus, Maximize, Network, List, SlidersHorizontal } from 'lucide-react'
export { Message, MessageContent, PromptInputButton, PromptInputSubmit, PromptInputTools } from './components/ai-elements/conversation.tsx'
export { Check, ChevronDown, ChevronRight, Copy, Cpu, Folder, FolderOpen, X } from 'lucide-react'
export { Tool, ToolHeader, ToolContent } from './components/ai-elements/tool.tsx'
export { Database, Undo2, Sun, Moon, Archive, Settings, Keyboard } from 'lucide-react'
export { Spinner } from './components/ui/spinner.tsx'
export { ChevronLeft, ChevronUp, Ellipsis, ListOrdered, Pencil, Send, Trash2 } from 'lucide-react'
export { Brain, CircleHelp, Code2, Globe, ListChecks, Terminal, Users, Wrench } from 'lucide-react'
export { Play, Plug, Target, Eye, ShieldCheck, ShieldAlert, FolderPen, Wifi, WifiOff } from 'lucide-react'
export { CalendarDays, Download, ExternalLink, Info, Link2, Pause, RotateCcw, Monitor, Tablet, Smartphone, Columns2, EyeOff } from 'lucide-react'
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from './components/ui/dialog.tsx'
export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from './components/ui/sheet.tsx'
export { ResizablePanelGroup, ResizablePanel, ResizableHandle } from './components/ui/resizable.tsx'
export { Calendar } from './components/ui/calendar.tsx'
export { MermaidBlock, type MermaidBlockProps } from './components/ui/mermaid-block.tsx'
export { FloatingSurface, type FloatingSurfaceProps } from './components/ui/surface.tsx'
export { ToastBanner, type ToastBannerAction, type ToastBannerProps } from './components/ui/toast-banner.tsx'
export {
  Tooltip,
  TooltipContent,
  TooltipHint,
  TooltipProvider,
  TooltipTrigger,
  type TooltipHintProps,
} from './components/ui/tooltip.tsx'
export { Kbd, KbdGroup } from './components/ui/kbd.tsx'
