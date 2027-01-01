import { describe, expect, it } from 'vitest'
import { CloakBrowserBackend } from './cloakbrowser-backend'
import { createBrowseBackend } from './factory'
import { PlaywrightBackend, PlaywrightModuleLike } from './playwright-backend'
import { BrowseBackendUnavailableError } from './types'

function makeFakeModule(): { mod: PlaywrightModuleLike; launched: Array<Record<string, unknown> | undefined> } {
  const launched: Array<Record<string, unknown> | undefined> = []
  const mod: PlaywrightModuleLike = {
    chromium: {
      launch: async (o?: Record<string, unknown>) => {
        launched.push(o)
        return {
          newContext: async () => ({
            route: async () => {},
            newPage: async () => ({
              goto: async () => null,
              url: () => 'https://docs.example.com/',
              title: async () => 'Docs',
              evaluate: async () => 'body',
              click: async () => {},
              fill: async () => {},
              screenshot: async () => new Uint8Array([1]),
              close: async () => {},
              isClosed: () => false,
              routeWebSocket: async () => {},
            }),
            close: async () => {},
          }),
          close: async () => {},
          isConnected: () => true,
        }
      },
    },
  }
  return { mod, launched }
}

describe('CloakBrowserBackend (UNVERIFIED adapter)', () => {
  it('reuses the verified Playwright driver when the package is Playwright-compatible', async () => {
    const { mod, launched } = makeFakeModule()
    const backend = new CloakBrowserBackend({ loadModule: async () => mod })
    expect(backend.id).toBe('cloakbrowser')

    const page = await backend.open('https://docs.example.com/', {
      authorizeNavigation: () => ({ allow: true }),
    })
    expect(page.url).toBe('https://docs.example.com/')
    expect(launched).toHaveLength(1)
    expect(launched[0]?.headless).toBe(true)
    await backend.close()
  })

  it('throws a helpful "not verified" error when the package cannot be loaded', async () => {
    const backend = new CloakBrowserBackend({
      loadModule: async () => {
        throw new BrowseBackendUnavailableError(
          'cloakbrowser',
          'The "cloakbrowser" backend is UNVERIFIED and its package could not be loaded',
        )
      },
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(/UNVERIFIED/)
  })

  it('does not pretend to work when the package is not Playwright-compatible', async () => {
    // Simulate a package that exposes some other API entirely.
    const backend = new CloakBrowserBackend({
      loadModule: async () => ({ notPlaywright: true }) as unknown as PlaywrightModuleLike,
    })
    await expect(
      backend.open('https://docs.example.com/', { authorizeNavigation: () => ({ allow: true }) }),
    ).rejects.toThrow(/does not expose a Playwright-compatible/)
  })
})

describe('createBrowseBackend', () => {
  it('builds the playwright driver by default', () => {
    const backend = createBrowseBackend('playwright')
    expect(backend).toBeInstanceOf(PlaywrightBackend)
    expect(backend.id).toBe('playwright')
  })

  it('builds the cloakbrowser adapter when selected', () => {
    const backend = createBrowseBackend('cloakbrowser')
    expect(backend).toBeInstanceOf(CloakBrowserBackend)
    expect(backend.id).toBe('cloakbrowser')
  })

  it('fails loudly for the reserved extension backend instead of pretending to work', () => {
    expect(() => createBrowseBackend('extension')).toThrow(BrowseBackendUnavailableError)
    expect(() => createBrowseBackend('extension')).toThrow(/not implemented/)
  })
})
