/**
 * Closed Timeline 4.0 classification values, Markdown-to-block parsing, and structured body validation.
 * @module @counter/project/timeline-content
 */

import {
  TimelineValidationError,
  type TimelineAssetCategory,
  type TimelineAssetKind,
  type TimelineAssetPlacement,
  type TimelineCodeBlock,
  type TimelineContentBlock,
  type TimelineHeadingBlock,
  type TimelineListBlock,
  type TimelineParagraphBlock,
  type TimelineTableBlock,
} from './types.ts'

/** Closed list of persisted Timeline asset kinds. */
export const TIMELINE_ASSET_KINDS: readonly TimelineAssetKind[] = [
  'rule',
  'design-language',
  'architecture',
  'spec',
  'decision',
  'reference',
  'design',
]

/** Closed list of Timeline asset subject categories. */
export const TIMELINE_ASSET_CATEGORIES: readonly TimelineAssetCategory[] = [
  'product-rules',
  'architecture',
  'data-model',
  'flow',
  'context-pack',
  'timeline',
  'atlas',
  'ui-design',
  'model-hub',
  'commands',
  'design-system',
  'acceptance',
  'engineering',
  'upstream',
  'general',
]

/** Closed list of Timeline asset placement groups. */
export const TIMELINE_ASSET_PLACEMENTS: readonly TimelineAssetPlacement[] = [
  'global',
  'targeted',
  'library',
  'design',
]

const TIMELINE_ASSET_KIND_SET: ReadonlySet<string> = new Set(TIMELINE_ASSET_KINDS)
const TIMELINE_ASSET_CATEGORY_SET: ReadonlySet<string> = new Set(TIMELINE_ASSET_CATEGORIES)
const TIMELINE_ASSET_PLACEMENT_SET: ReadonlySet<string> = new Set(TIMELINE_ASSET_PLACEMENTS)
const CONSTRAINT_KINDS: ReadonlySet<TimelineAssetKind> = new Set([
  'rule',
  'design-language',
  'decision',
])
const LIBRARY_KINDS: ReadonlySet<TimelineAssetKind> = new Set([
  'architecture',
  'spec',
  'reference',
])

/**
 * Check whether a raw string is a closed Timeline asset kind.
 * @param value - Candidate string.
 * @returns True when the value is a valid asset kind.
 */
export function isTimelineAssetKind(value: string): value is TimelineAssetKind {
  return TIMELINE_ASSET_KIND_SET.has(value)
}

/**
 * Check whether a raw string is a closed Timeline asset category.
 * @param value - Candidate string.
 * @returns True when the value is a valid asset category.
 */
export function isTimelineAssetCategory(value: string): value is TimelineAssetCategory {
  return TIMELINE_ASSET_CATEGORY_SET.has(value)
}

/**
 * Check whether a raw string is a closed Timeline asset placement.
 * @param value - Candidate string.
 * @returns True when the value is a valid asset placement.
 */
export function isTimelineAssetPlacement(value: string): value is TimelineAssetPlacement {
  return TIMELINE_ASSET_PLACEMENT_SET.has(value)
}

/**
 * Validate an asset kind at a write or durable-read boundary.
 * @param value - Candidate asset kind.
 * @returns Validated asset kind.
 */
export function assertTimelineAssetKind(value: string): TimelineAssetKind {
  if (!isTimelineAssetKind(value)) {
    throw new TimelineValidationError(`Unsupported Timeline asset type "${value}". Expected one of: ${TIMELINE_ASSET_KINDS.join(', ')}`)
  }
  return value
}

/**
 * Validate an asset category at a write or durable-read boundary.
 * @param value - Candidate asset category.
 * @returns Validated asset category.
 */
export function assertTimelineAssetCategory(value: string): TimelineAssetCategory {
  if (!isTimelineAssetCategory(value)) {
    throw new TimelineValidationError(`Unsupported Timeline asset category "${value}". Expected one of: ${TIMELINE_ASSET_CATEGORIES.join(', ')}`)
  }
  return value
}

/**
 * Validate an asset placement at a write or durable-read boundary.
 * @param value - Candidate asset placement.
 * @returns Validated asset placement.
 */
export function assertTimelineAssetPlacement(value: string): TimelineAssetPlacement {
  if (!isTimelineAssetPlacement(value)) {
    throw new TimelineValidationError(`Unsupported Timeline asset placement "${value}". Expected one of: ${TIMELINE_ASSET_PLACEMENTS.join(', ')}`)
  }
  return value
}

/**
 * Derive the default subject category for an asset kind when the caller does not provide one.
 * @param kind - Validated Timeline asset kind.
 * @returns Default category.
 */
export function defaultTimelineAssetCategory(kind: TimelineAssetKind): TimelineAssetCategory {
  if (kind === 'architecture') return 'architecture'
  if (kind === 'design') return 'ui-design'
  return 'general'
}

