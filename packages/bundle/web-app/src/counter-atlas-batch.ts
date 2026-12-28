/** Shared by the native tool and the HTTP MCP surface. */
export const atlasBatchFields = {
  terms: {
    type: 'array', items: { type: 'string' },
    description: 'search: up to 8 literal alternatives in one scan, instead of query. Shared hit limit.',
  },
  paths: {
    type: 'array', items: { type: 'string' },
    description: 'read_range: up to 10 files instead of path. Same line range for all, at most 200 lines total.',
  },
} as const

export function atlasBatch(values: readonly string[], max: number, label: string): string[] {
  if (!Array.isArray(values) || !values.length || values.length > max
    || values.some(v => typeof v !== 'string' || !v.trim() || v.length > 512)) {
    throw new Error(`Atlas ${label} requires 1–${String(max)} non-empty strings up to 512 characters each`)
  }
  return [...new Set(values.map((v: string) => v.trim()))]
}

export function atlasLiteralSearch(input: { query?: string; terms?: readonly string[] }) {
  if (input.terms !== undefined && input.query !== undefined) throw new Error('Use either query or terms')
  const terms = input.terms === undefined ? [input.query?.trim() ?? ''] : atlasBatch(input.terms, 8, 'terms')
  if (!terms[0]) throw new Error('Atlas search requires a non-empty query')
  const lower = terms.map(term => term.toLowerCase())
  return {
    needle: terms.join(' OR '),
    matches: (text: string): boolean => {
      const folded = text.toLowerCase()
      return lower.some(term => folded.includes(term))
    },
  }
}
