import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isFailedPromptOutput, parseCliArgs, runCli } from '../../packages/cli/src/bin'
import { KreeyaDaemon } from '@kreeya/daemon'
import { LlmRequest, LlmStreamEvent, ProviderAdapter } from '@kreeya/llm'

const SCRATCH_BASE = path.resolve(process.cwd(), '.scratch')

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createRealRepoWithRemote(root: string): Promise<{ repo: string; remote: string }> {
  const remote = path.join(root, 'origin.git')
  await fs.mkdir(remote, { recursive: true })
  git(remote, ['init', '--bare'])

  const repo = path.join(root, 'repo')
  await fs.mkdir(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repo, 'app.txt'), 'line 1\nline 2\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  git(repo, ['remote', 'add', 'origin', remote])
  git(repo, ['push', '-u', 'origin', 'main'])
  return { repo, remote }
}

class ScriptedMockAdapter implements ProviderAdapter {
  readonly id = 'mock-p4'
  private readonly responder: (req: LlmRequest, callIdx: number) => LlmStreamEvent[]
  private calls = 0

  constructor(responder: (req: LlmRequest, callIdx: number) => LlmStreamEvent[]) {
    this.responder = responder
  }

  async *stream(req: LlmRequest): AsyncIterable<LlmStreamEvent> {
    const idx = this.calls++
    for (const ev of this.responder(req, idx)) {
      yield ev
    }
  }
}