/**
 * Resolve and validate an asset placement consistent with its kind and scope.
 * @param kind - Asset kind.
 * @param scope - Asset scope (`project` or module/phase scope).
 * @param explicitPlacement - Optional explicit placement requested by the caller.
 * @param hasBindings - Whether explicit task bindings exist.
 * @returns Validated placement.
 */
export function resolveTimelineAssetPlacement(
  kind: TimelineAssetKind,
  scope: string,
  explicitPlacement: TimelineAssetPlacement | undefined,
  hasBindings: boolean,
): TimelineAssetPlacement {
  if (kind === 'design') {
    return 'design'
  }
  if (LIBRARY_KINDS.has(kind)) {
    return 'library'
  }
  if (!CONSTRAINT_KINDS.has(kind)) {
    return 'library'
  }
  if (explicitPlacement === 'global' || explicitPlacement === 'targeted') {
    return explicitPlacement
  }
  return scope.trim() !== 'project' || hasBindings ? 'targeted' : 'global'
}

/**
 * Compute the task IDs that should receive causal arrows for an asset.
 * Global constraints and library references never draw arrows; targeted constraints and designs do.
 * @param placement - Validated asset placement.
 * @param linkedTaskIds - Explicitly bound task IDs.
 * @returns Task IDs eligible for arrows.
 */
export function timelineArrowTaskIds(
  placement: TimelineAssetPlacement,
  linkedTaskIds: readonly string[],
): readonly string[] {
  if (placement === 'global' || placement === 'library') return []
  return [...linkedTaskIds]
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (const char of trimmed) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/u.test(cell))
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const line = lines[index]
  const next = lines[index + 1]
  if (line === undefined || next === undefined) return false
  return line.trim().startsWith('|') && line.trim().endsWith('|') && isTableSeparatorLine(next)
}

function isListLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+\.)\s+/u.test(line)
}

function listItemText(line: string): { readonly ordered: boolean; readonly text: string } {
  const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/u.exec(line)
  if (match === null) return { ordered: false, text: line.trim() }
  const indent = match[1] ?? ''
  const marker = match[2] ?? '-'
  const content = (match[3] ?? '').trim()
  const ordered = /\d\./u.test(marker)
  return { ordered, text: indent.length >= 2 ? `  ${content}` : content }
}

/**
 * Parse Markdown into structured Timeline content blocks while preserving headings, lists,
 * tables, paragraphs, and fenced code bodies.
 * @param markdown - Raw Markdown section body.
 * @returns Ordered normalized content blocks.
 */
