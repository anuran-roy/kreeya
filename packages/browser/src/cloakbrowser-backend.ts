import { PlaywrightBackend, PlaywrightModuleLike } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError, BrowseOpenOptions, BrowsePage } from './types'

/**
 * CloakBrowser (`https://github.com/CloakHQ/CloakBrowser`, npm package `cloakbrowser`)
 * backend for `browse()`.
 *
 * Verified against `cloakbrowser` v0.8.1 (`CloakHQ/CloakBrowser` `js/src/playwright.ts`):
 *
 * - **Architecture:** Local C++-patched Chromium binary driven through `playwright-core`.
 *   Unlike stock `playwright` (which exports `chromium.launch()`), `cloakbrowser` exports a
 *   top-level `launch(options)` function that downloads/locates the patched Chromium binary,
 *   applies stealth fingerprint flags, calls `playwright-core`'s `chromium.launch()`, and
 *   returns a standard Playwright `Browser` instance.
 * - **Egress & security contract:** Because `launch()` returns a Playwright `Browser`, this
 *   adapter wraps `cloakbrowser.launch()` into a `PlaywrightModuleLike` and delegates the
 *   entire context/page lifecycle to `PlaywrightBackend`. That guarantees identical
 *   enforcement of:
 *     - `context.route('**\/*')` (document, redirects, and all sub-resources gated through
 *       `authorizeNavigation`, fail-closed)
 *     - `page.routeWebSocket('**\/*')` (WebSocket upgrades gated, denied sockets closed 1008)
 *     - `serviceWorkers: 'block'`, `acceptDownloads: false`, `bypassCSP: false`
 *     - `geoip: false` pinned so CloakBrowser never performs an out-of-band GeoIP lookup.
 * - **Install:** `pnpm add cloakbrowser playwright-core` (optional runtime dependency; not
 *   bundled in Kreeya's `package.json`). Set `tools.browse.backend: "cloakbrowser"` in
 *   `~/.kreeya/config.json`.
 * - **Licensing:** The JS wrapper (`cloakbrowser`) is MIT-licensed. The downloaded Chromium
 *   binary is governed by CloakHQ's `BINARY-LICENSE.md` (permits listing as a dependency and
 *   internal/personal use; OEM/SaaS redistribution requires a separate CloakHQ license).
 * - **Out-of-band network notes:**
 *     1. On first launch when the binary is not cached in `~/.cloakbrowser/` (and
 *        `CLOAKBROWSER_BINARY_PATH` is unset), `cloakbrowser` downloads the binary from
 *        CloakHQ's official release channels. Pre-install offline via `npx cloakbrowser install`
 *        or set `CLOAKBROWSER_BINARY_PATH` to avoid launch-time downloads.
 *     2. If `CLOAKBROWSER_LICENSE_KEY` (or `licenseKey`) is set for CloakBrowser Pro, the
 *        wrapper validates the key against `https://cloakbrowser.dev/api/license/validate`.
 */

const CLOAKBROWSER_MODULE_ID: string = 'cloakbrowser'

type PwBrowserLike = Awaited<ReturnType<PlaywrightModuleLike['chromium']['launch']>>

/** Structural subset of `cloakbrowser`'s `LaunchOptions` (`js/src/types.ts`). */
export interface CloakBrowserLaunchOptions {
  /** Run in headless mode (default: true). */
  headless?: boolean
  /** Additional Chromium CLI arguments merged with CloakBrowser's stealth args. */
  args?: string[]
  /** Include CloakBrowser's default stealth fingerprint args (default: true). */
  stealthArgs?: boolean
  /** Enable human-like mouse, keyboard, and scroll behavior (default: false). */
  humanize?: boolean
  /** Human behavior timing preset when `humanize` is enabled. */
  humanPreset?: 'default' | 'careful'
  /** IANA timezone passed via binary flag (e.g. `"America/New_York"`). */
  timezone?: string
  /** BCP 47 locale passed via binary flag (e.g. `"en-US"`). */
  locale?: string
  /** Always pinned to `false` by Kreeya to prevent out-of-band GeoIP network requests. */
  geoip?: boolean
  /** Optional CloakBrowser Pro license key (also read from `CLOAKBROWSER_LICENSE_KEY`). */
  licenseKey?: string
  /** Exact Chromium version pin (also read from `CLOAKBROWSER_VERSION`). */
  browserVersion?: string
  /** Binary release channel (also read from `CLOAKBROWSER_RELEASE_CHANNEL`). */
  releaseChannel?: 'stable' | 'preview'
  /** Raw options forwarded directly to `playwright-core`'s `chromium.launch()`. */
  launchOptions?: Record<string, unknown>
}

