import { describe, expect, it } from 'vitest'
import {
  BrowseBackendUnavailableError,
  BrowsePageError,
  CamoufoxBackend,
  ClearcoteBackend,
  CloakBrowserBackend,
  NodriverBackend,
  PatchrightBackend,
  PlaywrightBackend,
  createBrowseBackend,
  type NodriverWorkerTransport,
} from './index'

function makeFakePlaywrightBrowser() {
  let routeHandler:
    | ((route: {
        request: () => { url: () => string; isNavigationRequest: () => boolean; resourceType: () => string }
        abort: (code?: string) => Promise<void>
        continue: () => Promise<void>
      }) => Promise<void> | void)
    | null = null
  let wsHandler:
    | ((ws: {
        url: () => string
        close: (opts?: { code?: number; reason?: string }) => void
        connectToServer: () => void
      }) => Promise<void> | void)
    | null = null
  let currentUrl = 'about:blank'
  let closed = false

  const browser = {
    isConnected: () => !closed,
    close: async () => {
      closed = true
    },
    newContext: async () => ({
      route: async (_pattern: string, handler: typeof routeHandler) => {
        routeHandler = handler
      },
      newPage: async () => ({
        goto: async (url: string) => {
          let aborted = false
          if (routeHandler) {
            await routeHandler({
              request: () => ({
                url: () => url,
                isNavigationRequest: () => true,
                resourceType: () => 'document',
              }),
              abort: async () => {
                aborted = true
              },
              continue: async () => {},
            })
          }
          if (aborted) throw new Error('net::ERR_BLOCKED_BY_CLIENT')
          currentUrl = url
        },
        url: () => currentUrl,
        title: async () => 'Fake Page',
        evaluate: async () => 'hello world',
        click: async () => {},
        fill: async () => {},
        screenshot: async () => new Uint8Array([1, 2, 3]),
        close: async () => {},
        isClosed: () => false,
        routeWebSocket: async (_pattern: string, handler: typeof wsHandler) => {
          wsHandler = handler
        },
      }),
      close: async () => {},
    }),
  }

  return {
    browser,
    triggerWebSocket: async (url: string): Promise<{
      closedWith: { code?: number; reason?: string } | null
      connected: boolean
    }> => {
      let closedWith: { code?: number; reason?: string } | null = null
      let connected = false
      await wsHandler?.({
        url: () => url,
        close: (opts) => {
          closedWith = opts ?? {}
        },
        connectToServer: () => {
          connected = true
        },
      })
      return { closedWith, connected }
    },
  }
}

describe('createBrowseBackend factory', () => {
  it('constructs all supported headless drivers and rejects extension loudly', () => {
    expect(createBrowseBackend('camoufox')).toBeInstanceOf(CamoufoxBackend)
    expect(createBrowseBackend('patchright')).toBeInstanceOf(PatchrightBackend)
    expect(createBrowseBackend('clearcote')).toBeInstanceOf(ClearcoteBackend)
    expect(createBrowseBackend('nodriver')).toBeInstanceOf(NodriverBackend)
    expect(createBrowseBackend('cloakbrowser')).toBeInstanceOf(CloakBrowserBackend)
    expect(createBrowseBackend('playwright')).toBeInstanceOf(PlaywrightBackend)

    expect(createBrowseBackend('camoufox').id).toBe('camoufox')
    expect(createBrowseBackend('patchright').id).toBe('patchright')
    expect(createBrowseBackend('clearcote').id).toBe('clearcote')
    expect(createBrowseBackend('nodriver').id).toBe('nodriver')

    expect(() => createBrowseBackend('extension')).toThrow(BrowseBackendUnavailableError)
  })
})

