import { PlaywrightBackend, PlaywrightModuleLike } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError, BrowseOpenOptions, BrowsePage } from './types'

/**
 * Clearcote (`clearcote`, engine-level anti-fingerprint Chromium build) backend for `browse()`.
 *
 * - **Architecture:** `clearcote` exports a top-level `launch(options)` function that launches
 *   a locally cached, C++-patched Chromium build and returns a standard Playwright `Browser`.
 * - **Egress & security contract:** Adapts `clearcote.launch()` into `PlaywrightModuleLike` and
 *   delegates context/page lifecycle to `PlaywrightBackend` (`id: 'clearcote'`), guaranteeing:
 *     - `context.route('**\/*')` (document, redirects, sub-resources gated fail-closed)
 *     - `page.routeWebSocket('**\/*')` (WebSocket upgrades gated fail-closed, denied closed 1008)
 *     - `serviceWorkers: 'block'`, `acceptDownloads: false`, `bypassCSP: false`
 *     - `cloud: false` pinned so traffic is never silently routed through a remote cloud browser.
 * - **Install:** `pnpm add clearcote`.
 */

const CLEARCOTE_MODULE_ID: string = 'clearcote'

type PwBrowserLike = Awaited<ReturnType<PlaywrightModuleLike['chromium']['launch']>>

export interface ClearcoteLaunchOptions {
  /** Run in headless mode (default: true). */
  headless?: boolean
  /** Stable fingerprint seed across launches. */
  fingerprint?: string
  /** Platform emulation hint. */
  platform?: string
  /** IANA timezone. */
  timezone?: string
  /** Additional Chromium CLI arguments. */
  args?: string[]
  /** Always pinned to `false` by Kreeya: never route traffic through a remote cloud browser. */
  cloud?: boolean
  [key: string]: unknown
}

export interface ClearcoteModuleLike {
  launch(opts?: ClearcoteLaunchOptions): Promise<PwBrowserLike>
}

export type ClearcoteModuleLoader = () => Promise<ClearcoteModuleLike>

export interface ClearcoteBackendOptions {
  /** Override the `clearcote` module loader (used by tests). */
  loadModule?: ClearcoteModuleLoader
  headless?: boolean
  fingerprint?: string
  platform?: string
  timezone?: string
  args?: string[]
  /** Extra options merged into `clearcote.launch()` (security fields remain pinned). */
  launchOptions?: Record<string, unknown>
  /** Extra options merged into `browser.newContext()` (security fields remain pinned). */
  contextOptions?: Record<string, unknown>
  defaultTimeoutMs?: number
}

function asClearcoteModule(mod: unknown): ClearcoteModuleLike | null {
  const m = mod as
    | { launch?: unknown; default?: { launch?: unknown } }
    | null
    | undefined
  const candidate = typeof m?.launch === 'function' ? m : m?.default
  if (candidate && typeof candidate.launch === 'function') {
    return candidate as ClearcoteModuleLike
  }
  return null
}

async function defaultLoadClearcote(): Promise<ClearcoteModuleLike> {
  let mod: unknown
  try {
    const specifier: string = CLEARCOTE_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'clearcote',
      `The "clearcote" package is not installed (${detail}). ` +
        'Install it with `pnpm add clearcote`, or set tools.browse.backend to another driver.',
    )
  }
  const parsed = asClearcoteModule(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'clearcote',
      'The installed "clearcote" package does not expose a top-level `launch()` function.',
    )
  }
  return parsed
}

export class ClearcoteBackend implements BrowseBackend {
  readonly id = 'clearcote' as const
  private inner: PlaywrightBackend | null = null
  private readonly opts: ClearcoteBackendOptions

  constructor(opts: ClearcoteBackendOptions = {}) {
    this.opts = opts
  }

  private buildClearcoteLaunchOptions(pwLaunchOpts?: Record<string, unknown>): ClearcoteLaunchOptions {
    const extra: Record<string, unknown> = { ...(this.opts.launchOptions ?? {}) }
    delete extra.cloud
    delete extra.headless
    delete extra.args

    const args = Array.isArray(pwLaunchOpts?.args)
      ? (pwLaunchOpts.args as string[])
      : (this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'])

    const headless =
      typeof this.opts.headless === 'boolean'
        ? this.opts.headless
        : typeof pwLaunchOpts?.headless === 'boolean'
          ? pwLaunchOpts.headless
          : true

    return {
      ...extra,
      ...(this.opts.fingerprint !== undefined ? { fingerprint: this.opts.fingerprint } : {}),
      ...(this.opts.platform !== undefined ? { platform: this.opts.platform } : {}),
      ...(this.opts.timezone !== undefined ? { timezone: this.opts.timezone } : {}),
      args,
      // Pinned last: never silently route traffic to a remote cloud browser or override headless.
      cloud: false,
      headless,
    }
  }

  private driver(): PlaywrightBackend {
    if (!this.inner) {
      const loadClearcote = this.opts.loadModule ?? defaultLoadClearcote
      const adaptedLoader = async (): Promise<PlaywrightModuleLike> => {
        const rawMod = await loadClearcote()
        const clearcote = asClearcoteModule(rawMod)
        if (!clearcote) {
          throw new BrowseBackendUnavailableError(
            'clearcote',
            'The "clearcote" module does not expose a top-level `launch()` function.',
          )
        }
        return {
          chromium: {
            launch: async (pwOpts?: Record<string, unknown>) => {
              return await clearcote.launch(this.buildClearcoteLaunchOptions(pwOpts))
            },
          },
        }
      }

      this.inner = new PlaywrightBackend({
        id: 'clearcote',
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
