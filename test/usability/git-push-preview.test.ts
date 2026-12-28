import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { formatPushPreview, preparePushPreview } from '@kreeya/daemon'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim()
}

async function commitFile(cwd: string, file: string, content: string, msg: string): Promise<string> {
  await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true })
  await fs.writeFile(path.join(cwd, file), content, 'utf8')
  git(cwd, ['add', '--', file])
  git(cwd, ['commit', '-q', '-m', msg])
  return git(cwd, ['rev-parse', '--short', 'HEAD'])
}

interface Fixture {
  base: string
  repo: string
  remote: string
}

async function makeFixture(opts: { pushMain: boolean }): Promise<Fixture> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  const base = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-push-preview-'))
  const remote = path.join(base, 'origin.git')
  const repo = path.join(base, 'repo')
  await fs.mkdir(remote, { recursive: true })
  await fs.mkdir(repo, { recursive: true })
  git(remote, ['init', '-q', '--bare', '-b', 'main'])
  git(repo, ['init', '-q', '-b', 'main'])
  await commitFile(repo, 'README.md', 'hello\n', 'initial commit')
  git(repo, ['remote', 'add', 'origin', remote])
  if (opts.pushMain) git(repo, ['push', '-q', '-u', 'origin', 'main'])
  return { base, repo, remote }
}

/** Mirrors a Kreeya session: a linked worktree on `kreeya/<id>` branched from `fromRef`. */
function addSessionWorktree(fx: Fixture, id: string, fromRef: string) {
  const worktreePath = path.join(fx.base, `wt-${id}`)
  git(fx.repo, ['worktree', 'add', '-q', '-b', `kreeya/${id}`, worktreePath, fromRef])
  const worktreeGitDir = path.resolve(worktreePath, git(worktreePath, ['rev-parse', '--git-dir']))
  const baseSha = git(worktreePath, ['rev-parse', 'HEAD'])
  return { worktreePath, worktreeGitDir, baseSha, sourceBranch: `kreeya/${id}` }
}

describe('/push preview: exact commit range and history-wide secret scan', () => {
  const cleanups: string[] = []
  afterEach(async () => {
    for (const dir of cleanups.splice(0)) await fs.rm(dir, { recursive: true, force: true })
  })

  it('new remote branch lists pre-existing unpushed local commits plus session commits', async () => {
    const fx = await makeFixture({ pushMain: true })
    cleanups.push(fx.base)

    // Two of the user's own commits on a local-only branch, never pushed.
    git(fx.repo, ['checkout', '-q', '-b', 'feature/local'])
    const u1 = await commitFile(fx.repo, 'src/user-one.ts', 'export const u1 = 1\n', 'user commit one')
    const u2 = await commitFile(fx.repo, 'src/user-two.ts', 'export const u2 = 2\n', 'user commit two')
    git(fx.repo, ['checkout', '-q', 'main'])

    const s = addSessionWorktree(fx, 'newbr', 'feature/local')
    const s1 = await commitFile(s.worktreePath, 'session-a.ts', 'a\n', 'session commit a')
    const s2 = await commitFile(s.worktreePath, 'session-b.ts', 'b\n', 'session commit b')

    const preview = await preparePushPreview({
      repoRoot: fx.repo,
      ...s,
      targetBranch: 'review/newbr',
    })

    expect(preview.diverged).toBe(false)
    expect(preview.commitCount).toBe(4)
    expect(preview.commits.map((c) => c.split(' ')[0])).toEqual([s2, s1, u2, u1])
    expect([...preview.changedFiles].sort()).toEqual(
      ['session-a.ts', 'session-b.ts', 'src/user-one.ts', 'src/user-two.ts'].sort(),
    )
    // The already-pushed initial commit is not part of the push.
    expect(preview.commits.join('\n')).not.toContain('initial commit')
    expect(preview.changedFiles).not.toContain('README.md')

    const text = formatPushPreview(preview)
    expect(text).toContain('Commits (4):')
    expect(text).toContain('user commit one')
    expect(text).toContain('user commit two')
  })

  it('existing remote branch uses <remote>/<branch>..HEAD', async () => {
    const fx = await makeFixture({ pushMain: true })
    cleanups.push(fx.base)

    const s = addSessionWorktree(fx, 'exist', 'main')
    const s1 = await commitFile(s.worktreePath, 'one.ts', '1\n', 'session one')
    const preview = await preparePushPreview({ repoRoot: fx.repo, ...s, targetBranch: 'main' })
    expect(preview.commitCount).toBe(1)
    expect(preview.commits[0]).toMatch(new RegExp(`^${s1} session one$`))
    expect(preview.changedFiles).toEqual(['one.ts'])
  })

  it('remote with no refs lists every commit reachable from HEAD, capped at 50', async () => {
    const fx = await makeFixture({ pushMain: false })
    cleanups.push(fx.base)

    const s = addSessionWorktree(fx, 'empty', 'main')
    for (let i = 0; i < 54; i++) {
      await commitFile(s.worktreePath, `f${i}.txt`, `${i}\n`, `commit ${i}`)
    }
    const preview = await preparePushPreview({ repoRoot: fx.repo, ...s, targetBranch: 'main' })
    expect(preview.commitCount).toBe(55)
    expect(preview.commits).toHaveLength(50)
    expect(preview.changedFiles).toContain('README.md')
    expect(preview.changedFiles).toContain('f53.txt')
    const text = formatPushPreview(preview)
    expect(text).toContain('Commits (55):')
    expect(text).toContain('...and 5 more')
  })

  it('warns about a .env committed then deleted later (still in pushed history)', async () => {
    const fx = await makeFixture({ pushMain: true })
    cleanups.push(fx.base)

    const s = addSessionWorktree(fx, 'envhist', 'main')
    const added = await commitFile(s.worktreePath, '.env', 'SECRET=hunter2\n', 'add config')
    git(s.worktreePath, ['rm', '-q', '.env'])
    git(s.worktreePath, ['commit', '-q', '-m', 'oops remove env'])
    const removed = git(s.worktreePath, ['rev-parse', '--short', 'HEAD'])
    await commitFile(s.worktreePath, 'config/server.pem', 'PEM\n', 'add pem')

    const preview = await preparePushPreview({
      repoRoot: fx.repo,
      ...s,
      targetBranch: 'kreeya/envhist',
    })

    // Net diff no longer contains .env...
    expect(preview.changedFiles).not.toContain('.env')
    // ...but history does, so it must be warned about with the introducing commit.
    const envWarning = preview.warnings.find((w) => w.includes('.env'))
    expect(envWarning).toBeDefined()
    expect(envWarning).toContain(`introduced in ${added} add config`)
    expect(envWarning).toContain(`deleted later in ${removed}`)
    expect(envWarning).toContain('deleted later')
    expect(envWarning).toContain('still in pushed history')

    // A secret still present at HEAD is warned without the "deleted later" note.
    const pemWarning = preview.warnings.find((w) => w.includes('config/server.pem'))
    expect(pemWarning).toBeDefined()
    expect(pemWarning).not.toContain('deleted later')

    expect(formatPushPreview(preview)).toContain('still in pushed history')
  })
})
