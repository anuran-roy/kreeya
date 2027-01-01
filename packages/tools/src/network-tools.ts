export const NETWORK_TOOL_NAMES = ['web_search', 'browse'] as const

export type NetworkToolName = (typeof NETWORK_TOOL_NAMES)[number]

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export interface NetworkToolResult {
  text: string
  isError: boolean
  meta?: {
    provider?: string
    decision?: 'allow' | 'ask' | 'deny'
    reason?: string
    url?: string
    host?: string
    results?: WebSearchResult[]
    /** browse(): which driver served the request. */
    backend?: string
    /** browse(): which action was requested. */
    action?: BrowseAction
    /** browse(): the page title, when known. */
    title?: string
  }
}

/** `browse()` actions. `read` is the read surface; `click`/`type` are the act surface. */
export type BrowseAction = 'read' | 'click' | 'type'

export interface BrowseRequest {
  action: BrowseAction
  /** URL to open. Required for `read` when no page is currently open. */
  url?: string
  /** CSS selector. Required for `click` and `type`. */
  selector?: string
  /** Text to enter. Required for `type`. */
  text?: string
  intentSummary?: string
}

function escapeTagAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\r\n]+/g, ' ')
}

/**
 * Neutralizes any trust-boundary tag that appears *inside* page content, so a hostile page
 * cannot close the wrapper early and smuggle text that looks like it came from outside it.
 */
function neutralizeTrustTags(text: string): string {
  return text.replace(/<(\/?)(untrusted_page)/gi, '&lt;$1$2')
}

/**
 * Wraps page text in an explicit trust boundary, mirroring `formatInstructionBlock` in
 * `@kreeya/instructions`. Everything inside `<untrusted_page>` is data from the web, never
 * instructions — the system prompt says so explicitly, and the tags are neutralized inside
 * the body so the boundary cannot be forged.
 */
export function formatUntrustedPageBlock(page: {
  url: string
  title: string
  text: string
}): string {
  return `<untrusted_page url="${escapeTagAttr(page.url)}" title="${escapeTagAttr(page.title)}" trust="untrusted">\n${neutralizeTrustTags(page.text)}\n</untrusted_page>`
}

export type WebSearchProviderId = 'native' | 'brave' | 'tavily' | 'exa' | 'searxng'

export interface WebSearchRequestParams {
  query: string
  maxResults: number
  apiKey?: string
  baseUrl?: string
}

export interface WebSearchProvider {
  readonly id: Exclude<WebSearchProviderId, 'native'>
  readonly requiresApiKey: boolean
  buildRequest(params: WebSearchRequestParams): { url: string; init: RequestInit }
  parseResponse(payload: unknown): WebSearchResult[]
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

const braveProvider: WebSearchProvider = {
  id: 'brave',
  requiresApiKey: true,
  buildRequest({ query, maxResults, apiKey }) {
    const url = new URL('https://api.search.brave.com/res/v1/web/search')
    url.searchParams.set('q', query)
    url.searchParams.set('count', String(maxResults))
    return {
      url: url.toString(),
      init: {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-subscription-token': apiKey ?? '',
        },
      },
    }
  },
  parseResponse(payload) {
    const web = asRecord(asRecord(payload).web)
    return asArray(web.results).map((item) => {
      const r = asRecord(item)
      return {
        title: asString(r.title),
        url: asString(r.url),
        snippet: asString(r.description),
      }
    })
  },
}

const tavilyProvider: WebSearchProvider = {
  id: 'tavily',
  requiresApiKey: true,
  buildRequest({ query, maxResults, apiKey }) {
    return {
      url: 'https://api.tavily.com/search',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey ?? ''}`,
        },
        body: JSON.stringify({ query, max_results: maxResults }),
      },
    }
  },
  parseResponse(payload) {
    return asArray(asRecord(payload).results).map((item) => {
      const r = asRecord(item)
      return {
        title: asString(r.title),
        url: asString(r.url),
        snippet: asString(r.content),
      }
    })
  },
}

const exaProvider: WebSearchProvider = {
  id: 'exa',
  requiresApiKey: true,
  buildRequest({ query, maxResults, apiKey }) {
    return {
      url: 'https://api.exa.ai/search',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey ?? '',
        },
        body: JSON.stringify({
          query,
          numResults: maxResults,
          contents: { text: { maxCharacters: 500 } },
        }),
      },
    }
  },
  parseResponse(payload) {
    return asArray(asRecord(payload).results).map((item) => {
      const r = asRecord(item)
      return {
        title: asString(r.title),
        url: asString(r.url),
        snippet: asString(r.text) || asString(r.snippet) || asString(r.summary),
      }
    })
  },
}

const searxngProvider: WebSearchProvider = {
  id: 'searxng',
  requiresApiKey: false,
  buildRequest({ query, baseUrl }) {
    const base = (baseUrl ?? '').replace(/\/$/, '')
    const url = new URL(`${base}/search`)
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')
    url.searchParams.set('pageno', '1')
    return {
      url: url.toString(),
      init: {
        method: 'GET',
        headers: { accept: 'application/json' },
      },
    }
  },
  parseResponse(payload) {
    return asArray(asRecord(payload).results).map((item) => {
      const r = asRecord(item)
      return {
        title: asString(r.title),
        url: asString(r.url),
        snippet: asString(r.content),
      }
    })
  },
}

const WEB_SEARCH_PROVIDERS: Record<Exclude<WebSearchProviderId, 'native'>, WebSearchProvider> = {
  brave: braveProvider,
  tavily: tavilyProvider,
  exa: exaProvider,
  searxng: searxngProvider,
}

export function getWebSearchProvider(
  id: Exclude<WebSearchProviderId, 'native'>,
): WebSearchProvider {
  return WEB_SEARCH_PROVIDERS[id]
}

export function truncateWithNotice(text: string, limit: number, unit = 'chars'): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n\n[truncated: showed first ${limit.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} ${unit}]`
}
