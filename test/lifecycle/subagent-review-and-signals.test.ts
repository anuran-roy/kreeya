import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dispatchCliInput, formatHeaderSummary, formatSidebarContent, KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { spawnSubagent } from '@kreeya/subagent'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-life-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Lifecycle: sub-agents, opt-in review cycle, ControlBus signals, rehydration & CLI IPC', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('enforces sub-agent depth limit, readonly tool stripping, and opt-in review cycle rules', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-life-home-'))
    let reviewerCalls = 0
    let capturedReviewerPrompt = ''

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      enableReviewWorkflow: true,
      reviewRunners: {
        coderRunner: async (rt) => {
          const filePath = path.join(rt.childCtx.workspace.paths.worktreePath, 'app.txt')
          const round1 = !rt.spec.task.includes('Fix these blocking')
          if (round1) {
            await fs.writeFile(filePath, 'FAIL_VERIFY\n', 'utf8')
          } else if (rt.spec.task.includes('Verification command failed')) {
            await fs.writeFile(filePath, 'PASS_VERIFY_WITH_BUG\n', 'utf8')
          } else {
            await fs.writeFile(filePath, 'PASS_VERIFY_FIXED\n', 'utf8')
          }
          return { finalOutput: 'coder secret reasoning trace that reviewer must never see' }
        },
        reviewerRunner: async (rt) => {
          reviewerCalls += 1
          capturedReviewerPrompt = rt.spec.task
          // Readonly reviewer must NOT have edit tool
          await expect(rt.childCtx.tools.edit('app.txt', 'a', 'b')).rejects.toThrow(/readonly/)

          if (reviewerCalls === 1) {
            // Even with verdict:'approve', a blocker finding MUST trigger another round
            return {
              finalOutput: JSON.stringify({
                verdict: 'approve',
                findings: [
                  {
                    id: 'f-1',
                    severity: 'blocker',
                    file: 'app.txt',
                    line: 1,
                    issue: 'Still contains BUG marker',
                    reproOrEvidence: 'PASS_VERIFY_WITH_BUG',
                  },
                ],
                summary: 'Needs fix',
              }),
            }
          }

          return {
            finalOutput: JSON.stringify({
              verdict: 'approve',
              findings: [],
              summary: 'Looks good',
            }),
          }
        },
      },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const session = await daemon.createSession(repo, 'root-1')

    // 1. Standard turn bypasses runReviewCycle completely
    const turn = await session.runTurn('Hello standard turn')
    expect(turn.turn).toBe(1)
    expect(reviewerCalls).toBe(0)

    // 2. Recursion past maxSubagentDepth (default 1) throws
    await expect(
      spawnSubagent(
        session.sessionCtx,
        { sessionId: 'sub-a', rootSessionId: 'root-1', depth: 1 },
        KreeyaConfigSchema.parse({}),
        { mode: 'readonly', task: 'too deep' },
        session.policy.createRootBreakerBridge(),
        new Set(),
      ),
    ).rejects.toThrow(/depth limit/)

    // 3. Opt-in review cycle:
    //    Round 1: verifyCommand fails -> reviewer NOT called
    //    Round 2: verifyCommand passes -> reviewer returns approve + blocker -> triggers Round 3
    //    Round 3: verifyCommand passes -> reviewer approves cleanly
    const outcome = await session.runReviewCycle({
      task: 'Update app.txt cleanly',
      acceptanceCriteria: ['Must pass verifyCommand'],
      verifyCommand: 'grep -q PASS_VERIFY app.txt',
      maxRounds: 3,
    })

    expect(outcome.status).toBe('approved')
    expect(outcome.rounds).toBe(3)
    expect(reviewerCalls).toBe(2) // Skipped on Round 1 verify failure!
    expect(capturedReviewerPrompt).toContain('<candidate_diff trust="untrusted"')
    expect(capturedReviewerPrompt).not.toContain('coder secret reasoning trace')

    // Frozen snapshot ref exists in repo git refs
    const { stdout: refs } = await runHardenedGit(repo, ['for-each-ref', 'refs/kreeya/sessions/'])
    expect(refs).toContain('round-3')
  })

  it('handles config error/info/critical signals, logs turn_interrupted, rehydrates on restart, and serves CLI IPC', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sig-home-'))
    const alerts: Array<{ level: string; reason: string }> = []

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
    })
    daemon.rootCtx.on('control/alert', (sig) => {
      alerts.push(sig)
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    expect(await client.ping()).toBe(true)

    const created = await client.createSession(repo, 'ipc-1')
    expect(created.sessionId).toBe('ipc-1')

    // CLI slash command & OpenTUI chrome formatting
    const statusRes = await dispatchCliInput(client, 'ipc-1', '/status')
    expect(statusRes.output).toContain('Session: ipc-1')
    expect(formatHeaderSummary(created, 0, 0)).toContain('session:ipc-1')
    expect(
      formatSidebarContent({
        session: created,
        activeSkills: [],
        pendingSkills: [],
        transcript: [],
      }),
    ).toContain('sandbox: nono (--block-net)')

    // Invalid JSON -> error alert, session keeps running
    await fs.writeFile(path.join(home, 'config.json'), '{ bad json', 'utf8')
    const badReload = await daemon.reloadConfig()
    expect(badReload.ok).toBe(false)
    expect(alerts.some((a) => a.level === 'error')).toBe(true)

    // Model change -> info signal, picked up on next turn
    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({ preferences: { model: 'claude-next' } }),
      'utf8',
    )
    const infoReload = await daemon.reloadConfig()
    expect(infoReload.ok).toBe(true)
    expect(infoReload.signal.level).toBe('info')

    const turnRes = await client.sendPrompt('ipc-1', 'hello')
    expect(turnRes.response).toContain('model=claude-next')

    // New hardDeny -> critical signal, logs turn_interrupted
    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({
        preferences: { model: 'claude-next' },
        security: { hardDeny: ['evil-cmd'] },
      }),
      'utf8',
    )
    const critReload = await daemon.reloadConfig()
    expect(critReload.signal.level).toBe('critical')

    const session = daemon.getSession('ipc-1')!
    const events = await session.store.readEvents()
    expect(events.some((e) => e.type === 'turn_interrupted')).toBe(true)

    // Restart daemon -> rehydrates ipc-1 cleanly
    await daemon.stop()
    const daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon2.start()
    cleanups.push(async () => {
      await daemon2.stop()
    })

    const rehydrated = daemon2.getSession('ipc-1')
    expect(rehydrated).toBeDefined()
    expect(rehydrated?.getState().turnCount).toBe(1)
  })
})