describe('Phase 4: Unattended Mode (--prompt with --trust, --yes-in-sandbox, --apply)', () => {
  const cleanupDirs: string[] = []
  const daemons: KreeyaDaemon[] = []
  const prevExitCode = process.exitCode

  afterEach(async () => {
    process.exitCode = prevExitCode
    for (const d of daemons.splice(0)) await d.stop().catch(() => {})
    for (const dir of cleanupDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('parses --trust, --yes-in-sandbox, --apply and rejects them without --prompt', async () => {
    const parsed = parseCliArgs([
      '--prompt',
      'hello',
      '--trust',
      '--yes-in-sandbox',
      '--apply',
    ])
    expect(parsed.prompt).toBe('hello')
    expect(parsed.trust).toBe(true)
    expect(parsed.yesInSandbox).toBe(true)
    expect(parsed.apply).toBe(true)

    await expect(runCli(['--trust'])).rejects.toThrow(/--prompt/i)
    await expect(runCli(['--yes-in-sandbox'])).rejects.toThrow(/--prompt/i)
    await expect(runCli(['--apply'])).rejects.toThrow(/--prompt/i)
  })

  it('--trust trusts repo for the run only without saving trusted-repos.json; --yes-in-sandbox skips approvals while keeping nono sandbox and hardDeny; --apply applies changes and exits non-zero on conflict', async () => {
    await fs.mkdir(SCRATCH_BASE, { recursive: true })
    const root = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-p4-'))
    cleanupDirs.push(root)
    const kreeyaHome = path.join(root, 'home')
    const socketPath = path.join(kreeyaHome, 'run', 'kreeyad.sock')
    const { repo } = await createRealRepoWithRemote(root)

    // Configure hardDeny rule + classifierMode=off (so shell commands normally require approval)
    await fs.mkdir(kreeyaHome, { recursive: true })
    await fs.writeFile(
      path.join(kreeyaHome, 'config.json'),
      JSON.stringify({
        security: {
          hardDeny: ['\\bFORBIDDEN_CMD\\b'],
        },
        preferences: {
          model: 'mock-p4/test-model',
        },
        rootServices: {
          classifierMode: 'off',
        },
      }),
      'utf8',
    )

    let lastToolOutputs: string[] = []
    const daemon = new KreeyaDaemon({
      kreeyaHome,
      socketPath,
      repoRoot: repo,
      enableReviewWorkflow: false,
      autoStartClassifier: false,
    })
    daemons.push(daemon)

    const adapter = new ScriptedMockAdapter((req, idx) => {
      // Record tool outputs from previous round
      for (const m of req.messages) {
        if (m.role === 'tool_result') {
          lastToolOutputs.push(`${m.name}:${m.isError ? 'err' : 'ok'}:${m.output}`)
        }
      }
      const userText = req.messages
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : ''))
        .join('\n')

      if (userText.includes('TEST_SANDBOX_AND_APPLY') && idx === 0) {
        return [
          {
            type: 'tool_call_complete',
            id: 'tc_write',
            name: 'write_file',
            input: { path: 'created.txt', content: 'from unattended run\n' },
          },
          {
            type: 'tool_call_complete',
            id: 'tc_shell_ok',
            name: 'run_shell',
            input: { command: 'echo SANDBOX_RAN_OK' },
          },
          {
            type: 'tool_call_complete',
            id: 'tc_shell_deny',
            name: 'run_shell',
            input: { command: 'echo FORBIDDEN_CMD' },
          },
          {
            type: 'tool_call_complete',
            id: 'tc_shell_escape',
            name: 'run_shell',
            input: { command: 'touch /tmp/kreeya-p4-should-fail' },
          },
          {
            type: 'done',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0 },
          },
        ]
      }
      return [
        { type: 'text_delta', text: 'Completed unattended task.' },
        {
          type: 'done',
          stopReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
        },
      ]
    })
    daemon.llm.registerAdapter(adapter)
    daemon.llm.registerModel({
      id: 'mock-p4/test-model',
      provider: 'mock-p4',
      api: 'openai-completions',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 0, output: 0 },
    })
    await daemon.start()

    // 1. Run unattended with --prompt --trust --yes-in-sandbox --apply
    process.exitCode = 0
    await runCli([
      '--repo',
      repo,
      '--socket',
      socketPath,
      '--prompt',
      'TEST_SANDBOX_AND_APPLY',
      '--trust',
      '--yes-in-sandbox',
      '--apply',
    ])
    expect(process.exitCode).toBe(0)

    // Verify --trust saved NOTHING to trusted-repos.json
    const trustedJsonExists = await fs
      .stat(path.join(kreeyaHome, 'trusted-repos.json'))
      .then(() => true)
      .catch(() => false)
    expect(trustedJsonExists).toBe(false)
    expect(await daemon.config.isTrustedRepo(repo)).toBe(false)

    // Verify --yes-in-sandbox ran normal shell inside nono, still enforced hardDeny, and still blocked /tmp
    expect(lastToolOutputs.some((o) => o.includes('SANDBOX_RAN_OK'))).toBe(true)
    expect(lastToolOutputs.some((o) => o.includes('hardDeny'))).toBe(true)
    const tmpEscaped = await fs
      .stat('/tmp/kreeya-p4-should-fail')
      .then(() => true)
      .catch(() => false)
    expect(tmpEscaped).toBe(false)

    // Verify --apply wrote created.txt into the real repo
    const applied = await fs.readFile(path.join(repo, 'created.txt'), 'utf8')
    expect(applied).toBe('from unattended run\n')

    // 2. /push stays unavailable even with --trust --yes-in-sandbox and exits non-zero
    process.exitCode = 0
    await runCli([
      '--repo',
      repo,
      '--socket',
      socketPath,
      '--prompt',
      '/push',
      '--trust',
      '--yes-in-sandbox',
    ])
    expect(process.exitCode).toBe(1)

    // 3. Unattended run without --trust on an untrusted repo refuses shell and exits non-zero
    process.exitCode = 0
    await runCli([
      '--repo',
      repo,
      '--socket',
      socketPath,
      '--prompt',
      '!echo hi',
    ])
    expect(process.exitCode).toBe(1)

    // 4. --apply exits non-zero if applying fails (untracked file conflict in main repo)
    await fs.writeFile(path.join(repo, 'conflict.txt'), 'host version\n', 'utf8')
    const conflictSession = await daemon.createSession(repo, undefined, undefined, {
      ephemeralTrust: true,
    })
    await conflictSession.tools.writeFile('conflict.txt', 'agent version\n')
    const applyOut = await daemon.commands.execute('/apply', conflictSession)
    expect(isFailedPromptOutput(applyOut.output ?? '')).toBe(true)
  })
})
