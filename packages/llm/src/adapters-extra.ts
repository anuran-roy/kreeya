import { buildOpenAiMessages, OpenAICompatibleAdapter } from './adapters'
import {
  classifyLlmHttpError,
  LlmRequest,
  LlmStreamEvent,
  LlmUsage,
} from './service'

async function* readSseDataLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim()
          if (data) yield data
        }
        nl = buf.indexOf('\n')
      }
    }
    const tail = buf.trim()
    if (tail.startsWith('data:')) {
      const data = tail.slice(5).trim()
      if (data) yield data
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Azure OpenAI uses the OpenAI chat-completions wire format but authenticates with an
 * `api-key` header and requires an `?api-version=` query parameter. It is implemented as a
 * subclass so `OpenAICompatibleAdapter.stream` stays untouched and overridable.
 */
export class AzureOpenAiAdapter extends OpenAICompatibleAdapter {
  private readonly azureDefaultBaseUrl = 'https://YOUR-RESOURCE.openai.azure.com'

  constructor() {
    super('azure-openai', 'https://YOUR-RESOURCE.openai.azure.com')
  }

  async *stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent> {
    if (!apiKey) {
      throw classifyLlmHttpError(
        401,
        'Missing Azure OpenAI API key (set AZURE_OPENAI_API_KEY or save via /models)',
      )
    }

    const prefix = 'azure-openai/'
    const modelName = req.model.id.startsWith(prefix)
      ? req.model.id.slice(prefix.length)
      : req.model.id

    let base = (req.model.baseUrl ?? this.azureDefaultBaseUrl).replace(/\/$/, '')
    let apiVersion = process.env.AZURE_OPENAI_API_VERSION || '2024-10-21'
    const queryIndex = base.indexOf('?')
    if (queryIndex !== -1) {
      const params = new URLSearchParams(base.slice(queryIndex + 1))
      const fromUrl = params.get('api-version')
      if (fromUrl) apiVersion = fromUrl
      base = base.slice(0, queryIndex)
    }

    const deploymentBase = base.includes('/openai/deployments/')
      ? base
      : base.endsWith('/openai')
        ? `${base}/deployments/${encodeURIComponent(modelName)}`
        : `${base}/openai/deployments/${encodeURIComponent(modelName)}`
    const url = `${deploymentBase}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`

    const isOpenAiReasoning = /(^|\/)(o1|o3|o4|gpt-5)(-|$)/i.test(modelName)
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'api-key': apiKey,
      },
      signal: req.signal,
      body: JSON.stringify({
        model: modelName,
        ...(isOpenAiReasoning
          ? { max_completion_tokens: req.model.maxOutputTokens }
          : {
              temperature: req.temperature ?? 0.2,
              max_tokens: req.model.maxOutputTokens,
            }),
        stream: true,
        stream_options: { include_usage: true },
        messages: buildOpenAiMessages(req),
        ...(req.tools.length > 0
          ? {
              tools: req.tools.map((t) => ({
                type: 'function',
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                },
              })),
            }
          : {}),
      }),
    })

    if (!res.ok) {
      throw classifyLlmHttpError(res.status, await res.text(), res.headers.get('retry-after'))
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream') && res.body) {
      const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
      let stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted' = 'stop'
      const toolBuffers = new Map<number, { id: string; name: string; args: string }>()
      let reasoningText = ''
      const reasoningDetails: Array<Record<string, unknown>> = []
      const reasoningDetailByKey = new Map<string, Record<string, unknown>>()

      for await (const data of readSseDataLines(res.body)) {
        if (data === '[DONE]') break
        let chunk: {
          choices?: Array<{
            delta?: {
              content?: string | null
              reasoning?: string | null
              reasoning_content?: string | null
              reasoning_details?: Array<Record<string, unknown>>
              tool_calls?: Array<{
                index: number
                id?: string
                function?: { name?: string; arguments?: string }
              }>
            }
            finish_reason?: string | null
          }>
          usage?: {
            prompt_tokens?: number
            completion_tokens?: number
            cost?: number
            prompt_tokens_details?: { cached_tokens?: number }
            completion_tokens_details?: { reasoning_tokens?: number }
          }
        }
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }

        if (chunk.usage) {
          usage.inputTokens = chunk.usage.prompt_tokens ?? usage.inputTokens
          usage.outputTokens = chunk.usage.completion_tokens ?? usage.outputTokens
          usage.cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? usage.cachedTokens
          usage.reasoningTokens =
            chunk.usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoningTokens
          if (typeof chunk.usage.cost === 'number' && Number.isFinite(chunk.usage.cost)) {
            usage.costUsd = chunk.usage.cost
          }
        }

        const choice = chunk.choices?.[0]
        const delta = choice?.delta
        if (delta) {
          const thinking = delta.reasoning_content ?? delta.reasoning
          if (thinking) {
            reasoningText += thinking
            yield { type: 'thinking_delta', text: thinking }
          }
          if (Array.isArray(delta.reasoning_details)) {
            for (const item of delta.reasoning_details) {
              if (!item || typeof item !== 'object') continue
              const key =
                typeof item.index === 'number'
                  ? `${String(item.type ?? '')}:${item.index}`
                  : typeof item.id === 'string' && item.id
                    ? `${String(item.type ?? '')}:id:${item.id}`
                    : null
              const existing = key ? reasoningDetailByKey.get(key) : undefined
              if (existing && existing.type === item.type) {
                if (typeof item.text === 'string') {
                  existing.text = `${typeof existing.text === 'string' ? existing.text : ''}${item.text}`
                }
                if (typeof item.summary === 'string') {
                  existing.summary = `${typeof existing.summary === 'string' ? existing.summary : ''}${item.summary}`
                }
                if (typeof item.data === 'string') {
                  existing.data = `${typeof existing.data === 'string' ? existing.data : ''}${item.data}`
                }
                if (typeof item.signature === 'string') {
                  existing.signature = `${typeof existing.signature === 'string' ? existing.signature : ''}${item.signature}`
                }
                if (item.id !== undefined) existing.id = item.id
                if (item.format !== undefined) existing.format = item.format
              } else {
                const copy = { ...item }
                reasoningDetails.push(copy)
                if (key) reasoningDetailByKey.set(key, copy)
              }
            }
          }
          if (delta.content) {
            yield { type: 'text_delta', text: delta.content }
          }
          for (const tc of delta.tool_calls ?? []) {
            const idx = tc.index ?? 0
            const existing = toolBuffers.get(idx) ?? {
              id: tc.id ?? `call_${idx}`,
              name: '',
              args: '',
            }
            if (tc.id) existing.id = tc.id
            if (tc.function?.name) existing.name += tc.function.name
            if (tc.function?.arguments) existing.args += tc.function.arguments
            toolBuffers.set(idx, existing)
          }
        }

        if (choice?.finish_reason === 'tool_calls') stopReason = 'tool_use'
        else if (choice?.finish_reason === 'length') stopReason = 'max_tokens'
      }

      if (reasoningText.length > 0 || reasoningDetails.length > 0) {
        yield {
          type: 'thinking_complete',
          text: reasoningText,
          ...(reasoningDetails.length > 0 ? { reasoningDetails } : {}),
        }
      }

      for (const tc of toolBuffers.values()) {
        let input: Record<string, unknown> = {}
        try {
          input = JSON.parse(tc.args || '{}') as Record<string, unknown>
        } catch {
          input = { _rawArguments: tc.args }
        }
        yield { type: 'tool_call_complete', id: tc.id, name: tc.name, input }
      }

      yield { type: 'done', stopReason, usage }
      return
    }

    // Non-streaming JSON fallback (for mock servers or non-SSE proxies)
    const body = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string
          reasoning?: string
          reasoning_content?: string
          reasoning_details?: Array<Record<string, unknown>>
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
        }
        finish_reason?: string
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }
    }

    const choice = body.choices?.[0]
    const thinking = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? ''
    const reasoningDetails = Array.isArray(choice?.message?.reasoning_details)
      ? choice.message.reasoning_details
      : []
    if (thinking) {
      yield { type: 'thinking_delta', text: thinking }
    }
    if (thinking || reasoningDetails.length > 0) {
      yield {
        type: 'thinking_complete',
        text: thinking,
        ...(reasoningDetails.length > 0 ? { reasoningDetails } : {}),
      }
    }
    const text = choice?.message?.content ?? ''
    if (text) {
      yield { type: 'text_delta', text }
    }
    for (const tc of choice?.message?.tool_calls ?? []) {
      let input: Record<string, unknown> = {}
      try {
        input = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>
      } catch {
        input = { _rawArguments: tc.function.arguments }
      }
      yield { type: 'tool_call_complete', id: tc.id, name: tc.function.name, input }
    }
    yield {
      type: 'done',
      stopReason: choice?.message?.tool_calls?.length ? 'tool_use' : 'stop',
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        ...(typeof body.usage?.cost === 'number' && Number.isFinite(body.usage.cost)
          ? { costUsd: body.usage.cost }
          : {}),
      },
    }
  }
}
