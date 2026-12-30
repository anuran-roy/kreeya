import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-autocompact-repo-'))
  await runHardenedGit(dir, ['init', '-b', 'main'])
  await fs.writeFile(path.join(dir, 'README.md'), '# hi\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

type ChatBody = { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }

const TASK = 'AUTO_COMPACT_TASK: keep this exact task text after compaction'

describe('auto-compaction at 150k input tokens', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  async function runTurn(bigTokens: number) {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-autocompact-home-'))
    const bodies: ChatBody[] = []
    let mainCall = 0
    const mockLlm = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => {
        raw += c.toString('utf8')
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as ChatBody
        bodies.push(body)
        const reply = (message: unknown, finish: string, promptTokens: number) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message, finish_reason: finish }],
              usage: { prompt_tokens: promptTokens, completion_tokens: 5 },
            }),
          )
        }
        if (JSON.stringify(body.messages[0]?.content ?? '').includes('Summarize the earlier in-turn work')) {
          reply({ content: 'SUMMARY_OK' }, 'stop', 100)
          return
        }
        mainCall += 1
        if (mainCall <= 3) {
          const pattern = ['*.md', '*.txt', '*.json'][mainCall - 1]
          reply(
            {
              content: '',
              tool_calls: [
                {
                  id: `tc_${mainCall}`,
                  type: 'function',
                  function: { name: 'glob_files', arguments: JSON.stringify({ pattern }) },
                },
              ],
            },
            'tool_calls',
            // Round 3 reports a context past the threshold
            mainCall === 3 ? bigTokens : 10,
          )
          return
        }
        reply({ content: 'DONE' }, 'stop', 10)
      })
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, autoStartClassifier: true })
    daemon.llm.registerModel({
      id: 'openrouter/autocompact-test',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 1_000_000,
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
    await client.configPatch('global', { preferences: { model: 'openrouter/autocompact-test' } }, repo)
    await client.createSession(repo, 's1')
    const turn = await client.sendPrompt('s1', TASK)
    return { turn, bodies }
  }

  it('compacts once the reported context passes 150k and keeps the task prompt verbatim', async () => {
    const { turn, bodies } = await runTurn(160_000)
    expect(turn.response).toContain('DONE')
    const summaries = bodies.filter((b) => JSON.stringify(b.messages[0]?.content ?? '').includes('Summarize the earlier'))
    expect(summaries).toHaveLength(1)
    const last = JSON.stringify(bodies[bodies.length - 1].messages)
    expect(last).toContain('In-turn context compacted')
    expect(last).toContain('SUMMARY_OK')
    expect(last).toContain(TASK)
  })

  it('does not compact below the threshold, even on a 1M-token model', async () => {
    const { turn, bodies } = await runTurn(140_000)
    expect(turn.response).toContain('DONE')
    expect(bodies.some((b) => JSON.stringify(b.messages[0]?.content ?? '').includes('Summarize the earlier'))).toBe(false)
  })
})