/** Structural subset of the `cloakbrowser` npm module (`js/src/index.ts`). */
export interface CloakBrowserModuleLike {
  launch(opts?: CloakBrowserLaunchOptions): Promise<PwBrowserLike>
  binaryInfo?: () => {
    version: string | null
    platform: string
    binaryPath: string | null
    installed: boolean
  }
}

export type CloakBrowserModuleLoader = () => Promise<CloakBrowserModuleLike>

export interface CloakBrowserBackendOptions {
  /** Override the module loader (used by tests). */
  loadModule?: CloakBrowserModuleLoader
  /** Extra Chromium launch arguments merged with CloakBrowser's stealth args. */
  args?: string[]
  headless?: boolean
  /** Include CloakBrowser's default stealth fingerprint flags (default: true). */
  stealthArgs?: boolean
  /** Enable CloakBrowser's human-like interaction layer (default: false). */
  humanize?: boolean
  humanPreset?: 'default' | 'careful'
  timezone?: string
  locale?: string
  licenseKey?: string
  browserVersion?: string
  releaseChannel?: 'stable' | 'preview'
  /** Raw options forwarded to `playwright-core`'s `chromium.launch()`. */
  launchOptions?: Record<string, unknown>
  /** Extra options merged into `browser.newContext()` (security fields remain pinned). */
  contextOptions?: Record<string, unknown>
  defaultTimeoutMs?: number
}

function asCloakBrowserModule(mod: unknown): CloakBrowserModuleLike | null {
  const m = mod as
    | { launch?: unknown; default?: { launch?: unknown } }
    | null
    | undefined
  const candidate = typeof m?.launch === 'function' ? m : m?.default
  if (candidate && typeof candidate.launch === 'function') {
    return candidate as CloakBrowserModuleLike
  }
  return null
}

function wrapLaunchError(err: unknown): Error {
  if (err instanceof BrowseBackendUnavailableError) return err
  const name = err instanceof Error ? err.name : ''
  const detail = err instanceof Error ? err.message : String(err)

  if (name === 'CloakBrowserLicenseError') {
    return new BrowseBackendUnavailableError(
      'cloakbrowser',
      `CloakBrowser license check failed: ${detail}`,
    )
  }
  if (/Cannot find (?:package|module) ['"]playwright-core['"]/.test(detail)) {
    return new BrowseBackendUnavailableError(
      'cloakbrowser',
      `CloakBrowser requires the "playwright-core" peer dependency (${detail}). ` +
        'Install both with `pnpm add cloakbrowser playwright-core`, or set ' +
        'tools.browse.backend to "playwright".',
    )
  }
  return err instanceof Error ? err : new Error(detail)
}

async function defaultLoadCloakBrowser(): Promise<CloakBrowserModuleLike> {
  let mod: unknown
  try {
    const specifier: string = CLOAKBROWSER_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'cloakbrowser',
      `The "cloakbrowser" package is not installed (${detail}). ` +
        'Install it with `pnpm add cloakbrowser playwright-core`, or set ' +
        'tools.browse.backend to "playwright".',
    )
  }
  const parsed = asCloakBrowserModule(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'cloakbrowser',
      'The installed "cloakbrowser" package does not expose a top-level `launch()` function. ' +
        'Install `cloakbrowser` >= 0.8 from https://github.com/CloakHQ/CloakBrowser ' +
        '(`pnpm add cloakbrowser playwright-core`), or set tools.browse.backend to "playwright".',
    )
  }
  return parsed
}

