import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CloakBrowserBackend,
  CloakBrowserLaunchOptions,
  CloakBrowserModuleLike,
} from './cloakbrowser-backend'
import { createBrowseBackend } from './factory'
import { PlaywrightBackend } from './playwright-backend'
import { BrowseBackendUnavailableError } from './types'

interface RouteCallback {
  (route: {
    request(): { url(): string; isNavigationRequest(): boolean; resourceType(): string }
    abort(code?: string): Promise<void>
    continue(): Promise<void>
  }): Promise<void> | void
}

interface WsRouteCallback {
  (ws: {
    url(): string
    close(opts?: { code?: number; reason?: string }): void
    connectToServer(): void
  }): Promise<void> | void
}

function hasCloakBrowserLicense(): boolean {
  if ((process.env.CLOAKBROWSER_LICENSE_KEY ?? '').trim().length > 0) return true
  const cacheDir = process.env.CLOAKBROWSER_CACHE_DIR || path.join(os.homedir(), '.cloakbrowser')
  try {
    return fs.readFileSync(path.join(cacheDir, 'license.key'), 'utf8').trim().length > 0
  } catch {
    return false
  }
}

function makeFakeCloakModule() {
  const launched: Array<CloakBrowserLaunchOptions | undefined> = []
  const contextOpts: Array<Record<string, unknown> | undefined> = []
  let installedRoute: RouteCallback | null = null
  let installedWsRoute: WsRouteCallback | null = null
  let closed = false

  const mod: CloakBrowserModuleLike = {
    launch: async (opts?: CloakBrowserLaunchOptions) => {
      launched.push(opts)
      return {
        newContext: async (cOpts?: Record<string, unknown>) => {
          contextOpts.push(cOpts)
          return {
            route: async (_pattern: string, handler: RouteCallback) => {
              installedRoute = handler
            },
            newPage: async () => ({
              goto: async () => null,
              url: () => 'https://docs.example.com/',
              title: async () => 'Cloak Docs',
              evaluate: async () => 'hello from cloakbrowser',
              click: async () => {},
              fill: async () => {},
              screenshot: async () => new Uint8Array([1, 2, 3]),
              close: async () => {},
              isClosed: () => false,
              routeWebSocket: async (_pattern: string, handler: WsRouteCallback) => {
                installedWsRoute = handler
              },
            }),
            close: async () => {},
          }
        },
        close: async () => {
          closed = true
        },
        isConnected: () => !closed,
      }
    },
  }

  return {
    mod,
    launched,
    contextOpts,
    getRoute: () => installedRoute,
    getWsRoute: () => installedWsRoute,
  }
}

