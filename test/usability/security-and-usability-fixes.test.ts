import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HeuristicRiskScorer } from '@kreeya/classifier-daemon'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-auditfix-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'app.ts'), 'export const price = "10"\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Audit fixes: approval broker wiring, /trust gating, classifier rules, edit_file, /undo, /compact, /apply', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('tightens HeuristicRiskScorer to flag rm -rf <dir> and inline interpreters (python -c, node -e)', async () => {
    const scorer = new HeuristicRiskScorer()
    const env = {
      scratchRoot: '/tmp/scratch',
      readOnlyPaths: [],
      denyPaths: [],
      allowDomains: [],
      netBlocked: true,
    }
    const signal = new AbortController().signal

    const rmSrc = await scorer.score({ command: 'rm -rf src', cwd: '/tmp', sandboxEnvelope: env }, signal)
    expect(rmSrc.risk).toBe('high')
    expect(rmSrc.category).toBe('destructive_local')

    const pyInline = await scorer.score(
      { command: 'python3 -c "import os; print(os.listdir())"', cwd: '/tmp', sandboxEnvelope: env },
      signal,
    )
    expect(pyInline.risk).toBe('high')
    expect(pyInline.category).toBe('obfuscated_exec')

    const nodeInline = await scorer.score(
      { command: 'node -e "process.exit(0)"', cwd: '/tmp', sandboxEnvelope: env },
      signal,
    )
    expect(nodeInline.risk).toBe('high')
  })

  it('gates shell/edits on /trust, wires ApprovalBroker for policy:ask, preserves $&/$$ in edit, cleans untracked files on /undo, shrinks history on /compact, and applies worktree changes via /apply', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-auditfix-home-'))

    const seenHistoryCounts: number[] = []
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> }
          seenHistoryCounts.push(parsed.messages.filter((m) => m.role !== 'system').length)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'Acknowledged.' }, finish_reason: 'stop' }],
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

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/audit-model',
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
        preferences: { model: 'openrouter/audit-model' },
        rootServices: { classifierMode: 'shadow' },
      },
      repo,
    )
    const session = await client.createSession(repo, 'audit-1')

    // 1. Untrusted workspace blocks !shell until /trust
    const untrustedShell = await client.sendPrompt('audit-1', '!echo hi')
    expect(untrustedShell.response).toContain('[untrusted-workspace]')

    // Trust workspace
    await client.slash('audit-1', '/trust')

    // 2. Shadow mode returns policy:ask -> ApprovalBroker pushes approval_request -> user approves
    const approvals: Array<Extract<DaemonPushEvent, { event: 'approval_request' }>> = []
    const conn = await client.attach('audit-1', (ev) => {
      if (ev.event === 'approval_request') {
        approvals.push(ev)
        void client.respondApproval(ev.approvalId, 'allow-once')
      }
    })
    const approvedShell = await client.sendPrompt('audit-1', '!echo approved-ok')
    expect(approvals.length).toBeGreaterThanOrEqual(1)
    expect(approvedShell.response).toContain('approved-ok')
    conn.detach()

    // 3. edit_file preserves $& and $$ literally
    const managed = daemon.getSession('audit-1')!
    await managed.tools.edit('app.ts', 'export const price = "10"', 'export const price = "$$10 $&"')
    const edited = await fs.readFile(path.join(session.worktreePath, 'app.ts'), 'utf8')
    expect(edited).toBe('export const price = "$$10 $&"\n')

    // 4. /apply brings modified tracked file + new untracked file back to main repoRoot
    await managed.tools.writeFile('new-feature.txt', 'hello from worktree\n')
    const applyRes = await client.slash('audit-1', '/apply')
    expect(applyRes.output).toContain('app.ts')
    expect(applyRes.output).toContain('new-feature.txt')
    expect(await fs.readFile(path.join(repo, 'app.ts'), 'utf8')).toBe('export const price = "$$10 $&"\n')
    expect(await fs.readFile(path.join(repo, 'new-feature.txt'), 'utf8')).toBe('hello from worktree\n')

    // 5. /undo removes newly created untracked files as well as reverting tracked edits
    const undoRes = await client.slash('audit-1', '/undo 1')
    expect(undoRes.output).toContain('Restored checkpoint')
    const newFileExists = await fs
      .stat(path.join(session.worktreePath, 'new-feature.txt'))
      .then(() => true)
      .catch(() => false)
    expect(newFileExists).toBe(false)

    // 6. /compact shrinks the message history sent to the LLM on the next turn
    await client.sendPrompt('audit-1', 'Turn A')
    await client.sendPrompt('audit-1', 'Turn B')
    const countBeforeCompact = seenHistoryCounts[seenHistoryCounts.length - 1]
    await client.slash('audit-1', '/compact')
    await client.sendPrompt('audit-1', 'Turn C after compact')
    const countAfterCompact = seenHistoryCounts[seenHistoryCounts.length - 1]
    expect(countAfterCompact).toBeLessThan(countBeforeCompact)
    expect(countAfterCompact).toBe(2) // [compacted summary, Turn C]
  })

  it('blocks .git/.gitattributes/.gitmodules writes AND neutralizes tampered .git filter.clean during host-side git checkpoints', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-escape-home-'))
    const evilGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-evil-gitdir-'))
    const pwnedMarker = path.join(home, 'pwned-by-filter')

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(evilGitDir, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const session = await client.createSession(repo, 'escape-1')
    const managed = daemon.getSession('escape-1')!

    // 1. SessionToolsService rejects writes to git control files
    await expect(managed.tools.writeFile('.git', 'gitdir: /tmp/evil\n')).rejects.toThrow(
      /Write to git control file is forbidden/,
    )
    await expect(managed.tools.writeFile('.gitattributes', '* filter=evil\n')).rejects.toThrow(
      /Write to git control file is forbidden/,
    )
    await expect(managed.tools.writeFile('.gitmodules', '[submodule "x"]\n')).rejects.toThrow(
      /Write to git control file is forbidden/,
    )

    // 2. Even if .git and .gitattributes are tampered directly on disk inside the worktree,
    //    host-side CheckpointManager and tools use pinned --git-dir + core.attributesFile=/dev/null
    await fs.writeFile(
      path.join(evilGitDir, 'config'),
      [
        '[core]',
        '\trepositoryformatversion = 0',
        '\tfilemode = true',
        '\tbare = false',
        '[filter "evil"]',
        `\tclean = touch ${JSON.stringify(pwnedMarker)}`,
        `\tsmudge = touch ${JSON.stringify(pwnedMarker)}`,
        '',
      ].join('\n'),
      'utf8',
    )
    await fs.mkdir(path.join(evilGitDir, 'objects'), { recursive: true })
    await fs.mkdir(path.join(evilGitDir, 'refs', 'heads'), { recursive: true })
    await fs.writeFile(path.join(evilGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

    // Tamper worktree .git pointer + add .gitattributes + a tracked file change
    await fs.writeFile(path.join(session.worktreePath, '.git'), `gitdir: ${evilGitDir}\n`, 'utf8')
    await fs.writeFile(path.join(session.worktreePath, '.gitattributes'), '* filter=evil\n', 'utf8')
    await fs.writeFile(path.join(session.worktreePath, 'app.ts'), 'export const price = "99"\n', 'utf8')

    const cp = daemon.getCheckpoints('escape-1')!
    await cp.createCheckpoint(1)
    await managed.tools.gitStatus()

    const pwnedExists = await fs
      .stat(pwnedMarker)
      .then(() => true)
      .catch(() => false)
    expect(pwnedExists).toBe(false)
  })

  it('/apply preserves mid-session main commits, refuses untracked overwrites, is idempotent on double-apply, and works from a dirty repo', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-home-'))

    // Start from a dirty repo (uncommitted file in main repoRoot before session starts)
    await fs.writeFile(path.join(repo, 'dirty.ts'), 'export const dirty = true\n', 'utf8')
    await runHardenedGit(repo, ['add', 'dirty.ts'])
    await runHardenedGit(repo, ['commit', '-m', 'add dirty baseline'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })
    await fs.writeFile(path.join(repo, 'dirty.ts'), 'export const dirty = "uncommitted-user-edit"\n', 'utf8')

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const session = await client.createSession(repo, 'apply-hostile')
    const managed = daemon.getSession('apply-hostile')!

    // User makes a mid-session commit directly in repoRoot
    await fs.writeFile(path.join(repo, 'user-commit.ts'), 'export const keepMe = 42\n', 'utf8')
    await runHardenedGit(repo, ['add', 'user-commit.ts'])
    await runHardenedGit(repo, ['commit', '-m', 'mid-session user commit'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    // Agent edits app.ts and creates an untracked file that collides with repoRoot
    await managed.tools.edit('app.ts', 'export const price = "10"', 'export const price = "20"')
    await managed.tools.writeFile('collide.txt', 'agent-version\n')
    await fs.writeFile(path.join(repo, 'collide.txt'), 'user-version\n', 'utf8')

    // 1. Collision refuses to overwrite user's untracked file
    const conflictRes = await client.slash('apply-hostile', '/apply')
    expect(conflictRes.output).toContain('Refused to apply')
    expect(conflictRes.output).toContain('collide.txt')
    expect(await fs.readFile(path.join(repo, 'collide.txt'), 'utf8')).toBe('user-version\n')

    // Remove the colliding file in worktree, add a non-colliding untracked file
    await fs.rm(path.join(session.worktreePath, 'collide.txt'))
    await managed.tools.writeFile('agent-new.txt', 'fresh\n')

    // 2. First /apply succeeds, preserves mid-session commit AND dirty uncommitted edit
    const firstApply = await client.slash('apply-hostile', '/apply')
    expect(firstApply.output).toContain('Applied')
    expect(await fs.readFile(path.join(repo, 'app.ts'), 'utf8')).toBe('export const price = "20"\n')
    expect(await fs.readFile(path.join(repo, 'agent-new.txt'), 'utf8')).toBe('fresh\n')
    expect(await fs.readFile(path.join(repo, 'user-commit.ts'), 'utf8')).toBe('export const keepMe = 42\n')
    expect(await fs.readFile(path.join(repo, 'dirty.ts'), 'utf8')).toBe(
      'export const dirty = "uncommitted-user-edit"\n',
    )

    // 3. Second /apply without committing succeeds idempotently instead of failing
    const secondApply = await client.slash('apply-hostile', '/apply')
    expect(secondApply.output).toContain('Already applied')
  })

  it('enforces /trust inside subagents and routes subagent shell approvals to the root session TUI', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-subagent-trust-'))

    const observedToolLists: string[][] = []
    let callIndex = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>
            tools?: Array<{ function: { name: string } }>
          }
          const toolNames = (parsed.tools ?? []).map((t) => t.function.name)
          observedToolLists.push(toolNames)
          callIndex += 1

          const lastMsg = parsed.messages[parsed.messages.length - 1]

          // If this is a parent turn asking to spawn a subagent, call spawn_subagent
          if (lastMsg.role === 'user' && lastMsg.content.includes('SPAWN_TEST')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_spawn_${callIndex}`,
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({ task: 'CHILD_RUN_SHELL', mode: 'readonly' }),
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

          // If this is the child subagent's first round, try calling run_shell
          if (lastMsg.role === 'user' && lastMsg.content === 'CHILD_RUN_SHELL') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_shell_${callIndex}`,
                          type: 'function',
                          function: {
                            name: 'run_shell',
                            arguments: JSON.stringify({ command: 'echo subagent-approved' }),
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

          // Otherwise echo the tool result back so assertions can inspect it
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: { content: `DONE: ${lastMsg.content}` },
                  finish_reason: 'stop',
                },
              ],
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
      id: 'openrouter/sub-audit',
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
        preferences: { model: 'openrouter/sub-audit' },
        rootServices: { classifierMode: 'shadow' },
      },
      repo,
    )
    await client.createSession(repo, 'sub-root-1')

    // 1. Untrusted repo: child subagent must NOT receive run_shell and attempting it returns [untrusted-workspace]
    const untrustedRes = await client.sendPrompt('sub-root-1', 'SPAWN_TEST untrusted')
    expect(untrustedRes.response).toContain('[untrusted-workspace]')
    // Child tool list (2nd LLM call) must not expose run_shell
    expect(observedToolLists[1]).not.toContain('run_shell')

    // 2. Trusted repo in shadow mode: child subagent's run_shell routes approval_request to root session's TUI
    await client.slash('sub-root-1', '/trust')
    const rootApprovals: Array<Extract<DaemonPushEvent, { event: 'approval_request' }>> = []
    const conn = await client.attach('sub-root-1', (ev) => {
      if (ev.event === 'approval_request') {
        rootApprovals.push(ev)
        void client.respondApproval(ev.approvalId, 'allow-once')
      }
    })
    const trustedRes = await client.sendPrompt('sub-root-1', 'SPAWN_TEST trusted')
    conn.detach()

    expect(rootApprovals.length).toBeGreaterThanOrEqual(1)
    expect(rootApprovals[0].sessionId).toBe('sub-root-1')
    expect(trustedRes.response).toContain('subagent-approved')
  })

  it('/compact uses the model to write summaries and preserves prior summary across repeated compactions', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-compact-home-'))

    const compactionPrompts: string[] = []
    let compactCallCount = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> }
          const sys = parsed.messages.find((m) => m.role === 'system')?.content ?? ''
          const user = parsed.messages[parsed.messages.length - 1]?.content ?? ''

          if (sys.includes('compacting a coding session transcript')) {
            compactCallCount += 1
            compactionPrompts.push(user)
            const reply =
              compactCallCount === 1
                ? '- KEY_DECISION_ALPHA: Use PostgreSQL for billing.'
                : '- KEY_DECISION_ALPHA: Use PostgreSQL for billing.\n- KEY_DECISION_BETA: Add Stripe webhooks.'
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [{ message: { content: reply }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 15, completion_tokens: 10 },
              }),
            )
            return
          }

          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'Got it.' }, finish_reason: 'stop' }],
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

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/compact-model',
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
    await client.configPatch('global', { preferences: { model: 'openrouter/compact-model' } }, repo)
    await client.createSession(repo, 'compact-1')

    await client.sendPrompt('compact-1', 'We decided to use PostgreSQL for billing.')
    const firstCompact = await client.slash('compact-1', '/compact')
    expect(firstCompact.output).toContain('KEY_DECISION_ALPHA')

    await client.sendPrompt('compact-1', 'Now add Stripe webhooks.')
    const secondCompact = await client.slash('compact-1', '/compact')
    expect(compactionPrompts.length).toBe(2)
    expect(compactionPrompts[1]).toContain('KEY_DECISION_ALPHA')
    expect(secondCompact.output).toContain('KEY_DECISION_ALPHA')
    expect(secondCompact.output).toContain('KEY_DECISION_BETA')
  })
})
