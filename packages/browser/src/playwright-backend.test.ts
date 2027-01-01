import { describe, expect, it, vi } from 'vitest'
import { PlaywrightBackend, PlaywrightModuleLike } from './playwright-backend'
import { BrowseBackendUnavailableError, BrowsePageError } from './types'

interface FakeRequest {
  url: string
  navigation: boolean
  resourceType: string
}

type RouteHandler = (route: {
  request: () => {
    url: () => string
    isNavigationRequest: () => boolean
    resourceType: () => string
  }
  abort: (code?: string) => Promise<void>
  continue: () => Promise<void>
}) => Promise<void> | void

/** Records everything the backend asks of the driver so the security contract is testable. */
function makeFakePlaywright(
  opts: {
    gotoError?: string
    evaluateError?: string
    text?: string
    title?: string
    omitWebSocketRoute?: boolean
  } = {},
) {
  const state = {
    launchOptions: null as Record<string, unknown> | null,
    contextOptions: null as Record<string, unknown> | null,
    routePattern: null as string | null,
    routeHandler: null as RouteHandler | null,
    routeInstalledBeforeGoto: false,
    gotoUrl: null as string | null,
    gotoOptions: null as Record<string, unknown> | null,
    aborted: [] as Array<{ url: string; code?: string }>,
    continued: [] as string[],
    clicked: [] as string[],
    filled: [] as Array<{ selector: string; value: string }>,
    closed: { page: 0, context: 0, browser: 0 },
    currentUrl: 'about:blank',
    wsRoutePattern: null as string | null,
    wsRouteHandler: null as
      | ((ws: {
          url: () => string
          close: (o?: { code?: number; reason?: string }) => void
          connectToServer: () => unknown
        }) => Promise<void> | void)
      | null,
    wsClosed: [] as Array<{ url: string; code?: number; reason?: string }>,
    wsConnected: [] as string[],
  }

  const page = {
    goto: async (url: string, o?: Record<string, unknown>) => {
      state.routeInstalledBeforeGoto = state.routeHandler !== null
      state.gotoUrl = url
      state.gotoOptions = o ?? null
      if (opts.gotoError) throw new Error(opts.gotoError)
      state.currentUrl = url
      return null
    },
    url: () => state.currentUrl,
    title: async () => opts.title ?? 'Example',
    evaluate: async () => {
      if (opts.evaluateError) throw new Error(opts.evaluateError)
      return opts.text ?? 'hello page'
    },
    click: async (selector: string) => {
      state.clicked.push(selector)
    },
    fill: async (selector: string, value: string) => {
      state.filled.push({ selector, value })
    },
    screenshot: async () => new Uint8Array([1, 2, 3, 4]),
    close: async () => {
      state.closed.page += 1
    },
    isClosed: () => false,
    ...(opts.omitWebSocketRoute
      ? {}
      : {
          routeWebSocket: async (
            pattern: string,
            handler: (ws: {
              url: () => string
              close: (o?: { code?: number; reason?: string }) => void
              connectToServer: () => unknown
            }) => Promise<void> | void,
          ) => {
            state.wsRoutePattern = pattern
            state.wsRouteHandler = handler
          },
        }),
  }

  const context = {
    route: async (pattern: string, handler: RouteHandler) => {
      state.routePattern = pattern
      state.routeHandler = handler
    },
    newPage: async () => page,
    close: async () => {
      state.closed.context += 1
    },
  }

  const browser = {
    newContext: async (o?: Record<string, unknown>) => {
      state.contextOptions = o ?? null
      return context
    },
    close: async () => {
      state.closed.browser += 1
    },
    isConnected: () => true,
  }

  const mod: PlaywrightModuleLike = {
    chromium: {
      launch: async (o?: Record<string, unknown>) => {
        state.launchOptions = o ?? null
        return browser
      },
    },
  }

  /** Simulate the page attempting a request; returns whether it was allowed through. */
  const attemptRequest = async (req: FakeRequest): Promise<boolean> => {
    if (!state.routeHandler) throw new Error('route handler was never installed')
    let allowed = false
    await state.routeHandler({
      request: () => ({
        url: () => req.url,
        isNavigationRequest: () => req.navigation,
        resourceType: () => req.resourceType,
      }),
      abort: async (code?: string) => {
        state.aborted.push({ url: req.url, code })
      },
      continue: async () => {
        allowed = true
        state.continued.push(req.url)
      },
    })
    return allowed
  }

  /** Simulate the page opening a WebSocket; returns whether it was allowed to connect. */
  const attemptWebSocket = async (url: string): Promise<boolean> => {
    if (!state.wsRouteHandler) throw new Error('ws route handler was never installed')
    let connected = false
    await state.wsRouteHandler({
      url: () => url,
      close: (o?: { code?: number; reason?: string }) => {
        state.wsClosed.push({ url, ...(o ?? {}) })
      },
      connectToServer: () => {
        connected = true
        state.wsConnected.push(url)
      },
    })
    return connected
  }

  return { mod, state, attemptRequest, attemptWebSocket }
}

