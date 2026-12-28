/**
 * Restricted UI Design prototype compiler and zero-privilege `srcdoc` HTML builder (R11).
 * - Enforces static allowlist of browser-only dependencies (`react`, `react-dom`, `lucide-react`, `motion`).
 * - Rejects Node/Electron/host/network/storage escapes before compilation.
 * - Compiles TSX/JSX locally via `typescript` and Tailwind v4 utilities locally via `tailwindcss` (zero CDN).
 * - Produces self-contained `srcdoc` HTML with strict `default-src 'none'` CSP and a validated `postMessage`
 *   bridge supporting `interact` / `annotate` separation, numbered pin overlays (Figure 1), `replay`, and
 *   `prefers-reduced-motion` emulation.
 * @module @deepseek-ai/dsh-web-app/counter-design-sandbox
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)

/** Maximum accepted prototype source code size in UTF-8 bytes. */
export const MAX_DESIGN_CODE_BYTES = 128 * 1024

/** Maximum accepted demo data JSON size in UTF-8 bytes. */
export const MAX_DESIGN_DEMO_DATA_BYTES = 64 * 1024

/** Allowlisted bare module specifiers available inside the design preview sandbox. */
export const ALLOWED_SANDBOX_IMPORTS: ReadonlySet<string> = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  '@counter/ui/client',
  'lucide-react',
  'framer-motion',
  'motion/react',
  'motion',
])

/** Result of compiling and validating one UI Design prototype source. */
export interface CompiledDesignArtifact {
  readonly ok: true
  readonly compiledJs: string
  readonly compiledCss: string
  readonly dependencies: readonly string[]
}

/** Structured failure returned when security policy or compilation fails. */
export interface DesignCompileFailure {
  readonly ok: false
  readonly code: 'SANDBOX_POLICY_VIOLATION' | 'SYNTAX_ERROR' | 'INVALID_DEMO_DATA' | 'SIZE_LIMIT_EXCEEDED'
  readonly error: string
}

/** Pin overlay descriptor pushed from host into the preview iframe. */
export interface PreviewPinDescriptor {
  readonly id: string
  readonly pinNumber: number
  readonly stableId: string
  readonly domPath: string
  readonly relX: number
  readonly relY: number
  readonly active?: boolean
}

