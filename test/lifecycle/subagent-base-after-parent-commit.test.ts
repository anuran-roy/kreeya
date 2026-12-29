import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { spawnSubagent } from '@kreeya/subagent'
import {
  applyWorktreeChanges,
  runHardenedGit,
  runHardenedWorktreeGit,
  WorkspaceService,
} from '@kreeya/workspace'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function initTempGitRepo(): Promise<string> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  const dir = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-subbase-git-'))
  await runHardenedGit(dir, ['init', '-b', 'main'])
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], GIT_ENV)
  return dir
}

describe('isolated-write sub-agent base follows the parent session worktree', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
  })

  it('child sees a commit the parent made after the session started, and its diff applies cleanly', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-subbase-home-'))
    cleanups.push(async () => {
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Parent session workspace, provisioned the way the daemon does for a root session
    const parentCtx = new Context()
    const parentWs = await WorkspaceService.provision(parentCtx, {
      kreeyaHome: home,
      sessionId: 'root-base',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(() => parentWs.cleanup())
    const { worktreePath: parentWt, worktreeGitDir: parentGitDir } = parentWs.paths
    const parentGit = (args: string[]) =>
      runHardenedWorktreeGit(parentGitDir, parentWt, args, GIT_ENV)

    // Parent commits after the session started; repoRoot HEAD does not move.
    await fs.writeFile(path.join(parentWt, 'app.txt'), 'v2-parent\n', 'utf8')
    await parentGit(['commit', '-am', 'parent change'])
    // Plus an uncommitted (staged) parent edit the child should also start from.
    await fs.writeFile(path.join(parentWt, 'wip.txt'), 'parent wip\n', 'utf8')
    await parentGit(['add', 'wip.txt'])
    const parentHead = (await parentGit(['rev-parse', 'HEAD'])).stdout.trim()
    const repoHead = (await runHardenedGit(repo, ['rev-parse', 'HEAD'])).stdout.trim()
    expect(parentHead).not.toBe(repoHead)

    let seenByChild = ''
    let seenWip = ''
    let blocks = 0
    // Same spawnSubagent call shape the spawn_subagent tool uses (session.ts spawnChild)
    const res = await spawnSubagent(
      parentCtx,
      { sessionId: 'root-base', rootSessionId: 'root-base', depth: 0 },
      KreeyaConfigSchema.parse({}),
      { mode: 'isolated-write', task: 'append a line' },
      { getRootSessionBlocks: () => blocks, incrementRootSessionBlocks: () => void blocks++ },
      new Set(),
      {
        kreeyaHome: home,
        repoRoot: repo,
        keepWorktree: true,
        runner: async (rt) => {
          const wt = rt.childCtx.workspace.paths.worktreePath
          seenByChild = await fs.readFile(path.join(wt, 'app.txt'), 'utf8')
          seenWip = await fs.readFile(path.join(wt, 'wip.txt'), 'utf8').catch(() => '')
          await fs.writeFile(path.join(wt, 'app.txt'), 'v2-parent\nchild line\n', 'utf8')
          return { finalOutput: 'done' }
        },
      },
    )
    cleanups.push(async () => {
      await res.cleanupWorktree?.()
    })

    // Before the fix the child started from repoRoot HEAD: app.txt was 'v1' and wip.txt missing.
    expect(seenByChild).toBe('v2-parent\n')
    expect(seenWip).toBe('parent wip\n')
    expect(res.changedFiles).toEqual(['app.txt'])

    const applied = await applyWorktreeChanges({
      sourceWorktreePath: res.worktreePath,
      sourceWorktreeGitDir: res.worktreeGitDir!,
      baseSha: res.baseSha!,
      targetDir: parentWt,
      targetGitDir: parentGitDir,
      scratchDir: parentWs.paths.scratchRoot,
      patchPrefix: 'subbase',
    })
    expect(applied.conflicts).toEqual([])
    expect(await fs.readFile(path.join(parentWt, 'app.txt'), 'utf8')).toBe('v2-parent\nchild line\n')
    expect(await fs.readFile(path.join(parentWt, 'wip.txt'), 'utf8')).toBe('parent wip\n')
    // Parent's commit is untouched (not reverted by a stale-base diff)
    expect((await parentGit(['rev-parse', 'HEAD'])).stdout.trim()).toBe(parentHead)
  })
})
