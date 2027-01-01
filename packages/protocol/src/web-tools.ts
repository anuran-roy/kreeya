import { z } from 'zod'

export const WebSearchProviderIdSchema = z.enum([
  'native',
  'brave',
  'tavily',
  'exa',
  'searxng',
])

export type WebSearchProviderId = z.infer<typeof WebSearchProviderIdSchema>

export const WebSearchConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Default is `searxng` (local self-hosted instance). `native` uses the model provider's own search. */
  provider: WebSearchProviderIdSchema.default('searxng'),
  maxResults: z.number().int().positive().default(5),
  /** Hard cap on the formatted result text returned to the model. */
  maxTotalChars: z.number().int().positive().default(8_000),
  /** Base URL for the `searxng` provider. https:, or http: only for localhost/127.0.0.1. */
  searxngBaseUrl: z.string().default('http://127.0.0.1:8888'),
  timeoutMs: z.number().int().positive().default(15_000),
})

export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>

/**
 * Which driver backs `browse()` (roadmap feature #40).
 *
 * - `camoufox`      anti-detect Firefox via `camoufox-js` + `playwright-core` (default).
 * - `patchright`    stealth-patched Playwright fork for Chromium (`patchright`).
 * - `clearcote`     engine-level anti-fingerprint Chromium via `clearcote` + Playwright.
 * - `nodriver`      Python-based direct-CDP Chrome controller (`nodriver`, Python 3.10+)
 *                   bridged over stdio JSON-RPC with CDP Fetch request interception.
 * - `cloakbrowser`  stealth-patched local Chromium via `cloakbrowser` (`CloakHQ/CloakBrowser`)
 *                   + `playwright-core`, inheriting the same route/WebSocket egress gate.
 * - `playwright`    stock headless Chromium driven by Playwright.
 * - `extension`     reserved for a future browser-extension backend that would drive the
 *                   user's own signed-in browser. Interface only; not implemented.
 */
export const BrowseBackendIdSchema = z.enum([
  'camoufox',
  'patchright',
  'clearcote',
  'nodriver',
  'cloakbrowser',
  'playwright',
  'extension',
])

export type BrowseBackendId = z.infer<typeof BrowseBackendIdSchema>

export const BrowseConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Backend driver. Host-level only: a repo overlay cannot change it (see config/merge.ts). */
  backend: BrowseBackendIdSchema.default('camoufox'),
  /** Hosts the agent may open and act on without an interactive approval prompt. */
  allowedSites: z.array(z.string()).default([]),
  /** Hard cap on the page text returned to the model for a single browse() call. */
  maxPageChars: z.number().int().positive().default(20_000),
  /** Hard cap on the whole formatted result block (trust-boundary tags included). */
  maxTotalChars: z.number().int().positive().default(40_000),
  /** Per-navigation timeout for the browser driver. */
  timeoutMs: z.number().int().positive().default(30_000),
})

export type BrowseConfig = z.infer<typeof BrowseConfigSchema>

export const WebToolsConfigSchema = z.object({
  webSearch: WebSearchConfigSchema.default({}),
  browse: BrowseConfigSchema.default({}),
})

export type WebToolsConfig = z.infer<typeof WebToolsConfigSchema>