const FORBIDDEN_PATTERNS: readonly { readonly re: RegExp; readonly reason: string }[] = [
  { re: /\bprocess\s*\.\s*env\b/u, reason: 'Access to process.env is forbidden in design previews' },
  { re: /\bglobalThis\s*\.\s*process\b/u, reason: 'Access to process is forbidden in design previews' },
  { re: /\b(?:window|globalThis)\s*\.\s*(?:parent|top)\b/u, reason: 'Direct window.parent/top access is forbidden in design previews' },
  { re: /\b(?:parent|top)\s*\.\s*document\b/u, reason: 'Cross-frame parent/top document access is forbidden' },
  { re: /\bdocument\s*\.\s*cookie\b/u, reason: 'Cookie access is forbidden in design previews' },
  { re: /\b(?:localStorage|sessionStorage|indexedDB)\b/u, reason: 'Browser storage access is forbidden in design previews' },
  { re: /\b(?:XMLHttpRequest|WebSocket|EventSource)\b/u, reason: 'Network clients are forbidden in design previews' },
  { re: /\bnavigator\s*\.\s*sendBeacon\b/u, reason: 'Network beacons are forbidden in design previews' },
  { re: /\bfetch\s*\(/u, reason: 'Outbound fetch() calls are forbidden in design previews; use DEMO_DATA instead' },
  { re: /\beval\s*\(/u, reason: 'eval() is forbidden in design previews' },
  { re: /\bnew\s+Function\b/u, reason: 'new Function() is forbidden in design previews' },
  { re: /\bimportScripts\s*\(/u, reason: 'importScripts() is forbidden in design previews' },
  { re: /\b(?:electronAPI|dshDesktop|ipcRenderer)\b/u, reason: 'Host Electron bridges are forbidden in design previews' },
]

const STATIC_IMPORT_RE = /(?:^|[\n;])\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gu
const DYNAMIC_IMPORT_RE = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/gu

/**
 * Validate designer-authored source code and demo data against R11 sandbox security rules.
 * @param code - Raw TSX/JSX prototype source.
 * @param demoDataJson - JSON string providing prototype demo data.
 * @returns Validation pass with discovered allowlisted dependencies, or structured rejection.
 */
export function validateDesignSource(
  code: string,
  demoDataJson: string,
): { readonly ok: true; readonly dependencies: readonly string[] } | DesignCompileFailure {
  if (Buffer.byteLength(code, 'utf8') > MAX_DESIGN_CODE_BYTES) {
    return {
      ok: false,
      code: 'SIZE_LIMIT_EXCEEDED',
      error: `Design source exceeds ${String(MAX_DESIGN_CODE_BYTES)} bytes limit`,
    }
  }
  if (Buffer.byteLength(demoDataJson, 'utf8') > MAX_DESIGN_DEMO_DATA_BYTES) {
    return {
      ok: false,
      code: 'SIZE_LIMIT_EXCEEDED',
      error: `Demo data JSON exceeds ${String(MAX_DESIGN_DEMO_DATA_BYTES)} bytes limit`,
    }
  }
  try {
    JSON.parse(demoDataJson)
  } catch (error: unknown) {
    return {
      ok: false,
      code: 'INVALID_DEMO_DATA',
      error: `Invalid demoData JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const discovered = new Set<string>(['react', 'tailwindcss'])
  const checkSpecifier = (spec: string): DesignCompileFailure | null => {
    const clean = spec.trim()
    if (!ALLOWED_SANDBOX_IMPORTS.has(clean)) {
      return {
        ok: false,
        code: 'SANDBOX_POLICY_VIOLATION',
        error: `[R11] Disallowed import "${clean}". Allowed preview dependencies: ${[...ALLOWED_SANDBOX_IMPORTS].join(', ')}`,
      }
    }
    discovered.add(clean)
    return null
  }

  for (const match of code.matchAll(STATIC_IMPORT_RE)) {
    const spec = match[1]
    if (spec !== undefined) {
      const err = checkSpecifier(spec)
      if (err !== null) return err
    }
  }
  for (const match of code.matchAll(DYNAMIC_IMPORT_RE)) {
    const spec = match[1]
    if (spec !== undefined) {
      const err = checkSpecifier(spec)
      if (err !== null) return err
    }
  }

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.re.test(code)) {
      return {
        ok: false,
        code: 'SANDBOX_POLICY_VIOLATION',
        error: `[R11] ${rule.reason}`,
      }
    }
  }

  return { ok: true, dependencies: [...discovered] }
}

interface TailwindCompilerLike {
  build(candidates: string[]): string
}

let cachedTwCompilerPromise: Promise<TailwindCompilerLike> | undefined

async function getTailwindCompiler(): Promise<TailwindCompilerLike> {
  if (cachedTwCompilerPromise === undefined) {
    cachedTwCompilerPromise = (async () => {
      const tw = (await import('tailwindcss')) as {
        compile(
          css: string,
          opts: {
            loadStylesheet(id: string, base: string): Promise<{ path: string; base: string; content: string }>
          },
        ): Promise<TailwindCompilerLike>
      }
      const twPkgPath = require.resolve('tailwindcss/package.json')
      const twBase = dirname(twPkgPath)
      return tw.compile('@import "tailwindcss";', {
        loadStylesheet: (id, base) => {
          const target = id === 'tailwindcss' ? join(twBase, 'index.css') : resolve(base, id)
          return Promise.resolve({
            path: target,
            base: dirname(target),
            content: readFileSync(target, 'utf8'),
          })
        },
      })
    })()
  }
  return cachedTwCompilerPromise
}

/** Extract potential Tailwind class tokens from TSX/JSX source strings. */
function extractTailwindCandidates(code: string): string[] {
  const tokens = new Set<string>()
  const rawTokens = code.match(/[A-Za-z0-9_:/[\]().%#!-]+/gu) ?? []
  for (const token of rawTokens) {
    if (token.length >= 2 && token.length <= 96) {
      tokens.add(token)
    }
  }
  // Ensure common baseline utilities for wrapper/error states are present.
  for (const base of ['min-h-screen', 'bg-white', 'text-neutral-900', 'antialiased', 'p-6']) {
    tokens.add(base)
  }
  return [...tokens]
}

interface TypeScriptLike {
  ScriptTarget: { ES2022: number }
  ModuleKind: { CommonJS: number }
  JsxEmit: { React: number }
  DiagnosticCategory: { Error: number }
  transpileModule(
    input: string,
    options: {
      fileName: string
      reportDiagnostics: boolean
      compilerOptions: {
        jsx: number
        module: number
        target: number
        esModuleInterop: boolean
        allowSyntheticDefaultImports: boolean
      }
    },
  ): {
    outputText: string
    diagnostics?: readonly {
      category: number
      messageText: string | { messageText: string }
      file?: { getLineAndCharacterOfPosition(pos: number): { line: number; character: number } }
      start?: number
    }[]
  }
}

/**
 * Validate and compile a designer-authored React TSX/JSX prototype into sandboxed JS + Tailwind CSS.
 * @param code - Designer TSX/JSX source exporting a default React component (or named `App` / `Preview`).
 * @param demoDataJson - JSON string injected as `DEMO_DATA` prop and global.
 * @returns Compiled artifact or structured failure.
 */
export async function compileDesignPrototype(
  code: string,
  demoDataJson = '{}',
): Promise<CompiledDesignArtifact | DesignCompileFailure> {
  const validated = validateDesignSource(code, demoDataJson)
  if (!validated.ok) return validated

  const ts = require('typescript') as TypeScriptLike
  const transpiled = ts.transpileModule(code, {
    fileName: 'DesignPrototype.tsx',
    reportDiagnostics: true,
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
  })

  const syntaxErrors = (transpiled.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  if (syntaxErrors.length > 0) {
    const first = syntaxErrors[0]
    let msg = 'Syntax error'
    if (first !== undefined) {
      msg = typeof first.messageText === 'string' ? first.messageText : first.messageText.messageText
    }
    const pos = first?.file !== undefined && first.start !== undefined
      ? first.file.getLineAndCharacterOfPosition(first.start)
      : undefined
    const loc = pos !== undefined ? ` (line ${String(pos.line + 1)}, col ${String(pos.character + 1)})` : ''
    return {
      ok: false,
      code: 'SYNTAX_ERROR',
      error: `TypeScript/JSX syntax error${loc}: ${msg}`,
    }
  }

  let compiledCss = ''
  try {
    const twCompiler = await getTailwindCompiler()
    compiledCss = twCompiler.build(extractTailwindCandidates(code))
  } catch (error: unknown) {
    return {
      ok: false,
      code: 'SYNTAX_ERROR',
      error: `Tailwind CSS compilation failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  return {
    ok: true,
    compiledJs: transpiled.outputText,
    compiledCss,
    dependencies: validated.dependencies,
  }
}

let cachedSandboxRuntimeScript: string | undefined

function loadSandboxRuntimeScript(): string {
  if (cachedSandboxRuntimeScript !== undefined) return cachedSandboxRuntimeScript
  cachedSandboxRuntimeScript = readFileSync(require.resolve('@counter/ui/sandbox-runtime'), 'utf8')
  return cachedSandboxRuntimeScript
}

function escapeInlineScript(source: string): string {
  return source.replace(/<\/script/giu, '<\\/script')
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/giu, '<\\/style')
}

/**
 * Assemble a complete, air-gapped `srcdoc` HTML document for an `<iframe sandbox="allow-scripts">`.
 * Never grants `allow-same-origin`, network access, storage, or host bridges (R11).
 * @param params - Compiled JS/CSS, demo data, design metadata, and optional initial mode.
 * @returns Self-contained HTML string ready for iframe `srcDoc`.
 */
export function buildSandboxedPreviewHtml(params: {
  readonly designId: string
  readonly version: number
  readonly title: string
  readonly compiledJs: string
  readonly compiledCss: string
  readonly demoDataJson: string
  readonly initialMode?: 'interact' | 'annotate'
  readonly reducedMotion?: boolean
}): string {
  const runtimeScript = escapeInlineScript(loadSandboxRuntimeScript())
  const safeCss = escapeInlineStyle(params.compiledCss)
  const safeJs = escapeInlineScript(params.compiledJs)
  const safeMeta = escapeInlineScript(JSON.stringify({
    designId: params.designId,
    version: params.version,
    title: params.title,
    initialMode: params.initialMode ?? 'interact',
    reducedMotion: params.reducedMotion === true,
  }))
  const safeDemoData = escapeInlineScript(params.demoDataJson)

  return `<!DOCTYPE html>
<html lang="en"${params.reducedMotion === true ? ' data-reduced-motion="true"' : ''}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />
<style>
${safeCss}
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #111827;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
html[data-reduced-motion="true"] *,
html[data-reduced-motion="true"] *::before,
html[data-reduced-motion="true"] *::after {
  animation-duration: 0.01ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.01ms !important;
  scroll-behavior: auto !important;
}
#__counter_hover_box {
  position: fixed;
  pointer-events: none;
  z-index: 2147483640;
  border: 1.5px solid #bf502e;
  background: rgba(191, 80, 46, 0.06);
  border-radius: 6px;
  display: none;
  box-sizing: border-box;
  transition: all 70ms ease-out;
}
#__counter_hover_tag {
  position: absolute;
  top: -22px;
  left: -1px;
  background: #a84324;
  color: #ffffff;
  font-size: 11px;
  line-height: 18px;
  padding: 0 6px;
  border-radius: 4px;
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: ui-sans-serif, system-ui, sans-serif;
}
#__counter_pins_layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483642;
}
.counter-pin-dot {
  position: absolute;
  pointer-events: auto;
  width: 24px;
  height: 24px;
  margin-left: -12px;
  margin-top: -12px;
  border-radius: 9999px;
  background: #bf502e;
  color: #ffffff;
  border: 2px solid #ffffff;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.24);
  font-size: 11px;
  font-weight: 600;
  line-height: 20px;
  text-align: center;
  cursor: pointer;
  user-select: none;
  transition: transform 120ms ease, background-color 120ms ease;
}
.counter-pin-dot:hover,
.counter-pin-dot[data-active="true"] {
  transform: scale(1.14);
  background: #a84324;
}
.counter-pin-highlight {
  position: absolute;
  pointer-events: none;
  border: 1.5px solid #bf502e;
  background: rgba(191, 80, 46, 0.05);
  border-radius: 6px;
  box-sizing: border-box;
}
</style>
</head>
<body>
<div id="root"></div>
<div id="__counter_hover_box"><span id="__counter_hover_tag"></span></div>
<div id="__counter_pins_layer"></div>
<script>
${runtimeScript}
</script>
<script>
(function () {
  var META = ${safeMeta};
  var DEMO_DATA = ${safeDemoData};
  var RT = globalThis.__COUNTER_SANDBOX_RUNTIME__;
  var React = RT.React;
  var createRoot = RT.createRoot;
  var mode = META.initialMode || 'interact';
  var pins = [];
  var showPins = true;
  var replaySeq = 0;

  function emit(type, payload) {
    try {
      window.parent.postMessage(Object.assign({
        channel: 'counter-design-preview',
        designId: META.designId,
        version: META.version,
        type: type,
      }, payload || {}), '*');
    } catch (_err) {}
  }

  window.addEventListener('error', function (ev) {
    emit('runtime-error', { message: String(ev.message || ev.error || 'Runtime error') });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    emit('runtime-error', { message: String(ev.reason || 'Unhandled promise rejection') });
  });

  function sandboxRequire(spec) {
    if (spec === '@counter/ui/client') return RT.loadUi();
    if (spec === 'react') return React;
    if (spec === 'react-dom' || spec === 'react-dom/client') return RT.ReactDOM;
    if (spec === 'lucide-react') return RT.lucide;
    if (spec === 'framer-motion' || spec === 'motion/react' || spec === 'motion') return RT.motion;
    throw new Error('[R11] Blocked runtime import: ' + String(spec));
  }

  function previewFailure(message) {
    return React.createElement(RT.loadUi().Card, {
      role: 'alert',
      style: { padding: 16, margin: 12, color: 'var(--counter-destructive)', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }
    }, String(message));
  }

  function failBeforeMount(message) {
    emit('runtime-error', { message: String(message) });
    createRoot(document.getElementById('root')).render(previewFailure(message));
  }

  var exportsObj = {};
  var moduleObj = { exports: exportsObj };
  try {
    (function (require, module, exports, React, DEMO_DATA, motion, AnimatePresence) {
${safeJs}
    })(sandboxRequire, moduleObj, exportsObj, React, DEMO_DATA, RT.motion.motion, RT.motion.AnimatePresence);
  } catch (err) {
    failBeforeMount(err && err.message ? err.message : err);
    return;
  }

  var mod = moduleObj.exports || {};
  var UserComponent = mod.default || mod.App || mod.Preview || mod.Design || (typeof mod === 'function' ? mod : null);
  if (typeof UserComponent !== 'function') {
    failBeforeMount('Design module must export a default React component.');
    return;
  }

  class PreviewErrorBoundary extends React.Component {
    constructor(props) {
      super(props);
      this.state = { error: null };
    }
    static getDerivedStateFromError(error) {
      return { error: error };
    }
    componentDidCatch(error) {
      emit('runtime-error', { message: error && error.message ? error.message : String(error) });
    }
    render() {
      if (this.state.error) {
        return previewFailure(this.state.error.message || this.state.error);
      }
      return this.props.children;
    }
  }

  function assignStableIds() {
    var rootEl = document.getElementById('root');
    if (!rootEl) return;
    var counts = Object.create(null);
    var nodes = rootEl.querySelectorAll('button,a,input,textarea,select,h1,h2,h3,h4,p,header,nav,section,article,main,footer,aside,ul,li,[role]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.getAttribute('data-counter-id')) continue;
      var tag = el.tagName.toLowerCase();
      var txt = (el.textContent || '').trim().slice(0, 20).toLowerCase().replace(/[^a-z0-9\\u4e00-\\u9fff]+/g, '-').replace(/^-|-$/g, '');
      var base = txt ? tag + '-' + txt : tag;
      counts[base] = (counts[base] || 0) + 1;
      el.setAttribute('data-counter-id', counts[base] > 1 ? base + '-' + counts[base] : base);
    }
  }

  function computeDomPath(el) {
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur.id !== 'root' && cur.tagName !== 'BODY') {
      var tag = cur.tagName.toLowerCase();
      var cid = cur.getAttribute('data-counter-id');
      if (cid) {
        parts.unshift(tag + '[data-counter-id="' + cid + '"]');
        break;
      }
      var idx = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    return parts.join(' > ') || 'root';
  }

  function describeElement(el) {
    var aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) return aria.slice(0, 40);
    var text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text) return text.slice(0, 36);
    var cid = el.getAttribute('data-counter-id');
    if (cid) return cid;
    return el.tagName.toLowerCase();
  }

  var pinsLayer = document.getElementById('__counter_pins_layer');
  var hoverBox = document.getElementById('__counter_hover_box');
  var hoverTag = document.getElementById('__counter_hover_tag');

  function findElementForPin(pin) {
    var rootEl = document.getElementById('root');
    if (!rootEl) return null;
    if (pin.stableId) {
      try {
        var escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(pin.stableId)
          : pin.stableId.replace(/["\\\\]/g, '\\\\$&');
        var byId = rootEl.querySelector('[data-counter-id="' + escaped + '"]');
        if (byId) return byId;
      } catch (_e) {}
    }
    if (pin.domPath) {
      try {
        var byPath = rootEl.querySelector(pin.domPath);
        if (byPath) return byPath;
      } catch (_e) {}
    }
    return null;
  }

  function renderPins() {
    if (!pinsLayer) return;
    pinsLayer.innerHTML = '';
    if (!showPins || !pins || pins.length === 0) return;
    var vw = Math.max(1, window.innerWidth);
    var vh = Math.max(1, window.innerHeight);
    for (var i = 0; i < pins.length; i++) {
      (function (pin) {
        var target = findElementForPin(pin);
        var x, y, rect = null;
        if (target) {
          rect = target.getBoundingClientRect();
          x = Math.min(vw - 14, Math.max(14, rect.right - 4));
          y = Math.min(vh - 14, Math.max(14, rect.top + Math.min(18, rect.height / 2)));
        } else {
          x = Math.min(vw - 14, Math.max(14, pin.relX * vw));
          y = Math.min(vh - 14, Math.max(14, pin.relY * vh));
        }
        if (pin.active && rect) {
          var box = document.createElement('div');
          box.className = 'counter-pin-highlight';
          box.style.left = rect.left + 'px';
          box.style.top = rect.top + 'px';
          box.style.width = rect.width + 'px';
          box.style.height = rect.height + 'px';
          pinsLayer.appendChild(box);
        }
        var dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'counter-pin-dot';
        dot.textContent = String(pin.pinNumber);
        if (pin.active) dot.setAttribute('data-active', 'true');
        dot.style.left = x + 'px';
        dot.style.top = y + 'px';
        dot.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          emit('pin-click', { annotationId: pin.id, clientX: x, clientY: y });
        });
        pinsLayer.appendChild(dot);
      })(pins[i]);
    }
  }

  function pickAnnotatableElement(rawTarget) {
    if (!rawTarget || rawTarget.nodeType !== 1) return null;
    if (rawTarget.closest && (rawTarget.closest('#__counter_pins_layer') || rawTarget.closest('#__counter_hover_box'))) return null;
    var rootEl = document.getElementById('root');
    if (!rootEl || !rootEl.contains(rawTarget) || rawTarget === rootEl) return null;
    return rawTarget;
  }

  document.addEventListener('mousemove', function (ev) {
    if (mode !== 'annotate') {
      if (hoverBox) hoverBox.style.display = 'none';
      return;
    }
    var target = pickAnnotatableElement(ev.target);
    if (!target || !hoverBox || !hoverTag) {
      if (hoverBox) hoverBox.style.display = 'none';
      return;
    }
    var r = target.getBoundingClientRect();
    hoverBox.style.display = 'block';
    hoverBox.style.left = r.left + 'px';
    hoverBox.style.top = r.top + 'px';
    hoverBox.style.width = r.width + 'px';
    hoverBox.style.height = r.height + 'px';
    hoverTag.textContent = describeElement(target);
  }, true);

  document.addEventListener('mouseleave', function () {
    if (hoverBox) hoverBox.style.display = 'none';
  }, true);

  function interceptAnnotateEvent(ev) {
    if (mode !== 'annotate') return;
    if (ev.target && ev.target.closest && ev.target.closest('#__counter_pins_layer')) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.type !== 'click') return;
    var target = pickAnnotatableElement(ev.target);
    if (!target) return;
    assignStableIds();
    var rect = target.getBoundingClientRect();
    var vw = Math.max(1, window.innerWidth);
    var vh = Math.max(1, window.innerHeight);
    var stableId = target.getAttribute('data-counter-id') || computeDomPath(target);
    emit('select-element', {
      stableId: stableId,
      elementLabel: describeElement(target),
      domPath: computeDomPath(target),
      relX: Number((rect.left / vw).toFixed(4)),
      relY: Number((rect.top / vh).toFixed(4)),
      relW: Number((rect.width / vw).toFixed(4)),
      relH: Number((rect.height / vh).toFixed(4)),
      anchorX: Math.round(rect.right),
      anchorY: Math.round(rect.top + Math.min(20, rect.height / 2)),
      textSnippet: (target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    });
  }

  document.addEventListener('pointerdown', interceptAnnotateEvent, true);
  document.addEventListener('mousedown', interceptAnnotateEvent, true);
  document.addEventListener('click', interceptAnnotateEvent, true);
  document.addEventListener('submit', interceptAnnotateEvent, true);

  window.addEventListener('scroll', renderPins, true);
  window.addEventListener('resize', renderPins);

  var root = createRoot(document.getElementById('root'));
  function mount() {
    root.render(
      React.createElement(
        PreviewErrorBoundary,
        { key: replaySeq },
        React.createElement(UserComponent, { demoData: DEMO_DATA, key: replaySeq })
      )
    );
    requestAnimationFrame(function () {
      assignStableIds();
      renderPins();
      var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      emit('resize', { height: h });
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== 'counter-design-host') return;
    if (msg.type === 'set-theme' && typeof msg.dark === 'boolean') {
      document.documentElement.setAttribute('data-counter-theme', msg.dark ? 'dark' : 'light');
    } else if (msg.type === 'set-mode') {
      mode = msg.mode === 'annotate' ? 'annotate' : 'interact';
      document.body.style.cursor = mode === 'annotate' ? 'crosshair' : '';
      if (mode !== 'annotate' && hoverBox) hoverBox.style.display = 'none';
    } else if (msg.type === 'set-reduced-motion') {
      if (msg.enabled) document.documentElement.setAttribute('data-reduced-motion', 'true');
      else document.documentElement.removeAttribute('data-reduced-motion');
    } else if (msg.type === 'set-pins') {
      pins = Array.isArray(msg.pins) ? msg.pins : [];
      if (typeof msg.showPins === 'boolean') showPins = msg.showPins;
      renderPins();
    } else if (msg.type === 'replay') {
      replaySeq += 1;
      mount();
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () {
      assignStableIds();
      renderPins();
      var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      emit('resize', { height: h });
    });
    ro.observe(document.body);
  }

  mount();
})();
</script>
</body>
</html>`
}
