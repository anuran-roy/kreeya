import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatHeaderSummary, KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent, SessionState } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'
import { DEFAULT_CLASSIFIER_MODE, formatResponsiveTopBar } from '../../packages/cli/src/tui/layout'

describe('Round 3 fixes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('Item 7: header summary and responsive top bar agree on classifier badge (default shadow)', () => {
    const sampleSession: SessionState = {
      sessionId: 'sess_cls',
      parentSessionId: null,
      rootSessionId: 'sess_cls',
      depth: 0,
      mode: 'root',
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/wt',
      scratchPath: '/tmp/scratch',
      status: 'idle',
      updatedAt: new Date().toISOString(),
      configGeneration: 1,
      configHash: 'abc',
      turnCount: 0,
      breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
      approvedSkills: [],
    }

    const headerDefault = formatHeaderSummary(sampleSession, 0, 0)
    const topBarDefault = formatResponsiveTopBar({
      sessionId: sampleSession.sessionId,
      status: sampleSession.status,
      netBlocked: true,
      activeSkillsCount: 0,
      pendingSkillsCount: 0,
      busy: false,
      width: 120,
    })

    expect(DEFAULT_CLASSIFIER_MODE).toBe('shadow')
    expect(headerDefault).toContain('cls:shadow')
    expect(topBarDefault).toContain('cls:shadow')

    for (const mode of ['shadow', 'enforce', 'off'] as const) {
      const h = formatHeaderSummary(sampleSession, 0, 0, { classifierMode: mode })
      const t = formatResponsiveTopBar({
        sessionId: sampleSession.sessionId,
        status: sampleSession.status,
        netBlocked: true,
        classifierMode: mode,
        activeSkillsCount: 0,
        pendingSkillsCount: 0,
        busy: false,
        width: 120,
      })
      expect(h).toContain(`cls:${mode}`)
      expect(t).toContain(`cls:${mode}`)
    }
  })

  it('Item 8: fresh repo shows untrusted in chrome and flips to trusted after /trust', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r3-item8-'))
    const repo = path.join(tmp, 'repo')
    const home = path.join(tmp, 'home')
    const sock = path.join(tmp, 'kreeyad.sock')
    await fs.mkdir(repo, { recursive: true })
    await fs.writeFile(path.join(repo, 'README.md'), '# test\n', 'utf8')
    await runHardenedGit(repo, ['init'])
    await runHardenedGit(repo, ['add', '.'])
    await runHardenedGit(repo, ['commit', '-m', 'init'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      socketPath: sock,
      repoRoot: repo,
      autoStartClassifier: false,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(tmp, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(sock)
    const session = await client.createSession(repo)
    const pushed: DaemonPushEvent[] = []
    const { initialSync, detach } = await client.attach(session.sessionId, (ev) => pushed.push(ev))
    cleanups.push(async () => detach())

    expect(initialSync.event).toBe('ui_state_sync')
    if (initialSync.event !== 'ui_state_sync') throw new Error('unexpected event')
    expect(initialSync.securitySummary.trusted).toBe(false)

    const barBefore = formatResponsiveTopBar({
      sessionId: session.sessionId,
      status: session.status,
      netBlocked: initialSync.securitySummary.netBlocked,
      trusted: initialSync.securitySummary.trusted,
      classifierMode: initialSync.securitySummary.classifierMode,
      activeSkillsCount: 0,
      pendingSkillsCount: 0,
      busy: false,
      width: 140,
    })
    expect(barBefore).toContain('untrusted')

    await client.slash(session.sessionId, '/trust')
    // Wait briefly for live push event
    await new Promise((r) => setTimeout(r, 50))
    const latestSync = [...pushed].reverse().find((e) => e.event === 'ui_state_sync')
    expect(latestSync?.event).toBe('ui_state_sync')
    if (!latestSync || latestSync.event !== 'ui_state_sync') throw new Error('missing ui_state_sync')
    expect(latestSync.securitySummary.trusted).toBe(true)

    const barAfter = formatResponsiveTopBar({
      sessionId: session.sessionId,
      status: session.status,
      netBlocked: latestSync.securitySummary.netBlocked,
      trusted: latestSync.securitySummary.trusted,
      classifierMode: latestSync.securitySummary.classifierMode,
      activeSkillsCount: 0,
      pendingSkillsCount: 0,
      busy: false,
      width: 140,
    })
    expect(barAfter).toContain('trusted')
    expect(barAfter).not.toContain('untrusted')
  })
})
