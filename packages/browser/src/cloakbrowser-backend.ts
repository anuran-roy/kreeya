import { PlaywrightBackend, PlaywrightModuleLike, PlaywrightModuleLoader } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError, BrowseOpenOptions, BrowsePage } from './types'

/**
 * ============================================================================
 * UNVERIFIED ADAPTER — DO NOT TREAT AS WORKING
 * ============================================================================
 *
 * This is a thin adapter for https://github.com/CloakHQ/CloakBrowser behind the same
 * `BrowseBackend` interface as the Playwright driver. It was written without network access
 * and without any reliable knowledge of that project's actual API, so **nothing here is
 * claimed to work**. It is deliberately structured so that the only thing it can do is:
 *
 *   1. try to load a module that looks Playwright-compatible, and
 *   2. if it does, reuse the already-verified Playwright driver with a different launch
 *      config (so the egress gate, service-worker blocking, and route interception are
 *      identical to the default backend), or
 *   3. otherwise throw a clear "not verified" error.
 *
 * It never invents an API surface, never silently falls back to a different driver, and
 * never performs a fetch of its own.
 *
 * ----------------------------------------------------------------------------
 * VERIFICATION CHECKLIST — complete ALL of these before enabling this backend
 * ----------------------------------------------------------------------------
 *  [ ] License: confirm the project's license is MIT-compatible (or otherwise compatible
 *      with Kreeya's MIT license) and that redistribution/installation is permitted.
 *  [ ] Maintenance: check commit recency, open-issue count, release cadence, and whether
 *      there is a named maintainer or organisation behind it.
 *  [ ] Nature of the project: determine whether it is (a) a Chromium fork, (b) a Playwright
 *      / Puppeteer wrapper, (c) a cloud/browser-as-a-service API, or (d) a browser
 *      extension. Only (b) can reuse the Playwright driver as written here. (a) needs a
 *      different launch path, (c) is a *remote* browser and would break the local egress
 *      guarantee entirely (the page would be fetched by a third party, not by us), and (d)
 *      belongs behind the future `extension` backend instead.
 *  [ ] Telemetry: confirm whether the package phones home (install-time, launch-time, or
 *      per-navigation), and whether that can be disabled. Any telemetry is an out-of-band
 *      network path that bypasses `evaluateNetworkPolicy` and must be disabled or the
 *      backend rejected.
 *  [ ] Patch cadence: how quickly are Chromium security releases tracked? A browser driver
 *      that lags upstream Chromium is a standing RCE risk.
 *  [ ] Egress compatibility: verify that request interception (`context.route`) actually
 *      covers every request the driver makes, including redirects and sub-resources. If the
 *      driver cannot be intercepted, it MUST NOT be wired up — that would reintroduce the
 *      out-of-band fetch path this feature is required to avoid.
 *  [ ] Sandbox compatibility: verify it launches inside the nono sandbox on Linux (Landlock
 *      + seccomp) and macOS (Seatbelt), and that it does not require extra privileges.
 *  [ ] Pin an exact version and record the resolved integrity hash in pnpm-lock.yaml.
 *  [ ] Add a live integration test (skipped when the binary is absent) that asserts a
 *      non-allowlisted host is blocked at the route layer.
 * ----------------------------------------------------------------------------
 */

/** Module specifier to probe. Overridable so a verified install can point at its real name. */
const CLOAKBROWSER_MODULE_ID: string = 'cloakbrowser'

export interface CloakBrowserBackendOptions {
  /** Override the module loader (tests). */
  loadModule?: PlaywrightModuleLoader
  /** Extra Chromium launch arguments. */
  args?: string[]
  headless?: boolean
  launchOptions?: Record<string, unknown>
  contextOptions?: Record<string, unknown>
  defaultTimeoutMs?: number
}

function asPlaywrightCompatible(mod: unknown): PlaywrightModuleLike | null {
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

async function defaultLoadCloakBrowser(): Promise<PlaywrightModuleLike> {
  let mod: unknown
  try {
    const specifier: string = CLOAKBROWSER_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'cloakbrowser',
      `The "cloakbrowser" backend is UNVERIFIED and its package could not be loaded (${detail}). ` +
        'It is a thin adapter that only works if the package exposes a Playwright-compatible ' +
        '`chromium.launch()`. Complete the verification checklist in ' +
        'packages/browser/src/cloakbrowser-backend.ts before relying on it, or set ' +
        'tools.browse.backend to "playwright".',
    )
  }
  const parsed = asPlaywrightCompatible(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'cloakbrowser',
      'The "cloakbrowser" backend is UNVERIFIED: the installed package does not expose a ' +
        'Playwright-compatible `chromium.launch()`, so it cannot reuse the verified Playwright ' +
        'driver. Complete the verification checklist in ' +
        'packages/browser/src/cloakbrowser-backend.ts and implement a dedicated driver, or set ' +
        'tools.browse.backend to "playwright".',
    )
  }
  return parsed
}

/**
 * Selectable alternative backend. UNVERIFIED — see the checklist above.
 *
 * When (and only when) the underlying package turns out to be Playwright-compatible, this
 * delegates to `PlaywrightBackend` with a different launch configuration, so the security
 * properties of the default driver (route-level egress gate, blocked service workers,
 * fail-closed authorization) are inherited unchanged.
 */
export class CloakBrowserBackend implements BrowseBackend {
  readonly id = 'cloakbrowser' as const
  private inner: PlaywrightBackend | null = null
  private readonly opts: CloakBrowserBackendOptions

  constructor(opts: CloakBrowserBackendOptions = {}) {
    this.opts = opts
  }

  private driver(): PlaywrightBackend {
    if (!this.inner) {
      this.inner = new PlaywrightBackend({
        id: 'cloakbrowser',
        loadModule: this.opts.loadModule ?? defaultLoadCloakBrowser,
        args: this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'],
        headless: this.opts.headless ?? true,
        launchOptions: this.opts.launchOptions,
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
