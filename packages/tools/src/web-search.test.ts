import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecPolicyService } from '@kreeya/policy'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { SessionToolsService } from './tools'

function makeTools(cfgOverrides: Record<string, unknown> = {}) {
  const webSearchOverride = (cfgOverrides.webSearch ?? {}) as Record<string, unknown>
  const cfg = KreeyaConfigSchema.parse({
    security: { allowDomains: ['api.search.brave.com'] },
    tools: {
      webSearch: { enabled: true, provider: 'brave', maxTotalChars: 120, ...webSearchOverride },
    },
  })
  const ctx = new Context()
  new ExecPolicyService(ctx, () => cfg)
  const tools = new SessionToolsService(ctx, {
    readOnly: false,
    getTurnConfig: () => cfg,
    resolveSecret: async () => 'test-key',
  })
  return { cfg, tools }
}

describe('SessionToolsService.webSearch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('exposes web_search when enabled and keeps browse stubbed off', () => {
    const { tools } = makeTools()
    expect(tools.availableToolNames).toContain('web_search')
    expect(tools.availableToolNames).not.toContain('browse')
  })

  it('is opt-in: web search is disabled by default', () => {
    const cfg = KreeyaConfigSchema.parse({})
    expect(cfg.tools.webSearch.enabled).toBe(false)
    const ctx = new Context()
    new ExecPolicyService(ctx, () => cfg)
    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => cfg,
      resolveSecret: async () => 'test-key',
    })
    expect(tools.availableToolNames).not.toContain('web_search')
  })

  it('returns titles, URLs, and snippets capped by maxTotalChars', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        web: {
          results: [
            { title: 'First', url: 'https://a.test', description: 'A'.repeat(200) },
            { title: 'Second', url: 'https://b.test', description: 'B'.repeat(200) },
          ],
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { tools } = makeTools()
    const res = await tools.webSearch('hello world')
    expect(res.isError).toBe(false)
    expect(res.meta?.decision).toBe('allow')
    expect(res.meta?.results?.[0]).toEqual({
      title: 'First',
      url: 'https://a.test',
      snippet: 'A'.repeat(200),
    })
    expect(res.text).toContain('First')
    expect(res.text).toContain('https://a.test')
    expect(res.text).toContain('[truncated:')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('asks before fetching when the host is not allowlisted', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { tools } = makeTools({ webSearch: { provider: 'brave' } })
    // Remove the allowlist entry so the policy asks.
    const cfg = KreeyaConfigSchema.parse({
      security: { allowDomains: [] },
      tools: { webSearch: { enabled: true, provider: 'brave' } },
    })
    const ctx = new Context()
    new ExecPolicyService(ctx, () => cfg)
    const gated = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => cfg,
      resolveSecret: async () => 'test-key',
    })
    const res = await gated.webSearch('hello')
    expect(res.meta?.decision).toBe('ask')
    expect(res.meta?.reason).toContain('api.search.brave.com')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tools).toBeDefined()
  })

  it('rejects non-loopback http searxngBaseUrl before any fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { tools } = makeTools({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'http://search.example.com' },
    })
    const res = await tools.webSearch('hello')
    expect(res.isError).toBe(true)
    expect(res.text).toContain('searxngBaseUrl')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a clear not-configured message for the default native provider', async () => {
    const { tools } = makeTools({ webSearch: { provider: 'native' } })
    const res = await tools.webSearch('hello')
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not configured')
  })
})
