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
  /** `native` uses the model provider's own search (Anthropic/OpenAI/Gemini). */
  provider: WebSearchProviderIdSchema.default('native'),
  maxResults: z.number().int().positive().default(5),
  /** Hard cap on the formatted result text returned to the model. */
  maxTotalChars: z.number().int().positive().default(8_000),
  /** Required for the `searxng` provider. https:, or http: only for localhost/127.0.0.1. */
  searxngBaseUrl: z.string().optional(),
  timeoutMs: z.number().int().positive().default(15_000),
})

export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>

/**
 * Which driver backs `browse()` (roadmap feature #40).
 *
 * - `playwright`    headless Chromium driven by Playwright. The default and the only
 *                   backend that is actually implemented and verified.
 * - `cloakbrowser`  selectable alternative adapter. UNVERIFIED — see
 *                   `packages/browser/src/cloakbrowser-backend.ts`.
 * - `extension`     reserved for a future browser-extension backend that would drive the
 *                   user's own signed-in browser. Interface only; not implemented.
 */
export const BrowseBackendIdSchema = z.enum(['playwright', 'cloakbrowser', 'extension'])

export type BrowseBackendId = z.infer<typeof BrowseBackendIdSchema>

export const BrowseConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Backend driver. Host-level only: a repo overlay cannot change it (see config/merge.ts). */
  backend: BrowseBackendIdSchema.default('playwright'),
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
