import {
  CanonicalContentBlock,
  CanonicalMessage,
  classifyLlmHttpError,
  LlmRequest,
  LlmStreamEvent,
  LlmUsage,
  ProviderAdapter,
} from './service'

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
          blocks.push({
            type: 'thinking',
            text: block.text,
            originProvider: targetProvider,
          })
        }
      } else if (block.type === 'tool_call' && block.thoughtSignature && msg.provider !== targetProvider) {
        const { thoughtSignature: _stripped, ...rest } = block
        blocks.push(rest)
      } else {
        blocks.push(block)
      }
    }
    return { ...msg, content: blocks }
  })
}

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
      if (typeof msg.content === 'string') {
        out.push({ role: 'user', content: msg.content })
      } else if (msg.content.some((c) => c.type === 'image')) {
        // Vision models expect an array of content parts with `image_url` data URLs.
        const parts: Array<Record<string, unknown>> = []
        for (const c of msg.content) {
          if (c.type === 'text') {
            if (c.text.length > 0) parts.push({ type: 'text', text: c.text })
          } else {
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${c.mediaType};base64,${c.data}` },
            })
          }
        }
        out.push({ role: 'user', content: parts })
      } else {
        // Text-only content array: flatten it to a plain string for older models.
        const content = msg.content
          .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
          .map((c) => c.text)
          .join('\n')
        out.push({ role: 'user', content })
      }
    } else if (msg.role === 'assistant') {
      const thinkingBlocks = msg.content.filter(
        (b): b is Extract<CanonicalContentBlock, { type: 'thinking' }> => b.type === 'thinking',
      )
      const reasoningText = thinkingBlocks.map((b) => b.text).filter(Boolean).join('')
      const reasoningDetails = thinkingBlocks.flatMap((b) => b.reasoningDetails ?? [])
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
      // Pass reasoning back on assistant messages for OpenRouter / OpenAI-compatible reasoning
      // models (DeepSeek, Qwen, Kimi, GLM, MiniMax, etc.) so interleaved tool-call rounds retain
      // chain-of-thought. Native api.openai.com chat/completions rejects unknown `reasoning_content`
      // and `reasoning_details`.
      const isNativeOpenAi = req.model.provider === 'openai'
      const includeReasoningContent = Boolean(reasoningText && !isNativeOpenAi)
      const includeReasoningDetails = Boolean(reasoningDetails.length > 0 && !isNativeOpenAi)
      out.push({
        role: 'assistant',
        content: textParts || null,
        ...(includeReasoningContent ? { reasoning_content: reasoningText } : {}),
        ...(includeReasoningDetails ? { reasoning_details: reasoningDetails } : {}),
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

export function buildAnthropicPayload(req: LlmRequest, stream = true): Record<string, unknown> {
  const safe = sanitizeMessagesForProvider(req.messages, 'anthropic')
  const messages: Array<Record<string, unknown>> = []

  const pushUserContent = (blocks: Array<Record<string, unknown>>) => {
    const prev = messages[messages.length - 1]
    if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
      ;(prev.content as Array<Record<string, unknown>>).push(...blocks)
    } else {
      messages.push({ role: 'user', content: blocks })
    }
  }

  for (const msg of safe) {
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        pushUserContent([{ type: 'text', text: msg.content }])
      } else {
        const content: Array<Record<string, unknown>> = []
        for (const c of msg.content) {
          if (c.type === 'text') {
            // Anthropic rejects empty text blocks; an image-only prompt simply omits the text part.
            if (c.text.length > 0) content.push({ type: 'text', text: c.text })
          } else {
            content.push({
              type: 'image',
              source: { type: 'base64', media_type: c.mediaType, data: c.data },
            })
          }
        }
        if (content.length === 0) content.push({ type: 'text', text: '(empty)' })
        pushUserContent(content)
      }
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
      pushUserContent([
        {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: msg.output,
          is_error: msg.isError,
        },
      ])
    }
  }

  const useCacheBreakpoints = req.model.cacheStyle === 'anthropic-breakpoints'

  const systemBlocks: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: req.systemPrefix,
      ...(useCacheBreakpoints && req.systemPrefix ? { cache_control: { type: 'ephemeral' } } : {}),
    },
  ]
  if (req.tailContext) {
    systemBlocks.push({ type: 'text', text: req.tailContext })
  }

  // Place a cache breakpoint on the penultimate message so multi-turn prefixes hit cache
  if (useCacheBreakpoints && messages.length >= 2) {
    const prevMsg = messages[messages.length - 2]
    if (Array.isArray(prevMsg.content) && prevMsg.content.length > 0) {
      const lastBlock = prevMsg.content[prevMsg.content.length - 1] as Record<string, unknown>
      if (lastBlock && lastBlock.type !== 'thinking') {
        lastBlock.cache_control = { type: 'ephemeral' }
      }
    }
  }

  const thinkingBudgets: Record<string, number> = { low: 2048, medium: 6144, high: 12288 }
  const enableThinking =
    req.model.supportsThinking && req.thinkingLevel && req.thinkingLevel !== 'off'

  const toolDefs = req.tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    ...(useCacheBreakpoints && idx === req.tools.length - 1
      ? { cache_control: { type: 'ephemeral' } }
      : {}),
  }))
  const nativeToolDefs = req.nativeSearch?.enabled
    ? [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          ...(req.nativeSearch.maxUses ? { max_uses: req.nativeSearch.maxUses } : {}),
        },
      ]
    : []
  const allToolDefs = [...toolDefs, ...nativeToolDefs]

  return {
    model: req.model.id.startsWith('anthropic/')
      ? req.model.id.slice('anthropic/'.length)
      : req.model.id,
    max_tokens: req.model.maxOutputTokens,
    temperature: enableThinking ? 1 : (req.temperature ?? 0.2),
    stream,
    system: systemBlocks,
    messages,
    ...(enableThinking
      ? { thinking: { type: 'enabled', budget_tokens: thinkingBudgets[req.thinkingLevel!] ?? 4096 } }
      : {}),
    ...(allToolDefs.length > 0 ? { tools: allToolDefs } : {}),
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
    const prefix = `${req.model.provider}/`
    const modelName = req.model.id.startsWith(prefix) ? req.model.id.slice(prefix.length) : req.model.id
    const isOpenAiReasoning =
      this.id === 'openai' && /(^|\/)(o1|o3|o4|gpt-5)(-|$)/i.test(modelName)
    const openAiTools: Array<Record<string, unknown>> = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }))
    // Chat Completions does not accept the Responses-API `web_search_preview` tool type in
    // `tools` (only `function`/`custom`). Native web search on this endpoint is the
    // top-level `web_search_options` field, and only the `*-search-preview` models support
    // it. For every other model we simply do not inject anything.
    const supportsOpenAiWebSearch = /search-preview/i.test(modelName)

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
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
        ...(this.id === 'openrouter' ? { usage: { include: true } } : {}),
        messages: buildOpenAiMessages(req),
        ...(req.nativeSearch?.enabled && supportsOpenAiWebSearch ? { web_search_options: {} } : {}),
        ...(openAiTools.length > 0 ? { tools: openAiTools } : {}),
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
      body: JSON.stringify(buildAnthropicPayload(req, true)),
    })

    if (!res.ok) {
      throw classifyLlmHttpError(res.status, await res.text(), res.headers.get('retry-after'))
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream') && res.body) {
      const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
      let stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted' = 'stop'
      const toolBlocks = new Map<number, { id: string; name: string; partialJson: string }>()
      const thinkingBlocks = new Map<number, { thinking: string; signature: string }>()

      for await (const data of readSseDataLines(res.body)) {
        let ev: {
          type?: string
          index?: number
          content_block?: {
            type?: string
            id?: string
            name?: string
            input?: Record<string, unknown>
            thinking?: string
            signature?: string
          }
          message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number } }
          delta?: {
            type?: string
            text?: string
            thinking?: string
            signature?: string
            partial_json?: string
            stop_reason?: string
          }
          usage?: { output_tokens?: number }
        }
        try {
          ev = JSON.parse(data)
        } catch {
          continue
        }

        if (ev.type === 'message_start' && ev.message?.usage) {
          usage.inputTokens = ev.message.usage.input_tokens ?? usage.inputTokens
          usage.cachedTokens = ev.message.usage.cache_read_input_tokens ?? usage.cachedTokens
        } else if (
          ev.type === 'content_block_start' &&
          ev.content_block?.type === 'thinking' &&
          typeof ev.index === 'number'
        ) {
          thinkingBlocks.set(ev.index, {
            thinking: ev.content_block.thinking ?? '',
            signature: ev.content_block.signature ?? '',
          })
        } else if (
          ev.type === 'content_block_start' &&
          ev.content_block?.type === 'tool_use' &&
          typeof ev.index === 'number'
        ) {
          toolBlocks.set(ev.index, {
            id: ev.content_block.id ?? `toolu_${ev.index}`,
            name: ev.content_block.name ?? '',
            partialJson: '',
          })
        } else if (ev.type === 'content_block_delta' && ev.delta) {
          if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
            if (typeof ev.index === 'number') {
              const th = thinkingBlocks.get(ev.index) ?? { thinking: '', signature: '' }
              th.thinking += ev.delta.thinking
              thinkingBlocks.set(ev.index, th)
            }
            yield { type: 'thinking_delta', text: ev.delta.thinking }
          } else if (ev.delta.type === 'signature_delta' && ev.delta.signature) {
            if (typeof ev.index === 'number') {
              const th = thinkingBlocks.get(ev.index) ?? { thinking: '', signature: '' }
              th.signature += ev.delta.signature
              thinkingBlocks.set(ev.index, th)
            }
          } else if (ev.delta.type === 'text_delta' && ev.delta.text) {
            yield { type: 'text_delta', text: ev.delta.text }
          } else if (
            ev.delta.type === 'input_json_delta' &&
            typeof ev.index === 'number' &&
            ev.delta.partial_json
          ) {
            const tb = toolBlocks.get(ev.index)
            if (tb) tb.partialJson += ev.delta.partial_json
          }
        } else if (ev.type === 'content_block_stop' && typeof ev.index === 'number') {
          const th = thinkingBlocks.get(ev.index)
          if (th) {
            thinkingBlocks.delete(ev.index)
            yield {
              type: 'thinking_complete',
              text: th.thinking,
              opaqueSignature: th.signature || undefined,
            }
          }
          const tb = toolBlocks.get(ev.index)
          if (tb) {
            toolBlocks.delete(ev.index)
            let input: Record<string, unknown> = {}
            try {
              input = JSON.parse(tb.partialJson || '{}') as Record<string, unknown>
            } catch {
              input = { _rawArguments: tb.partialJson }
            }
            yield { type: 'tool_call_complete', id: tb.id, name: tb.name, input }
          }
        } else if (ev.type === 'message_delta') {
          if (ev.usage?.output_tokens) usage.outputTokens = ev.usage.output_tokens
          if (ev.delta?.stop_reason === 'tool_use') stopReason = 'tool_use'
          else if (ev.delta?.stop_reason === 'max_tokens') stopReason = 'max_tokens'
        }
      }

      for (const th of thinkingBlocks.values()) {
        yield {
          type: 'thinking_complete',
          text: th.thinking,
          opaqueSignature: th.signature || undefined,
        }
      }
      // Flush any tool blocks if stream closed before content_block_stop
      for (const tb of toolBlocks.values()) {
        let input: Record<string, unknown> = {}
        try {
          input = JSON.parse(tb.partialJson || '{}') as Record<string, unknown>
        } catch {
          input = { _rawArguments: tb.partialJson }
        }
        yield { type: 'tool_call_complete', id: tb.id, name: tb.name, input }
      }

      yield { type: 'done', stopReason, usage }
      return
    }

    // Non-streaming JSON fallback
    const body = (await res.json()) as {
      content?: Array<
        | { type: 'text'; text: string }
        | { type: 'thinking'; thinking: string; signature?: string }
        | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      >
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
    }

    for (const block of body.content ?? []) {
      if (block.type === 'text') yield { type: 'text_delta', text: block.text }
      else if (block.type === 'thinking') {
        yield { type: 'thinking_delta', text: block.thinking }
        yield {
          type: 'thinking_complete',
          text: block.thinking,
          opaqueSignature: block.signature,
        }
      } else if (block.type === 'tool_use') {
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
    const prefix = `${req.model.provider}/`
    const modelName = req.model.id.startsWith(prefix) ? req.model.id.slice(prefix.length) : req.model.id
    const safe = sanitizeMessagesForProvider(req.messages, req.model.provider)

    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = []
    const pushContent = (role: 'user' | 'model', parts: Array<Record<string, unknown>>) => {
      if (parts.length === 0) return
      const prev = contents[contents.length - 1]
      if (prev && prev.role === role) {
        prev.parts.push(...parts)
      } else {
        contents.push({ role, parts })
      }
    }

    for (const m of safe) {
      if (m.role === 'user') {
        if (typeof m.content !== 'string' && m.content.some((c) => c.type === 'image')) {
          const parts: Array<Record<string, unknown>> = []
          for (const c of m.content) {
            if (c.type === 'text') {
              if (c.text.length > 0) parts.push({ text: c.text })
            } else {
              parts.push({ inlineData: { mimeType: c.mediaType, data: c.data } })
            }
          }
          pushContent('user', parts)
        } else {
          const text =
            typeof m.content === 'string'
              ? m.content
              : m.content
                  .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                  .map((c) => c.text)
                  .join('\n')
          pushContent('user', [{ text }])
        }
      } else if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = []
        for (const b of m.content) {
          if (b.type === 'thinking' && (b.text || b.opaqueSignature)) {
            parts.push({
              thought: true,
              ...(b.text ? { text: b.text } : {}),
              ...(b.opaqueSignature ? { thoughtSignature: b.opaqueSignature } : {}),
            })
          } else if (b.type === 'text' && b.text) {
            parts.push({ text: b.text })
          } else if (b.type === 'tool_call') {
            parts.push({
              functionCall: { name: b.name, args: b.input },
              ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}),
            })
          }
        }
        if (parts.length === 0) parts.push({ text: '(continued)' })
        pushContent('model', parts)
      } else if (m.role === 'tool_result') {
        pushContent('user', [
          {
            functionResponse: {
              name: m.name,
              response: { output: m.output, isError: m.isError },
            },
          },
        ])
      }
    }

    const systemText = req.tailContext
      ? `${req.systemPrefix}\n\n${req.tailContext}`
      : req.systemPrefix

    const googleTools: Array<Record<string, unknown>> = []
    if (req.tools.length > 0) {
      googleTools.push({
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        })),
      })
    }
    if (req.nativeSearch?.enabled) {
      googleTools.push({ google_search: {} })
    }

    const payload = {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      ...(googleTools.length > 0 ? { tools: googleTools } : {}),
      generationConfig: {
        temperature: req.temperature ?? 0.2,
        maxOutputTokens: req.model.maxOutputTokens,
      },
    }

    let url: string
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.id === 'google-studio') {
      const base = (req.model.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
        /\/$/,
        '',
      )
      url = `${base}/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`
    } else {
      const base = (req.model.baseUrl ?? 'https://us-central1-aiplatform.googleapis.com/v1').replace(
        /\/$/,
        '',
      )
      const project = process.env.GOOGLE_CLOUD_PROJECT ?? 'default-project'
      const location = process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1'
      url = `${base}/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse`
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

    const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
    const contentType = res.headers.get('content-type') ?? ''
    let geminiCallSeq = 0

    if (contentType.includes('text/event-stream') && res.body) {
      let sawToolCall = false
      let stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted' = 'stop'
      let thoughtText = ''
      let thoughtSignature: string | undefined
      for await (const data of readSseDataLines(res.body)) {
        let chunk: {
          candidates?: Array<{
            finishReason?: string
            content?: {
              parts?: Array<{
                text?: string
                thought?: boolean
                thoughtSignature?: string
                functionCall?: { name: string; args?: Record<string, unknown> }
              }>
            }
          }>
          usageMetadata?: {
            promptTokenCount?: number
            candidatesTokenCount?: number
            cachedContentTokenCount?: number
            thoughtsTokenCount?: number
          }
        }
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        const cand = chunk.candidates?.[0]
        for (const part of cand?.content?.parts ?? []) {
          if (part.functionCall?.name) {
            sawToolCall = true
            yield {
              type: 'tool_call_complete',
              id: `gemini_call_${++geminiCallSeq}`,
              name: part.functionCall.name,
              input: part.functionCall.args ?? {},
              ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
            }
          } else {
            if (part.thoughtSignature) thoughtSignature = part.thoughtSignature
            if (part.text) {
              if (part.thought) {
                thoughtText += part.text
                yield { type: 'thinking_delta', text: part.text }
              } else {
                yield { type: 'text_delta', text: part.text }
              }
            }
          }
        }
        if (cand?.finishReason === 'MAX_TOKENS') stopReason = 'max_tokens'
        if (chunk.usageMetadata) {
          usage.inputTokens = chunk.usageMetadata.promptTokenCount ?? usage.inputTokens
          usage.outputTokens = chunk.usageMetadata.candidatesTokenCount ?? usage.outputTokens
          usage.cachedTokens = chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedTokens
          usage.reasoningTokens = chunk.usageMetadata.thoughtsTokenCount ?? usage.reasoningTokens
        }
      }
      if (thoughtText || thoughtSignature) {
        yield { type: 'thinking_complete', text: thoughtText, opaqueSignature: thoughtSignature }
      }
      yield { type: 'done', stopReason: sawToolCall ? 'tool_use' : stopReason, usage }
      return
    }

    // Non-streaming JSON fallback
    const body = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string
        content?: {
          parts?: Array<{
            text?: string
            thought?: boolean
            thoughtSignature?: string
            functionCall?: { name: string; args?: Record<string, unknown> }
          }>
        }
      }>
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        cachedContentTokenCount?: number
        thoughtsTokenCount?: number
      }
    }

    let sawToolCall = false
    let thoughtText = ''
    let thoughtSignature: string | undefined
    for (const part of body.candidates?.[0]?.content?.parts ?? []) {
      if (part.functionCall?.name) {
        sawToolCall = true
        yield {
          type: 'tool_call_complete',
          id: `gemini_call_${++geminiCallSeq}`,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        }
      } else {
        if (part.thoughtSignature) thoughtSignature = part.thoughtSignature
        if (part.text) {
          if (part.thought) {
            thoughtText += part.text
            yield { type: 'thinking_delta', text: part.text }
          } else {
            yield { type: 'text_delta', text: part.text }
          }
        }
      }
    }
    if (thoughtText || thoughtSignature) {
      yield { type: 'thinking_complete', text: thoughtText, opaqueSignature: thoughtSignature }
    }

    yield {
      type: 'done',
      stopReason: sawToolCall
        ? 'tool_use'
        : body.candidates?.[0]?.finishReason === 'MAX_TOKENS'
          ? 'max_tokens'
          : 'stop',
      usage: {
        inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
        cachedTokens: body.usageMetadata?.cachedContentTokenCount ?? 0,
        reasoningTokens: body.usageMetadata?.thoughtsTokenCount ?? 0,
      },
    }
  }
}

export function resolveBedrockRegion(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1'
}

export function buildBedrockConversePayload(req: LlmRequest): Record<string, unknown> {
  const safe = sanitizeMessagesForProvider(req.messages, 'bedrock')
  const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = []

  const pushMsg = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return
    const prev = messages[messages.length - 1]
    if (prev && prev.role === role) {
      prev.content.push(...blocks)
    } else {
      messages.push({ role, content: blocks })
    }
  }

  // Bedrock Converse rejects empty text blocks with a ValidationException. Keep the turn
  // structure but substitute a non-empty placeholder when a message/tool result is empty.
  const nonEmptyText = (value: string) => (value.trim().length > 0 ? value : '(empty)')

  const bedrockImageFormat = (mediaType: string): string => {
    const subtype = mediaType.split('/')[1] ?? 'png'
    return subtype === 'jpg' ? 'jpeg' : subtype
  }

  for (const msg of safe) {
    if (msg.role === 'user') {
      if (typeof msg.content !== 'string' && msg.content.some((c) => c.type === 'image')) {
        const blocks: Array<Record<string, unknown>> = []
        for (const c of msg.content) {
          if (c.type === 'text') {
            if (c.text.trim().length > 0) blocks.push({ text: c.text })
          } else {
            blocks.push({
              image: {
                format: bedrockImageFormat(c.mediaType),
                source: { bytes: c.data },
              },
            })
          }
        }
        pushMsg('user', blocks)
      } else {
        const text =
          typeof msg.content === 'string'
            ? msg.content
            : msg.content
                .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                .map((c) => c.text)
                .join('\n')
        pushMsg('user', [{ text: nonEmptyText(text) }])
      }
    } else if (msg.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = []
      for (const b of msg.content) {
        if (b.type === 'thinking' && b.opaqueSignature) {
          blocks.push({
            reasoningContent: {
              reasoningText: {
                text: b.text,
                signature: b.opaqueSignature,
              },
            },
          })
        } else if (b.type === 'text' && b.text) {
          blocks.push({ text: b.text })
        } else if (b.type === 'tool_call') {
          blocks.push({
            toolUse: {
              toolUseId: b.id,
              name: b.name,
              input: b.input,
            },
          })
        }
      }
      if (blocks.length === 0) blocks.push({ text: '(continued)' })
      pushMsg('assistant', blocks)
    } else if (msg.role === 'tool_result') {
      pushMsg('user', [
        {
          toolResult: {
            toolUseId: msg.toolCallId,
            content: [{ text: nonEmptyText(msg.output) }],
            status: msg.isError ? 'error' : 'success',
          },
        },
      ])
    }
  }

  // Omit empty system blocks: Bedrock rejects `system: [{ text: '' }]`.
  const system: Array<{ text: string }> = []
  if (req.systemPrefix.trim().length > 0) {
    system.push({ text: req.systemPrefix })
  }
  if (req.tailContext && req.tailContext.trim().length > 0) {
    system.push({ text: req.tailContext })
  }

  const thinkingBudgets: Record<string, number> = { low: 2048, medium: 6144, high: 12288 }
  const enableThinking = Boolean(
    req.model.supportsThinking && req.thinkingLevel && req.thinkingLevel !== 'off',
  )
  const isClaude = /claude/i.test(req.model.id)
  const maxTokens = req.model.maxOutputTokens
  let thinkingBudget = enableThinking ? (thinkingBudgets[req.thinkingLevel!] ?? 4096) : 0
  if (enableThinking && isClaude) {
    // Bedrock requires maxTokens > budget_tokens and budget_tokens >= 1024.
    thinkingBudget = Math.min(thinkingBudget, Math.max(1024, maxTokens - 1024))
  }
  const thinkingEnabled =
    enableThinking && isClaude && thinkingBudget >= 1024 && maxTokens > thinkingBudget

  const payload: Record<string, unknown> = {
    messages,
    inferenceConfig: {
      maxTokens,
      // Claude extended thinking requires temperature=1.
      temperature: thinkingEnabled ? 1 : (req.temperature ?? 0.2),
    },
  }

  if (system.length > 0) {
    payload.system = system
  }

  if (thinkingEnabled) {
    payload.additionalModelRequestFields = {
      thinking: { type: 'enabled', budget_tokens: thinkingBudget },
    }
  }

  if (req.tools.length > 0) {
    payload.toolConfig = {
      tools: req.tools.map((t) => ({
        toolSpec: {
          name: t.name,
          description: t.description,
          inputSchema: { json: t.inputSchema },
        },
      })),
    }
  }

  return payload
}

/**
 * Decodes AWS binary EventStream frames (`application/vnd.amazon.eventstream`)
 * emitted by Amazon Bedrock `/converse-stream`.
 */
export async function* readAwsEventStream(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<{ eventType: string; payload: Record<string, unknown> }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = new Uint8Array(0)

  const append = (chunk: Uint8Array) => {
    const merged = new Uint8Array(buf.length + chunk.length)
    merged.set(buf, 0)
    merged.set(chunk, buf.length)
    buf = merged
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) append(value)

      while (buf.length >= 16) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
        const totalLength = view.getUint32(0, false)
        const headersLength = view.getUint32(4, false)
        if (totalLength < 16 || buf.length < totalLength) break

        // Parse event headers to extract `:event-type` (and exception metadata, which
        // Bedrock uses for in-stream errors such as throttlingException).
        let eventType = ''
        let exceptionType = ''
        let messageType = ''
        let pos = 12
        const headersEnd = 12 + headersLength
        while (pos < headersEnd && pos < totalLength - 4) {
          const nameLen = buf[pos]
          pos += 1
          const name = decoder.decode(buf.subarray(pos, pos + nameLen))
          pos += nameLen
          const valType = buf[pos]
          pos += 1
          if (valType === 7) {
            // String header: uint16 length + UTF-8 bytes
            const valLen = view.getUint16(pos, false)
            pos += 2
            const val = decoder.decode(buf.subarray(pos, pos + valLen))
            pos += valLen
            if (name === ':event-type') eventType = val
            else if (name === ':exception-type') exceptionType = val
            else if (name === ':message-type') messageType = val
          } else if (valType === 6) {
            // Byte array: uint16 length + bytes
            const valLen = view.getUint16(pos, false)
            pos += 2 + valLen
          } else if (valType === 0 || valType === 1) {
            // bool true/false: 0 payload bytes
          } else if (valType === 2) {
            pos += 1
          } else if (valType === 3) {
            pos += 2
          } else if (valType === 4) {
            pos += 4
          } else if (valType === 5 || valType === 8) {
            pos += 8
          } else if (valType === 9) {
            pos += 16
          } else {
            break
          }
        }

        if (!eventType && exceptionType) eventType = exceptionType
        if (!eventType && messageType === 'exception') eventType = 'exception'

        const payloadBytes = buf.subarray(headersEnd, totalLength - 4)
        buf = buf.subarray(totalLength)

        if (payloadBytes.length > 0) {
          try {
            const payload = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>
            yield { eventType, payload }
          } catch {
            // Skip non-JSON framing payloads
          }
        }
      }

      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Amazon Bedrock Converse Stream API adapter using Bedrock API Key (Bearer token) auth
 * (`AWS_BEARER_TOKEN_BEDROCK` or `~/.kreeya/auth.json` under `"bedrock"`).
 */
export class BedrockConverseAdapter implements ProviderAdapter {
  public readonly id = 'bedrock'

  async *stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent> {
    if (!apiKey) {
      throw classifyLlmHttpError(
        401,
        'Missing Amazon Bedrock API key (set AWS_BEARER_TOKEN_BEDROCK or save via /models)',
      )
    }

    const region = resolveBedrockRegion() || 'us-east-1'
    const defaultBase = `https://bedrock-runtime.${region}.amazonaws.com`
    const configuredBase = req.model.baseUrl?.replace(/\/$/, '')
    // Built-in catalog entries hardcode us-east-1. If the user has not overridden the base URL
    // (or left the catalog default in place), honour AWS_REGION instead of pinning to us-east-1.
    const catalogDefault = 'https://bedrock-runtime.us-east-1.amazonaws.com'
    const baseUrl =
      configuredBase && !(configuredBase === catalogDefault && region !== 'us-east-1')
        ? configuredBase
        : defaultBase
    const modelName = req.model.id.startsWith('bedrock/')
      ? req.model.id.slice('bedrock/'.length)
      : req.model.id

    const url = `${baseUrl}/model/${encodeURIComponent(modelName)}/converse-stream`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      signal: req.signal,
      body: JSON.stringify(buildBedrockConversePayload(req)),
    })

    if (!res.ok) {
      throw classifyLlmHttpError(res.status, await res.text(), res.headers.get('retry-after'))
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('application/vnd.amazon.eventstream') && res.body) {
      const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
      let stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted' = 'stop'
      const toolBlocks = new Map<number, { id: string; name: string; partialJson: string }>()
      const reasoningBlocks = new Map<number, { text: string; signature: string }>()

      for await (const { eventType, payload } of readAwsEventStream(res.body)) {
        // Bedrock can report throttling/validation/model errors as in-stream exception frames.
        // Previously these were silently ignored and the turn ended as if it had succeeded.
        if (eventType.endsWith('Exception') || eventType === 'exception') {
          const message =
            typeof payload.message === 'string' && payload.message
              ? payload.message
              : eventType
          const status =
            eventType === 'throttlingException'
              ? 429
              : eventType === 'serviceUnavailableException'
                ? 503
                : eventType === 'accessDeniedException'
                  ? 403
                  : 400
          throw classifyLlmHttpError(status, message)
        }
        const idx = typeof payload.contentBlockIndex === 'number' ? payload.contentBlockIndex : 0
        if (eventType === 'contentBlockStart') {
          const start = payload.start as { toolUse?: { toolUseId?: string; name?: string } } | undefined
          if (start?.toolUse) {
            toolBlocks.set(idx, {
              id: start.toolUse.toolUseId ?? `bedrock_tool_${idx}`,
              name: start.toolUse.name ?? '',
              partialJson: '',
            })
          }
        } else if (eventType === 'contentBlockDelta') {
          const delta = payload.delta as
            | {
                text?: string
                reasoningContent?: { text?: string; signature?: string }
                toolUse?: { input?: string }
              }
            | undefined
          if (delta?.reasoningContent?.text) {
            const rb = reasoningBlocks.get(idx) ?? { text: '', signature: '' }
            rb.text += delta.reasoningContent.text
            reasoningBlocks.set(idx, rb)
            yield { type: 'thinking_delta', text: delta.reasoningContent.text }
          }
          if (delta?.reasoningContent?.signature) {
            const rb = reasoningBlocks.get(idx) ?? { text: '', signature: '' }
            rb.signature += delta.reasoningContent.signature
            reasoningBlocks.set(idx, rb)
          }
          if (delta?.text) {
            yield { type: 'text_delta', text: delta.text }
          }
          if (delta?.toolUse?.input) {
            const tb = toolBlocks.get(idx) ?? {
              id: `bedrock_tool_${idx}`,
              name: '',
              partialJson: '',
            }
            tb.partialJson += delta.toolUse.input
            toolBlocks.set(idx, tb)
          }
        } else if (eventType === 'contentBlockStop') {
          const rb = reasoningBlocks.get(idx)
          if (rb) {
            reasoningBlocks.delete(idx)
            if (rb.text || rb.signature) {
              yield {
                type: 'thinking_complete',
                text: rb.text,
                ...(rb.signature ? { opaqueSignature: rb.signature } : {}),
              }
            }
          }
          const tb = toolBlocks.get(idx)
          if (tb) {
            toolBlocks.delete(idx)
            let input: Record<string, unknown> = {}
            try {
              input = JSON.parse(tb.partialJson || '{}') as Record<string, unknown>
            } catch {
              input = { _rawArguments: tb.partialJson }
            }
            yield { type: 'tool_call_complete', id: tb.id, name: tb.name, input }
          }
        } else if (eventType === 'messageStop') {
          const sr = payload.stopReason as string | undefined
          if (sr === 'tool_use') stopReason = 'tool_use'
          else if (sr === 'max_tokens') stopReason = 'max_tokens'
        } else if (eventType === 'metadata') {
          const u = payload.usage as
            | { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number }
            | undefined
          if (u) {
            usage.inputTokens = u.inputTokens ?? usage.inputTokens
            usage.outputTokens = u.outputTokens ?? usage.outputTokens
            usage.cachedTokens = u.cacheReadInputTokens ?? usage.cachedTokens
          }
        }
      }

      for (const rb of reasoningBlocks.values()) {
        if (rb.text || rb.signature) {
          yield {
            type: 'thinking_complete',
            text: rb.text,
            ...(rb.signature ? { opaqueSignature: rb.signature } : {}),
          }
        }
      }

      for (const tb of toolBlocks.values()) {
        let input: Record<string, unknown> = {}
        try {
          input = JSON.parse(tb.partialJson || '{}') as Record<string, unknown>
        } catch {
          input = { _rawArguments: tb.partialJson }
        }
        yield { type: 'tool_call_complete', id: tb.id, name: tb.name, input }
      }

      yield { type: 'done', stopReason, usage }
      return
    }

    const body = (await res.json()) as {
      output?: {
        message?: {
          content?: Array<{
            text?: string
            reasoningContent?: { reasoningText?: { text?: string; signature?: string } }
            toolUse?: { toolUseId: string; name: string; input?: Record<string, unknown> }
          }>
        }
      }
      stopReason?: string
      usage?: {
        inputTokens?: number
        outputTokens?: number
        cacheReadInputTokens?: number
      }
    }

    const blocks = body.output?.message?.content ?? []
    let sawToolUse = false
    for (const block of blocks) {
      const reasoning = block.reasoningContent?.reasoningText?.text
      const signature = block.reasoningContent?.reasoningText?.signature
      if (reasoning) {
        yield { type: 'thinking_delta', text: reasoning }
      }
      if (reasoning || signature) {
        yield {
          type: 'thinking_complete',
          text: reasoning ?? '',
          ...(signature ? { opaqueSignature: signature } : {}),
        }
      }
      if (block.text) {
        yield { type: 'text_delta', text: block.text }
      }
      if (block.toolUse) {
        sawToolUse = true
        yield {
          type: 'tool_call_complete',
          id: block.toolUse.toolUseId,
          name: block.toolUse.name,
          input: block.toolUse.input ?? {},
        }
      }
    }

    const stopReason =
      body.stopReason === 'tool_use' || sawToolUse
        ? 'tool_use'
        : body.stopReason === 'max_tokens'
          ? 'max_tokens'
          : 'stop'

    yield {
      type: 'done',
      stopReason,
      usage: {
        inputTokens: body.usage?.inputTokens ?? 0,
        outputTokens: body.usage?.outputTokens ?? 0,
        cachedTokens: body.usage?.cacheReadInputTokens ?? 0,
        reasoningTokens: 0,
      },
    }
  }
}
