import {
  CanonicalContentBlock,
  CanonicalMessage,
  classifyLlmHttpError,
  LlmRequest,
  LlmStreamEvent,
  ProviderAdapter,
} from './service.js'

/**
 * Strips provider-specific opaque fields (e.g. encrypted thinking signatures from another provider)
 * so switching models mid-session never triggers 400 validation errors.
 */
export function sanitizeMessagesForProvider(
  messages: CanonicalMessage[],
  targetProvider: string,
): CanonicalMessage[] {
  return messages.map((msg) => {
    if (msg.role !== 'assistant') return msg
    const blocks: CanonicalContentBlock[] = []
    for (const block of msg.content) {
      if (block.type === 'thinking') {
        if (block.originProvider === targetProvider) {
          blocks.push(block)
        } else if (block.text.trim().length > 0) {
          // Drop foreign opaqueSignature; downgrade to plain non-signature thinking or omit
          blocks.push({
            type: 'thinking',
            text: block.text,
            originProvider: targetProvider,
          })
        }
      } else {
        blocks.push(block)
      }
    }
    return { ...msg, content: blocks }
  })
}

export function buildOpenAiMessages(req: LlmRequest): Array<Record<string, unknown>> {
  const safe = sanitizeMessagesForProvider(req.messages, req.model.provider)
  const out: Array<Record<string, unknown>> = []
  const systemText = req.tailContext
    ? `${req.systemPrefix}\n\n${req.tailContext}`
    : req.systemPrefix
  if (systemText) {
    out.push({ role: 'system', content: systemText })
  }

  for (const msg of safe) {
    if (msg.role === 'user') {
      const content =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content.map((c) => c.text).join('\n')
      out.push({ role: 'user', content })
    } else if (msg.role === 'assistant') {
      const textParts = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('')
      const toolCalls = msg.content
        .filter(
          (b): b is { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> } =>
            b.type === 'tool_call',
        )
        .map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.input) },
        }))
      out.push({
        role: 'assistant',
        content: textParts || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
    } else if (msg.role === 'tool_result') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        name: msg.name,
        content: msg.output,
      })
    }
  }
  return out
}

export function buildAnthropicPayload(req: LlmRequest): Record<string, unknown> {
  const safe = sanitizeMessagesForProvider(req.messages, 'anthropic')
  const messages: Array<Record<string, unknown>> = []

  for (const msg of safe) {
    if (msg.role === 'user') {
      const content =
        typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : msg.content
      messages.push({ role: 'user', content })
    } else if (msg.role === 'assistant') {
      const content: Array<Record<string, unknown>> = []
      for (const b of msg.content) {
        if (b.type === 'text') {
          content.push({ type: 'text', text: b.text })
        } else if (b.type === 'thinking' && b.opaqueSignature) {
          content.push({ type: 'thinking', thinking: b.text, signature: b.opaqueSignature })
        } else if (b.type === 'tool_call') {
          content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input })
        }
      }
      if (content.length === 0) {
        content.push({ type: 'text', text: '(continued)' })
      }
      messages.push({ role: 'assistant', content })
    } else if (msg.role === 'tool_result') {
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.toolCallId,
            content: msg.output,
            is_error: msg.isError,
          },
        ],
      })
    }
  }

  const systemBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: req.systemPrefix }]
  if (req.tailContext) {
    systemBlocks.push({ type: 'text', text: req.tailContext })
  }

  return {
    model: req.model.id.startsWith('anthropic/') ? req.model.id.slice('anthropic/'.length) : req.model.id,
    max_tokens: req.model.maxOutputTokens,
    temperature: req.temperature ?? 0.2,
    system: systemBlocks,
    messages,
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        }
      : {}),
  }
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  constructor(
    public readonly id = 'openai',
    private readonly defaultBaseUrl = 'https://api.openai.com/v1',
  ) {}

  async *stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent> {
    const baseUrl = (req.model.baseUrl ?? this.defaultBaseUrl).replace(/\/$/, '')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const prefix = `${this.id}/`
    const modelName = req.model.id.startsWith(prefix) ? req.model.id.slice(prefix.length) : req.model.id

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: req.signal,
      body: JSON.stringify({
        model: modelName,
        temperature: req.temperature ?? 0.2,
        max_tokens: req.model.maxOutputTokens,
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

    const body = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
        }
        finish_reason?: string
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }

    const choice = body.choices?.[0]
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
      },
    }
  }
}

