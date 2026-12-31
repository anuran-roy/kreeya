import { describe, expect, it } from 'vitest'
import { dispatchCliInput, KreeyaIpcClient } from '@kreeya/cli'
import {
  buildBtwMainChatContext,
  buildBtwSystemPrompt,
  BTW_CONTEXT_CHAR_BUDGET,
  BTW_TOOL_OUTPUT_CHAR_LIMIT,
  btwContextCharBudget,
  btwExchangesFromEvents,
  ManagedSession,
} from '@kreeya/daemon'
import { LlmRequest, ModelSpec } from '@kreeya/llm'
import {
  findSlashCommand,
  IpcRequestSchema,
  isControlOnlySlashCommand,
  isNoEchoSlashCommand,
  SessionEvent,
} from '@kreeya/protocol'
import { computeBtwPanelWidth } from '@kreeya/cli'

const ts = '2026-01-02T09:05:07.000Z'

describe('/btw side question', () => {
  it('is a client-only, control-only, no-echo slash command', () => {
    expect(findSlashCommand('/btw')).toMatchObject({
      name: 'btw',
      runsIn: 'client',
      controlOnly: true,
      noEcho: true,
    })
    expect(isControlOnlySlashCommand('/btw what changed?')).toBe(true)
    expect(isNoEchoSlashCommand('/btw')).toBe(true)
  })

  it('is rejected by headless dispatch with a TUI-only message', async () => {
    const res = await dispatchCliInput({} as KreeyaIpcClient, 'sess-1', '/btw what changed?')
    expect(res.output).toContain('/btw is only available in the interactive TUI.')
  })

  it('validates btw_ask IPC requests and defaults history to empty', () => {
    const parsed = IpcRequestSchema.parse({
      op: 'btw_ask',
      sessionId: 'sess-1',
      question: 'What did we decide?',
    })
    expect(parsed).toMatchObject({
      op: 'btw_ask',
      sessionId: 'sess-1',
      question: 'What did we decide?',
      history: [],
    })
    expect(() =>
      IpcRequestSchema.parse({ op: 'btw_ask', sessionId: 'sess-1', question: '' }),
    ).toThrow()
  })

  it('builds context from the main chat only, skipping control-only slash turns', () => {
    const events: SessionEvent[] = [
      { type: 'turn_start', turn: 1, generation: 1, ts },
      { type: 'user_message', turn: 1, text: 'Read hello.txt', ts },
      { type: 'assistant_message', turn: 1, text: 'I will read it.', ts },
      { type: 'tool_call', turn: 1, tool: 'read_file', args: { path: 'hello.txt' }, ts },
      { type: 'tool_result', turn: 1, tool: 'read_file', ok: true, output: 'world\n', ts },
      { type: 'turn_start', turn: 2, generation: 1, ts },
      { type: 'user_message', turn: 2, text: '/theme dark', ts },
      { type: 'assistant_message', turn: 2, text: 'Theme switched.', ts },
      { type: 'turn_start', turn: 3, generation: 1, ts },
      { type: 'user_message', turn: 3, text: 'What did the file say?', ts },
      { type: 'assistant_message', turn: 3, text: 'It said world.', ts },
    ]

    const context = buildBtwMainChatContext(events)
    expect(context).toContain('User: Read hello.txt')
    expect(context).toContain('Assistant: I will read it.')
    expect(context).toContain('Tool call: read_file (hello.txt)')
    expect(context).toContain('Tool result (read_file): world')
    expect(context).toContain('User: What did the file say?')
    expect(context).toContain('Assistant: It said world.')
    expect(context).not.toContain('/theme dark')
    expect(context).not.toContain('Theme switched.')
  })

  it('truncates huge tool output and drops the oldest entries to fit the budget', () => {
    const huge = 'x'.repeat(BTW_TOOL_OUTPUT_CHAR_LIMIT + 500)
    const events: SessionEvent[] = [
      { type: 'user_message', turn: 1, text: 'oldest question', ts },
      { type: 'assistant_message', turn: 1, text: 'oldest answer', ts },
      { type: 'user_message', turn: 2, text: 'newest question', ts },
      { type: 'tool_call', turn: 2, tool: 'run_shell', args: { command: 'cat big' }, ts },
      { type: 'tool_result', turn: 2, tool: 'run_shell', ok: true, output: huge, ts },
      { type: 'assistant_message', turn: 2, text: 'newest answer', ts },
    ]

    const context = buildBtwMainChatContext(events, { charBudget: 1630 })
    expect(context).toContain('earlier main-chat entries omitted')
    expect(context).toContain('newest question')
    expect(context).toContain('newest answer')
    expect(context).not.toContain('oldest question')
    expect(context).toContain('… [truncated]')
    expect(context.length).toBeLessThan(huge.length)
  })

  it('returns an explicit empty-chat marker and embeds the transcript in the system prompt', () => {
    expect(buildBtwMainChatContext([])).toBe('(The main chat is empty.)')
    const prompt = buildBtwSystemPrompt('User: hi\n\nAssistant: hello')
    expect(prompt).toContain('Use ONLY the main chat transcript')
    expect(prompt).toContain('--- MAIN CHAT TRANSCRIPT ---')
    expect(prompt).toContain('User: hi')
    expect(prompt).toContain('--- END MAIN CHAT TRANSCRIPT ---')
  })

  it('askBtw streams a tool-free answer, records spend, and persists the exchange without transcript echo', async () => {
    const spec: ModelSpec = {
      id: 'mock/m',
      provider: 'mock',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      authRef: 'mock',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    }
    const requests: LlmRequest[] = []
    const appended: SessionEvent[] = []
    const recorded: Array<{ rootSessionId: string; delta: Record<string, number> }> = []
    const events: SessionEvent[] = [
      { type: 'user_message', turn: 1, text: 'Read hello.txt', ts },
      { type: 'assistant_message', turn: 1, text: 'It says world.', ts },
    ]
    const fakeSession = {
      state: { rootSessionId: 'root-1', turnCount: 3 },
      turnConfigRef: {
        current: {
          preferences: { model: 'mock/m', temperature: 0.2 },
          rootServices: { providers: {} },
        },
      },
      sessionCtx: {
        llm: {
          resolveModel: () => spec,
          listModels: () => [spec],
          stream: async function* (req: LlmRequest) {
            requests.push(req)
            yield { type: 'text_delta', text: 'Hello ' }
            yield { type: 'text_delta', text: 'side' }
            yield {
              type: 'done',
              stopReason: 'stop',
              usage: {
                inputTokens: 1000,
                outputTokens: 500,
                cachedTokens: 0,
                reasoningTokens: 0,
              },
            }
          },
        },
        usageLedger: {
          record: (rootSessionId: string, delta: Record<string, number>) => {
            recorded.push({ rootSessionId, delta })
          },
        },
      },
      store: {
        readEvents: async () => events,
        appendEvent: async (ev: SessionEvent) => {
          appended.push(ev)
        },
      },
    } as unknown as ManagedSession

    const res = await ManagedSession.prototype.askBtw.call(fakeSession, 'What did we discuss?', [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' },
    ])

    expect(res.answer).toBe('Hello side')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.tools).toEqual([])
    expect(requests[0]?.systemPrefix).toContain('User: Read hello.txt')
    expect(requests[0]?.systemPrefix).toContain('Assistant: It says world.')
    expect(requests[0]?.messages).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        provider: 'mock',
        model: 'mock/m',
      },
      { role: 'user', content: 'What did we discuss?' },
    ])

    // Side-question spend is visible in the ledger and the event log, tagged as such.
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.rootSessionId).toBe('root-1')
    expect(recorded[0]?.delta).toMatchObject({
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.002,
    })
    expect(appended.find((ev) => ev.type === 'usage_recorded')).toMatchObject({
      type: 'usage_recorded',
      turn: 3,
      model: 'mock/m',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.002,
      source: 'btw',
    })

    // The exchange is persisted so it survives closing the panel, but no transcript
    // events are written (usage_recorded/btw_exchange have no transcript echo).
    expect(appended.map((ev) => ev.type)).toEqual(['usage_recorded', 'btw_exchange'])
    expect(appended[1]).toMatchObject({
      type: 'btw_exchange',
      question: 'What did we discuss?',
      answer: 'Hello side',
    })
    expect(btwExchangesFromEvents(appended)).toEqual([
      {
        question: 'What did we discuss?',
        answer: 'Hello side',
        ts: expect.any(String),
      },
    ])
  })

  it('validates btw_history IPC requests', () => {
    expect(IpcRequestSchema.parse({ op: 'btw_history', sessionId: 'sess-1' })).toEqual({
      op: 'btw_history',
      sessionId: 'sess-1',
    })
  })

  it('askBtw rejects empty questions and missing model selection', async () => {
    const fakeSession = {
      turnConfigRef: {
        current: { preferences: { model: '' }, rootServices: { providers: {} } },
      },
      sessionCtx: { llm: undefined },
      store: { readEvents: async () => [] },
    } as unknown as ManagedSession

    await expect(ManagedSession.prototype.askBtw.call(fakeSession, '   ')).rejects.toThrow(
      'Usage: /btw <question>',
    )
    await expect(ManagedSession.prototype.askBtw.call(fakeSession, 'hello')).rejects.toThrow(
      'No LLM model selected yet',
    )
  })

  it('scales the transcript budget to the model context window', () => {
    expect(btwContextCharBudget(128_000)).toBe(BTW_CONTEXT_CHAR_BUDGET)
    expect(btwContextCharBudget(8_000)).toBe(12_000)
    expect(btwContextCharBudget(1_000)).toBe(2_000)
    expect(btwContextCharBudget(0)).toBe(BTW_CONTEXT_CHAR_BUDGET)
  })

  it('caps the side panel at 35% of the terminal width', () => {
    expect(computeBtwPanelWidth(100)).toBe(35)
    expect(computeBtwPanelWidth(60)).toBe(21)
    expect(computeBtwPanelWidth(0)).toBe(0)
  })
})
