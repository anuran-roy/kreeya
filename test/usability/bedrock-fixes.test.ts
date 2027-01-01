import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BedrockConverseAdapter,
  buildBedrockConversePayload,
  fetchProviderModels,
  LlmProviderError,
  LlmRequest,
  ModelSpec,
  readAwsEventStream,
} from '@kreeya/llm'

const bedrockModel: ModelSpec = {
  id: 'bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0',
  provider: 'bedrock',
  api: 'bedrock-converse',
  baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
  authRef: 'bedrock',
  contextWindow: 200_000,
  maxOutputTokens: 8_192,
  supportsThinking: true,
  cacheStyle: 'none',
  pricingPerMTok: { input: 3, output: 15 },
}

function makeReq(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    model: bedrockModel,
    systemPrefix: 'You are helpful.',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  }
}

function encodeEventFrame(
  eventType: string,
  payloadObj: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Uint8Array {
  const headers: Array<[string, string]> = []
  if (eventType) headers.push([':event-type', eventType])
  for (const [k, v] of Object.entries(extraHeaders)) headers.push([k, v])

  const headerParts: Buffer[] = []
  for (const [name, value] of headers) {
    const nameBytes = Buffer.from(name, 'utf8')
    const valBytes = Buffer.from(value, 'utf8')
    const headerBuf = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valBytes.length)
    let p = 0
    headerBuf[p++] = nameBytes.length
    nameBytes.copy(headerBuf, p)
    p += nameBytes.length
    headerBuf[p++] = 7 // string type
    headerBuf.writeUInt16BE(valBytes.length, p)
    p += 2
    valBytes.copy(headerBuf, p)
    headerParts.push(headerBuf)
  }
  const headerBuf = Buffer.concat(headerParts)
  const payloadBytes = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const totalLen = 12 + headerBuf.length + payloadBytes.length + 4
  const frame = Buffer.alloc(totalLen)
  frame.writeUInt32BE(totalLen, 0)
  frame.writeUInt32BE(headerBuf.length, 4)
  frame.writeUInt32BE(0, 8) // prelude CRC (unused by decoder)
  headerBuf.copy(frame, 12)
  payloadBytes.copy(frame, 12 + headerBuf.length)
  frame.writeUInt32BE(0, totalLen - 4) // message CRC
  return new Uint8Array(frame)
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

function eventStreamResponse(frames: Uint8Array[]): Response {
  return new Response(streamFromChunks(frames), {
    status: 200,
    headers: { 'content-type': 'application/vnd.amazon.eventstream' },
  })
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Amazon Bedrock regression fixes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.AWS_REGION
    delete process.env.AWS_DEFAULT_REGION
  })

  it('omits empty system blocks and keeps non-empty system/tail context', () => {
    const empty = buildBedrockConversePayload(
      makeReq({ systemPrefix: '', tailContext: '' }),
    )
    expect(empty.system).toBeUndefined()

    const withSystem = buildBedrockConversePayload(
      makeReq({ systemPrefix: 'Sys', tailContext: 'Tail' }),
    )
    expect(withSystem.system).toEqual([{ text: 'Sys' }, { text: 'Tail' }])
  })

  it('substitutes non-empty placeholders for empty user and tool-result text', () => {
    const payload = buildBedrockConversePayload(
      makeReq({
        messages: [
          { role: 'user', content: '   ' },
          {
            role: 'assistant',
            provider: 'bedrock',
            model: bedrockModel.id,
            content: [{ type: 'tool_call', id: 't1', name: 'read_file', input: {} }],
          },
          {
            role: 'tool_result',
            toolCallId: 't1',
            name: 'read_file',
            output: '',
            isError: false,
          },
        ],
      }),
    )
    const messages = payload.messages as Array<{
      role: string
      content: Array<Record<string, unknown>>
    }>
    expect(messages[0]).toEqual({ role: 'user', content: [{ text: '(empty)' }] })
    const toolResult = messages[2].content[0].toolResult as {
      content: Array<{ text: string }>
    }
    expect(toolResult.content).toEqual([{ text: '(empty)' }])
  })

  it('enables Claude extended thinking with temperature=1 and a valid budget', () => {
    const payload = buildBedrockConversePayload(makeReq({ thinkingLevel: 'medium' }))
    expect(payload.additionalModelRequestFields).toEqual({
      thinking: { type: 'enabled', budget_tokens: 6144 },
    })
    expect((payload.inferenceConfig as { temperature: number }).temperature).toBe(1)

    // Non-Claude thinking models must not receive Claude's thinking field.
    const deepseek = buildBedrockConversePayload(
      makeReq({
        model: {
          ...bedrockModel,
          id: 'bedrock/us.deepseek.r1-v1:0',
          supportsThinking: true,
        },
        thinkingLevel: 'medium',
      }),
    )
    expect(deepseek.additionalModelRequestFields).toBeUndefined()
    expect((deepseek.inferenceConfig as { temperature: number }).temperature).toBe(0.2)
  })

  it('decodes in-stream exception frames and surfaces them as provider errors', async () => {
    const frame = encodeEventFrame(
      '',
      { message: 'Too many requests' },
      { ':message-type': 'exception', ':exception-type': 'throttlingException' },
    )
    const events = []
    for await (const ev of readAwsEventStream(streamFromChunks([frame]))) {
      events.push(ev)
    }
    expect(events).toEqual([
      { eventType: 'throttlingException', payload: { message: 'Too many requests' } },
    ])

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => eventStreamResponse([frame])),
    )
    const adapter = new BedrockConverseAdapter()
    let caught: unknown
    try {
      for await (const _ev of adapter.stream(makeReq(), 'ABSK-test')) {
        // no-op
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmProviderError)
    expect((caught as LlmProviderError).kind).toBe('retryable')
    expect((caught as LlmProviderError).statusCode).toBe(429)
  })

  it('handles toolUse deltas even when contentBlockStart is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        eventStreamResponse([
          encodeEventFrame('contentBlockDelta', {
            contentBlockIndex: 0,
            delta: { toolUse: { input: '{"path":"a.txt"}' } },
          }),
          encodeEventFrame('contentBlockStop', { contentBlockIndex: 0 }),
          encodeEventFrame('messageStop', { stopReason: 'tool_use' }),
          encodeEventFrame('metadata', { usage: { inputTokens: 3, outputTokens: 2 } }),
        ]),
      ),
    )

    const adapter = new BedrockConverseAdapter()
    const events = []
    for await (const ev of adapter.stream(makeReq(), 'ABSK-test')) {
      events.push(ev)
    }
    expect(events).toContainEqual({
      type: 'tool_call_complete',
      id: 'bedrock_tool_0',
      name: '',
      input: { path: 'a.txt' },
    })
  })

  it('honours AWS_REGION when the catalog base URL is the us-east-1 default', async () => {
    process.env.AWS_REGION = 'eu-west-1'
    let capturedUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        capturedUrl = String(url)
        return jsonResponse({
          output: { message: { content: [{ text: 'ok' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 },
        })
      }),
    )

    const adapter = new BedrockConverseAdapter()
    for await (const _ev of adapter.stream(makeReq(), 'ABSK-test')) {
      // no-op
    }
    expect(capturedUrl).toBe(
      'https://bedrock-runtime.eu-west-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-20250514-v1%3A0/converse-stream',
    )
  })

  it('derives the Bedrock control plane from a runtime base URL and vice versa', async () => {
    const captured: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        captured.push(String(url))
        return jsonResponse({
          modelSummaries: [{ modelId: 'us.anthropic.claude-sonnet-4-20250514-v1:0' }],
        })
      }),
    )

    const fromRuntime = await fetchProviderModels({
      provider: 'bedrock',
      apiKey: 'ABSK-test',
      baseUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com',
    })
    expect(captured[0]).toBe(
      'https://bedrock.eu-west-1.amazonaws.com/foundation-models?byOutputModality=TEXT&byInferenceType=ON_DEMAND',
    )
    expect(fromRuntime.models[0].baseUrl).toBe(
      'https://bedrock-runtime.eu-west-1.amazonaws.com',
    )

    const fromControl = await fetchProviderModels({
      provider: 'bedrock',
      apiKey: 'ABSK-test',
      baseUrl: 'https://bedrock.eu-west-1.amazonaws.com',
    })
    expect(captured[1]).toBe(
      'https://bedrock.eu-west-1.amazonaws.com/foundation-models?byOutputModality=TEXT&byInferenceType=ON_DEMAND',
    )
    expect(fromControl.models[0].baseUrl).toBe(
      'https://bedrock-runtime.eu-west-1.amazonaws.com',
    )
  })

  it('uses AWS_REGION for live Bedrock model fetch when the catalog default is passed', async () => {
    process.env.AWS_REGION = 'ap-southeast-2'
    let capturedUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        capturedUrl = String(url)
        return jsonResponse({ modelSummaries: [] })
      }),
    )

    await fetchProviderModels({
      provider: 'bedrock',
      apiKey: 'ABSK-test',
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    })
    expect(capturedUrl).toBe(
      'https://bedrock.ap-southeast-2.amazonaws.com/foundation-models?byOutputModality=TEXT&byInferenceType=ON_DEMAND',
    )
  })
})
