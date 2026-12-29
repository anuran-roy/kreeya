import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { RootBreakerBridge } from '@kreeya/policy'
import { spawnSubagent } from '@kreeya/subagent'
import { applyWorktreeChanges, runHardenedGit, runHardenedWorktreeGit, WorkspaceService } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sub-parent-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'README.md'), '# base\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Sub-agent isolated-write starting state', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('starts from the parent worktree HEAD and uncommitted edits, and only diffs the child delta', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-sub-parent-home-'))
    const ctx = new Context()
    cleanups.push(async () => {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const parentWs = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'parent-1',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await parentWs.cleanup().catch(() => {})
    })

    // 1. Parent commits a file on its session branch (not present in main checkout)
    await fs.writeFile(
      path.join(parentWs.paths.worktreePath, 'parent-committed.ts'),
      'export const fromParent = 1\n',
      'utf8',
    )
    await runHardenedWorktreeGit(parentWs.paths.worktreeGitDir, parentWs.paths.worktreePath, [
      'add',
      'parent-committed.ts',
    ])
    await runHardenedWorktreeGit(
      parentWs.paths.worktreeGitDir,
      parentWs.paths.worktreePath,
      ['commit', '-m', 'parent commit'],
      {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@local',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@local',
      },
    )

    // 2. Parent also makes an uncommitted edit and an untracked file
    await fs.writeFile(
      path.join(parentWs.paths.worktreePath, 'README.md'),
      '# base\nparent uncommitted line\n',
      'utf8',
    )
    await fs.writeFile(
      path.join(parentWs.paths.worktreePath, 'parent-draft.txt'),
      'draft from parent\n',
      'utf8',
    )

    const config = KreeyaConfigSchema.parse({})
    const rootBreaker: RootBreakerBridge = {
      getRootSessionBlocks: () => 0,
      incrementRootSessionBlocks: () => {},
    }

    let childSawCommitted = ''
    let childSawUncommitted = ''
    let childSawUntracked = ''

    const sub = await spawnSubagent(
      ctx,
      { sessionId: 'parent-1', rootSessionId: 'parent-1', depth: 0 },
      config,
      { mode: 'isolated-write', role: 'coder', task: 'extend parent work' },
      rootBreaker,
      new Set<string>(),
      {
        kreeyaHome: home,
        repoRoot: repo,
        keepWorktree: true,
        runner: async (rt) => {
          const wt = rt.childCtx.workspace.paths.worktreePath
          childSawCommitted = await fs.readFile(path.join(wt, 'parent-committed.ts'), 'utf8')
          childSawUncommitted = await fs.readFile(path.join(wt, 'README.md'), 'utf8')
          childSawUntracked = await fs.readFile(path.join(wt, 'parent-draft.txt'), 'utf8')

          // Child modifies the parent's committed file and adds its own new file
          await fs.writeFile(
            path.join(wt, 'parent-committed.ts'),
            'export const fromParent = 1\nexport const fromChild = 2\n',
            'utf8',
          )
          await fs.writeFile(path.join(wt, 'child-added.ts'), 'export const childOnly = true\n', 'utf8')
          return { finalOutput: 'done' }
        },
      },
    )
    cleanups.push(async () => {
      await sub.cleanupWorktree?.().catch(() => {})
    })

    // Child saw both committed and uncommitted parent work
    expect(childSawCommitted).toBe('export const fromParent = 1\n')
    expect(childSawUncommitted).toBe('# base\nparent uncommitted line\n')
    expect(childSawUntracked).toBe('draft from parent\n')

    // Child diff only includes the child's own delta, not the parent's uncommitted edits
    expect(sub.changedFiles).toEqual(['parent-committed.ts'])
    expect(sub.untrackedFiles).toEqual(['child-added.ts'])

    // Applying child changes back onto the parent worktree succeeds cleanly with zero conflicts
    const applied = await applyWorktreeChanges({
      sourceWorktreePath: sub.worktreePath,
      sourceWorktreeGitDir: sub.worktreeGitDir,
      baseSha: sub.baseSha,
      targetDir: parentWs.paths.worktreePath,
      targetGitDir: parentWs.paths.worktreeGitDir,
      scratchDir: parentWs.paths.scratchRoot,
      patchPrefix: 'sub-apply-test',
    })
    expect(applied.conflicts).toEqual([])
    expect(applied.appliedFiles).toContain('parent-committed.ts')
    expect(applied.appliedFiles).toContain('child-added.ts')
    expect(
      await fs.readFile(path.join(parentWs.paths.worktreePath, 'parent-committed.ts'), 'utf8'),
    ).toBe('export const fromParent = 1\nexport const fromChild = 2\n')
    expect(await fs.readFile(path.join(parentWs.paths.worktreePath, 'README.md'), 'utf8')).toBe(
      '# base\nparent uncommitted line\n',
    )
  })
})