export class AnthropicMessagesAdapter implements ProviderAdapter {
  public readonly id = 'anthropic'

  async *stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent> {
    const baseUrl = (req.model.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '')
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    }
    if (apiKey) headers['x-api-key'] = apiKey

    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      signal: req.signal,
      body: JSON.stringify(buildAnthropicPayload(req)),
    })

    if (!res.ok) {
      throw classifyLlmHttpError(res.status, await res.text(), res.headers.get('retry-after'))
    }

    const body = (await res.json()) as {
      content?: Array<
        | { type: 'text'; text: string }
        | { type: 'thinking'; thinking: string }
        | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      >
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
    }

    for (const block of body.content ?? []) {
      if (block.type === 'text') yield { type: 'text_delta', text: block.text }
      else if (block.type === 'thinking') yield { type: 'thinking_delta', text: block.thinking }
      else if (block.type === 'tool_use') {
        yield { type: 'tool_call_complete', id: block.id, name: block.name, input: block.input }
      }
    }

    yield {
      type: 'done',
      stopReason: body.stop_reason === 'tool_use' ? 'tool_use' : 'stop',
      usage: {
        inputTokens: body.usage?.input_tokens ?? 0,
        outputTokens: body.usage?.output_tokens ?? 0,
        cachedTokens: body.usage?.cache_read_input_tokens ?? 0,
        reasoningTokens: 0,
      },
    }
  }
}

export class GoogleGenAiAdapter implements ProviderAdapter {
  constructor(public readonly id: 'google-studio' | 'google-vertex' = 'google-studio') {}

  async *stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent> {
    const prefix = `${this.id}/`
    const modelName = req.model.id.startsWith(prefix) ? req.model.id.slice(prefix.length) : req.model.id
    const safe = sanitizeMessagesForProvider(req.messages, this.id)

    const contents = safe
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => {
        if (m.role === 'user') {
          const text = typeof m.content === 'string' ? m.content : m.content.map((c) => c.text).join('\n')
          return { role: 'user', parts: [{ text }] }
        }
        const text = m.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('')
        return { role: 'model', parts: [{ text: text || '(continued)' }] }
      })

    const systemText = req.tailContext
      ? `${req.systemPrefix}\n\n${req.tailContext}`
      : req.systemPrefix

    const payload = {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      generationConfig: {
        temperature: req.temperature ?? 0.2,
        maxOutputTokens: req.model.maxOutputTokens,
      },
    }

    let url: string
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.id === 'google-studio') {
      const base = (req.model.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')
      url = `${base}/models/${encodeURIComponent(modelName)}:generateContent${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`
    } else {
      const base = (req.model.baseUrl ?? 'https://us-central1-aiplatform.googleapis.com/v1').replace(/\/$/, '')
      const project = process.env.GOOGLE_CLOUD_PROJECT ?? 'default-project'
      const location = process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1'
      url = `${base}/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(modelName)}:generateContent`
      if (apiKey) headers.authorization = `Bearer ${apiKey}`
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      signal: req.signal,
      body: JSON.stringify(payload),
    })

    if (!res.ok) {
      throw classifyLlmHttpError(res.status, await res.text(), res.headers.get('retry-after'))
    }

    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        cachedContentTokenCount?: number
      }
    }

    const text =
      body.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? '')
        .join('') ?? ''
    if (text) {
      yield { type: 'text_delta', text }
    }

    yield {
      type: 'done',
      stopReason: 'stop',
      usage: {
        inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
        cachedTokens: body.usageMetadata?.cachedContentTokenCount ?? 0,
        reasoningTokens: 0,
      },
    }
  }
}