/**
 * `browse()` backend powered by CloakBrowser (`CloakHQ/CloakBrowser`).
 *
 * Adapts `cloakbrowser.launch()` to `PlaywrightBackend` so the full egress security model
 * (HTTP route interception, WebSocket gating, blocked service workers, fail-closed
 * authorization) is inherited unchanged.
 */
export class CloakBrowserBackend implements BrowseBackend {
  readonly id = 'cloakbrowser' as const
  private inner: PlaywrightBackend | null = null
  private readonly opts: CloakBrowserBackendOptions

  constructor(opts: CloakBrowserBackendOptions = {}) {
    this.opts = opts
  }

  private buildCloakLaunchOptions(pwLaunchOpts?: Record<string, unknown>): CloakBrowserLaunchOptions {
    const rawLaunchOptions: Record<string, unknown> = {
      ...(this.opts.launchOptions ?? {}),
    }
    // Never let raw launchOptions override geoip or headless.
    delete rawLaunchOptions.geoip
    delete rawLaunchOptions.headless
    delete rawLaunchOptions.args

    const args =
      Array.isArray(pwLaunchOpts?.args)
        ? (pwLaunchOpts.args as string[])
        : (this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'])

    const headless =
      typeof this.opts.headless === 'boolean'
        ? this.opts.headless
        : typeof pwLaunchOpts?.headless === 'boolean'
          ? pwLaunchOpts.headless
          : true

    return {
      ...(this.opts.stealthArgs !== undefined ? { stealthArgs: this.opts.stealthArgs } : {}),
      ...(this.opts.humanize !== undefined ? { humanize: this.opts.humanize } : {}),
      ...(this.opts.humanPreset !== undefined ? { humanPreset: this.opts.humanPreset } : {}),
      ...(this.opts.timezone !== undefined ? { timezone: this.opts.timezone } : {}),
      ...(this.opts.locale !== undefined ? { locale: this.opts.locale } : {}),
      ...(this.opts.licenseKey !== undefined ? { licenseKey: this.opts.licenseKey } : {}),
      ...(this.opts.browserVersion !== undefined ? { browserVersion: this.opts.browserVersion } : {}),
      ...(this.opts.releaseChannel !== undefined ? { releaseChannel: this.opts.releaseChannel } : {}),
      ...(Object.keys(rawLaunchOptions).length > 0 ? { launchOptions: rawLaunchOptions } : {}),
      args,
      // Pinned last: never allow out-of-band GeoIP lookups or caller-overridden headless mode.
      geoip: false,
      headless,
    }
  }

  private driver(): PlaywrightBackend {
    if (!this.inner) {
      const loadCloak = this.opts.loadModule ?? defaultLoadCloakBrowser
      const adaptedLoader = async (): Promise<PlaywrightModuleLike> => {
        const rawMod = await loadCloak()
        const cloak = asCloakBrowserModule(rawMod)
        if (!cloak) {
          throw new BrowseBackendUnavailableError(
            'cloakbrowser',
            'The "cloakbrowser" module does not expose a top-level `launch()` function.',
          )
        }
        return {
          chromium: {
            launch: async (pwOpts?: Record<string, unknown>) => {
              try {
                return await cloak.launch(this.buildCloakLaunchOptions(pwOpts))
              } catch (err) {
                throw wrapLaunchError(err)
              }
            },
          },
        }
      }

      this.inner = new PlaywrightBackend({
        id: 'cloakbrowser',
        loadModule: adaptedLoader,
        args: this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'],
        headless: this.opts.headless ?? true,
        contextOptions: this.opts.contextOptions,
        defaultTimeoutMs: this.opts.defaultTimeoutMs,
      })
    }
    return this.inner
  }

  async open(url: string, opts: BrowseOpenOptions): Promise<BrowsePage> {
    return this.driver().open(url, opts)
  }

  async close(): Promise<void> {
    if (this.inner) {
      await this.inner.close()
      this.inner = null
    }
  }
}
