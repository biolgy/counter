/**
 * Verifies the expanded Counter HTTP MCP server tools:
 * `pack_resolve`, `web_search`, and `web_fetch`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { CounterProjectStore } from '@counter/project'
import { createCounterMcpServer } from '../src/counter-mcp-server.ts'

async function invokeMcp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
  req.method = 'POST'
  req.headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }

  let rawBody = ''
  const res = {
    writeHead: () => res,
    end: (chunk?: string | Buffer) => { rawBody += chunk ? String(chunk) : '' },
  } as unknown as ServerResponse

  await handler(req, res)
  return JSON.parse(rawBody) as Record<string, unknown>
}

describe('Counter HTTP MCP expanded tools (pack_resolve, web_search, web_fetch)', () => {
  it('lists and executes pack_resolve, web_search, and web_fetch with capability checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'counter-mcp-test-'))
    const store = new CounterProjectStore(join(dir, 'counter.db'))
    try {
      const project = store.ensureProjectByRoot(dir)
      const { registry, handler } = createCounterMcpServer(store, {
        getWeb: () => ({
          search: async ({ query, maxResults }) => ({
            sources: [{ url: 'https://example.com', title: `Hit for ${query}`, snippet: `limit=${String(maxResults)}` }],
            truncated: false,
          }),
          fetch: async ({ url }) => ({
            url,
            statusCode: 200,
            body: { kind: 'text', content: 'Example Domain' },
            truncated: false,
          }),
        }),
      })

      const token = registry.issueToken({ projectId: project.id, roleId: 'research' })
      const listed = await invokeMcp(handler, token, 'tools/list')
      const toolNames = ((listed['result'] as { tools: Array<{ name: string }> }).tools).map(t => t.name)
      expect(toolNames).toEqual(expect.arrayContaining(['flow_read', 'timeline_read', 'design_read', 'pack_resolve', 'web_search', 'web_fetch']))
      expect(toolNames).not.toContain('atlas_query')

      // Only Atlas may list or call `atlas_query`.
      const atlasToken = registry.issueToken({ projectId: project.id, roleId: 'atlas' })
      const atlasListed = await invokeMcp(handler, atlasToken, 'tools/list')
      const atlasToolNames = ((atlasListed['result'] as { tools: Array<{ name: string }> }).tools).map(t => t.name)
      expect(atlasToolNames).toContain('atlas_query')

      const deniedAtlas = await invokeMcp(handler, token, 'tools/call', {
        name: 'atlas_query',
        arguments: { op: 'project_map' },
      })
      expect((deniedAtlas['result'] as { isError?: boolean }).isError).toBe(true)

      const searched = await invokeMcp(handler, token, 'tools/call', {
        name: 'web_search',
        arguments: { query: 'Counter ACP', maxResults: 3 },
      })
      const searchText = ((searched['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '')
      expect(searchText).toContain('Hit for Counter ACP')
      expect(searchText).toContain('limit=3')

      const fetched = await invokeMcp(handler, token, 'tools/call', {
        name: 'web_fetch',
        arguments: { url: 'https://example.com' },
      })
      const fetchText = ((fetched['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '')
      expect(fetchText).toContain('Example Domain')

      // pack_resolve returns structured error for missing packId cleanly
      const missingPack = await invokeMcp(handler, token, 'tools/call', {
        name: 'pack_resolve',
        arguments: { packId: 'missing-pack' },
      })
      expect((missingPack['result'] as { isError?: boolean }).isError).toBe(true)

      registry.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
