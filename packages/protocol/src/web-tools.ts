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
 * Stub for roadmap feature #40 (`browse`). The schema exists from day one so config,
 * merge monotonicity, and network policy can be built against a stable shape.
 */
export const BrowseConfigSchema = z.object({
  enabled: z.boolean().default(false),
  allowedSites: z.array(z.string()).default([]),
  maxPageChars: z.number().int().positive().default(20_000),
  maxTotalChars: z.number().int().positive().default(40_000),
})

export type BrowseConfig = z.infer<typeof BrowseConfigSchema>

export const WebToolsConfigSchema = z.object({
  webSearch: WebSearchConfigSchema.default({}),
  browse: BrowseConfigSchema.default({}),
})

export type WebToolsConfig = z.infer<typeof WebToolsConfigSchema>
