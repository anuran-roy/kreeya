import { PlaywrightBackend, PlaywrightModuleLike, PlaywrightModuleLoader } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError, BrowseOpenOptions, BrowsePage } from './types'

/**
 * Patchright (`patchright`, drop-in undetected Chromium fork of Playwright) backend for `browse()`.
 *
 * - **Architecture:** Exposes the same `chromium.launch()` API as Playwright while patching
 *   automation leaks (CDP `Runtime.enable` / `Console.enable`, `--enable-automation`).
 * - **Egress & security contract:** Delegates directly to `PlaywrightBackend` (`id: 'patchright'`),
 *   so `context.route('**\/*')`, `page.routeWebSocket('**\/*')`, `serviceWorkers: 'block'`,
 *   `acceptDownloads: false`, and `bypassCSP: false` are enforced identically.
 * - **Install:** `pnpm add patchright && pnpm exec patchright install chromium`.
 */

const PATCHRIGHT_MODULE_ID: string = 'patchright'

export interface PatchrightBackendOptions {
  /** Override the `patchright` module loader (used by tests). */
  loadModule?: PlaywrightModuleLoader
  /** Extra Chromium launch arguments. */
  args?: string[]
  headless?: boolean
  /** Optional browser channel (e.g. `"chrome"`). */
  channel?: string
  /** Extra options merged into `chromium.launch()`. */
  launchOptions?: Record<string, unknown>
  /** Extra options merged into `browser.newContext()` (security fields remain pinned). */
  contextOptions?: Record<string, unknown>
  defaultTimeoutMs?: number
}

function asPatchrightModule(mod: unknown): PlaywrightModuleLike | null {
  const m = mod as
    | { chromium?: { launch?: unknown }; default?: { chromium?: { launch?: unknown } } }
    | null
    | undefined
  const candidate = m?.chromium ? m : m?.default
  if (candidate && typeof candidate.chromium?.launch === 'function') {
    return candidate as PlaywrightModuleLike
  }
  return null
}

async function defaultLoadPatchright(): Promise<PlaywrightModuleLike> {
  let mod: unknown
  try {
    const specifier: string = PATCHRIGHT_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'patchright',
      `The "patchright" package is not installed (${detail}). ` +
        'Install it with `pnpm add patchright && pnpm exec patchright install chromium`, ' +
        'or set tools.browse.backend to another driver.',
    )
  }
  const parsed = asPatchrightModule(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'patchright',
      'The installed "patchright" package does not expose chromium.launch(); cannot drive a browser.',
    )
  }
  return parsed
}

export class PatchrightBackend implements BrowseBackend {
  readonly id = 'patchright' as const
  private inner: PlaywrightBackend | null = null
  private readonly opts: PatchrightBackendOptions

  constructor(opts: PatchrightBackendOptions = {}) {
    this.opts = opts
  }

  private driver(): PlaywrightBackend {
    if (!this.inner) {
      const launchOptions: Record<string, unknown> = {
        ...(this.opts.launchOptions ?? {}),
        ...(this.opts.channel ? { channel: this.opts.channel } : {}),
      }
      this.inner = new PlaywrightBackend({
        id: 'patchright',
        loadModule: this.opts.loadModule ?? defaultLoadPatchright,
        args: this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'],
        headless: this.opts.headless ?? true,
        launchOptions,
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
