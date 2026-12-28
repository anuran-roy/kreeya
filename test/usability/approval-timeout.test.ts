import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isStaleApprovalError, isStaleQuestionError, KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-appr-timeout-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Approval & question timeout resolution pushes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('pushes approval_resolved to attached clients when an approval times out or is aborted, and returns APPROVAL_NOT_FOUND on late response', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-appr-timeout-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      autoStartClassifier: false,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const session = await client.createSession(repo, 'sess-timeout')

    const pushed: DaemonPushEvent[] = []
    const conn = await client.attach(session.sessionId, (ev) => {
      pushed.push(ev)
    })
    cleanups.push(async () => {
      conn.detach()
    })

    // Trigger an approval with a short timeout
    const outcome = await daemon.approvalBroker.requestApproval({
      sessionId: session.sessionId,
      tool: 'run_shell',
      command: 'rm -rf dist',
      reason: 'destructive command',
      timeoutMs: 80,
    })

    expect(outcome.decision).toBe('deny-once')
    expect(outcome.denialReason).toBe('timeout')

    // Wait briefly for the push line to arrive over the socket
    await new Promise((r) => setTimeout(r, 40))

    const reqEvent = pushed.find(
      (ev) => ev.event === 'approval_request' && ev.approvalId === outcome.approvalId,
    )
    const resEvent = pushed.find(
      (ev) => ev.event === 'approval_resolved' && ev.approvalId === outcome.approvalId,
    )
    expect(reqEvent).toBeDefined()
    expect(resEvent).toEqual({
      event: 'approval_resolved',
      approvalId: outcome.approvalId,
      sessionId: session.sessionId,
      decision: 'deny-once',
      denialReason: 'timeout',
    })

    // Late response (race condition) must fail with APPROVAL_NOT_FOUND so the TUI closes the dialog
    let lateErr: unknown = null
    try {
      await client.respondApproval(outcome.approvalId, 'allow-once')
    } catch (err) {
      lateErr = err
    }
    expect(lateErr).toBeInstanceOf(Error)
    expect((lateErr as Error & { code?: string }).code).toBe('APPROVAL_NOT_FOUND')
    expect(isStaleApprovalError(lateErr)).toBe(true)

    // Abort also emits approval_resolved
    const ac = new AbortController()
    const abortPromise = daemon.approvalBroker.requestApproval({
      sessionId: session.sessionId,
      tool: 'run_shell',
      command: 'git push --force',
      reason: 'force push',
      signal: ac.signal,
      timeoutMs: 10_000,
    })
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    const abortOutcome = await abortPromise
    expect(abortOutcome.decision).toBe('deny-once')
    expect(abortOutcome.denialReason).toBe('aborted')

    await new Promise((r) => setTimeout(r, 40))
    expect(
      pushed.find(
        (ev) => ev.event === 'approval_resolved' && ev.approvalId === abortOutcome.approvalId,
      ),
    ).toEqual({
      event: 'approval_resolved',
      approvalId: abortOutcome.approvalId,
      sessionId: session.sessionId,
      decision: 'deny-once',
      denialReason: 'aborted',
    })
  })

  it('pushes question_resolved to attached clients when a question times out and returns QUESTION_NOT_FOUND on late response', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-q-timeout-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      autoStartClassifier: false,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const session = await client.createSession(repo, 'sess-q-timeout')

    const pushed: DaemonPushEvent[] = []
    const conn = await client.attach(session.sessionId, (ev) => {
      pushed.push(ev)
    })
    cleanups.push(async () => {
      conn.detach()
    })

    const answer = await daemon.questionBroker.askUser({
      sessionId: session.sessionId,
      question: 'Pick a branch',
      options: ['main', 'dev'],
      timeoutMs: 80,
    })

    expect(answer.cancelled).toBe(true)
    expect(answer.cancelReason).toBe('timeout')

    await new Promise((r) => setTimeout(r, 40))

    expect(
      pushed.find((ev) => ev.event === 'question_resolved' && ev.questionId === answer.questionId),
    ).toEqual({
      event: 'question_resolved',
      questionId: answer.questionId,
      sessionId: session.sessionId,
      cancelled: true,
      cancelReason: 'timeout',
    })

    let lateErr: unknown = null
    try {
      await client.respondQuestion({
        questionId: answer.questionId,
        selectedOptions: ['main'],
        cancelled: false,
      })
    } catch (err) {
      lateErr = err
    }
    expect(lateErr).toBeInstanceOf(Error)
    expect((lateErr as Error & { code?: string }).code).toBe('QUESTION_NOT_FOUND')
    expect(isStaleQuestionError(lateErr)).toBe(true)
  })
})
