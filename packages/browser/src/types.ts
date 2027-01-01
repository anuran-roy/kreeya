import type { BrowseBackendId } from '@kreeya/protocol'

/**
 * The `browse()` backend seam (roadmap feature #40).
 *
 * One interface, several drivers. `playwright` is the shipped default; `cloakbrowser` is a
 * selectable stealth-Chromium alternative (`CloakHQ/CloakBrowser`); `extension` is reserved
 * for a future backend that would drive the user's own signed-in browser.
 *
 * SECURITY CONTRACT — every implementation MUST route *every* outbound request the page
 * makes (the initial document, redirect hops, and sub-resource loads such as scripts,
 * images, XHR/fetch, and iframes) through `opts.authorizeNavigation` and MUST abort the
 * request when it is not allowed. There is no out-of-band fetch path: a backend that
 * fetches a URL without asking the caller first is a policy bypass.
 */

/** What kind of request the page is making. */
export type BrowseNavigationKind =
  /** A top-level document load: the initial URL, a redirect hop, or a click-triggered navigation. */
  | 'document'
  /** A sub-resource the page pulls in: script, stylesheet, image, XHR/fetch, iframe, font. */
  | 'subresource'

export type BrowseNavigationDecision =
  | { allow: true }
  | { allow: false; reason: string }

/**
 * Called by the backend for every request the page attempts. Implementations must be
 * fail-closed: an exception thrown here must abort the request, never allow it.
 */
export type BrowseAuthorizeNavigation = (
  url: string,
  kind: BrowseNavigationKind,
) => BrowseNavigationDecision | Promise<BrowseNavigationDecision>

export interface BrowseOpenOptions {
  /** Mandatory egress gate. See the security contract above. */
  authorizeNavigation: BrowseAuthorizeNavigation
  /** Per-navigation timeout in milliseconds. */
  timeoutMs?: number
  signal?: AbortSignal
}

export interface BrowseScreenshotOptions {
  fullPage?: boolean
}

export interface BrowseScreenshot {
  mimeType: 'image/png'
  /** Base64-encoded PNG bytes. */
  dataBase64: string
  bytes: number
}

/**
 * A single open page. `text`, `title`, and `url` are the read surface; `click` and `type`
 * are the act surface (which the tool layer gates behind a fresh approval every time).
 */
export interface BrowsePage {
  /** Current document URL (after any redirects). */
  readonly url: string
  /** Current document title. */
  title(): Promise<string>
  /** Visible page text, as the user would read it. */
  text(): Promise<string>
  /** Click the element matching a CSS selector. */
  click(selector: string): Promise<void>
  /** Set the value of the input matching a CSS selector. */
  type(selector: string, text: string): Promise<void>
  /**
   * Capture a PNG screenshot.
   *
   * NOTE: deferred out of the current cut. `CanonicalContentBlock` in
   * `packages/llm/src/service.ts` has no image variant, so a screenshot cannot reach the
   * model without a cross-cutting change to all four provider adapters. The method stays on
   * the interface so the capability can be wired up later without an interface break.
   */
  screenshot(opts?: BrowseScreenshotOptions): Promise<BrowseScreenshot>
  close(): Promise<void>
}

export interface BrowseBackend {
  readonly id: BrowseBackendId
  /** Open a URL and resolve once the document is ready to read. */
  open(url: string, opts: BrowseOpenOptions): Promise<BrowsePage>
  /** Tear down the driver and every page it owns. Safe to call more than once. */
  close(): Promise<void>
}

/** Thrown when a configured backend cannot be used (not installed, not verified, not built). */
export class BrowseBackendUnavailableError extends Error {
  readonly code = 'BROWSE_BACKEND_UNAVAILABLE' as const

  constructor(
    readonly backendId: BrowseBackendId,
    message: string,
  ) {
    super(message)
    this.name = 'BrowseBackendUnavailableError'
  }
}

/** Thrown when the page itself fails (navigation error, timeout, missing selector). */
export class BrowsePageError extends Error {
  readonly code = 'BROWSE_PAGE_ERROR' as const

  constructor(message: string) {
    super(message)
    this.name = 'BrowsePageError'
  }
}
