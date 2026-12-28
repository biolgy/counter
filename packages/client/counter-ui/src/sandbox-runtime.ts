/**
 * Zero-privilege browser runtime bundled once into `lib/sandbox-runtime.iife.js` and
 * inlined into Counter's air-gapped UI Design preview `iframe` (`sandbox="allow-scripts"`).
 * Exposes browser-only Counter primitives, React, ReactDOM, curated `lucide-react` icons, and a lightweight
 * CSS-backed `motion` shim — never any Node, Electron, network, or host bridge APIs.
 */

import * as ui from './client/primitives.ts'
import themeCss from './client/styles/counter-ui.css?inline'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Book,
  BookOpen,
  Bookmark,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Folder,
  Globe,
  Heart,
  Home,
  Image,
  Info,
  Layers,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  Lock,
  Mail,
  Menu,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Sun,
  Tag,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react'

interface MotionProps extends React.HTMLAttributes<HTMLElement> {
  readonly initial?: Record<string, unknown> | boolean
  readonly animate?: Record<string, unknown>
  readonly exit?: Record<string, unknown>
  readonly transition?: Record<string, unknown>
  readonly whileHover?: Record<string, unknown>
  readonly whileTap?: Record<string, unknown>
  readonly layout?: boolean | string
}

function toTransformStyle(values: Record<string, unknown> | undefined): React.CSSProperties {
  if (values === undefined || typeof values !== 'object') return {}
  const style: React.CSSProperties = {}
  const transforms: string[] = []
  if (typeof values['opacity'] === 'number') style.opacity = values['opacity']
  if (typeof values['x'] === 'number') transforms.push(`translateX(${String(values['x'])}px)`)
  if (typeof values['y'] === 'number') transforms.push(`translateY(${String(values['y'])}px)`)
  if (typeof values['scale'] === 'number') transforms.push(`scale(${String(values['scale'])})`)
  if (typeof values['rotate'] === 'number') transforms.push(`rotate(${String(values['rotate'])}deg)`)
  if (transforms.length > 0) style.transform = transforms.join(' ')
  return style
}

function createMotionElement(tag: string): React.ForwardRefExoticComponent<MotionProps & React.RefAttributes<HTMLElement>> {
  return React.forwardRef<HTMLElement, MotionProps>(function MotionElement(props, ref) {
    const {
      initial,
      animate,
      exit: _exit,
      transition,
      whileHover,
      whileTap,
      layout: _layout,
      style,
      onMouseEnter,
      onMouseLeave,
      onMouseDown,
      onMouseUp,
      children,
      ...rest
    } = props
    const [mounted, setMounted] = React.useState(initial === false || initial === undefined)
    const [hovered, setHovered] = React.useState(false)
    const [pressed, setPressed] = React.useState(false)

    React.useEffect(() => {
      if (initial === false || initial === undefined) return
      const frame = requestAnimationFrame(() => { setMounted(true) })
      return () => { cancelAnimationFrame(frame) }
    }, [initial])

    const durationSec = typeof transition?.['duration'] === 'number' ? transition['duration'] : 0.22
    const delaySec = typeof transition?.['delay'] === 'number' ? transition['delay'] : 0
    const initialStyles = !mounted && typeof initial === 'object' ? toTransformStyle(initial) : {}
    const animateStyles = mounted ? toTransformStyle(animate) : {}
    const hoverStyles = hovered ? toTransformStyle(whileHover) : {}
    const tapStyles = pressed ? toTransformStyle(whileTap) : {}

    const mergedStyle: React.CSSProperties = {
      transition: `opacity ${String(durationSec)}s cubic-bezier(0.22, 1, 0.36, 1) ${String(delaySec)}s, transform ${String(durationSec)}s cubic-bezier(0.22, 1, 0.36, 1) ${String(delaySec)}s`,
      ...style,
      ...initialStyles,
      ...animateStyles,
      ...hoverStyles,
      ...tapStyles,
    }

    return React.createElement(
      tag,
      {
        ...rest,
        ref,
        style: mergedStyle,
        onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
          if (whileHover !== undefined) setHovered(true)
          onMouseEnter?.(e)
        },
        onMouseLeave: (e: React.MouseEvent<HTMLElement>) => {
          if (whileHover !== undefined) setHovered(false)
          if (whileTap !== undefined) setPressed(false)
          onMouseLeave?.(e)
        },
        onMouseDown: (e: React.MouseEvent<HTMLElement>) => {
          if (whileTap !== undefined) setPressed(true)
          onMouseDown?.(e)
        },
        onMouseUp: (e: React.MouseEvent<HTMLElement>) => {
          if (whileTap !== undefined) setPressed(false)
          onMouseUp?.(e)
        },
      },
      children,
    )
  })
}

const motionCache = new Map<string, React.ForwardRefExoticComponent<MotionProps & React.RefAttributes<HTMLElement>>>()
const motion = new Proxy<Record<string, unknown>>(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      let cached = motionCache.get(prop)
      if (cached === undefined) {
        cached = createMotionElement(prop)
        motionCache.set(prop, cached)
      }
      return cached
    },
  },
)

function AnimatePresence({ children }: { readonly children?: React.ReactNode }): React.ReactNode {
  return React.createElement(React.Fragment, null, children)
}

function FallbackIcon(props: React.SVGProps<SVGSVGElement>): React.ReactNode {
  return React.createElement(
    'svg',
    {
      width: 16,
      height: 16,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      ...props,
    },
    React.createElement('circle', { cx: 12, cy: 12, r: 8 }),
  )
}

const CURATED_ICONS: Record<string, unknown> = {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Book,
  BookOpen,
  Bookmark,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Folder,
  Globe,
  Heart,
  Home,
  Image,
  Info,
  Layers,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  Lock,
  Mail,
  Menu,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Sun,
  Tag,
  Trash2,
  Upload,
  User,
  X,
}

const lucideProxy = new Proxy<Record<string, unknown>>(
  CURATED_ICONS,
  {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === '__esModule') return true
      if (prop in target) return target[prop]
      if (/^[A-Z]/u.test(prop)) return FallbackIcon
      return undefined
    },
  },
)

// Existing designs keep their original CSS until they import the UI module.
let uiInstalled = false
function loadUi(): typeof ui {
  if (!uiInstalled) {
    const style = document.createElement('style')
    style.textContent = themeCss
    document.head.prepend(style)
    document.body.classList.add('counter-ui-root')
    uiInstalled = true
  }
  return ui
}

const runtime = {
  loadUi,
  React,
  ReactDOM: { ...ReactDOM, createRoot },
  createRoot,
  lucide: lucideProxy,
  motion: {
    motion,
    AnimatePresence,
    useReducedMotion: () =>
      typeof document !== 'undefined' && document.documentElement.dataset['reducedMotion'] === 'true',
  },
}

;(globalThis as { __COUNTER_SANDBOX_RUNTIME__?: typeof runtime }).__COUNTER_SANDBOX_RUNTIME__ = runtime
