import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiKeyModalController } from '@kreeya/cli'
import { AuthStoreService } from '@kreeya/daemon'
import {
  AzureOpenAiAdapter,
  BUILTIN_MODEL_CATALOG,
  fetchProviderModels,
  LlmProviderError,
  ModelSpec,
  OpenAICompatibleAdapter,
  SUPPORTED_PROVIDERS,
} from '@kreeya/llm'

const NEW_PROVIDERS = [
  'openai-compatible',
  'azure-openai',
  'mistral',
  'groq',
  'deepseek',
  'xai',
  'ollama',
  'lm-studio',
  'vllm',
] as const

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('More LLM providers', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.unstubAllGlobals()
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('registers every new provider with metadata and built-in models', () => {
    for (const id of NEW_PROVIDERS) {
      const meta = SUPPORTED_PROVIDERS.find((p) => p.id === id)
      expect(meta, `missing provider metadata for ${id}`).toBeDefined()
      expect(meta?.label.length).toBeGreaterThan(0)
      expect(meta?.defaultBaseUrl.length).toBeGreaterThan(0)
      expect(meta?.supportsLiveFetch).toBe(true)

      const models = BUILTIN_MODEL_CATALOG.filter((m) => m.provider === id)
      expect(models.length, `missing built-in models for ${id}`).toBeGreaterThan(0)
      for (const model of models) {
        expect(model.api).toBe('openai-completions')
      }
    }
  })

  it('fetches live models from a generic OpenAI-compatible endpoint and falls back on failure', async () => {
    let seenAuth: string | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        seenAuth = (init?.headers as Record<string, string> | undefined)?.authorization
        return jsonResponse({ data: [{ id: 'my-model', context_length: 32_000 }] })
      }),
    )

    const live = await fetchProviderModels({
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
    })
    expect(live.source).toBe('live')
    expect(live.models.map((m) => m.id)).toEqual(['openai-compatible/my-model'])
    expect(live.models[0].contextWindow).toBe(32_000)
    expect(live.models[0].baseUrl).toBe('http://127.0.0.1:9999/v1')
    expect(seenAuth).toBeUndefined()

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'boom' }, 500)),
    )
    const fallback = await fetchProviderModels({
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
    })
    expect(fallback.source).toBe('builtin')
    expect(fallback.models.length).toBeGreaterThan(0)
    expect(fallback.error).toContain('Live model fetch failed')
  })

  it('fetches live models for Mistral/Groq/DeepSeek/xAI and local servers with the right auth', async () => {
    const seen: Array<{ url: string; auth?: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        seen.push({
          url: String(url),
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
        })
        return jsonResponse({ data: [{ id: 'live-model' }] })
      }),
    )
    const baseUrl = 'http://127.0.0.1:9999/v1'

    for (const provider of ['mistral', 'groq', 'deepseek', 'xai'] as const) {
      const res = await fetchProviderModels({ provider, apiKey: 'secret-key', baseUrl })
      expect(res.source).toBe('live')
      expect(res.models[0].id).toBe(`${provider}/live-model`)
    }
    expect(seen.slice(0, 4).every((s) => s.auth === 'Bearer secret-key')).toBe(true)

    for (const provider of ['ollama', 'lm-studio', 'vllm'] as const) {
      const res = await fetchProviderModels({ provider, baseUrl })
      expect(res.source).toBe('live')
      expect(res.models[0].id).toBe(`${provider}/live-model`)
    }
    expect(seen.slice(4).every((s) => s.auth === undefined)).toBe(true)
  })

  it('fetches live Azure OpenAI models with api-key and api-version', async () => {
    const seen: Array<{ url: string; apiKey?: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        seen.push({
          url: String(url),
          apiKey: (init?.headers as Record<string, string> | undefined)?.['api-key'],
        })
        return jsonResponse({ data: [{ id: 'gpt-4o', context_length: 128_000 }] })
      }),
    )

    const res = await fetchProviderModels({
      provider: 'azure-openai',
      apiKey: 'az-key',
      baseUrl: 'https://my-resource.openai.azure.com',
    })
    expect(res.source).toBe('live')
    expect(res.models[0].id).toBe('azure-openai/gpt-4o')
    expect(res.models[0].contextWindow).toBe(128_000)
    expect(seen[0].url).toBe(
      'https://my-resource.openai.azure.com/openai/models?api-version=2024-10-21',
    )
    expect(seen[0].apiKey).toBe('az-key')
  })

  it('requires an API key for cloud providers before attempting a live fetch', async () => {
    for (const provider of ['mistral', 'groq', 'deepseek', 'xai', 'azure-openai'] as const) {
      const res = await fetchProviderModels({ provider })
      expect(res.source).toBe('builtin')
      expect(res.error).toContain('API key')
    }
  })

  it('AzureOpenAiAdapter is a subclass that sends api-key and ?api-version=', async () => {
    const requests: Array<{ url: string; apiKey?: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        requests.push({
          url: String(url),
          apiKey: (init?.headers as Record<string, string> | undefined)?.['api-key'],
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 2 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ])
      }),
    )

    const adapter = new AzureOpenAiAdapter()
    expect(adapter).toBeInstanceOf(OpenAICompatibleAdapter)
    expect(adapter.id).toBe('azure-openai')

    const model: ModelSpec = {
      id: 'azure-openai/gpt-4.1',
      provider: 'azure-openai',
      api: 'openai-completions',
      baseUrl: 'https://my-resource.openai.azure.com',
      authRef: 'azure-openai',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 0, output: 0 },
    }
    const events = []
    for await (const ev of adapter.stream(
      {
        model,
        systemPrefix: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        signal: new AbortController().signal,
      },
      'azure-key-123',
    )) {
      events.push(ev)
    }

    expect(requests[0].url).toBe(
      'https://my-resource.openai.azure.com/openai/deployments/gpt-4.1/chat/completions?api-version=2024-10-21',
    )
    expect(requests[0].apiKey).toBe('azure-key-123')
    expect(requests[0].body.model).toBe('gpt-4.1')
    expect(events).toContainEqual({ type: 'text_delta', text: 'Hello' })
    expect(events).toContainEqual({
      type: 'done',
      stopReason: 'stop',
      usage: { inputTokens: 4, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
    })

    // A base URL that already points at a deployment and carries api-version is respected.
    const deploymentModel: ModelSpec = {
      ...model,
      baseUrl:
        'https://my-resource.openai.azure.com/openai/deployments/my-deploy?api-version=2024-06-01',
    }
    for await (const _ev of adapter.stream(
      {
        model: deploymentModel,
        systemPrefix: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        signal: new AbortController().signal,
      },
      'azure-key-123',
    )) {
      // no-op
    }
    expect(requests[1].url).toBe(
      'https://my-resource.openai.azure.com/openai/deployments/my-deploy/chat/completions?api-version=2024-06-01',
    )
  })

  it('AzureOpenAiAdapter rejects a missing API key', async () => {
    const adapter = new AzureOpenAiAdapter()
    let caught: unknown
    try {
      for await (const _ev of adapter.stream(
        {
          model: {
            id: 'azure-openai/gpt-4.1',
            provider: 'azure-openai',
            api: 'openai-completions',
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            supportsThinking: false,
            cacheStyle: 'auto-prefix',
            pricingPerMTok: { input: 0, output: 0 },
          },
          systemPrefix: 'Sys',
          messages: [{ role: 'user', content: 'Hi' }],
          tools: [],
          signal: new AbortController().signal,
        },
        undefined,
      )) {
        // no-op
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmProviderError)
    expect((caught as LlmProviderError).kind).toBe('auth_error')
  })

  it('shows each new provider in the API key modal with the right fields', () => {
    for (const provider of NEW_PROVIDERS) {
      const modal = new ApiKeyModalController({
        provider,
        pendingModelId: `${provider}/model`,
        configScope: 'nearest',
      })
      expect(modal.envHint.envVar.length).toBeGreaterThan(0)
      expect(modal.renderHeader(80)).toContain(modal.providerLabel)
      expect(modal.renderHeader(80)).toContain(`$${modal.envHint.envVar}`)
    }

    const generic = new ApiKeyModalController({
      provider: 'openai-compatible',
      pendingModelId: 'openai-compatible/custom-model',
      configScope: 'nearest',
    })
    expect(generic.getFields().map((f) => f.key)).toEqual(['baseUrl', 'apiKey', 'model'])
    expect(generic.getFields().find((f) => f.key === 'apiKey')?.required).toBe(false)
    expect(generic.validateKey('')).toEqual({ ok: true, token: 'local' })
    expect(generic.renderHeader(80)).toContain('Base URL:')

    const mistral = new ApiKeyModalController({
      provider: 'mistral',
      pendingModelId: 'mistral/mistral-large-latest',
      configScope: 'nearest',
    })
    expect(mistral.getFields().map((f) => f.key)).toEqual(['apiKey'])
    expect(mistral.validateKey('')).toMatchObject({ ok: false })
  })

  it('resolves new provider credentials from environment fallbacks', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-auth-store-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const ctx = new Context()
    const store = new AuthStoreService(ctx, dir)

    const previous = process.env.MISTRAL_API_KEY
    process.env.MISTRAL_API_KEY = 'mistral-env-key'
    try {
      expect(await store.resolveSecret('mistral')).toBe('mistral-env-key')
      expect(await store.listConfiguredProviders()).toContain('mistral')
    } finally {
      if (previous === undefined) delete process.env.MISTRAL_API_KEY
      else process.env.MISTRAL_API_KEY = previous
    }
  })
})
