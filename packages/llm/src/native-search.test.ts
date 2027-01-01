import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAnthropicPayload, GoogleGenAiAdapter, OpenAICompatibleAdapter } from './adapters'
import { LlmRequest, ModelSpec } from './service'

function sseResponse(events: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${event}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

const anthropicModel: ModelSpec = {
  id: 'anthropic/claude-sonnet-4',
  provider: 'anthropic',
  api: 'anthropic-messages',
  contextWindow: 200_000,
  maxOutputTokens: 4096,
  supportsThinking: false,
  cacheStyle: 'none',
  pricingPerMTok: { input: 1, output: 2 },
}

const openaiModel: ModelSpec = {
  id: 'openai/gpt-4.1',
  provider: 'openai',
  api: 'openai-completions',
  baseUrl: 'https://api.openai.com/v1',
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  supportsThinking: false,
  cacheStyle: 'none',
  pricingPerMTok: { input: 1, output: 2 },
}

const googleModel: ModelSpec = {
  id: 'google-studio/gemini-2.5-pro',
  provider: 'google-studio',
  api: 'google-genai',
  contextWindow: 1_000_000,
  maxOutputTokens: 4096,
  supportsThinking: false,
  cacheStyle: 'none',
  pricingPerMTok: { input: 1, output: 2 },
}

function baseRequest(model: ModelSpec, nativeSearch?: LlmRequest['nativeSearch']): LlmRequest {
  return {
    model,
    systemPrefix: 'You are helpful.',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    signal: new AbortController().signal,
    ...(nativeSearch ? { nativeSearch } : {}),
  }
}

describe('native web search payloads', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('adds the Anthropic web_search server tool only when enabled', () => {
    const without = buildAnthropicPayload(baseRequest(anthropicModel))
    expect(without.tools).toBeUndefined()

    const withSearch = buildAnthropicPayload(
      baseRequest(anthropicModel, { enabled: true, maxUses: 5 }),
    )
    expect(withSearch.tools).toEqual([
      { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
    ])
  })

  it('sends web_search_options only for OpenAI search-preview models', async () => {
    let capturedBody: Record<string, unknown> | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          JSON.stringify({
            choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
          '[DONE]',
        ])
      }),
    )
    const adapter = new OpenAICompatibleAdapter('openai')

    // A regular model has no native web search on Chat Completions: inject nothing.
    for await (const _ of adapter.stream(
      baseRequest(openaiModel, { enabled: true }),
      'sk-test',
    )) {
      // drain
    }
    expect(capturedBody?.web_search_options).toBeUndefined()
    expect(capturedBody?.tools).toBeUndefined()

    // A search-preview model gets the documented top-level field, never a `tools` entry.
    const searchModel: ModelSpec = { ...openaiModel, id: 'openai/gpt-4o-search-preview' }
    for await (const _ of adapter.stream(
      baseRequest(searchModel, { enabled: true }),
      'sk-test',
    )) {
      // drain
    }
    expect(capturedBody?.web_search_options).toEqual({})
    expect(capturedBody?.tools).toBeUndefined()
  })

  it('adds the Gemini google_search grounding tool when enabled', async () => {
    let capturedBody: Record<string, unknown> | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return sseResponse([
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
        ])
      }),
    )
    const adapter = new GoogleGenAiAdapter('google-studio')
    for await (const _ of adapter.stream(
      baseRequest(googleModel, { enabled: true }),
      'key',
    )) {
      // drain
    }
    expect(capturedBody?.tools).toEqual([{ google_search: {} }])
  })
})
