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

function createPushCollector() {
  const events: DaemonPushEvent[] = []
  const waiters: Array<{
    predicate: (ev: DaemonPushEvent) => boolean
    resolve: (ev: DaemonPushEvent) => void
  }> = []

  const onPush = (ev: DaemonPushEvent) => {
    events.push(ev)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].predicate(ev)) {
        const [waiter] = waiters.splice(i, 1)
        waiter.resolve(ev)
      }
    }
  }

  const waitFor = (
    predicate: (ev: DaemonPushEvent) => boolean,
    timeoutMs = 2_000,
  ): Promise<DaemonPushEvent> => {
    const existing = events.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === onMatch)
        if (idx !== -1) waiters.splice(idx, 1)
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for expected push event`))
      }, timeoutMs)
      const onMatch = (ev: DaemonPushEvent) => {
        clearTimeout(timer)
        resolve(ev)
      }
      waiters.push({ predicate, resolve: onMatch })
    })
  }

  return { events, onPush, waitFor }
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

    const pushes = createPushCollector()
    const conn = await client.attach(session.sessionId, pushes.onPush)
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

    const reqEvent = await pushes.waitFor(
      (ev) => ev.event === 'approval_request' && ev.approvalId === outcome.approvalId,
    )
    const resEvent = await pushes.waitFor(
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
    await pushes.waitFor(
      (ev) => ev.event === 'approval_request' && ev.command === 'git push --force',
    )
    ac.abort()
    const abortOutcome = await abortPromise
    expect(abortOutcome.decision).toBe('deny-once')
    expect(abortOutcome.denialReason).toBe('aborted')

    const abortResEvent = await pushes.waitFor(
      (ev) => ev.event === 'approval_resolved' && ev.approvalId === abortOutcome.approvalId,
    )
    expect(abortResEvent).toEqual({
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

    const pushes = createPushCollector()
    const conn = await client.attach(session.sessionId, pushes.onPush)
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

    const resEvent = await pushes.waitFor(
      (ev) => ev.event === 'question_resolved' && ev.questionId === answer.questionId,
    )
    expect(resEvent).toEqual({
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
