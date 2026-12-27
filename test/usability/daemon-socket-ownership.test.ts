import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sock-git-'))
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

describe('kreeyad.sock ownership', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('refuses to steal a live daemon socket, and a second daemon exiting never unlinks it', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sock-home-'))

    const daemon1 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, autoStartClassifier: false })
    await daemon1.start()
    cleanups.push(() => daemon1.stop())

    const daemon2 = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo, autoStartClassifier: false })
    await expect(daemon2.start()).rejects.toThrow(/already listening/)
    await daemon2.stop()

    const client = new KreeyaIpcClient(daemon1.socketPath)
    expect(await client.ping()).toBe(true)
  })

  it('reports a readable error when the daemon socket is missing', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sock-missing-'))
    const client = new KreeyaIpcClient(path.join(home, 'run', 'kreeyad.sock'))
    await expect(client.listSessions()).rejects.toThrow(/daemon is not reachable/)
  })
})
