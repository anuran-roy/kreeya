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
})
