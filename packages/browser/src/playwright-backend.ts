import {
  BrowseBackend,
  BrowseBackendUnavailableError,
  BrowseOpenOptions,
  BrowsePage,
  BrowsePageError,
  BrowseScreenshot,
  BrowseScreenshotOptions,
} from './types'

/**
 * Minimal structural subset of the Playwright API that this backend uses.
 *
 * Declared locally (rather than importing `playwright`'s types) so the package typechecks
 * even when the optional `playwright` dependency has not been installed yet.
 */
interface PwRequest {
  url(): string
  isNavigationRequest(): boolean
  resourceType(): string
}

interface PwRoute {
  request(): PwRequest
  abort(errorCode?: string): Promise<void>
  continue(): Promise<void>
}

interface PwWebSocketRoute {
  url(): string
  close(opts?: { code?: number; reason?: string }): void
  connectToServer(): unknown
}

interface PwPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>
  url(): string
  title(): Promise<string>
  evaluate(expression: string): Promise<unknown>
  click(selector: string, opts?: { timeout?: number }): Promise<void>
  fill(selector: string, value: string, opts?: { timeout?: number }): Promise<void>
  screenshot(opts?: { type?: string; fullPage?: boolean }): Promise<Uint8Array>
  close(): Promise<void>
  isClosed(): boolean
  /**
   * Playwright >= 1.48. `route()` does not intercept WebSocket upgrades, so this is the
   * only way to gate them. Required: a driver without it cannot enforce the egress policy.
   */
  routeWebSocket?(
    url: string,
    handler: (ws: PwWebSocketRoute) => Promise<void> | void,
  ): Promise<void> | void
}

interface PwContext {
  route(url: string, handler: (route: PwRoute) => Promise<void> | void): Promise<void>
  newPage(): Promise<PwPage>
  close(): Promise<void>
}

interface PwBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PwContext>
  close(): Promise<void>
  isConnected(): boolean
}

export interface PlaywrightModuleLike {
  chromium: { launch(opts?: Record<string, unknown>): Promise<PwBrowser> }
}

export type PlaywrightModuleLoader = () => Promise<PlaywrightModuleLike>

const PLAYWRIGHT_MODULE_ID: string = 'playwright'

