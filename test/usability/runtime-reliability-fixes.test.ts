import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon, resolveOrSynthesizeModelSpec } from '@kreeya/daemon'
import { estimateUsageCostUsd } from '@kreeya/llm'
import { runHardenedGit } from '@kreeya/workspace'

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
    expect(turn.response).toContain('[policy:denied-by-user]')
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
})
