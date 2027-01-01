import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { SessionToolsService } from '@kreeya/tools'
import { executeHardenedPush, preparePushPreview } from '@kreeya/daemon'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await runHardenedGit(cwd, args, GIT_ENV)).stdout.trim()
}

async function initRepoWithRemote(): Promise<{ repo: string; remote: string; base: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-dirty-branch-'))
  const repo = path.join(base, 'repo')
  const remote = path.join(base, 'origin.git')
  await fs.mkdir(repo, { recursive: true })
  await fs.mkdir(remote, { recursive: true })
  await git(remote, ['init', '--bare', '-b', 'main'])
  await git(repo, ['init', '-b', 'main'])
  await fs.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await fs.writeFile(path.join(repo, 'user-untouched.txt'), 'original\n', 'utf8')
  await fs.writeFile(path.join(repo, 'user-staged.txt'), 'staged base\n', 'utf8')
  await fs.writeFile(path.join(repo, 'shared.txt'), 'base shared\n', 'utf8')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial commit'])
  await git(repo, ['remote', 'add', 'origin', remote])
  await git(repo, ['push', '-u', 'origin', 'main'])
  return { repo, remote, base }
}

describe('dirty repo sessions: branch base, commits, and push', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('starts from real HEAD, copies uncommitted work, and pushes no stash commits or untouched edits', async () => {
    const { repo, remote, base } = await initRepoWithRemote()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-dirty-branch-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Dirty the user's checkout before the session starts (unstaged, staged, and untracked).
    await fs.writeFile(path.join(repo, 'user-untouched.txt'), 'user dirty untouched\n', 'utf8')
    await fs.writeFile(path.join(repo, 'user-staged.txt'), 'user pre-staged edit\n', 'utf8')
    await git(repo, ['add', 'user-staged.txt'])
    await fs.writeFile(path.join(repo, 'shared.txt'), 'base shared\nuser dirty line\n', 'utf8')
    await fs.writeFile(path.join(repo, 'user-new.txt'), 'user untracked\n', 'utf8')
    const repoHead = await git(repo, ['rev-parse', 'HEAD'])

    const ctx = new Context()
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'dirty-1',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    // The session branch starts at the real HEAD, not a stash commit.
    expect(await git(repo, ['rev-parse', 'kreeya/dirty-1'])).toBe(repoHead)

    // The user's uncommitted changes are present in the worktree as uncommitted changes.
    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'user-untouched.txt'), 'utf8')).toBe(
      'user dirty untouched\n',
    )
    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'user-staged.txt'), 'utf8')).toBe(
      'user pre-staged edit\n',
    )
    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'shared.txt'), 'utf8')).toBe(
      'base shared\nuser dirty line\n',
    )
    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'user-new.txt'), 'utf8')).toBe(
      'user untracked\n',
    )
    expect((await git(ws.paths.worktreePath, ['status', '--porcelain'])).trim()).not.toBe('')

    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => KreeyaConfigSchema.parse({}),
    })

    // Session edits a file the user had already changed, and adds its own file.
    await fs.writeFile(
      path.join(ws.paths.worktreePath, 'shared.txt'),
      'base shared\nuser dirty line\nsession line\n',
      'utf8',
    )
    await fs.writeFile(path.join(ws.paths.worktreePath, 'session-file.txt'), 'session\n', 'utf8')

    const commit = await tools.gitCommit('session work')
    expect(commit.branch).toBe('kreeya/dirty-1')
    expect(commit.sha).not.toBe(repoHead)

    // Session commit leaves out files that differ from HEAD only because of the user's edits.
    expect(await git(repo, ['show', `${commit.sha}:user-untouched.txt`])).toBe('original')
    const committedFiles = (await git(repo, ['ls-tree', '-r', '--name-only', commit.sha]))
      .split('\n')
      .filter(Boolean)
    expect(committedFiles).not.toContain('user-new.txt')
    expect(committedFiles).toContain('session-file.txt')
    expect(committedFiles).toContain('shared.txt')
    expect(await git(repo, ['show', `${commit.sha}:shared.txt`])).toBe(
      'base shared\nuser dirty line\nsession line',
    )

    const preview = await preparePushPreview({
      repoRoot: repo,
      worktreePath: ws.paths.worktreePath,
      worktreeGitDir: ws.paths.worktreeGitDir,
      baseSha: ws.paths.baseSha,
      sourceBranch: 'kreeya/dirty-1',
      targetBranch: 'kreeya/dirty-1',
      userDirtyFiles: ws.paths.userDirtyFiles,
    })

    expect(preview.changedFiles).not.toContain('user-untouched.txt')
    expect(preview.changedFiles).not.toContain('user-new.txt')
    expect(preview.changedFiles).toContain('session-file.txt')
    expect(preview.changedFiles).toContain('shared.txt')
    expect(
      preview.warnings.some(
        (w) => w.includes('shared.txt') && /already modified|your edits/i.test(w),
      ),
    ).toBe(true)

    await executeHardenedPush({
      worktreePath: ws.paths.worktreePath,
      worktreeGitDir: ws.paths.worktreeGitDir,
      sourceSha: preview.sourceSha,
      targetBranch: 'kreeya/dirty-1',
      remoteName: 'origin',
    })

    const remoteLog = await git(remote, ['log', '--format=%s', 'refs/heads/kreeya/dirty-1'])
    expect(remoteLog).not.toMatch(/WIP on|index on/)
    expect(await git(remote, ['show', 'refs/heads/kreeya/dirty-1:user-untouched.txt'])).toBe(
      'original',
    )
    const remoteFiles = (
      await git(remote, ['ls-tree', '-r', '--name-only', 'refs/heads/kreeya/dirty-1'])
    )
      .split('\n')
      .filter(Boolean)
    expect(remoteFiles).not.toContain('user-new.txt')
    expect(remoteFiles).toContain('session-file.txt')
    expect(await git(remote, ['show', 'refs/heads/kreeya/dirty-1:shared.txt'])).toBe(
      'base shared\nuser dirty line\nsession line',
    )
  })
})