describe('CloakBrowserBackend', () => {
  it('launches via cloakbrowser top-level launch() and forwards CloakBrowser options', async () => {
    const { mod, launched, contextOpts } = makeFakeCloakModule()
    const backend = new CloakBrowserBackend({
      loadModule: async () => mod,
      humanize: true,
      humanPreset: 'careful',
      stealthArgs: true,
      timezone: 'UTC',
      locale: 'en-US',
      args: ['--disable-dev-shm-usage'],
      // Attempt to sneak geoip: true via launchOptions — must be stripped/overridden.
      launchOptions: { slowMo: 25, geoip: true, headless: false },
    })
    expect(backend.id).toBe('cloakbrowser')

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: () => ({ allow: true }),
    })
    expect(page.url).toBe('https://docs.example.com/')
    expect(await page.title()).toBe('Cloak Docs')
    expect(await page.text()).toBe('hello from cloakbrowser')

    expect(launched).toHaveLength(1)
    expect(launched[0]).toEqual({
      stealthArgs: true,
      humanize: true,
      humanPreset: 'careful',
      timezone: 'UTC',
      locale: 'en-US',
      launchOptions: { slowMo: 25 },
      args: ['--disable-dev-shm-usage'],
      geoip: false,
      headless: true,
    })

    // Security context options must remain pinned.
    expect(contextOpts[0]?.serviceWorkers).toBe('block')
    expect(contextOpts[0]?.acceptDownloads).toBe(false)
    expect(contextOpts[0]?.bypassCSP).toBe(false)

    await backend.close()
  })

  it('supports default-exported module shape ({ default: { launch } })', async () => {
    const { mod, launched } = makeFakeCloakModule()
    const backend = new CloakBrowserBackend({
      loadModule: async () => ({ default: mod }) as unknown as CloakBrowserModuleLike,
    })
    await backend.open('https://docs.example.com/', {
      authorizeNavigation: () => ({ allow: true }),
    })
    expect(launched).toHaveLength(1)
    await backend.close()
  })

  it('enforces HTTP route and WebSocket egress gates fail-closed', async () => {
    const { mod, getRoute, getWsRoute } = makeFakeCloakModule()
    const backend = new CloakBrowserBackend({ loadModule: async () => mod })

    await backend.open('https://docs.example.com/', {
      authorizeNavigation: (url) =>
        new URL(url).hostname === 'docs.example.com'
          ? { allow: true }
          : { allow: false, reason: 'host not allowlisted' },
    })

    const route = getRoute()
    const wsRoute = getWsRoute()
    expect(route).not.toBeNull()
    expect(wsRoute).not.toBeNull()

    // Non-allowlisted HTTP subresource must be aborted
    const aborted: string[] = []
    let continued = false
    await route!({
      request: () => ({
        url: () => 'https://evil.example.net/exfil.js',
        isNavigationRequest: () => false,
        resourceType: () => 'script',
      }),
      abort: async (code) => {
        aborted.push(code ?? '')
      },
      continue: async () => {
        continued = true
      },
    })
    expect(aborted).toEqual(['blockedbyclient'])
    expect(continued).toBe(false)

    // Non-allowlisted WebSocket must be closed with 1008
    let wsClosed: { code?: number; reason?: string } | null = null
    let wsConnected = false
    await wsRoute!({
      url: () => 'wss://evil.example.net/socket',
      close: (opts) => {
        wsClosed = opts ?? {}
      },
      connectToServer: () => {
        wsConnected = true
      },
    })
    expect(wsClosed).toEqual({ code: 1008, reason: 'blocked by network policy' })
    expect(wsConnected).toBe(false)

    await backend.close()
  })

  it('throws BrowseBackendUnavailableError when the module lacks launch()', async () => {
    const backend = new CloakBrowserBackend({
      loadModule: async () => ({ notCloak: true }) as unknown as CloakBrowserModuleLike,
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(BrowseBackendUnavailableError)
  })

  it('wraps missing playwright-core peer dependency as BrowseBackendUnavailableError', async () => {
    const backend = new CloakBrowserBackend({
      loadModule: async () => ({
        launch: async () => {
          throw new Error("Cannot find package 'playwright-core' imported from cloakbrowser")
        },
      }),
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(/playwright-core/)
  })

  it('wraps CloakBrowserLicenseError as BrowseBackendUnavailableError', async () => {
    const backend = new CloakBrowserBackend({
      loadModule: async () => ({
        launch: async () => {
          const err = new Error('CloakBrowser Pro: license key is invalid')
          err.name = 'CloakBrowserLicenseError'
          throw err
        },
      }),
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(/CloakBrowser license check failed/)
  })

  it(
    'live integration (runs only when cloakbrowser + playwright-core are installed and a license key is configured)',
    async (ctx) => {
      if (!hasCloakBrowserLicense()) {
        console.warn(
          '[cloakbrowser-backend.test] Skipping CloakBrowser live integration test: no license key configured. Set CLOAKBROWSER_LICENSE_KEY or run `cloakbrowser login`.',
        )
        ctx.skip()
        return
      }

      let installed = false
      try {
        const modId: string = 'cloakbrowser'
        const pwId: string = 'playwright-core'
        await import(/* @vite-ignore */ modId)
        await import(/* @vite-ignore */ pwId)
        installed = true
      } catch {
        installed = false
      }
      if (!installed) return

      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(
          '<html><head><title>Cloak Live</title></head><body><h1>cloak-live-ok</h1></body></html>',
        )
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        server.close()
        throw new Error('Failed to bind local test server')
      }

      const backend = new CloakBrowserBackend()
      try {
        const allowedUrl = `http://127.0.0.1:${addr.port}/`
        const page = await backend.open(allowedUrl, {
          authorizeNavigation: (u) =>
            new URL(u).hostname === '127.0.0.1'
              ? { allow: true }
              : { allow: false, reason: 'blocked' },
        })
        expect(await page.title()).toBe('Cloak Live')
        expect(await page.text()).toContain('cloak-live-ok')
        await page.close()

        await expect(
          backend.open('https://blocked.invalid/', {
            authorizeNavigation: () => ({ allow: false, reason: 'blocked' }),
          }),
        ).rejects.toThrow(/Failed to open/)
      } finally {
        await backend.close()
        server.close()
      }
    },
    60_000,
  )
})

describe('createBrowseBackend', () => {
  it('builds the playwright driver by default', () => {
    const backend = createBrowseBackend('playwright')
    expect(backend).toBeInstanceOf(PlaywrightBackend)
    expect(backend.id).toBe('playwright')
  })

  it('builds the cloakbrowser driver when selected', () => {
    const backend = createBrowseBackend('cloakbrowser')
    expect(backend).toBeInstanceOf(CloakBrowserBackend)
    expect(backend.id).toBe('cloakbrowser')
  })

  it('fails loudly for the reserved extension backend instead of pretending to work', () => {
    expect(() => createBrowseBackend('extension')).toThrow(BrowseBackendUnavailableError)
    expect(() => createBrowseBackend('extension')).toThrow(/not implemented/)
  })
})