function asPlaywrightModule(mod: unknown): PlaywrightModuleLike | null {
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

/**
 * Default loader. `playwright` is an optional runtime dependency: it is deliberately NOT
 * declared in package.json (it pulls a ~150MB Chromium binary and is only needed when
 * tools.browse.backend is 'playwright'), so it may not be installed and is not resolvable
 * at typecheck time. The specifier is therefore non-literal and the failure is reported as
 * a helpful error rather than a module-resolution crash.
 */
async function defaultLoadPlaywright(): Promise<PlaywrightModuleLike> {
  let mod: unknown
  try {
    const specifier: string = PLAYWRIGHT_MODULE_ID
    mod = await import(/* @vite-ignore */ specifier)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new BrowseBackendUnavailableError(
      'playwright',
      `The "playwright" package is not installed (${detail}). Install it with \`pnpm add playwright\` and then \`pnpm exec playwright install chromium\`, or set tools.browse.backend to another driver.`,
    )
  }
  const parsed = asPlaywrightModule(mod)
  if (!parsed) {
    throw new BrowseBackendUnavailableError(
      'playwright',
      'The installed "playwright" package does not expose chromium.launch(); cannot drive a browser.',
    )
  }
  return parsed
}

export interface PlaywrightBackendOptions {
  /** Override the module loader (used by tests and by the CloakBrowser adapter). */
  loadModule?: PlaywrightModuleLoader
  /** Extra Chromium launch arguments. */
  args?: string[]
  headless?: boolean
  /** Extra options merged into `chromium.launch()`. */
  launchOptions?: Record<string, unknown>
  /** Extra options merged into `browser.newContext()`. */
  contextOptions?: Record<string, unknown>
  /** Default per-navigation timeout. */
  defaultTimeoutMs?: number
  /** Backend id reported to callers (the CloakBrowser adapter reuses this driver). */
  id?: BrowseBackend['id']
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Headless Chromium via Playwright. The default `browse()` backend.
 *
 * Egress: `context.route('**\/*')` is installed *before* the first navigation, so the
 * initial document load, every redirect hop, and every sub-resource the page pulls in are
 * all handed to `opts.authorizeNavigation` and aborted unless allowed. Service workers are
 * blocked because a service worker can serve requests that `route()` never sees.
 *
 * WebSockets: `route()` does not intercept WebSocket upgrades, so `page.routeWebSocket()`
 * is installed as well and every socket is authorized before it is allowed to connect. A
 * driver that does not expose `routeWebSocket()` is rejected, because it cannot enforce
 * the egress policy.
 */
export class PlaywrightBackend implements BrowseBackend {
  readonly id: BrowseBackend['id']
  private browser: PwBrowser | null = null
  private readonly contexts = new Set<PwContext>()
  private readonly loadModule: PlaywrightModuleLoader
  private readonly opts: PlaywrightBackendOptions

  constructor(opts: PlaywrightBackendOptions = {}) {
    this.opts = opts
    this.id = opts.id ?? 'playwright'
    this.loadModule = opts.loadModule ?? defaultLoadPlaywright
  }

  private async ensureBrowser(): Promise<PwBrowser> {
    if (this.browser && this.browser.isConnected()) return this.browser
    const loaded = await this.loadModule()
    // Validate the shape even when a custom loader is injected: a driver that does not
    // expose chromium.launch() must fail loudly, never half-work.
    const pw = asPlaywrightModule(loaded)
    if (!pw) {
      throw new BrowseBackendUnavailableError(
        this.id,
        `The "${this.id}" browse driver does not expose a Playwright-compatible chromium.launch(); cannot drive a browser.`,
      )
    }
    this.browser = await pw.chromium.launch({
      ...(this.opts.launchOptions ?? {}),
      headless: this.opts.headless ?? true,
      args: this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'],
    })
    return this.browser
  }

  async open(url: string, opts: BrowseOpenOptions): Promise<BrowsePage> {
    const timeoutMs = opts.timeoutMs ?? this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const browser = await this.ensureBrowser()
    const context = await browser.newContext({
      ...(this.opts.contextOptions ?? {}),
      // A service worker can serve requests that route() never sees, which would be an
      // out-of-band fetch path. Block them. These security fields are pinned last so a
      // caller cannot override them.
      serviceWorkers: 'block',
      acceptDownloads: false,
      bypassCSP: false,
      javaScriptEnabled: true,
    })
    this.contexts.add(context)

    // Install the egress gate BEFORE any navigation happens.
    await context.route('**/*', async (route) => {
      const request = route.request()
      const targetUrl = request.url()
      const kind = request.isNavigationRequest() ? 'document' : 'subresource'
      let allowed = false
      try {
        const decision = await opts.authorizeNavigation(targetUrl, kind)
        allowed = decision.allow === true
      } catch {
        // Fail closed: an authorize callback that throws must never let the request through.
        allowed = false
      }
      if (!allowed) {
        await route.abort('blockedbyclient').catch(() => {})
        return
      }
      await route.continue().catch(() => {})
    })

    const onAbort = () => {
      void context.close().catch(() => {})
    }
    if (opts.signal) {
      if (opts.signal.aborted) {
        await context.close().catch(() => {})
        this.contexts.delete(context)
        throw new BrowsePageError(`browse aborted before opening ${url}`)
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    const page = await context.newPage()

    // `route()` does not intercept WebSocket upgrades. Gate them too, or a page served
    // from an allowlisted host could open a socket to a host the policy never saw.
    if (typeof page.routeWebSocket !== 'function') {
      opts.signal?.removeEventListener('abort', onAbort)
      await context.close().catch(() => {})
      this.contexts.delete(context)
      throw new BrowseBackendUnavailableError(
        this.id,
        `The "${this.id}" browse driver does not expose page.routeWebSocket(); it cannot enforce the network policy for WebSocket connections.`,
      )
    }
    await page.routeWebSocket('**/*', async (ws) => {
      let allowed = false
      try {
        const decision = await opts.authorizeNavigation(ws.url(), 'subresource')
        allowed = decision.allow === true
      } catch {
        // Fail closed, same as the HTTP route handler.
        allowed = false
      }
      if (!allowed) {
        ws.close({ code: 1008, reason: 'blocked by network policy' })
        return
      }
      ws.connectToServer()
    })

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    } catch (err) {
      opts.signal?.removeEventListener('abort', onAbort)
      await context.close().catch(() => {})
      this.contexts.delete(context)
      const detail = err instanceof Error ? err.message : String(err)
      throw new BrowsePageError(`Failed to open ${url}: ${detail}`)
    }
    opts.signal?.removeEventListener('abort', onAbort)

    return new PlaywrightPage(page, context, timeoutMs, this.id, () => {
      this.contexts.delete(context)
    })
  }

  async close(): Promise<void> {
    for (const context of [...this.contexts]) {
      await context.close().catch(() => {})
    }
    this.contexts.clear()
    if (this.browser) {
      await this.browser.close().catch(() => {})
      this.browser = null
    }
  }
}

class PlaywrightPage implements BrowsePage {
  private closed = false

  constructor(
    private readonly page: PwPage,
    private readonly context: PwContext,
    private readonly timeoutMs: number,
    private readonly backendId: BrowseBackend['id'],
    private readonly onClose: () => void,
  ) {}

  get url(): string {
    return this.page.url()
  }

  async title(): Promise<string> {
    return this.page.title().catch(() => '')
  }

  async text(): Promise<string> {
    // String expression (not a function) so this file needs no DOM lib types.
    // Do NOT swallow evaluation failures into an empty string: a broken driver/protocol
    // mismatch (such as camoufox-js with playwright-core >= 1.63.0) would otherwise look
    // like a successful read of an empty page.
    try {
      const raw = await this.page.evaluate('document.body ? document.body.innerText : ""')
      return typeof raw === 'string' ? raw : ''
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const camoufoxHint =
        this.backendId === 'camoufox' && /Execution context was destroyed|navigating/i.test(detail)
          ? ' (camoufox-js requires playwright-core <1.63.0; install with `pnpm add camoufox-js "playwright-core@<1.63.0"`)'
          : ''
      throw new BrowsePageError(`Failed to read page text from ${this.page.url()}: ${detail}${camoufoxHint}`)
    }
  }

  async click(selector: string): Promise<void> {
    if (!selector.trim()) throw new BrowsePageError('click requires a non-empty selector')
    await this.page.click(selector, { timeout: this.timeoutMs })
  }

  async type(selector: string, text: string): Promise<void> {
    if (!selector.trim()) throw new BrowsePageError('type requires a non-empty selector')
    await this.page.fill(selector, text, { timeout: this.timeoutMs })
  }

  async screenshot(opts?: BrowseScreenshotOptions): Promise<BrowseScreenshot> {
    const buf = await this.page.screenshot({
      type: 'png',
      fullPage: opts?.fullPage === true,
    })
    const bytes = buf.byteLength
    return {
      mimeType: 'image/png',
      dataBase64: Buffer.from(buf).toString('base64'),
      bytes,
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.page.close().catch(() => {})
    await this.context.close().catch(() => {})
    this.onClose()
  }
}
