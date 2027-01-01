import { describe, expect, it } from 'vitest'
import {
  getWebSearchProvider,
  NETWORK_TOOL_NAMES,
  truncateWithNotice,
} from './network-tools'

describe('network tool provider request builders', () => {
  it('exposes both network tool names', () => {
    expect(NETWORK_TOOL_NAMES).toEqual(['web_search', 'browse'])
  })

  it('builds Brave requests and parses results', () => {
    const provider = getWebSearchProvider('brave')
    const req = provider.buildRequest({ query: 'kreeya', maxResults: 3, apiKey: 'k' })
    expect(req.url).toContain('https://api.search.brave.com/res/v1/web/search')
    expect(req.url).toContain('q=kreeya')
    expect(req.url).toContain('count=3')
    expect(req.init.headers).toMatchObject({ 'x-subscription-token': 'k' })
    expect(
      provider.parseResponse({
        web: { results: [{ title: 'T', url: 'https://x.test', description: 'S' }] },
      }),
    ).toEqual([{ title: 'T', url: 'https://x.test', snippet: 'S' }])
  })

  it('builds Tavily and Exa POST requests and parses results', () => {
    const tavily = getWebSearchProvider('tavily')
    const tavilyReq = tavily.buildRequest({ query: 'q', maxResults: 2, apiKey: 'tk' })
    expect(tavilyReq.url).toBe('https://api.tavily.com/search')
    expect(tavilyReq.init.method).toBe('POST')
    expect(tavily.parseResponse({ results: [{ title: 'T', url: 'u', content: 'C' }] })).toEqual([
      { title: 'T', url: 'u', snippet: 'C' },
    ])

    const exa = getWebSearchProvider('exa')
    const exaReq = exa.buildRequest({ query: 'q', maxResults: 2, apiKey: 'ek' })
    expect(exaReq.url).toBe('https://api.exa.ai/search')
    expect(exaReq.init.headers).toMatchObject({ 'x-api-key': 'ek' })
    expect(exa.parseResponse({ results: [{ title: 'T', url: 'u', text: 'X' }] })).toEqual([
      { title: 'T', url: 'u', snippet: 'X' },
    ])
  })

  it('builds SearXNG requests from the configured base URL', () => {
    const provider = getWebSearchProvider('searxng')
    const req = provider.buildRequest({
      query: 'hello world',
      maxResults: 5,
      baseUrl: 'https://search.example.com',
    })
    expect(req.url).toContain('https://search.example.com/search')
    expect(req.url).toContain('q=hello+world')
    expect(req.url).toContain('format=json')
    expect(provider.parseResponse({ results: [{ title: 'T', url: 'u', content: 'C' }] })).toEqual([
      { title: 'T', url: 'u', snippet: 'C' },
    ])
  })

  it('truncates with a notice at the configured limit', () => {
    const out = truncateWithNotice('abcdefghij', 4)
    expect(out).toContain('abcd')
    expect(out).toContain('[truncated: showed first 4 of 10 chars]')
  })
})
