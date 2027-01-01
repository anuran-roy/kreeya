import { PlaywrightBackend, PlaywrightModuleLike } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError, BrowseOpenOptions, BrowsePage } from './types'

/**
 * Camoufox (`camoufox-js` + `playwright-core`) backend for `browse()`.
 *
 * Default `browse()` backend in Kreeya.
 *
 * - **Architecture:** Anti-detect Firefox driven via `camoufox-js`. Supports both
 *   `camoufox-js`'s top-level `Camoufox(options)` helper (which returns a Playwright
 *   `Browser` directly) and `launchOptions(options)` paired with `playwright-core`'s
 *   `firefox.launch(resolvedOpts)`.
 * - **Egress & security contract:** Because Camoufox returns a standard Playwright
 *   `Browser`, this adapter wraps it into a `PlaywrightModuleLike` and delegates the
 *   entire context/page lifecycle to `PlaywrightBackend`. That guarantees identical
 *   enforcement of:
 *     - `context.route('**\/*')` (document, redirects, and all sub-resources gated through
 *       `authorizeNavigation`, fail-closed)
 *     - `page.routeWebSocket('**\/*')` (WebSocket upgrades gated, denied sockets closed 1008)
 *     - `serviceWorkers: 'block'`, `acceptDownloads: false`, `bypassCSP: false`
 *     - `geoip: false` pinned so Camoufox never performs an out-of-band GeoIP lookup.
 * - **Install:** `pnpm add camoufox-js "playwright-core@<1.63.0" && pnpm exec camoufox-js fetch`.
 */

const CAMOUFOX_MODULE_ID: string = 'camoufox-js'
const PLAYWRIGHT_CORE_MODULE_ID: string = 'playwright-core'

type PwBrowserLike = Awaited<ReturnType<PlaywrightModuleLike['chromium']['launch']>>

export interface CamoufoxLaunchOptions {
  /** Run in headless mode (default: true). */
  headless?: boolean | 'virtual'
  /** Target OS fingerprint to emulate (e.g. `"macos"`, `"linux"`, `"windows"`). */
  os?: string | string[]
  /** Human-like cursor/typing timing (boolean or max seconds). */
  humanize?: boolean | number
  /** BCP 47 locale(s). */
  locale?: string | string[]
  /** Always pinned to `false` by Kreeya to prevent out-of-band GeoIP lookups. */
  geoip?: boolean
  /** Additional options forwarded to `camoufox-js`. */
  [key: string]: unknown
}

export interface CamoufoxModuleLike {
  Camoufox?: (opts?: CamoufoxLaunchOptions) => Promise<PwBrowserLike>
  launchOptions?: (opts?: CamoufoxLaunchOptions) => Promise<Record<string, unknown>>
}

export interface PlaywrightFirefoxModuleLike {
  firefox: { launch(opts?: Record<string, unknown>): Promise<PwBrowserLike> }
}

export type CamoufoxModuleLoader = () => Promise<CamoufoxModuleLike>
export type PlaywrightFirefoxLoader = () => Promise<PlaywrightFirefoxModuleLike>

export interface CamoufoxBackendOptions {
  /** Override the `camoufox-js` loader (used by tests). */
  loadModule?: CamoufoxModuleLoader
  /** Override the `playwright-core` Firefox loader (used when `camoufox-js` exposes `launchOptions`). */
  loadPlaywright?: PlaywrightFirefoxLoader
  headless?: boolean
  os?: string | string[]
  humanize?: boolean | number
  locale?: string | string[]
  /** Extra options forwarded to `camoufox-js` (security fields remain pinned). */
  launchOptions?: Record<string, unknown>
  /** Extra options merged into `browser.newContext()` (security fields remain pinned). */
  contextOptions?: Record<string, unknown>
  defaultTimeoutMs?: number
}

function asCamoufoxModule(mod: unknown): CamoufoxModuleLike | null {
  const m = mod as
    | {
        Camoufox?: unknown
        launchOptions?: unknown
        default?: { Camoufox?: unknown; launchOptions?: unknown }
      }
    | null
    | undefined
  const candidate =
    typeof m?.Camoufox === 'function' || typeof m?.launchOptions === 'function' ? m : m?.default
  if (
    candidate &&
    (typeof candidate.Camoufox === 'function' || typeof candidate.launchOptions === 'function')
  ) {
    return candidate as CamoufoxModuleLike
  }
  return null
}

