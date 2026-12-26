import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient, OTHER_OPTION_LABEL, QuestionModalController } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-ask-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const ok = true\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('AI Question Dialog with automatic "Other…" textbox and QuestionBroker IPC', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('appends "Other…" automatically, supports single-select, multi-select, and custom textbox input', () => {
    const single = new QuestionModalController({
      questionId: 'ask_1',
      question: 'Which database should we use?',
      options: ['SQLite', 'Postgres'],
      multiSelect: false,
    })

    expect(single.options).toEqual(['SQLite', 'Postgres', OTHER_OPTION_LABEL])
    expect(single.renderHeader(70)).toContain('3. Other… (type custom answer)')

    // Jump to option 3 ("Other…") and press Enter -> activates textbox
    expect(single.selectByNumber(3)).toBe(true)
    expect(single.confirmSelection()).toEqual({ action: 'focus_other_input' })
    expect(single.otherInputActive).toBe(true)

    // Empty custom text rejected
    expect(single.submitOtherText('   ').action).toBe('error')

    // Valid custom text submits cleanly
    const submitted = single.submitOtherText('DuckDB embedded')
    expect(submitted).toEqual({
      action: 'submit',
      submission: {
        questionId: 'ask_1',
        selectedOptions: [OTHER_OPTION_LABEL],
        customText: 'DuckDB embedded',
        cancelled: false,
      },
    })

    // Multi-select combining preset option + "Other…" custom text
    const multi = new QuestionModalController({
      questionId: 'ask_2',
      question: 'Select targets',
      options: ['Linux', 'macOS'],
      multiSelect: true,
    })
    multi.toggleCurrentMultiSelect() // check Linux
    multi.selectByNumber(3) // move to Other…
    expect(multi.toggleCurrentMultiSelect()).toEqual({ focusOtherInput: true })
    const multiSubmit = multi.submitOtherText('FreeBSD')
    expect(multiSubmit).toEqual({
      action: 'submit',
      submission: {
        questionId: 'ask_2',
        selectedOptions: ['Linux', OTHER_OPTION_LABEL],
        customText: 'FreeBSD',
        cancelled: false,
      },
    })
  })

  it('pushes question_request over kreeyad.sock, recovers on reattach, and resolves with Other… custom text', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-ask-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'q-1')

    const pushed: DaemonPushEvent[] = []
    const conn1 = await client.attach('q-1', (ev) => pushed.push(ev))

    const answerPromise = daemon.questionBroker.askUser({
      sessionId: 'q-1',
      question: 'Which package manager?',
      options: ['pnpm', 'bun'],
      multiSelect: false,
    })

    await new Promise((r) => setTimeout(r, 30))
    expect(pushed.some((e) => e.event === 'question_request')).toBe(true)
    conn1.detach()

    // Reattach recovers pending question in ui_state_sync
    const conn2 = await client.attach('q-1', () => {})
    expect(conn2.initialSync.event).toBe('ui_state_sync')
    if (conn2.initialSync.event === 'ui_state_sync') {
      expect(conn2.initialSync.pendingQuestions).toHaveLength(1)
      const q = conn2.initialSync.pendingQuestions[0]
      await client.respondQuestion({
        questionId: q.questionId,
        selectedOptions: [OTHER_OPTION_LABEL],
        customText: 'deno',
      })
    }
    conn2.detach()

    const resolved = await answerPromise
    expect(resolved.cancelled).toBe(false)
    expect(resolved.selectedOptions).toEqual([OTHER_OPTION_LABEL])
    expect(resolved.customText).toBe('deno')
  })
})