export function parseMarkdownBlocks(markdown: string): TimelineContentBlock[] {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n')
  const blocks: TimelineContentBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (trimmed === '') {
      i += 1
      continue
    }

    const fence = /^```([^\s`]*)\s*$/u.exec(trimmed)
    if (fence !== null) {
      const language = fence[1] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && (lines[i] ?? '').trim() !== '```') {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1
      const block: TimelineCodeBlock = { kind: 'code', language, text: codeLines.join('\n') }
      blocks.push(block)
      continue
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(trimmed)
    if (heading !== null) {
      const rawLevel = (heading[1] ?? '#').length
      let level: 2 | 3 | 4 = 4
      if (rawLevel <= 2) level = 2
      else if (rawLevel === 3) level = 3
      const block: TimelineHeadingBlock = { kind: 'heading', level, text: (heading[2] ?? '').trim() }
      blocks.push(block)
      i += 1
      continue
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (!rowLine.trim().startsWith('|') || !rowLine.trim().endsWith('|')) break
        rows.push(splitTableRow(rowLine))
        i += 1
      }
      const block: TimelineTableBlock = { kind: 'table', headers, rows }
      blocks.push(block)
      continue
    }

    if (isListLine(line)) {
      const items: string[] = []
      let ordered = listItemText(line).ordered
      let first = true
      while (i < lines.length) {
        const listLine = lines[i] ?? ''
        if (!isListLine(listLine)) break
        const parsed = listItemText(listLine)
        if (first) {
          ordered = parsed.ordered
          first = false
        }
        while (i < lines.length) {
          const currentLine = lines[i] ?? ''
          if (!isListLine(currentLine)) break
          items.push(listItemText(currentLine).text)
          i += 1
        }
        // Continue reading a lazy continuation line belonging to the previous item.
        const continuation = lines[i] ?? ''
        if (continuation.trim() !== '' && !/^(#{1,6}\s|```|\|)/u.test(continuation.trim()) && !isListLine(continuation)) {
          const last = items.length - 1
          if (last >= 0) items[last] = `${items[last] ?? ''} ${continuation.trim()}`.trim()
          i += 1
        }
      }
      const block: TimelineListBlock = { kind: 'list', ordered, items }
      blocks.push(block)
      continue
    }

    const paragraphLines: string[] = []
    while (i < lines.length) {
      const current = lines[i] ?? ''
      const currentTrimmed = current.trim()
      if (currentTrimmed === '') break
      if (paragraphLines.length > 0) {
        if (/^```/u.test(currentTrimmed) || /^#{1,6}\s+/u.test(currentTrimmed)) break
        if (isListLine(current) || isTableStart(lines, i)) break
      }
      paragraphLines.push(currentTrimmed)
      i += 1
    }
    const text = paragraphLines.join('\n')
    if (text !== '') {
      const block: TimelineParagraphBlock = { kind: 'paragraph', text }
      blocks.push(block)
    }
  }
  return blocks
}

function normalizeStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new TimelineValidationError(`Timeline content block field "${field}" must be an array of strings.`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      throw new TimelineValidationError(`Timeline content block field "${field}[${String(index)}]" must be a string.`)
    }
    return item
  })
}

/**
 * Validate and normalize structured asset content blocks at input or durable-read boundaries.
 * @param value - Candidate blocks value.
 * @returns Normalized immutable block list.
 */
export function normalizeTimelineContentBlocks(value: unknown): TimelineContentBlock[] {
  if (!Array.isArray(value)) {
    throw new TimelineValidationError('Timeline asset body must be an array of content blocks.')
  }
  return value.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      throw new TimelineValidationError(`Timeline content block #${String(index + 1)} must be an object.`)
    }
    const candidate = raw as Record<string, unknown>
    const kind = candidate['kind']
    if (kind === 'heading') {
      const level = candidate['level']
      if (level !== 2 && level !== 3 && level !== 4) {
        throw new TimelineValidationError(`Heading block #${String(index + 1)} has unsupported level "${String(level)}".`)
      }
      const text = candidate['text']
      if (typeof text !== 'string') {
        throw new TimelineValidationError(`Heading block #${String(index + 1)} requires string text.`)
      }
      return { kind: 'heading', level, text }
    }
    if (kind === 'paragraph') {
      const text = candidate['text']
      if (typeof text !== 'string') {
        throw new TimelineValidationError(`Paragraph block #${String(index + 1)} requires string text.`)
      }
      return { kind: 'paragraph', text }
    }
    if (kind === 'list') {
      const ordered = candidate['ordered']
      if (typeof ordered !== 'boolean') {
        throw new TimelineValidationError(`List block #${String(index + 1)} requires boolean ordered.`)
      }
      return {
        kind: 'list',
        ordered,
        items: normalizeStringArray(candidate['items'], `items[${String(index + 1)}]`),
      }
    }
    if (kind === 'table') {
      const headers = normalizeStringArray(candidate['headers'], `headers[${String(index + 1)}]`)
      const rowsRaw = candidate['rows']
      if (!Array.isArray(rowsRaw)) {
        throw new TimelineValidationError(`Table block #${String(index + 1)} requires rows array.`)
      }
      const rows = rowsRaw.map((row, rowIndex) =>
        normalizeStringArray(row, `rows[${String(index + 1)}][${String(rowIndex)}]`))
      return { kind: 'table', headers, rows }
    }
    if (kind === 'code') {
      const language = candidate['language']
      const text = candidate['text']
      if (typeof language !== 'string' || typeof text !== 'string') {
        throw new TimelineValidationError(`Code block #${String(index + 1)} requires string language and text.`)
      }
      return { kind: 'code', language, text }
    }
    throw new TimelineValidationError(`Timeline content block #${String(index + 1)} has unsupported kind "${String(kind)}".`)
  })
}

/**
 * Parse a JSON-serialized block body from SQLite and validate it on read.
 * @param json - Stored JSON string.
 * @returns Validated content blocks.
 */
export function parseStoredTimelineBody(json: string): TimelineContentBlock[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (error: unknown) {
    throw new TimelineValidationError(
      `Stored Timeline asset body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return normalizeTimelineContentBlocks(parsed)
}

/**
 * Flatten content blocks into searchable plain text.
 * @param blocks - Structured content blocks.
 * @returns Plain text joined with newlines.
 */
export function timelineBlocksToText(blocks: readonly TimelineContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph') {
      parts.push(block.text)
    } else if (block.kind === 'list') {
      parts.push(...block.items)
    } else if (block.kind === 'table') {
      parts.push(block.headers.join(' | '))
      for (const row of block.rows) parts.push(row.join(' | '))
    } else {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Derive a concise one-line summary from structured blocks when the caller did not supply one.
 * @param blocks - Structured content blocks.
 * @param fallback - Fallback text when blocks have no textual content.
 * @returns Summary up to 180 characters.
 */
export function summarizeTimelineBlocks(blocks: readonly TimelineContentBlock[], fallback: string): string {
  const text = timelineBlocksToText(blocks)
    .replace(/\s+/gu, ' ')
    .trim()
  const source = text !== '' ? text : fallback
  return source.length <= 180 ? source : `${source.slice(0, 177)}...`
}