/**
 * Exact host match, not a substring check: `startsWith('wss://docs.example.com')` would
 * also accept `wss://docs.example.com.attacker.example`, which is the bug CodeQL flags as
 * "incomplete URL substring sanitization".
 */
function isAllowlistedHost(url: string): boolean {
  try {
    return new URL(url).host === 'docs.example.com'
  } catch {
    return false
  }
}

describe('PlaywrightBackend', () => {
  it('installs the egress gate before the first navigation and blocks service workers', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    const authorize = vi.fn(() => ({ allow: true as const }))

    const page = await backend.open('https://docs.example.com/a', { authorizeNavigation: authorize })

    expect(fake.state.routePattern).toBe('**/*')
    expect(fake.state.routeInstalledBeforeGoto).toBe(true)
    expect(fake.state.contextOptions?.serviceWorkers).toBe('block')
    expect(fake.state.launchOptions?.headless).toBe(true)
    expect(fake.state.gotoUrl).toBe('https://docs.example.com/a')
    expect(page.url).toBe('https://docs.example.com/a')
    await backend.close()
  })

  it('routes the initial document, redirects, and sub-resources through authorizeNavigation', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    const seen: Array<{ url: string; kind: string }> = []
    const authorize = (url: string, kind: string) => {
      seen.push({ url, kind })
      return isAllowlistedHost(url)
        ? { allow: true as const }
        : { allow: false as const, reason: 'not allowlisted' }
    }

    await backend.open('https://docs.example.com/a', { authorizeNavigation: authorize })

    // initial document
    expect(await fake.attemptRequest({ url: 'https://docs.example.com/a', navigation: true, resourceType: 'document' })).toBe(true)
    // redirect hop to a non-allowlisted host
    expect(await fake.attemptRequest({ url: 'https://evil.example/x', navigation: true, resourceType: 'document' })).toBe(false)
    // sub-resource from a non-allowlisted CDN
    expect(await fake.attemptRequest({ url: 'https://cdn.evil.example/s.js', navigation: false, resourceType: 'script' })).toBe(false)
    // sub-resource from the allowlisted host
    expect(await fake.attemptRequest({ url: 'https://docs.example.com/app.js', navigation: false, resourceType: 'script' })).toBe(true)

    expect(seen).toEqual([
      { url: 'https://docs.example.com/a', kind: 'document' },
      { url: 'https://evil.example/x', kind: 'document' },
      { url: 'https://cdn.evil.example/s.js', kind: 'subresource' },
      { url: 'https://docs.example.com/app.js', kind: 'subresource' },
    ])
    expect(fake.state.aborted.map((a) => a.url)).toEqual([
      'https://evil.example/x',
      'https://cdn.evil.example/s.js',
    ])
    expect(fake.state.aborted.every((a) => a.code === 'blockedbyclient')).toBe(true)
    expect(fake.state.continued).toEqual([
      'https://docs.example.com/a',
      'https://docs.example.com/app.js',
    ])
    await backend.close()
  })

  it('fails closed when authorizeNavigation throws', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    await backend.open('https://docs.example.com/a', {
      authorizeNavigation: () => {
        throw new Error('policy exploded')
      },
    })
    const allowed = await fake.attemptRequest({
      url: 'https://docs.example.com/a',
      navigation: true,
      resourceType: 'document',
    })
    expect(allowed).toBe(false)
    expect(fake.state.aborted).toHaveLength(1)
    await backend.close()
  })

  it('exposes text, title, click, type, and screenshot on the page', async () => {
    const fake = makeFakePlaywright({ text: 'Page body', title: 'Docs' })
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    const page = await backend.open('https://docs.example.com/a', {
      authorizeNavigation: () => ({ allow: true }),
    })

    expect(await page.text()).toBe('Page body')
    expect(await page.title()).toBe('Docs')
    await page.click('#submit')
    await page.type('#q', 'kreeya')
    const shot = await page.screenshot()
    expect(shot.mimeType).toBe('image/png')
    expect(shot.bytes).toBe(4)
    expect(Buffer.from(shot.dataBase64, 'base64').byteLength).toBe(4)

    expect(fake.state.clicked).toEqual(['#submit'])
    expect(fake.state.filled).toEqual([{ selector: '#q', value: 'kreeya' }])
    await backend.close()
  })

  it('rejects empty selectors and wraps navigation failures in BrowsePageError', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    const page = await backend.open('https://docs.example.com/a', {
      authorizeNavigation: () => ({ allow: true }),
    })
    await expect(page.click('  ')).rejects.toThrow(/non-empty selector/)
    await expect(page.type('', 'x')).rejects.toThrow(/non-empty selector/)
    await backend.close()

    const failing = makeFakePlaywright({ gotoError: 'net::ERR_BLOCKED_BY_CLIENT' })
    const backend2 = new PlaywrightBackend({ loadModule: async () => failing.mod })
    await expect(
      backend2.open('https://docs.example.com/a', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toBeInstanceOf(BrowsePageError)
    // The context is torn down when the navigation fails.
    expect(failing.state.closed.context).toBe(1)
  })

  it('reports a helpful error when playwright is not installed', async () => {
    const backend = new PlaywrightBackend({
      loadModule: async () => {
        throw new BrowseBackendUnavailableError('playwright', 'not installed')
      },
    })
    await expect(
      backend.open('https://docs.example.com/a', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toBeInstanceOf(BrowseBackendUnavailableError)
  })

  it('close() is idempotent and tears down contexts and the browser', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    await backend.open('https://docs.example.com/a', {
      authorizeNavigation: () => ({ allow: true }),
    })
    await backend.close()
    await backend.close()
    expect(fake.state.closed.context).toBe(1)
    expect(fake.state.closed.browser).toBe(1)
  })

  it('gates WebSocket upgrades through the same authorize callback', async () => {
    const fake = makeFakePlaywright()
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    const seen: string[] = []
    await backend.open('https://docs.example.com/a', {
      authorizeNavigation: (url) => {
        seen.push(url)
        return isAllowlistedHost(url)
          ? { allow: true }
          : { allow: false, reason: 'host not allowlisted' }
      },
    })
    expect(fake.state.wsRoutePattern).toBe('**/*')

    // An allowlisted socket connects.
    expect(await fake.attemptWebSocket('wss://docs.example.com/live')).toBe(true)
    // A non-allowlisted socket is closed and never connected.
    expect(await fake.attemptWebSocket('wss://attacker.example/exfil')).toBe(false)
    expect(fake.state.wsClosed).toEqual([
      { url: 'wss://attacker.example/exfil', code: 1008, reason: 'blocked by network policy' },
    ])
    expect(fake.state.wsConnected).toEqual(['wss://docs.example.com/live'])
    expect(seen).toContain('wss://attacker.example/exfil')
    await backend.close()
  })

  it('refuses a driver that cannot gate WebSockets', async () => {
    const fake = makeFakePlaywright({ omitWebSocketRoute: true })
    const backend = new PlaywrightBackend({ loadModule: async () => fake.mod })
    await expect(
      backend.open('https://docs.example.com/a', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toBeInstanceOf(BrowseBackendUnavailableError)
    // The context is torn down rather than left running without a WS gate.
    expect(fake.state.closed.context).toBe(1)
  })

  it('surfaces page.evaluate() failures as BrowsePageError instead of returning empty text', async () => {
    const fake = makeFakePlaywright({
      evaluateError: 'Execution context was destroyed, most likely because of a navigation.',
    })
    const backend = new PlaywrightBackend({
      id: 'camoufox',
      loadModule: async () => fake.mod,
    })
    const page = await backend.open('https://docs.example.com/a', {
      authorizeNavigation: () => ({ allow: true }),
    })
    await expect(page.text()).rejects.toThrow(BrowsePageError)
    await expect(page.text()).rejects.toThrow(/playwright-core <1\.63\.0/)
    await backend.close()
  })
})