describe('CamoufoxBackend', () => {
  it('pins geoip: false and headless, and gates HTTP + WebSocket egress via Camoufox()', async () => {
    const fake = makeFakePlaywrightBrowser()
    let seenOpts: Record<string, unknown> | undefined

    const backend = new CamoufoxBackend({
      os: 'macos',
      humanize: true,
      launchOptions: { geoip: true, headless: false },
      headless: true,
      loadModule: async () => ({
        Camoufox: async (opts) => {
          seenOpts = opts as Record<string, unknown>
          return fake.browser
        },
      }),
    })

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: (url) =>
        url.startsWith('https://docs.example.com/')
          ? { allow: true }
          : { allow: false, reason: 'denied' },
    })

    expect(seenOpts?.geoip).toBe(false)
    expect(seenOpts?.headless).toBe(true)
    expect(seenOpts?.os).toBe('macos')
    expect(seenOpts?.humanize).toBe(true)
    expect(await page.text()).toBe('hello world')

    const deniedWs = await fake.triggerWebSocket('wss://evil.example.com/ws')
    expect(deniedWs.connected).toBe(false)
    expect(deniedWs.closedWith?.code).toBe(1008)

    await backend.close()
  })

  it('supports launchOptions() + playwright-core firefox.launch() fallback', async () => {
    const fake = makeFakePlaywrightBrowser()
    let firefoxLaunchOpts: Record<string, unknown> | undefined

    const backend = new CamoufoxBackend({
      loadModule: async () => ({
        launchOptions: async (opts) => ({
          executablePath: '/opt/camoufox/camoufox',
          firefoxUserPrefs: { 'geo.enabled': false },
          ...opts,
        }),
      }),
      loadPlaywright: async () => ({
        firefox: {
          launch: async (opts) => {
            firefoxLaunchOpts = opts
            return fake.browser
          },
        },
      }),
    })

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: () => ({ allow: true }),
    })
    expect(firefoxLaunchOpts?.executablePath).toBe('/opt/camoufox/camoufox')
    expect(firefoxLaunchOpts?.geoip).toBe(false)
    expect(firefoxLaunchOpts?.headless).toBe(true)
    expect(page.url).toBe('https://docs.example.com/')
    await backend.close()
  })

  it('throws BrowseBackendUnavailableError when module has invalid shape', async () => {
    const backend = new CamoufoxBackend({
      loadModule: async () => ({}),
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(BrowseBackendUnavailableError)
  })
})

describe('PatchrightBackend', () => {
  it('delegates to patchright chromium.launch() and enforces egress gating', async () => {
    const fake = makeFakePlaywrightBrowser()
    let launchOpts: Record<string, unknown> | undefined

    const backend = new PatchrightBackend({
      channel: 'chrome',
      loadModule: async () => ({
        chromium: {
          launch: async (opts) => {
            launchOpts = opts
            return fake.browser
          },
        },
      }),
    })

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: (url) =>
        new URL(url).hostname === 'docs.example.com'
          ? { allow: true }
          : { allow: false, reason: 'denied' },
    })
    expect(launchOpts?.channel).toBe('chrome')
    expect(launchOpts?.headless).toBe(true)
    expect(await page.title()).toBe('Fake Page')

    await expect(
      backend.open('https://blocked.example.com/', {
        authorizeNavigation: () => ({ allow: false, reason: 'denied' }),
      }),
    ).rejects.toThrow(BrowsePageError)

    await backend.close()
  })
})

describe('ClearcoteBackend', () => {
  it('pins cloud: false and headless, forwards fingerprint, and gates egress', async () => {
    const fake = makeFakePlaywrightBrowser()
    let seenOpts: Record<string, unknown> | undefined

    const backend = new ClearcoteBackend({
      fingerprint: 'seed-123',
      platform: 'linux',
      timezone: 'UTC',
      launchOptions: { cloud: true, headless: false },
      headless: true,
      loadModule: async () => ({
        launch: async (opts) => {
          seenOpts = opts as Record<string, unknown>
          return fake.browser
        },
      }),
    })

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: () => ({ allow: true }),
    })

    expect(seenOpts?.cloud).toBe(false)
    expect(seenOpts?.headless).toBe(true)
    expect(seenOpts?.fingerprint).toBe('seed-123')
    expect(seenOpts?.platform).toBe('linux')
    expect(seenOpts?.timezone).toBe('UTC')
    expect(await page.text()).toBe('hello world')
    await backend.close()
  })
})

