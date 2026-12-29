import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon, reconstructHistoryFromEvents } from '@kreeya/daemon'
import {
  BedrockConverseAdapter,
  GoogleGenAiAdapter,
  LlmRequest,
  LlmStreamEvent,
  ModelSpec,
  OpenAICompatibleAdapter,
  sanitizeMessagesForProvider,
} from '@kreeya/llm'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-reasoning-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'hello.txt'), 'world\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

async function collectEvents(stream: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = []
  for await (const ev of stream) events.push(ev)
  return events
}

describe('Reasoning passback across tool-call rounds', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('captures reasoning_content and merges SSE reasoning_details, then passes them back on assistant messages', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let callNum = 0
    const mockServer = http.createServer(async (req, res) => {
      const body = await readJsonBody(req)
      receivedBodies.push(body)
      callNum += 1
      if (callNum === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'Step 1: inspect ',
                  reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'Step 1: inspect ' }],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'hello.txt.',
                  reasoning_details: [
                    { type: 'reasoning.text', index: 0, text: 'hello.txt.' },
                    { type: 'reasoning.encrypted', index: 1, data: 'enc_blob_1' },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 40,
              completion_tokens_details: { reasoning_tokens: 25 },
            },
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      // Second call: non-streaming JSON response with reasoning fields
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: 'File says world.',
                reasoning_details: [{ type: 'reasoning.text', text: 'File says world.' }],
                content: 'Done!',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 20 },
        }),
      )
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())))
    const port = (mockServer.address() as { port: number }).port

    const adapter = new OpenAICompatibleAdapter()
    const model: ModelSpec = {
      id: 'openrouter/deepseek-r1',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: true,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    }

    const signal = new AbortController().signal
    const round1Events = await collectEvents(
      adapter.stream(
        {
          model,
          systemPrefix: 'You are helpful.',
          messages: [{ role: 'user', content: 'Read hello.txt' }],
          tools: [],
          signal,
        },
        'sk-test',
      ),
    )

    const thinkingComplete = round1Events.find((e) => e.type === 'thinking_complete')
    expect(thinkingComplete).toEqual({
      type: 'thinking_complete',
      text: 'Step 1: inspect hello.txt.',
      reasoningDetails: [
        { type: 'reasoning.text', index: 0, text: 'Step 1: inspect hello.txt.' },
        { type: 'reasoning.encrypted', index: 1, data: 'enc_blob_1' },
      ],
    })

    const round2Req: LlmRequest = {
      model,
      systemPrefix: 'You are helpful.',
      messages: [
        { role: 'user', content: 'Read hello.txt' },
        {
          role: 'assistant',
          provider: 'openrouter',
          model: model.id,
          content: [
            {
              type: 'thinking',
              text: 'Step 1: inspect hello.txt.',
              reasoningDetails:
                thinkingComplete?.type === 'thinking_complete'
                  ? thinkingComplete.reasoningDetails
                  : undefined,
              originProvider: 'openrouter',
            },
            { type: 'tool_call', id: 'call_1', name: 'read_file', input: { path: 'hello.txt' } },
          ],
        },
        {
          role: 'tool_result',
          toolCallId: 'call_1',
          name: 'read_file',
          output: 'world\n',
          isError: false,
        },
      ],
      tools: [],
      signal,
    }

    const round2Events = await collectEvents(adapter.stream(round2Req, 'sk-test'))
    expect(round2Events.find((e) => e.type === 'thinking_complete')).toEqual({
      type: 'thinking_complete',
      text: 'File says world.',
      reasoningDetails: [{ type: 'reasoning.text', text: 'File says world.' }],
    })

    // Verify round 2 outgoing payload carried reasoning_content + reasoning_details back
    const sentMessages = receivedBodies[1]?.messages as Array<Record<string, unknown>>
    const assistantMsg = sentMessages.find((m) => m.role === 'assistant')
    expect(assistantMsg).toBeDefined()
    expect(assistantMsg?.reasoning_content).toBe('Step 1: inspect hello.txt.')
    expect(assistantMsg?.reasoning_details).toEqual([
      { type: 'reasoning.text', index: 0, text: 'Step 1: inspect hello.txt.' },
      { type: 'reasoning.encrypted', index: 1, data: 'enc_blob_1' },
    ])
  })

  it('omits reasoning_content for native openai provider and strips opaque reasoningDetails across provider switches', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    const mockServer = http.createServer(async (req, res) => {
      receivedBodies.push(await readJsonBody(req))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      )
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())))
    const port = (mockServer.address() as { port: number }).port

    const adapter = new OpenAICompatibleAdapter()
    const openaiModel: ModelSpec = {
      id: 'openai/gpt-4o',
      provider: 'openai',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openai',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    }

    const sanitized = sanitizeMessagesForProvider(
      [
        {
          role: 'assistant',
          provider: 'openrouter',
          model: 'openrouter/deepseek-r1',
          content: [
            {
              type: 'thinking',
              text: 'Thought on OpenRouter',
              reasoningDetails: [{ type: 'reasoning.encrypted', data: 'secret' }],
              originProvider: 'openrouter',
            },
            { type: 'text', text: 'Answer' },
          ],
        },
      ],
      'openai',
    )
    expect(sanitized[0]?.role).toBe('assistant')
    if (sanitized[0]?.role === 'assistant') {
      const thinking = sanitized[0].content.find((b) => b.type === 'thinking')
      expect(thinking).toEqual({
        type: 'thinking',
        text: 'Thought on OpenRouter',
        originProvider: 'openai',
      })
    }

    await collectEvents(
      adapter.stream(
        {
          model: openaiModel,
          systemPrefix: 'System',
          messages: [
            { role: 'user', content: 'Hi' },
            {
              role: 'assistant',
              provider: 'openai',
              model: 'openai/gpt-4o',
              content: [
                {
                  type: 'thinking',
                  text: 'Thought on OpenAI',
                  reasoningDetails: [{ type: 'reasoning.encrypted', data: 'secret' }],
                  originProvider: 'openai',
                },
                { type: 'text', text: 'Answer' },
              ],
            },
            { role: 'user', content: 'Continue' },
          ],
          tools: [],
          signal: new AbortController().signal,
        },
        'sk-openai',
      ),
    )

    const sentMessages = receivedBodies[0]?.messages as Array<Record<string, unknown>>
    const assistantMsg = sentMessages.find((m) => m.role === 'assistant')
    expect(assistantMsg).toBeDefined()
    expect('reasoning_content' in (assistantMsg ?? {})).toBe(false)
    expect('reasoning_details' in (assistantMsg ?? {})).toBe(false)
  })

  it('end-to-end daemon multi-round tool-call turn sends round-1 reasoning back in round-2 request', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let callNum = 0
    const mockLlm = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404)
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const isTurnRequest = Array.isArray(body.tools) && body.tools.length > 0
      if (!isTurnRequest) {
        // Non-blocking background call (e.g. SessionAutoNamingPlugin)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Auto Title' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        )
        return
      }
      receivedBodies.push(body)
      callNum += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (callNum === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'I should read hello.txt first.',
                  reasoning_details: [
                    { type: 'reasoning.text', index: 0, text: 'I should read hello.txt first.' },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_read_1',
                      function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 30 },
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: { content: 'hello.txt contains world.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 90, completion_tokens: 10 },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-reasoning-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/reasoning-test',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: true,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/reasoning-test' } }, repo)
    await client.createSession(repo, 'reason-e2e')

    const res = await client.sendPrompt('reason-e2e', 'What is in hello.txt?')
    expect(res.response).toContain('hello.txt contains world.')
    expect(receivedBodies).toHaveLength(2)

    const round2Messages = receivedBodies[1]?.messages as Array<Record<string, unknown>>
    const assistantTurn = round2Messages.find((m) => m.role === 'assistant')
    expect(assistantTurn).toBeDefined()
    expect(assistantTurn?.reasoning_content).toBe('I should read hello.txt first.')
    expect(assistantTurn?.reasoning_details).toEqual([
      { type: 'reasoning.text', index: 0, text: 'I should read hello.txt first.' },
    ])
    expect(assistantTurn?.tool_calls).toEqual([
      {
        id: 'tc_read_1',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
      },
    ])
  })

  it('round-trips GoogleGenAiAdapter thought parts and thoughtSignature', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let callNum = 0
    const mockServer = http.createServer(async (req, res) => {
      receivedBodies.push(await readJsonBody(req))
      callNum += 1
      if (callNum === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ thought: true, text: 'Plan: check file.', thoughtSignature: 'gsig_1' }],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: { name: 'read_file', args: { path: 'hello.txt' } },
                      thoughtSignature: 'gsig_fc_1',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
          })}\n\n`,
        )
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Done' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5 },
        }),
      )
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())))
    const port = (mockServer.address() as { port: number }).port

    const adapter = new GoogleGenAiAdapter()
    const model: ModelSpec = {
      id: 'google/gemini-2.5-pro',
      provider: 'google',
      api: 'google-genai',
      baseUrl: `http://127.0.0.1:${port}/v1beta`,
      authRef: 'google',
      contextWindow: 1_000_000,
      maxOutputTokens: 8192,
      supportsThinking: true,
      cacheStyle: 'none',
      pricingPerMTok: { input: 1, output: 2 },
    }

    const signal = new AbortController().signal
    const r1 = await collectEvents(
      adapter.stream(
        {
          model,
          systemPrefix: 'Sys',
          messages: [{ role: 'user', content: 'Hi' }],
          tools: [],
          signal,
        },
        'google-key',
      ),
    )
    const thinking = r1.find((e) => e.type === 'thinking_complete')
    expect(thinking).toEqual({
      type: 'thinking_complete',
      text: 'Plan: check file.',
      opaqueSignature: 'gsig_1',
    })
    const toolCall = r1.find((e) => e.type === 'tool_call_complete')
    expect(toolCall).toMatchObject({
      type: 'tool_call_complete',
      name: 'read_file',
      input: { path: 'hello.txt' },
      thoughtSignature: 'gsig_fc_1',
    })

    await collectEvents(
      adapter.stream(
        {
          model,
          systemPrefix: 'Sys',
          messages: [
            { role: 'user', content: 'Hi' },
            {
              role: 'assistant',
              provider: 'google',
              model: model.id,
              content: [
                {
                  type: 'thinking',
                  text: 'Plan: check file.',
                  opaqueSignature: 'gsig_1',
                  originProvider: 'google',
                },
                {
                  type: 'tool_call',
                  id: 'c1',
                  name: 'read_file',
                  input: { path: 'hello.txt' },
                  thoughtSignature: 'gsig_fc_1',
                },
              ],
            },
            {
              role: 'tool_result',
              toolCallId: 'c1',
              name: 'read_file',
              output: 'world\n',
              isError: false,
            },
          ],
          tools: [],
          signal,
        },
        'google-key',
      ),
    )

    const contents = receivedBodies[1]?.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    const modelTurn = contents.find((c) => c.role === 'model')
    expect(modelTurn?.parts[0]).toEqual({
      thought: true,
      text: 'Plan: check file.',
      thoughtSignature: 'gsig_1',
    })
    expect(modelTurn?.parts[1]).toEqual({
      functionCall: { name: 'read_file', args: { path: 'hello.txt' } },
      thoughtSignature: 'gsig_fc_1',
    })
  })

  it('round-trips BedrockConverseAdapter reasoningContent and signature', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let callNum = 0
    const mockServer = http.createServer(async (req, res) => {
      receivedBodies.push(await readJsonBody(req))
      callNum += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (callNum === 1) {
        res.end(
          JSON.stringify({
            output: {
              message: {
                content: [
                  {
                    reasoningContent: {
                      reasoningText: { text: 'Think on Bedrock', signature: 'bsig_1' },
                    },
                  },
                  { toolUse: { toolUseId: 'b1', name: 'read_file', input: { path: 'hello.txt' } } },
                ],
              },
            },
            stopReason: 'tool_use',
            usage: { inputTokens: 20, outputTokens: 15 },
          }),
        )
        return
      }
      res.end(
        JSON.stringify({
          output: { message: { content: [{ text: 'Bedrock done' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 30, outputTokens: 5 },
        }),
      )
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())))
    const port = (mockServer.address() as { port: number }).port

    const adapter = new BedrockConverseAdapter()
    const model: ModelSpec = {
      id: 'bedrock/anthropic.claude-sonnet',
      provider: 'bedrock',
      api: 'bedrock-converse',
      baseUrl: `http://127.0.0.1:${port}`,
      authRef: 'bedrock',
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      supportsThinking: true,
      cacheStyle: 'anthropic-breakpoints',
      pricingPerMTok: { input: 3, output: 15 },
    }
    const creds = JSON.stringify({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
    })

    const signal = new AbortController().signal
    const r1 = await collectEvents(
      adapter.stream(
        {
          model,
          systemPrefix: 'Sys',
          messages: [{ role: 'user', content: 'Hi' }],
          tools: [],
          signal,
        },
        creds,
      ),
    )
    expect(r1.find((e) => e.type === 'thinking_complete')).toEqual({
      type: 'thinking_complete',
      text: 'Think on Bedrock',
      opaqueSignature: 'bsig_1',
    })

    await collectEvents(
      adapter.stream(
        {
          model,
          systemPrefix: 'Sys',
          messages: [
            { role: 'user', content: 'Hi' },
            {
              role: 'assistant',
              provider: 'bedrock',
              model: model.id,
              content: [
                {
                  type: 'thinking',
                  text: 'Think on Bedrock',
                  opaqueSignature: 'bsig_1',
                  originProvider: 'bedrock',
                },
                {
                  type: 'thinking',
                  text: '',
                  opaqueSignature: 'bsig_only',
                  originProvider: 'bedrock',
                },
                {
                  type: 'thinking',
                  text: 'Foreign unsigned thinking',
                  originProvider: 'openrouter',
                },
                { type: 'tool_call', id: 'b1', name: 'read_file', input: { path: 'hello.txt' } },
              ],
            },
            {
              role: 'tool_result',
              toolCallId: 'b1',
              name: 'read_file',
              output: 'world\n',
              isError: false,
            },
          ],
          tools: [],
          signal,
        },
        creds,
      ),
    )

    const sentMessages = receivedBodies[1]?.messages as Array<{
      role: string
      content: Array<Record<string, unknown>>
    }>
    const assistantMsg = sentMessages.find((m) => m.role === 'assistant')
    expect(assistantMsg?.content).toEqual([
      {
        reasoningContent: {
          reasoningText: { text: 'Think on Bedrock', signature: 'bsig_1' },
        },
      },
      {
        reasoningContent: {
          reasoningText: { text: '', signature: 'bsig_only' },
        },
      },
      {
        toolUse: {
          toolUseId: 'b1',
          name: 'read_file',
          input: { path: 'hello.txt' },
        },
      },
    ])
  })

  it('persists assistant_thinking to events.jsonl and replays it across user turns and daemon restart', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let callNum = 0
    const mockLlm = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404)
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const isTurnRequest = Array.isArray(body.tools) && body.tools.length > 0
      if (!isTurnRequest) {
        // Non-blocking background call (e.g. SessionAutoNamingPlugin)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Auto Title' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        )
        return
      }
      receivedBodies.push(body)
      callNum += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (callNum === 1) {
        // Turn 1 round 1: reasoning + tool_call
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'Turn 1 tool reasoning.',
                  reasoning_details: [
                    { type: 'reasoning.text', index: 0, text: 'Turn 1 tool reasoning.' },
                    { type: 'reasoning.encrypted', index: 1, data: 'enc_turn1_tool' },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_persist_1',
                      function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 20 },
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (callNum === 2) {
        // Turn 1 round 2: final reasoning + text reply
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'Turn 1 final reasoning.',
                  reasoning_details: [
                    { type: 'reasoning.text', index: 0, text: 'Turn 1 final reasoning.' },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: { content: 'Read hello.txt: world.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 60, completion_tokens: 15 },
          })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      // Turn 2 (after daemon restart): final answer
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: { content: 'Continued after restart!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 10 },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-restart-reason-'))
    const registerTestModel = (d: KreeyaDaemon) => {
      d.llm.registerModel({
        id: 'openrouter/restart-reason-model',
        provider: 'openrouter',
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        authRef: 'openrouter',
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        supportsThinking: true,
        cacheStyle: 'auto-prefix',
        pricingPerMTok: { input: 1, output: 2 },
      })
      d.llm.registerModel({
        id: 'openai/restart-switch-model',
        provider: 'openai',
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        authRef: 'openai',
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        supportsThinking: false,
        cacheStyle: 'auto-prefix',
        pricingPerMTok: { input: 1, output: 2 },
      })
    }

    const daemon1 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    registerTestModel(daemon1)
    await daemon1.start()

    let daemon2: KreeyaDaemon | undefined
    cleanups.push(async () => {
      if (daemon2) await daemon2.stop().catch(() => {})
      await daemon1.stop().catch(() => {})
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client1 = new KreeyaIpcClient(daemon1.socketPath)
    await client1.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client1.setAuth('openai', 'sk-openai-testkey12345')
    await client1.configPatch(
      'global',
      { preferences: { model: 'openrouter/restart-reason-model' } },
      repo,
    )
    await client1.createSession(repo, 'restart-reason')

    const turn1Res = await client1.sendPrompt('restart-reason', 'Read hello.txt')
    expect(turn1Res.response).toContain('Read hello.txt: world.')

    // Verify assistant_thinking events were written to events.jsonl
    const eventsPath = path.join(home, 'sessions', 'restart-reason', 'events.jsonl')
    const rawEvents = (await fs.readFile(eventsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const thinkingEvents = rawEvents.filter((e) => e.type === 'assistant_thinking')
    expect(thinkingEvents).toHaveLength(2)
    expect(thinkingEvents[0]).toMatchObject({
      type: 'assistant_thinking',
      provider: 'openrouter',
      text: 'Turn 1 tool reasoning.',
      reasoningDetails: [
        { type: 'reasoning.text', index: 0, text: 'Turn 1 tool reasoning.' },
        { type: 'reasoning.encrypted', index: 1, data: 'enc_turn1_tool' },
      ],
    })

    // Full daemon restart + resumeSession
    await daemon1.stop()
    daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    registerTestModel(daemon2)
    await daemon2.start()

    const client2 = new KreeyaIpcClient(daemon2.socketPath)
    await client2.resumeSession('restart-reason')

    // Turn 2 after restart on the same provider must replay Turn 1 reasoning blocks
    const turn2Res = await client2.sendPrompt('restart-reason', 'Now summarize')
    expect(turn2Res.response).toContain('Continued after restart!')
    expect(receivedBodies).toHaveLength(3)

    const turn2Messages = receivedBodies[2]?.messages as Array<Record<string, unknown>>
    const replayedAssistantMsgs = turn2Messages.filter((m) => m.role === 'assistant')
    expect(replayedAssistantMsgs).toHaveLength(2)
    expect(replayedAssistantMsgs[0]?.reasoning_content).toBe('Turn 1 tool reasoning.')
    expect(replayedAssistantMsgs[0]?.reasoning_details).toEqual([
      { type: 'reasoning.text', index: 0, text: 'Turn 1 tool reasoning.' },
      { type: 'reasoning.encrypted', index: 1, data: 'enc_turn1_tool' },
    ])
    expect(replayedAssistantMsgs[1]?.reasoning_content).toBe('Turn 1 final reasoning.')
    expect(replayedAssistantMsgs[1]?.reasoning_details).toEqual([
      { type: 'reasoning.text', index: 0, text: 'Turn 1 final reasoning.' },
    ])

    // Turn 3 after switching to native openai provider must omit reasoning_content & reasoning_details
    await client2.configPatch(
      'global',
      { preferences: { model: 'openai/restart-switch-model' } },
      repo,
    )
    await client2.sendPrompt('restart-reason', 'Switch provider')
    expect(receivedBodies).toHaveLength(4)
    const turn3Messages = receivedBodies[3]?.messages as Array<Record<string, unknown>>
    for (const m of turn3Messages.filter((msg) => msg.role === 'assistant')) {
      expect('reasoning_content' in m).toBe(false)
      expect('reasoning_details' in m).toBe(false)
    }
  })

  it('reconstructHistoryFromEvents restores thoughtSignature, drops orphaned crashed thinking, and handles legacy events', () => {
    const history = reconstructHistoryFromEvents(
      [
        // Crashed turn: assistant_thinking followed immediately by next user_message
        { type: 'user_message', turn: 1, text: 'Aborted turn', ts: '2026-01-01T00:00:00Z' },
        {
          type: 'assistant_thinking',
          turn: 1,
          provider: 'google',
          model: 'google/gemini-2.5-pro',
          text: 'Orphaned thinking',
          opaqueSignature: 'sig_orphan',
          ts: '2026-01-01T00:00:01Z',
        },
        // Turn 2: Gemini thinking + signed tool_call + tool_result + final assistant_message
        { type: 'user_message', turn: 2, text: 'Check file', ts: '2026-01-01T00:01:00Z' },
        {
          type: 'assistant_thinking',
          turn: 2,
          provider: 'google',
          model: 'google/gemini-2.5-pro',
          text: 'Need read_file',
          opaqueSignature: 'sig_t2',
          ts: '2026-01-01T00:01:01Z',
        },
        {
          type: 'tool_call',
          turn: 2,
          callId: 'gcall_1',
          tool: 'read_file',
          args: { path: 'hello.txt' },
          provider: 'google',
          model: 'google/gemini-2.5-pro',
          thoughtSignature: 'sig_fc_1',
          ts: '2026-01-01T00:01:02Z',
        },
        {
          type: 'tool_result',
          turn: 2,
          callId: 'gcall_1',
          tool: 'read_file',
          ok: true,
          output: 'world\n',
          ts: '2026-01-01T00:01:03Z',
        },
        {
          type: 'assistant_message',
          turn: 2,
          text: 'It says world.',
          provider: 'google',
          model: 'google/gemini-2.5-pro',
          ts: '2026-01-01T00:01:04Z',
        },
        // Turn 3: Legacy event without provider or assistant_thinking
        { type: 'user_message', turn: 3, text: 'Legacy?', ts: '2026-01-01T00:02:00Z' },
        { type: 'assistant_message', turn: 3, text: 'Still works.', ts: '2026-01-01T00:02:01Z' },
      ],
      'google/gemini-2.5-pro',
    )

    // Turn 1 had no assistant response (orphaned thinking was cleared)
    expect(history[0]).toEqual({ role: 'user', content: 'Aborted turn' })
    expect(history[1]).toEqual({ role: 'user', content: 'Check file' })
    // Turn 2 tool-call assistant message carries thinking + signed tool_call with real provider
    expect(history[2]).toEqual({
      role: 'assistant',
      provider: 'google',
      model: 'google/gemini-2.5-pro',
      content: [
        {
          type: 'thinking',
          text: 'Need read_file',
          opaqueSignature: 'sig_t2',
          originProvider: 'google',
        },
        {
          type: 'tool_call',
          id: 'gcall_1',
          name: 'read_file',
          input: { path: 'hello.txt' },
          thoughtSignature: 'sig_fc_1',
        },
      ],
    })
    // Turn 3 legacy message still replays cleanly
    expect(history[history.length - 1]).toEqual({
      role: 'assistant',
      provider: 'kreeya',
      model: 'google/gemini-2.5-pro',
      content: [{ type: 'text', text: 'Still works.' }],
    })
  })
})
