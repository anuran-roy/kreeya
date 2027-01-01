#!/usr/bin/env node
/**
 * End-to-end clone-to-first-reply smoke test.
 * Starts a local mock OpenAI-compatible SSE endpoint, initializes a clean git repo and
 * KREEYA_HOME, invokes the installed `kreeya` binary with `--model openai/gpt-4.1 --prompt`,
 * and asserts that a full turn completes and returns `smoke-ok`.
 */
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const kreeyaBin = process.env.KREEYA_BIN || 'kreeya'
const CONFIG_SCHEMA_URL = JSON.parse(
  fs.readFileSync(new URL('../schema/config.schema.json', import.meta.url), 'utf8'),
).$id
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kreeya-smoke-'))
const home = path.join(tmp, 'kreeya-home')
const repo = path.join(tmp, 'repo')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'README.md'), '# smoke\n', 'utf8')

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'ci',
  GIT_AUTHOR_EMAIL: 'ci@local',
  GIT_COMMITTER_NAME: 'ci',
  GIT_COMMITTER_EMAIL: 'ci@local',
}
execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore', env: gitEnv })
execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', env: gitEnv })
execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', env: gitEnv })

const server = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl-smoke-1',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'smoke-ok' }, finish_reason: null }],
      })}\n\n`,
    )
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl-smoke-1',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    console.error('Failed to bind mock LLM server')
    process.exit(1)
  }
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify(
      {
        $schema: CONFIG_SCHEMA_URL,
        rootServices: {
          classifierMode: 'shadow',
          providers: { openai: { baseUrl: `http://127.0.0.1:${addr.port}/v1` } },
        },
      },
      null,
      2,
    ),
    'utf8',
  )

  execFile(
    kreeyaBin,
    [
      '--embedded',
      '--socket',
      path.join(tmp, 'k.sock'),
      '--repo',
      repo,
      '--model',
      'openai/gpt-4.1',
      '--prompt',
      'Reply with smoke-ok',
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, KREEYA_HOME: home, OPENAI_API_KEY: 'sk-smoke-test-key' },
    },
    (err, stdout, stderr) => {
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
      if (err) {
        console.error('Smoke turn failed:', err.message)
        if (stderr) console.error(stderr)
        process.exit(1)
      }
      process.stdout.write(stdout)
      if (!stdout.includes('smoke-ok')) {
        console.error('Expected "smoke-ok" in stdout')
        process.exit(1)
      }
    },
  )
})