describe('NodriverBackend', () => {
  function makeMockTransport() {
    let msgHandler: ((msg: Record<string, unknown>) => void) | null = null
    let exitHandler: ((code: number | null, stderr: string) => void) | null = null
    const sent: Array<Record<string, unknown>> = []
    let killed = false

    const transport: NodriverWorkerTransport = {
      send(msg) {
        sent.push(msg)
      },
      onMessage(handler) {
        msgHandler = handler
      },
      onExit(handler) {
        exitHandler = handler
      },
      kill() {
        killed = true
      },
    }

    return {
      transport,
      sent,
      isKilled: () => killed,
      emit: (msg: Record<string, unknown>) => msgHandler?.(msg),
      exit: (code: number | null, stderr = '') => exitHandler?.(code, stderr),
    }
  }

  it('authorizes requests fail-closed over JSON-RPC and supports page operations', async () => {
    const mock = makeMockTransport()
    const authDecisions: Array<{ reqId: string; allow: boolean }> = []

    const backend = new NodriverBackend({
      spawnWorker: () => {
        queueMicrotask(() => mock.emit({ type: 'ready' }))
        return {
          ...mock.transport,
          send(msg) {
            mock.transport.send(msg)
            if (msg.type === 'authorize_result') {
              authDecisions.push({ reqId: String(msg.reqId), allow: Boolean(msg.allow) })
              return
            }
            if (msg.op === 'open') {
              // Simulate worker requesting authorization for document + blocked subresource + throwing check
              mock.emit({ type: 'authorize', reqId: 'r1', url: msg.url, kind: 'document' })
              mock.emit({ type: 'authorize', reqId: 'r2', url: 'https://evil.example/tracker.js', kind: 'subresource' })
              mock.emit({ type: 'authorize', reqId: 'r3', url: 'https://throw.example/a', kind: 'subresource' })
              setTimeout(() => mock.emit({ id: msg.id, ok: true, result: { url: msg.url } }), 10)
            } else if (msg.op === 'title') {
              mock.emit({ id: msg.id, ok: true, result: 'Nodriver Title' })
            } else if (msg.op === 'text') {
              mock.emit({ id: msg.id, ok: true, result: 'Nodriver Body' })
            } else if (msg.op === 'click') {
              mock.emit({ id: msg.id, ok: true, result: { url: 'https://docs.example.com/next' } })
            } else if (msg.op === 'type') {
              mock.emit({ id: msg.id, ok: true, result: {} })
            } else if (msg.op === 'screenshot') {
              mock.emit({ id: msg.id, ok: true, result: { dataBase64: 'AQID', bytes: 3 } })
            } else if (msg.op === 'close') {
              mock.emit({ id: msg.id, ok: true, result: {} })
            }
          },
        }
      },
    })

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: (url) => {
        const host = new URL(url).hostname
        if (host === 'throw.example') throw new Error('boom')
        return host === 'docs.example.com'
          ? { allow: true }
          : { allow: false, reason: 'blocked' }
      },
    })

    expect(page.url).toBe('https://docs.example.com/')
    expect(await page.title()).toBe('Nodriver Title')
    expect(await page.text()).toBe('Nodriver Body')
    await page.click('#next')
    expect(page.url).toBe('https://docs.example.com/next')
    await page.type('#q', 'search')
    const shot = await page.screenshot()
    expect(shot.mimeType).toBe('image/png')
    expect(shot.bytes).toBe(3)

    expect(
      [...authDecisions].sort((a, b) => a.reqId.localeCompare(b.reqId)),
    ).toEqual([
      { reqId: 'r1', allow: true },
      { reqId: 'r2', allow: false },
      { reqId: 'r3', allow: false },
    ])

    await backend.close()
    expect(mock.isKilled()).toBe(true)
  })

  it('throws BrowseBackendUnavailableError when nodriver is not installed in Python', async () => {
    const mock = makeMockTransport()
    const backend = new NodriverBackend({
      spawnWorker: () => {
        queueMicrotask(() =>
          mock.emit({
            type: 'unavailable',
            message: "Python module 'nodriver' is not available",
          }),
        )
        return mock.transport
      },
    })

    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(BrowseBackendUnavailableError)
  })
})
