import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatResumeHint, KreeyaIpcClient, parseCliArgs } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-resume-git-'))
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

describe('Session resume (--resume, /resume, and exit resume banner)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('parses --resume and -r CLI flags and formats the exit resume hint', () => {
    expect(parseCliArgs(['--resume', 'sess_abc123']).resumeSessionId).toBe('sess_abc123')
    expect(parseCliArgs(['-r', 'sess_xyz789']).resumeSessionId).toBe('sess_xyz789')
    expect(parseCliArgs([]).resumeSessionId).toBeUndefined()

    const hint = formatResumeHint('sess_abc123')
    expect(hint).toContain('Session saved (sess_abc123).')
    expect(hint).toContain('kreeya --resume sess_abc123')
  })

  it('resumes a closed session after daemon restart, restores transcript, and re-provisions worktree', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-resume-home-'))
    const turnHandler = async (ctx: { prompt: string }) => `Reply to: ${ctx.prompt}`

    const daemon1 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, turnHandler })
    await daemon1.start()

    const client1 = new KreeyaIpcClient(daemon1.socketPath)
    const created = await client1.createSession(repo, 'resume-e2e-1')
    const turn1 = await client1.sendPrompt('resume-e2e-1', 'Remember my favorite color is cyan')
    expect(turn1.response).toBe('Reply to: Remember my favorite color is cyan')
    expect(turn1.turn).toBe(1)

    // Close the session (tears down worktree) and stop the daemon
    await client1.closeSession('resume-e2e-1')
    await daemon1.stop()

    // Start a fresh daemon pointing at the same home directory
    const daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, turnHandler })
    await daemon2.start()
    cleanups.push(async () => {
      await daemon2.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client2 = new KreeyaIpcClient(daemon2.socketPath)
    const resumed = await client2.resumeSession('resume-e2e-1')

    expect(resumed.state.sessionId).toBe('resume-e2e-1')
    expect(resumed.state.status).toBe('idle')
    expect(resumed.state.turnCount).toBe(1)
    expect(resumed.tamperedSkills).toEqual([])
    expect(resumed.transcript).toEqual([
      { role: 'user', text: 'Remember my favorite color is cyan' },
      { role: 'assistant', text: 'Reply to: Remember my favorite color is cyan' },
    ])

    // Worktree must exist on disk after resume
    const stat = await fs.stat(resumed.state.worktreePath)
    expect(stat.isDirectory()).toBe(true)

    // Continuing the resumed session increments turn cleanly
    const turn2 = await client2.sendPrompt('resume-e2e-1', 'What did I say?')
    expect(turn2.turn).toBe(2)
    expect(turn2.response).toBe('Reply to: What did I say?')

    // /resume slash command also works
    const cmdRes = await client2.slash('resume-e2e-1', '/resume resume-e2e-1')
    expect(cmdRes.output).toContain('Resumed session resume-e2e-1')
    expect(created.sessionId).toBe('resume-e2e-1')
  })
})
