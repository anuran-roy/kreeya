import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-llmturn-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const ok = true\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('End-to-end LLM turn execution & live stream_delta + usage sync', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('calls LlmService from defaultTurnHandler, pushes stream_delta and updated token usage to attached TUI', async () => {
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { content: 'Hello from live OpenRouter model!' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18 },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-llmturn-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/test-model',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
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
    await client.configPatch('global', { preferences: { model: 'openrouter/test-model' } }, repo)
    await client.createSession(repo, 'live-1')

    const pushes: DaemonPushEvent[] = []
    const conn = await client.attach('live-1', (ev) => pushes.push(ev))

    const res = await client.sendPrompt('live-1', 'Say hello')
    expect(res.response).toBe('Hello from live OpenRouter model!')

    await new Promise((r) => setTimeout(r, 30))
    expect(
      pushes.some(
        (e) => e.event === 'stream_delta' && e.text === 'Hello from live OpenRouter model!',
      ),
    ).toBe(true)

    const syncEv = [...pushes].reverse().find((e) => e.event === 'ui_state_sync')
    expect(syncEv).toBeDefined()
    if (syncEv && syncEv.event === 'ui_state_sync') {
      expect(syncEv.usage.inputTokens).toBe(42)
      expect(syncEv.usage.outputTokens).toBe(18)
    }

    conn.detach()
  })

  it('streams incremental SSE thinking_delta and text_delta chunks token-by-token', async () => {
    const mockSse = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'Let me think...' } }] })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello ' } }] })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'streaming!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockSse.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockSse.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sse-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/sse-model',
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
      await new Promise<void>((resolve) => mockSse.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/sse-model' } }, repo)
    await client.createSession(repo, 'sse-1')

    const deltas: Array<{ kind: string; text: string }> = []
    const conn = await client.attach('sse-1', (ev) => {
      if (ev.event === 'stream_delta') deltas.push({ kind: ev.kind, text: ev.text })
    })

    const res = await client.sendPrompt('sse-1', 'Stream something')
    expect(res.response).toBe('Hello streaming!')
    await new Promise((r) => setTimeout(r, 30))

    expect(deltas).toEqual([
      { kind: 'thinking', text: 'Let me think...' },
      { kind: 'text', text: 'Hello ' },
      { kind: 'text', text: 'streaming!' },
    ])

    conn.detach()
  })

  it('executes LLM tool_call (write_file) in defaultTurnHandler and creates the file on disk', async () => {
    let callCount = 0
    const receivedToolNames: string[] = []
    const mockToolLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk.toString('utf8')
        })
        req.on('end', () => {
          callCount += 1
          const parsed = JSON.parse(body) as {
            tools?: Array<{ function: { name: string } }>
            messages: Array<{ role: string; content?: string }>
          }
          if (callCount === 1) {
            for (const t of parsed.tools ?? []) receivedToolNames.push(t.function.name)
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_write_1',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'christmas.html',
                              content: '<!doctype html><h1>Merry Christmas</h1>',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 30, completion_tokens: 15 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          const toolMsg = parsed.messages.find((m) => m.role === 'tool')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { content: `Created christmas.html (${toolMsg?.content ?? 'ok'})` },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 12 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockToolLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockToolLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-llmtool-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/tool-model',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockToolLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/tool-model' } }, repo)
    const session = await client.createSession(repo, 'tool-1')
    await client.slash('tool-1', '/trust')

    const res = await client.sendPrompt('tool-1', 'Create christmas.html')
    expect(receivedToolNames).toContain('write_file')
    expect(callCount).toBe(2)
    expect(res.response).toContain('Created christmas.html')

    const written = await fs.readFile(path.join(session.worktreePath, 'christmas.html'), 'utf8')
    expect(written).toBe('<!doctype html><h1>Merry Christmas</h1>')
  })

  it('interrupts an in-flight turn via interruptTurn IPC and allows the next turn to proceed', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-interrupt-home-'))
    let turnSeen = 0
    let markTurnStarted: (() => void) | null = null
    const turnStarted = new Promise<void>((resolve) => {
      markTurnStarted = resolve
    })
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async (ctx) => {
        turnSeen += 1
        if (turnSeen === 1) {
          markTurnStarted?.()
          return await new Promise<string>((resolve) => {
            const onAbort = () => resolve('[interrupted]')
            if (ctx.signal.aborted) {
              onAbort()
              return
            }
            ctx.signal.addEventListener('abort', onAbort, { once: true })
          })
        }
        return `Second turn ok: ${ctx.prompt}`
      },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'int-1')

    const firstTurnPromise = client.sendPrompt('int-1', 'Long running task')
    await turnStarted

    const intRes = await client.interruptTurn('int-1', 'user pressed Esc')
    expect(intRes.interrupted).toBe(true)

    const firstRes = await firstTurnPromise
    expect(firstRes.response).toContain('[interrupted]')

    const secondRes = await client.sendPrompt('int-1', 'Follow-up prompt')
    expect(secondRes.response).toBe('Second turn ok: Follow-up prompt')
  })

  it('emits tool_diff push event with unified diff when edit_file runs', async () => {
    let callCount = 0
    const mockEditLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          callCount += 1
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (callCount === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_edit_1',
                          function: {
                            name: 'edit_file',
                            arguments: JSON.stringify({
                              path: 'index.ts',
                              target: 'export const ok = true',
                              replacement: 'export const ok = false\nexport const version = 2',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'Edited index.ts.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 25, completion_tokens: 5 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockEditLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockEditLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-editdiff-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/edit-model',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockEditLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/edit-model' } }, repo)
    await client.createSession(repo, 'edit-1')
    await client.slash('edit-1', '/trust')

    const diffEvents: Array<Extract<DaemonPushEvent, { event: 'tool_diff' }>> = []
    const conn = await client.attach('edit-1', (ev) => {
      if (ev.event === 'tool_diff') diffEvents.push(ev)
    })

    await client.sendPrompt('edit-1', 'Flip ok to false in index.ts')
    await new Promise((r) => setTimeout(r, 30))

    expect(diffEvents).toHaveLength(1)
    expect(diffEvents[0].tool).toBe('edit_file')
    expect(diffEvents[0].filePath).toBe('index.ts')
    expect(diffEvents[0].removedLines).toBe(1)
    expect(diffEvents[0].addedLines).toBe(2)
    expect(diffEvents[0].diff).toContain('-export const ok = true')
    expect(diffEvents[0].diff).toContain('+export const ok = false')
    expect(diffEvents[0].diff).toContain('+export const version = 2')

    conn.detach()
  })

  it('lists workspace files via listFiles IPC and expands @file mentions into LLM prompt context', async () => {
    let seenUserMessage = ''
    const mockAtLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>
          }
          const userMsg = [...parsed.messages].reverse().find((m) => m.role === 'user')
          seenUserMessage = userMsg?.content ?? ''
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'Reviewed index.ts!' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 15, completion_tokens: 5 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockAtLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockAtLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-atfile-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/at-model',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockAtLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/at-model' } }, repo)
    await client.createSession(repo, 'at-1')

    const { files } = await client.listFiles('at-1')
    expect(files).toContain('index.ts')

    const res = await client.sendPrompt('at-1', 'Review @index.ts please')
    expect(res.response).toBe('Reviewed index.ts!')
    expect(seenUserMessage).toContain('<referenced_file path="index.ts">')
    expect(seenUserMessage).toContain('export const ok = true')
  })

  it('streams Anthropic SSE tool_use blocks and merges parallel tool_results without stopping early', async () => {
    let round = 0
    let secondRoundMessages: Array<{ role: string; content: unknown }> = []
    const mockAnthropic = http.createServer((req, res) => {
      if (req.url === '/v1/messages') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          round += 1
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (round === 1) {
            res.write(
              `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20 } } })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write_file' } })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt","content":"alpha"}' } })}\n\n`,
            )
            res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
            res.write(
              `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'write_file' } })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"b.txt","content":"beta"}' } })}\n\n`,
            )
            res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`)
            res.write(
              `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}\n\n`,
            )
            res.end()
            return
          }
          secondRoundMessages = parsed.messages
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Created both a.txt and b.txt.' } })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })}\n\n`,
          )
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockAnthropic.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockAnthropic.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-anth-tool-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'anthropic/claude-test',
      provider: 'anthropic',
      api: 'anthropic-messages',
      baseUrl: `http://127.0.0.1:${port}`,
      authRef: 'anthropic',
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      supportsThinking: false,
      cacheStyle: 'anthropic-breakpoints',
      pricingPerMTok: { input: 3, output: 15 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockAnthropic.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('anthropic', 'sk-ant-test-12345')
    await client.configPatch('global', { preferences: { model: 'anthropic/claude-test' } }, repo)
    const session = await client.createSession(repo, 'anth-1')
    await client.slash('anth-1', '/trust')

    const res = await client.sendPrompt('anth-1', 'Create a.txt and b.txt')
    expect(round).toBe(2)
    expect(res.response).toContain('Created both a.txt and b.txt.')

    // Verify both tool_result blocks were merged into a single user message (no consecutive user roles)
    const lastMsg = secondRoundMessages[secondRoundMessages.length - 1]
    expect(lastMsg.role).toBe('user')
    expect(Array.isArray(lastMsg.content) && lastMsg.content.length).toBe(2)

    expect(await fs.readFile(path.join(session.worktreePath, 'a.txt'), 'utf8')).toBe('alpha')
    expect(await fs.readFile(path.join(session.worktreePath, 'b.txt'), 'utf8')).toBe('beta')
  })

  it('scopes grep_files by path alias and blocks repeated identical tool calls with [loop-guard]', async () => {
    let round = 0
    const seenToolOutputs: string[] = []
    const mockLoopLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          round += 1
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content?: string }>
          }
          const lastTool = [...parsed.messages].reverse().find((m) => m.role === 'tool')
          if (lastTool?.content) seenToolOutputs.push(lastTool.content)

          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (round <= 3) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `call_grep_${round}`,
                          function: {
                            name: 'grep_files',
                            arguments: JSON.stringify({ path: 'index.ts', pattern: 'ok = true' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'Stopped looping and finished.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLoopLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLoopLlm.address() as { port: number }).port

    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-loopguard-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/loop-model',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockLoopLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/loop-model' } }, repo)
    await client.createSession(repo, 'loop-1')

    const res = await client.sendPrompt('loop-1', 'Check index.ts')
    expect(res.response).toContain('Stopped looping and finished.')
    // First grep_files with `path: 'index.ts'` matched index.ts directly
    expect(seenToolOutputs[0]).toContain('index.ts:1: export const ok = true')
    // Third identical call was blocked by [loop-guard]
    expect(seenToolOutputs[2]).toContain('[loop-guard] Blocked repeated identical call')
  })
})
