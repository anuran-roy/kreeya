import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  dispatchCliInput,
  formatResumeHint,
  KreeyaIpcClient,
  parseCliArgs,
  SessionsModalController,
} from '@kreeya/cli'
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
    expect(hint).toContain('Resume session using kreeya --resume sess_abc123')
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

    const storedEvents = (
      await fs.readFile(path.join(home, 'sessions', 'resume-e2e-1', 'events.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; ts?: string; startedAt?: string })
    const storedUser = storedEvents.find((e) => e.type === 'user_message')
    const storedAssistant = storedEvents.find((e) => e.type === 'assistant_message')
    expect(storedUser?.ts).toBeTruthy()
    expect(storedAssistant?.ts).toBeTruthy()

    expect(resumed.state.sessionId).toBe('resume-e2e-1')
    expect(resumed.state.status).toBe('idle')
    expect(resumed.state.turnCount).toBe(1)
    expect(resumed.tamperedSkills).toEqual([])
    expect(resumed.transcript).toEqual([
      { role: 'user', text: 'Remember my favorite color is cyan', ts: storedUser!.ts },
      {
        role: 'assistant',
        text: 'Reply to: Remember my favorite color is cyan',
        ts: storedAssistant!.startedAt ?? storedAssistant!.ts,
      },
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

  it('lists recent saved sessions from nearest .kreeya/sessions and supports /sessions modal & /new', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sessions-home-'))
    const turnHandler = async (ctx: { prompt: string }) => `Ack: ${ctx.prompt}`

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, turnHandler })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'sess-old')
    await client.sendPrompt('sess-old', 'First project discussion')
    await client.closeSession('sess-old')

    // Small delay so updatedAt ordering is deterministic
    await new Promise((r) => setTimeout(r, 15))

    await client.createSession(repo, 'sess-recent')
    await client.sendPrompt('sess-recent', 'Latest refactor task')

    // dispatchCliInput handles /sessions and /new cleanly
    const sessionsDispatch = await dispatchCliInput(client, 'sess-recent', '/sessions')
    expect(sessionsDispatch.openModal).toBe('sessions')

    const newDispatch = await dispatchCliInput(client, 'sess-recent', '/new')
    expect(newDispatch.startNewSession).toBe(true)

    // listSavedSessions returns newest first with lastPrompt previews
    const listed = await client.listSavedSessions({ repoRoot: repo, limit: 20 })
    expect(listed.sessionsDir).toBe(path.join(home, 'sessions'))
    expect(listed.sessions.map((s) => s.sessionId)).toEqual(['sess-recent', 'sess-old'])
    expect(listed.sessions[0].lastPrompt).toBe('Latest refactor task')
    expect(listed.sessions[1].lastPrompt).toBe('First project discussion')
    expect(listed.sessions[1].status).toBe('closed')

    // SessionsModalController filters, navigates, and renders cleanly
    const ctrl = new SessionsModalController({
      sessions: listed.sessions,
      currentSessionId: 'sess-recent',
      sessionsDir: listed.sessionsDir,
    })
    const rendered = ctrl.renderContent(80, 10)
    expect(rendered).toContain('[current]')
    expect(rendered).toContain('sess-recent')
    expect(rendered).toContain('sess-old')
    expect(rendered).toContain('Ctrl+N New session')

    ctrl.moveSelection(1, 10)
    expect(ctrl.getSelectedEntry()?.sessionId).toBe('sess-old')

    ctrl.setQuery('refactor')
    expect(ctrl.getFilteredEntries().map((s) => s.sessionId)).toEqual(['sess-recent'])

    // Daemon /new slash command also creates a fresh session
    const newSlash = await client.slash('sess-recent', '/new')
    expect(newSlash.output).toContain('Started new session ')

    // Daemon /export slash command writes Markdown transcript to default or custom path
    const exportDefault = await client.slash('sess-recent', '/export')
    const defaultExportPath = path.join(home, 'exports', 'sess-recent.md')
    expect(exportDefault.output).toContain(defaultExportPath)
    const exportedMd = await fs.readFile(defaultExportPath, 'utf8')
    expect(exportedMd).toContain('# Kreeya Session sess-recent')
    expect(exportedMd).toContain('Latest refactor task')
    expect(exportedMd).toContain('Ack: Latest refactor task')
  })
})
