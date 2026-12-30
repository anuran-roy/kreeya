import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import {
  KreeyaDaemon,
  reconstructHistoryFromEvents,
  resolveOrSynthesizeModelSpec,
  trimHistoryToTokenBudget,
} from '@kreeya/daemon'
import {
  BedrockConverseAdapter,
  buildAnthropicPayload,
  estimateUsageCostUsd,
} from '@kreeya/llm'
import { buildNonoArgs } from '@kreeya/sandbox-nono'
import { applyWorktreeChanges, runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-rel-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'dup.ts'), 'const x = 1\nconst y = 2\nconst x = 1\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Runtime reliability fixes: non-interactive approvals, retries, edit uniqueness, Anthropic thinking, o4-mini, overflow, cost, /undo restart, model pricing', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('prevents approval deadlock on non-interactive runs and settles pending approvals on daemon.stop()', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-deadlock-home-'))

    let call = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          call += 1
          if (call === 1) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: 'tc_rm_1',
                          type: 'function',
                          function: {
                            name: 'run_shell',
                            arguments: JSON.stringify({ command: 'rm -rf build' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> }
          const last = parsed.messages[parsed.messages.length - 1]
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `RESULT: ${last.content}` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      autoStartClassifier: true,
    })
    daemon.llm.registerModel({
      id: 'openrouter/deadlock-test',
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
    await client.configPatch(
      'global',
      {
        preferences: { model: 'openrouter/deadlock-test' },
        rootServices: { classifierMode: 'enforce' },
      },
      repo,
    )
    await client.createSession(repo, 'headless-1')
    await client.slash('headless-1', '/trust')

    // 1. Non-interactive (no attached client): must resolve quickly without hanging
    const t0 = Date.now()
    const turn = await client.sendPrompt('headless-1', 'clean build dir')
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(turn.response).toContain('[policy:no-approval-channel]')
    expect(turn.response).not.toContain('User denied')
    expect(daemon.approvalBroker.listPending('headless-1')).toHaveLength(0)

    // 2. Pending approval with attached client settles cleanly on daemon.stop()
    const conn = await client.attach('headless-1', () => {})
    const pendingPromise = daemon.approvalBroker.requestApproval({
      sessionId: 'headless-1',
      tool: 'run_shell',
      command: 'rm -rf build',
      reason: 'test shutdown',
    })
    expect(daemon.approvalBroker.listPending('headless-1')).toHaveLength(1)
    await daemon.stop()
    conn.detach()
    const settled = await pendingPromise
    expect(settled.decision).toBe('deny-once')
  })

  it('retries 429/5xx with retry-after, handles context_overflow auto-compaction, sends o4-mini max_completion_tokens without temperature, and fixes cost & catalog pricing fallback', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-retry-home-'))

    // 1. Cost does not double-count reasoningTokens
    const cost = estimateUsageCostUsd(
      {
        id: 'openai/o4-mini',
        provider: 'openai',
        api: 'openai-completions',
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        supportsThinking: true,
        cacheStyle: 'auto-prefix',
        pricingPerMTok: { input: 1, output: 10 },
      },
      { inputTokens: 0, outputTokens: 1_000_000, cachedTokens: 0, reasoningTokens: 400_000 },
    )
    expect(cost).toBeCloseTo(10, 6)

    let attempts = 0
    const seen: { o4Body: Record<string, unknown> | null } = { o4Body: null }
    let overflowTriggered = false
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          attempts += 1
          const parsed = JSON.parse(body) as Record<string, unknown> & {
            model: string
            messages: Array<{ role: string; content: string }>
          }

          if (parsed.model === 'o4-mini') {
            seen.o4Body = parsed
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [{ message: { content: 'o4-mini ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // First two calls return 429 with Retry-After and 503
          if (attempts === 1) {
            res.writeHead(429, { 'retry-after': '0.02' })
            res.end('rate limited')
            return
          }
          if (attempts === 2) {
            res.writeHead(503)
            res.end('temporarily unavailable')
            return
          }

          // Trigger context_overflow once when history has > 3 non-system messages
          const nonSys = parsed.messages.filter((m) => m.role !== 'system')
          if (!overflowTriggered && nonSys.length >= 4) {
            overflowTriggered = true
            res.writeHead(400)
            res.end('maximum context length exceeded')
            return
          }

          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `ok(msgs=${nonSys.length})` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/retry-model',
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
    daemon.llm.registerModel({
      id: 'openai/o4-mini',
      provider: 'openai',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openai',
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      supportsThinking: true,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1.1, output: 4.4 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Unknown dated model ID inherits catalog pricing instead of $0.00
    const synthesized = resolveOrSynthesizeModelSpec(
      daemon.rootCtx,
      'openrouter/anthropic/claude-sonnet-4-20250514',
    )
    expect(synthesized?.pricingPerMTok.input).toBeGreaterThan(0)
    expect(synthesized?.pricingPerMTok.output).toBeGreaterThan(0)

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.setAuth('openai', 'sk-openai-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/retry-model' } }, repo)
    await client.createSession(repo, 'retry-1')

    // Retries 429 + 503 transparently
    const r1 = await client.sendPrompt('retry-1', 'turn 1')
    expect(r1.response).toContain('ok(')
    expect(attempts).toBe(3)

    // Build history and trigger context_overflow auto-compaction
    await client.sendPrompt('retry-1', 'turn 2')
    const r3 = await client.sendPrompt('retry-1', 'turn 3')
    expect(overflowTriggered).toBe(true)
    expect(r3.response).toContain('ok(msgs=3)')

    // Switch to openai/o4-mini and verify max_completion_tokens without temperature
    await client.configPatch('global', { preferences: { model: 'openai/o4-mini' } }, repo)
    const r4 = await client.sendPrompt('retry-1', 'test o4')
    expect(r4.response).toBe('o4-mini ok')
    expect(seen.o4Body?.max_completion_tokens).toBe(16_384)
    expect(seen.o4Body?.max_tokens).toBeUndefined()
    expect(seen.o4Body?.temperature).toBeUndefined()
  })

  it('round-trips Anthropic extended thinking signature with tools, enforces edit_file uniqueness, and restores /undo checkpoints after restart', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-anth-home-'))

    const seenAnthropicPayloads: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    let round = 0
    const mockAnthropic = http.createServer((req, res) => {
      if (req.url === '/v1/messages') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          round += 1
          seenAnthropicPayloads.push(JSON.parse(body))

          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (round === 1) {
            const events = [
              { type: 'message_start', message: { usage: { input_tokens: 20 } } },
              { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking dup.ts.' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_opaque_xyz' } },
              { type: 'content_block_stop', index: 0 },
              { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } },
              { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"dup.ts"}' } },
              { type: 'content_block_stop', index: 1 },
              { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } },
            ]
            for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`)
            res.end()
            return
          }

          const events = [
            { type: 'message_start', message: { usage: { input_tokens: 30 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Round-trip ok.' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
          ]
          for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`)
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockAnthropic.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockAnthropic.address() as { port: number }).port

    const daemon1 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon1.llm.registerModel({
      id: 'anthropic/claude-sonnet-4',
      provider: 'anthropic',
      api: 'anthropic-messages',
      baseUrl: `http://127.0.0.1:${port}`,
      authRef: 'anthropic',
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      supportsThinking: true,
      cacheStyle: 'anthropic-breakpoints',
      pricingPerMTok: { input: 3, output: 15 },
    })
    await daemon1.start()

    const client1 = new KreeyaIpcClient(daemon1.socketPath)
    await client1.setAuth('anthropic', 'sk-ant-testkey12345')
    await client1.configPatch(
      'global',
      { preferences: { model: 'anthropic/claude-sonnet-4', thinkingLevel: 'low' } },
      repo,
    )
    const sess = await client1.createSession(repo, 'anth-1')

    // 1. Anthropic extended thinking + tool_use round-trip preserves opaqueSignature on round 2
    const turnRes = await client1.sendPrompt('anth-1', 'read dup.ts')
    expect(turnRes.response).toContain('Round-trip ok.')
    expect(seenAnthropicPayloads.length).toBe(2)
    const round2Assistant = seenAnthropicPayloads[1].messages.find((m) => m.role === 'assistant')
    const blocks = round2Assistant?.content as Array<Record<string, unknown>>
    expect(blocks[0]).toEqual({
      type: 'thinking',
      thinking: 'Checking dup.ts.',
      signature: 'sig_opaque_xyz',
    })

    // 2. edit_file rejects ambiguous target with multiple occurrences
    const managed1 = daemon1.getSession('anth-1')!
    await expect(managed1.tools.edit('dup.ts', 'const x = 1', 'const x = 9')).rejects.toThrow(
      /ambiguous.*multiple occurrences/i,
    )

    // Make a unique edit after turn 1's checkpoint, then restart daemon
    await managed1.tools.edit('dup.ts', 'const y = 2', 'const y = 99')
    await daemon1.stop()

    // 3. /undo survives daemon restart by rehydrating refs/kreeya/sessions/<id>/turn-* from git
    const daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon2.start()
    cleanups.push(async () => {
      await daemon2.stop()
      await new Promise<void>((resolve) => mockAnthropic.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client2 = new KreeyaIpcClient(daemon2.socketPath)
    const undoRes = await client2.slash('anth-1', '/undo 1')
    expect(undoRes.output).toContain('Restored checkpoint')
    expect(await fs.readFile(path.join(sess.worktreePath, 'dup.ts'), 'utf8')).toContain('const y = 2')
  })

  it('persists and replays tool_call/tool_result across turns with token-budgeted trimming, emits explicit truncation notices, adds Anthropic cache_control breakpoints, and streams Bedrock /converse-stream', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-arch-home-'))

    // Write a >64k file and a >100-match file to verify explicit truncation notices
    await fs.writeFile(path.join(repo, 'big.txt'), 'A'.repeat(70_000), 'utf8')
    await fs.writeFile(
      path.join(repo, 'many.txt'),
      // Line 0 is minified-file sized: grep must cut it, not send it whole
      Array.from({ length: 120 }, (_, i) => `MATCH_LINE_${i}` + (i === 0 ? 'x'.repeat(100_000) : '')).join('\n') + '\n',
      'utf8',
    )
    await runHardenedGit(repo, ['add', '.'])
    await runHardenedGit(repo, ['commit', '-m', 'add big and many'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    const turn2SeenMessages: Array<{ role: string; content?: string | null; tool_calls?: unknown[] }> = []
    let turn1BigOutput = ''
    let turn1GrepOutput = ''
    let callIdx = 0

    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          callIdx += 1
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content?: string | null; tool_calls?: unknown[]; name?: string }>
          }
          const last = parsed.messages[parsed.messages.length - 1]

          if (callIdx === 1) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: 'tc_read_big',
                          type: 'function',
                          function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt' }) },
                        },
                        {
                          id: 'tc_grep_many',
                          type: 'function',
                          function: {
                            name: 'grep_files',
                            arguments: JSON.stringify({ pattern: 'MATCH_LINE_', subPath: 'many.txt' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          if (callIdx === 2) {
            for (const m of parsed.messages) {
              if (m.role === 'tool' && m.name === 'read_file') turn1BigOutput = String(m.content ?? '')
              if (m.role === 'tool' && m.name === 'grep_files') turn1GrepOutput = String(m.content ?? '')
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [{ message: { content: 'Inspected both files.' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // Turn 2: record all replayed messages
          turn2SeenMessages.push(...parsed.messages)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `Turn 2 saw ${parsed.messages.length} msgs` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/arch-test',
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
    await client.configPatch('global', { preferences: { model: 'openrouter/arch-test' } }, repo)
    await client.createSession(repo, 'arch-1')

    const pushedToolResults: Array<{ tool: string; output: string; isError: boolean }> = []
    const conn = await client.attach('arch-1', (ev) => {
      if (ev.event === 'tool_result') {
        pushedToolResults.push({ tool: ev.tool, output: ev.output, isError: ev.isError })
      }
    })

    await client.sendPrompt('arch-1', 'inspect big.txt and many.txt')
    conn.detach()

    // 1. Explicit truncation notices on read_file (64k) and grep_files (100 matches) + live tool_result push events
    expect(turn1BigOutput).toContain('[truncated: showed first 64,000 of 70,000 chars]')
    expect(turn1GrepOutput).toContain('[truncated: showed first 100 of 120 matches')
    expect(turn1GrepOutput).toContain('… [line cut at 300 chars]')
    expect(turn1GrepOutput.length).toBeLessThan(10_000)
    expect(pushedToolResults.some((r) => r.tool === 'read_file' && r.output.includes('AAAA'))).toBe(true)
    expect(pushedToolResults.some((r) => r.tool === 'grep_files' && r.output.includes('MATCH_LINE_0'))).toBe(true)

    // 2. Turn 2 replays persisted tool_call and tool_result events from events.jsonl — EXACTLY ONCE per call ID
    await client.sendPrompt('arch-1', 'what was in many.txt?')
    const assistantToolMsgs = turn2SeenMessages.filter(
      (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
    )
    expect(assistantToolMsgs).toHaveLength(1)
    const replayedToolCalls = assistantToolMsgs[0].tool_calls as Array<{ id: string }>
    expect(replayedToolCalls.map((tc) => tc.id)).toEqual(['tc_read_big', 'tc_grep_many'])
    const replayedToolResults = turn2SeenMessages.filter((m) => m.role === 'tool')
    expect(replayedToolResults).toHaveLength(2)
    expect(replayedToolResults.some((m) => String(m.content).includes('MATCH_LINE_0'))).toBe(true)

    // 2b. /export omits control-only slash commands (e.g. /settings, /models) even if recorded in events.jsonl
    const archManaged = daemon.getSession('arch-1')!
    await archManaged.store.appendEvent({
      type: 'user_message',
      turn: 99,
      text: '/settings',
      ts: new Date().toISOString(),
    })
    await archManaged.store.appendEvent({
      type: 'assistant_message',
      turn: 99,
      text: 'Opening settings modal...',
      ts: new Date().toISOString(),
    })
    const exportPath = path.join(home, 'exports', 'clean-export.md')
    await client.slash('arch-1', `/export ${exportPath}`)
    const exportedMd = await fs.readFile(exportPath, 'utf8')
    expect(exportedMd).toContain('what was in many.txt?')
    expect(exportedMd).toMatch(/### \[\d{2}:\d{2}:\d{2}\] Tool call: `read_file`/)
    expect(exportedMd).toMatch(/### \[\d{2}:\d{2}:\d{2}\] Tool result: `grep_files` \(ok\)/)
    expect(exportedMd).toContain('MATCH_LINE_0')
    expect(exportedMd).not.toContain('/settings')
    expect(exportedMd).not.toContain('Opening settings modal')

    // 3. Token-budgeted trimming shrinks old tool_result outputs first without orphaning pairs
    const replayed = reconstructHistoryFromEvents(
      [
        { type: 'user_message', turn: 1, text: 'read big', ts: new Date().toISOString() },
        { type: 'tool_call', turn: 1, callId: 'c1', tool: 'read_file', args: { path: 'big.txt' }, ts: new Date().toISOString() },
        { type: 'tool_result', turn: 1, callId: 'c1', tool: 'read_file', ok: true, output: 'X'.repeat(8000), ts: new Date().toISOString() },
        { type: 'assistant_message', turn: 1, text: 'Done.', ts: new Date().toISOString() },
        { type: 'user_message', turn: 2, text: 'next question', ts: new Date().toISOString() },
      ],
      'openrouter/arch-test',
      300,
    )
    const trimmedTool = replayed.find((m) => m.role === 'tool_result')
    expect(trimmedTool && trimmedTool.role === 'tool_result' ? trimmedTool.output : '').toContain(
      '[trimmed earlier tool output',
    )
    expect(trimHistoryToTokenBudget(replayed, 300).length).toBeGreaterThanOrEqual(2)

    // 4. Anthropic prompt caching sets cache_control breakpoints on system, last tool, and penultimate msg
    const anthPayload = buildAnthropicPayload({
      model: {
        id: 'anthropic/claude-sonnet-4',
        provider: 'anthropic',
        api: 'anthropic-messages',
        contextWindow: 200_000,
        maxOutputTokens: 8192,
        supportsThinking: true,
        cacheStyle: 'anthropic-breakpoints',
        pricingPerMTok: { input: 3, output: 15, cachedInput: 0.3 },
      },
      systemPrefix: 'You are kreeya.',
      tailContext: 'Dynamic tail.',
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', provider: 'anthropic', model: 'anthropic/claude-sonnet-4', content: [{ type: 'text', text: 'Reply 1' }] },
        { role: 'user', content: 'Turn 2' },
      ],
      tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object' } }],
      signal: new AbortController().signal,
    })
    const sysBlocks = anthPayload.system as Array<Record<string, unknown>>
    const toolDefs = anthPayload.tools as Array<Record<string, unknown>>
    const msgs = anthPayload.messages as Array<{ content: Array<Record<string, unknown>> }>
    expect(sysBlocks[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(sysBlocks[1].cache_control).toBeUndefined()
    expect(toolDefs[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(msgs[1].content[0].cache_control).toEqual({ type: 'ephemeral' })

    // 5. Bedrock /converse-stream binary EventStream decoding
    const encodeEventFrame = (eventType: string, payloadObj: Record<string, unknown>): Uint8Array => {
      const nameBytes = Buffer.from(':event-type', 'utf8')
      const valBytes = Buffer.from(eventType, 'utf8')
      const headerBuf = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valBytes.length)
      let p = 0
      headerBuf[p++] = nameBytes.length
      nameBytes.copy(headerBuf, p)
      p += nameBytes.length
      headerBuf[p++] = 7 // string type
      headerBuf.writeUInt16BE(valBytes.length, p)
      p += 2
      valBytes.copy(headerBuf, p)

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

    const mockBedrock = http.createServer((req, res) => {
      if (req.url?.endsWith('/converse-stream')) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' })
        res.write(encodeEventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hello ' } }))
        res.write(encodeEventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Bedrock!' } }))
        res.write(encodeEventFrame('messageStop', { stopReason: 'end_turn' }))
        res.write(encodeEventFrame('metadata', { usage: { inputTokens: 12, outputTokens: 5 } }))
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockBedrock.listen(0, '127.0.0.1', () => resolve()))
    const bPort = (mockBedrock.address() as { port: number }).port
    try {
      const adapter = new BedrockConverseAdapter()
      const chunks: string[] = []
      let usageOut = 0
      for await (const ev of adapter.stream(
        {
          model: {
            id: 'bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0',
            provider: 'bedrock',
            api: 'bedrock-converse',
            baseUrl: `http://127.0.0.1:${bPort}`,
            contextWindow: 200_000,
            maxOutputTokens: 4096,
            supportsThinking: false,
            cacheStyle: 'none',
            pricingPerMTok: { input: 3, output: 15 },
          },
          systemPrefix: 'sys',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
        },
        'bedrock-test-token',
      )) {
        if (ev.type === 'text_delta') chunks.push(ev.text)
        if (ev.type === 'done') usageOut = ev.usage.outputTokens
      }
      expect(chunks).toEqual(['Hello ', 'Bedrock!'])
      expect(usageOut).toBe(5)
    } finally {
      await new Promise<void>((resolve) => mockBedrock.close(() => resolve()))
    }
  })

  it('makes nono --memory optional on Linux, hydrates .worktreeinclude & node_modules, 3-way merges different lines, preserves committed subagent work on --resume, and warns on unapplied cleanup', async () => {
    // 1. buildNonoArgs omits --memory when supportsMemoryFlag is false and mounts extraReadPaths read-only
    const baseSpec = {
      sessionId: 's1',
      command: 'echo ok',
      scratchRoot: '/tmp/s1',
      worktreeDir: '/tmp/s1/worktree',
      parentGitDir: '/tmp/repo/.git',
      extraReadPaths: ['/tmp/repo/node_modules'],
      allowDomains: [],
      memoryLimitMb: 2048,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    }
    const noMem = buildNonoArgs(baseSpec, {
      isLinux: true,
      supportsMemoryFlag: false,
    })
    expect(noMem).not.toContain('--memory')
    expect(noMem).toContain('--read')
    expect(noMem).toContain('/tmp/repo/node_modules')

    const withMem = buildNonoArgs(baseSpec, {
      isLinux: true,
      supportsMemoryFlag: true,
    })
    expect(withMem).toContain('--memory')

    // 2. .worktreeinclude copies ignored .env and links repo node_modules into fresh worktree
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-wt-extras-'))
    const multiLines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n') + '\n'
    await fs.writeFile(path.join(repo, 'shared.ts'), multiLines, 'utf8')
    await fs.writeFile(path.join(repo, '.gitignore'), '.env\nnode_modules/\n', 'utf8')
    await fs.writeFile(path.join(repo, '.worktreeinclude'), '# local env\n.env\n../escape.txt\n.git/config\n', 'utf8')
    await fs.writeFile(path.join(repo, '.env'), 'SECRET_FLAG=dev-ok\n', 'utf8')
    await fs.mkdir(path.join(repo, 'node_modules', 'demo-pkg'), { recursive: true })
    await fs.writeFile(path.join(repo, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 42\n', 'utf8')
    await runHardenedGit(repo, ['add', 'shared.ts', '.gitignore', '.worktreeinclude'])
    await runHardenedGit(repo, ['commit', '-m', 'add shared and worktreeinclude'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    // 3. Mock LLM spawns an isolated-write subagent that edits line 20 AND commits it,
    //    and a second subagent that leaves an unapplied edit to test cleanup warning.
    let tcSeq = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> }
          const last = parsed.messages[parsed.messages.length - 1]
          if (last.role === 'user' && last.content === 'SPAWN_COMMIT_CHILD') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({
                              task: 'EDIT_LINE_20_AND_COMMIT',
                              mode: 'isolated-write',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }
          if (last.role === 'user' && last.content === 'EDIT_LINE_20_AND_COMMIT') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'edit_file',
                            arguments: JSON.stringify({
                              path: 'shared.ts',
                              target: 'export const line20 = 20',
                              replacement: 'export const line20 = 200',
                            }),
                          },
                        },
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'brand-new.ts',
                              content: 'export const fresh = true\n',
                            }),
                          },
                        },
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'git_commit',
                            arguments: JSON.stringify({ message: 'subagent edit line 20 and add brand-new.ts' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon1 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon1.llm.registerModel({
      id: 'openrouter/sub-edge',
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
    await daemon1.start()

    const client1 = new KreeyaIpcClient(daemon1.socketPath)
    await client1.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client1.configPatch('global', { preferences: { model: 'openrouter/sub-edge' } }, repo)
    const sess = await client1.createSession(repo, 'edge-1')
    await client1.slash('edge-1', '/trust')

    // Verify .worktreeinclude & node_modules symlink inside worktree
    expect(await fs.readFile(path.join(sess.worktreePath, '.env'), 'utf8')).toBe('SECRET_FLAG=dev-ok\n')
    expect(
      await fs.readFile(path.join(sess.worktreePath, 'node_modules', 'demo-pkg', 'index.js'), 'utf8'),
    ).toBe('module.exports = 42\n')

    // Parent edits line 1 of shared.ts (uncommitted)
    const managed1 = daemon1.getSession('edge-1')!
    await managed1.tools.edit('shared.ts', 'export const line1 = 1', 'export const line1 = 100')

    // Spawn subagent that edits line 20 of shared.ts and commits it
    await client1.sendPrompt('edge-1', 'SPAWN_COMMIT_CHILD')
    const subs1 = await client1.listSubagents('edge-1')
    expect(subs1.subagents).toHaveLength(1)
    const subId = subs1.subagents[0].sessionId

    // Case C: cleanupSubagent without force refuses and warns about unapplied edits
    const warnClean = await client1.cleanupSubagent('edge-1', subId)
    expect(warnClean.cleaned).toBe(false)
    expect(warnClean.warning).toContain('unapplied')

    // Restart daemon (simulating --resume) — Case B: committed work must NOT vanish!
    await daemon1.stop()
    const daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon2.start()
    cleanups.push(async () => {
      await daemon2.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Case A + B + new committed file: applySubagentChanges after restart 3-way merges line 20
    // with parent's line 1 edit AND brings in the child's newly committed brand-new.ts!
    const managed2 = daemon2.getSession('edge-1')!
    const applyRes = await managed2.applySubagentChanges(subId)
    expect(applyRes.conflicts).toEqual([])
    expect(applyRes.appliedFiles).toContain('shared.ts')
    expect(applyRes.appliedFiles).toContain('brand-new.ts')
    const merged = await fs.readFile(path.join(sess.worktreePath, 'shared.ts'), 'utf8')
    expect(merged).toContain('export const line1 = 100')
    expect(merged).toContain('export const line20 = 200')
    expect(await fs.readFile(path.join(sess.worktreePath, 'brand-new.ts'), 'utf8')).toBe(
      'export const fresh = true\n',
    )

    // Verify git_commit did NOT commit the node_modules symlink into the subagent's commit
    const subDetail = managed2.getSubagent(subId)
    expect(subDetail).not.toBeNull()
    const { stdout: committedNames } = await runHardenedGit(
      path.join(home, 'scratch', subId, 'worktree'),
      ['show', '--name-only', '--pretty=format:', 'HEAD'],
    )
    expect(committedNames.split('\n').map((l) => l.trim())).not.toContain('node_modules')

    // Now cleanup succeeds cleanly (changes have been applied)
    const client2 = new KreeyaIpcClient(daemon2.socketPath)
    const cleanAfterApply = await client2.cleanupSubagent('edge-1', subId)
    expect(cleanAfterApply.cleaned).toBe(true)

    // Applying after cleanup MUST throw an error instead of silently succeeding
    await expect(managed2.applySubagentChanges(subId)).rejects.toThrow(/already been cleaned up/i)

    // Atomic /apply: overlapping conflict on line 5 of shared.ts leaves repoRoot completely untouched
    // (no conflict markers in shared.ts, no UU index state, and no partial apply of brand-new.ts)
    await fs.writeFile(
      path.join(repo, 'shared.ts'),
      multiLines.replace('export const line1 = 1', 'export const line1 = 999'),
      'utf8',
    )
    await runHardenedGit(repo, ['add', 'shared.ts'])
    await runHardenedGit(repo, ['commit', '-m', 'main conflicting edit on line 1'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })
    const conflictApply = await client2.slash('edge-1', '/apply')
    expect(conflictApply.output).toContain('Refused to apply')
    const mainSharedAfter = await fs.readFile(path.join(repo, 'shared.ts'), 'utf8')
    expect(mainSharedAfter).not.toContain('<<<<<<<')
    expect(mainSharedAfter).toContain('export const line1 = 999')
    const { stdout: mainStatusAfter } = await runHardenedGit(repo, ['status', '--short'])
    expect(mainStatusAfter).not.toContain('UU')
    const brandNewInMain = await fs
      .stat(path.join(repo, 'brand-new.ts'))
      .then(() => true)
      .catch(() => false)
    expect(brandNewInMain).toBe(false)

    expect(typeof applyWorktreeChanges).toBe('function')
  })
})