function asPlaywrightFirefox(mod: unknown): PlaywrightFirefoxModuleLike | null {
  const m = mod as
    | { firefox?: { launch?: unknown }; default?: { firefox?: { launch?: unknown } } }
    | null
    | undefined
  const candidate = m?.firefox ? m : m?.default
  if (candidate && typeof candidate.firefox?.launch === 'function') {
    return candidate as PlaywrightFirefoxModuleLike
  }
  return null
}

async function defaultLoadCamoufox(): Promise<CamoufoxModuleLike> {
  let mod: unknown
  try {
    const specifier: string = CAMOUFOX_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'camoufox',
      `The "camoufox-js" package is not installed (${detail}). ` +
        'Install it with `pnpm add camoufox-js "playwright-core@<1.63.0" && pnpm exec camoufox-js fetch`, ' +
        'or set tools.browse.backend to another driver (e.g. "patchright", "cloakbrowser", "playwright").',
    )
  }
  const parsed = asCamoufoxModule(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'camoufox',
      'The installed "camoufox-js" package does not expose `Camoufox()` or `launchOptions()`. ' +
        'Install `camoufox-js` + `playwright-core`, or set tools.browse.backend to another driver.',
    )
  }
  return parsed
}

async function defaultLoadPlaywrightFirefox(): Promise<PlaywrightFirefoxModuleLike> {
  let mod: unknown
  try {
    const specifier: string = PLAYWRIGHT_CORE_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'camoufox',
      `Camoufox requires "playwright-core" (${detail}). ` +
        'Install both with `pnpm add camoufox-js "playwright-core@<1.63.0" && pnpm exec camoufox-js fetch`.',
    )
  }
  const parsed = asPlaywrightFirefox(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'camoufox',
      'The installed "playwright-core" package does not expose firefox.launch(); cannot drive Camoufox.',
    )
  }
  return parsed
}

export class CamoufoxBackend implements BrowseBackend {
  readonly id = 'camoufox' as const
  private inner: PlaywrightBackend | null = null
  private readonly opts: CamoufoxBackendOptions

  constructor(opts: CamoufoxBackendOptions = {}) {
    this.opts = opts
  }

  private buildCamoufoxOptions(pwLaunchOpts?: Record<string, unknown>): CamoufoxLaunchOptions {
    const extra: Record<string, unknown> = { ...(this.opts.launchOptions ?? {}) }
    delete extra.geoip
    delete extra.headless

    const headless =
      typeof this.opts.headless === 'boolean'
        ? this.opts.headless
        : typeof pwLaunchOpts?.headless === 'boolean'
          ? pwLaunchOpts.headless
          : true

    return {
      ...extra,
      ...(this.opts.os !== undefined ? { os: this.opts.os } : {}),
      ...(this.opts.humanize !== undefined ? { humanize: this.opts.humanize } : {}),
      ...(this.opts.locale !== undefined ? { locale: this.opts.locale } : {}),
      // Pinned last: never allow out-of-band GeoIP lookups or caller-overridden headless mode.
      geoip: false,
      headless,
    }
  }

  private driver(): PlaywrightBackend {
    if (!this.inner) {
      const loadCamoufox = this.opts.loadModule ?? defaultLoadCamoufox
      const loadPlaywright = this.opts.loadPlaywright ?? defaultLoadPlaywrightFirefox

      const adaptedLoader = async (): Promise<PlaywrightModuleLike> => {
        const rawMod = await loadCamoufox()
        const camoufox = asCamoufoxModule(rawMod)
        if (!camoufox) {
          throw new BrowseBackendUnavailableError(
            'camoufox',
            'The "camoufox-js" module does not expose `Camoufox()` or `launchOptions()`.',
          )
        }
        return {
          chromium: {
            launch: async (pwOpts?: Record<string, unknown>) => {
              const launchOpts = this.buildCamoufoxOptions(pwOpts)
              if (typeof camoufox.Camoufox === 'function') {
                return await camoufox.Camoufox(launchOpts)
              }
              const resolved = await camoufox.launchOptions!(launchOpts)
              const pw = await loadPlaywright()
              const firefoxMod = asPlaywrightFirefox(pw)
              if (!firefoxMod) {
                throw new BrowseBackendUnavailableError(
                  'camoufox',
                  'Playwright loader did not expose firefox.launch() for Camoufox.',
                )
              }
              return await firefoxMod.firefox.launch({
                ...resolved,
                headless: launchOpts.headless,
              })
            },
          },
        }
      }

      this.inner = new PlaywrightBackend({
        id: 'camoufox',
        loadModule: adaptedLoader,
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
