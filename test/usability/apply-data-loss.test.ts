import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { spawnSubagent } from '@kreeya/subagent'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'
import { Context } from 'cordis'

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await runHardenedGit(cwd, args, GIT_ENV)).stdout.trim()
}

async function initRepo(): Promise<{ repo: string; base: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-dataloss-'))
  const repo = path.join(base, 'repo')
  await fs.mkdir(repo, { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await fs.writeFile(path.join(repo, 'README.md'), 'initial\n', 'utf8')
  await fs.writeFile(path.join(repo, 'to-delete.txt'), 'delete me\n', 'utf8')
  await fs.writeFile(path.join(repo, 'to-overwrite.txt'), 'original content\n', 'utf8')
  await fs.writeFile(path.join(repo, 'rename-me.txt'), 'renamed body\n', 'utf8')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial commit'])
  return { repo, base }
}

describe('applyWorktreeChanges data-loss protection', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('preserves user untracked files across /apply with no commit, after a commit, and on a second /apply', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // User has an untracked file in the repo BEFORE the session starts.
    const userUntrackedPath = path.join(repo, 'user-notes.txt')
    await fs.writeFile(userUntrackedPath, 'precious user notes\n', 'utf8')

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'apply-untracked')
    await client.slash('apply-untracked', '/trust')

    // 1. Session edits a file with NO commit, then /apply runs.
    await fs.writeFile(path.join(s.worktreePath, 'session-edit.txt'), 'from session\n', 'utf8')
    const apply1 = await client.slash('apply-untracked', '/apply')
    expect(apply1.output).toContain('session-edit.txt')
    expect(await fs.readFile(userUntrackedPath, 'utf8')).toBe('precious user notes\n')
    expect(await fs.readFile(path.join(repo, 'session-edit.txt'), 'utf8')).toBe('from session\n')

    // 2. Session makes a commit, then /apply runs.
    await fs.writeFile(path.join(s.worktreePath, 'session-committed.txt'), 'committed\n', 'utf8')
    await client.slash('apply-untracked', '/commit add committed file')
    const apply2 = await client.slash('apply-untracked', '/apply')
    expect(apply2.output).toContain('session-committed.txt')
    expect(await fs.readFile(userUntrackedPath, 'utf8')).toBe('precious user notes\n')
    expect(await fs.readFile(path.join(repo, 'session-committed.txt'), 'utf8')).toBe('committed\n')

    // 3. A second /apply with no further changes must also preserve the untracked file.
    const apply3 = await client.slash('apply-untracked', '/apply')
    expect(apply3.output).not.toContain('Refused')
    expect(await fs.readFile(userUntrackedPath, 'utf8')).toBe('precious user notes\n')
  })

  it('preserves parent untracked files across apply_subagent_changes (no commit, after commit, second apply)', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-subagent-apply-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'parent-untracked')
    await client.slash('parent-untracked', '/trust')

    // Parent worktree has an untracked file before spawning the child subagent.
    const parentUntracked = path.join(s.worktreePath, 'parent-notes.txt')
    await fs.writeFile(parentUntracked, 'parent untracked data\n', 'utf8')

    const managed = (daemon as unknown as { sessions: Map<string, any> }).sessions.get(
      'parent-untracked',
    )
    expect(managed).toBeDefined()

    const sub = await spawnSubagent(
      managed.sessionCtx,
      { sessionId: 'parent-untracked', rootSessionId: 'parent-untracked', depth: 0 },
      KreeyaConfigSchema.parse({}),
      { mode: 'isolated-write', role: 'coder', task: 'write child file' },
      { getRootSessionBlocks: () => 0, incrementRootSessionBlocks: () => {} },
      new Set<string>(),
      {
        kreeyaHome: home,
        repoRoot: repo,
        keepWorktree: true,
        runner: async (rt) => {
          const wt = rt.childCtx.workspace.paths.worktreePath
          await fs.writeFile(path.join(wt, 'child-uncommitted.txt'), 'child v1\n', 'utf8')
          return { finalOutput: 'done' }
        },
      },
    )
    managed.subagents.set(sub.sessionId, {
      summary: {
        sessionId: sub.sessionId,
        parentSessionId: 'parent-untracked',
        rootSessionId: 'parent-untracked',
        depth: 1,
        mode: 'isolated-write',
        role: 'coder',
        task: 'write child file',
        status: 'completed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outputPreview: 'done',
      },
      worktreePath: sub.worktreePath,
      worktreeGitDir: sub.worktreeGitDir,
      baseSha: sub.baseSha,
      worktreeCleaned: false,
      changesApplied: false,
    })

    // 1. apply_subagent_changes with NO commit in child
    const res1 = await managed.applySubagentChanges(sub.sessionId)
    expect(res1.conflicts).toEqual([])
    expect(res1.appliedFiles).toContain('child-uncommitted.txt')
    expect(res1.deletedFiles).toEqual([])
    expect(await fs.readFile(parentUntracked, 'utf8')).toBe('parent untracked data\n')

    // 2. Child commits a new file, then apply_subagent_changes again
    await fs.writeFile(path.join(sub.worktreePath!, 'child-committed.txt'), 'child v2\n', 'utf8')
    await git(sub.worktreePath!, ['add', 'child-committed.txt'])
    await git(sub.worktreePath!, ['commit', '-m', 'child commit'])

    const res2 = await managed.applySubagentChanges(sub.sessionId)
    expect(res2.conflicts).toEqual([])
    expect(res2.appliedFiles).toContain('child-committed.txt')
    expect(res2.deletedFiles).toEqual([])
    expect(await fs.readFile(parentUntracked, 'utf8')).toBe('parent untracked data\n')

    // 3. Second apply_subagent_changes with no further changes
    const res3 = await managed.applySubagentChanges(sub.sessionId)
    expect(res3.conflicts).toEqual([])
    expect(res3.deletedFiles).toEqual([])
    expect(await fs.readFile(parentUntracked, 'utf8')).toBe('parent untracked data\n')
  })

  it('lists real deletions separately from Applied and backs up overwritten/deleted files under ~/.kreeya', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-backup-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'apply-del-bak')
    await client.slash('apply-del-bak', '/trust')

    // Session genuinely deletes to-delete.txt and overwrites to-overwrite.txt.
    await fs.rm(path.join(s.worktreePath, 'to-delete.txt'))
    await fs.writeFile(path.join(s.worktreePath, 'to-overwrite.txt'), 'updated content\n', 'utf8')

    const applyRes = await client.slash('apply-del-bak', '/apply')

    const applyOut = applyRes.output ?? ''
    // Deletion must be listed separately under "Deleted", never under "Applied".
    expect(applyOut).toMatch(/Deleted 1 file/i)
    expect(applyOut).toContain('to-delete.txt')
    const appliedSection = applyOut.split(/Deleted \d+ file/i)[0] ?? ''
    expect(appliedSection).toContain('to-overwrite.txt')
    expect(appliedSection).not.toContain('to-delete.txt')

    // Backup directory under ~/.kreeya must be shown and contain both original files.
    const backupMatch = applyOut.match(/Backup saved to:\s*(.+)/i)
    expect(backupMatch).not.toBeNull()
    const backupDir = backupMatch![1]!.trim()
    expect(backupDir.startsWith(home)).toBe(true)
    expect(await fs.readFile(path.join(backupDir, 'to-delete.txt'), 'utf8')).toBe('delete me\n')
    expect(await fs.readFile(path.join(backupDir, 'to-overwrite.txt'), 'utf8')).toBe(
      'original content\n',
    )

    // And the repo itself reflects the deletion and overwrite.
    await expect(fs.access(path.join(repo, 'to-delete.txt'))).rejects.toThrow()
    expect(await fs.readFile(path.join(repo, 'to-overwrite.txt'), 'utf8')).toBe('updated content\n')
  })

  it('copies staged new files, renames, and filenames with spaces, accents, and newlines into the session', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-copy-special-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // 1. Staged new file
    await fs.writeFile(path.join(repo, 'staged-new.txt'), 'staged content\n', 'utf8')
    await git(repo, ['add', 'staged-new.txt'])

    // 2. Staged rename
    await git(repo, ['mv', 'rename-me.txt', 'renamed-file.txt'])

    // 3. Filenames with spaces, accents, and a newline
    const spaceRel = 'dir with spaces/my file.txt'
    const accentRel = 'café/résumé.txt'
    const newlineRel = 'line1\nline2.txt'
    await fs.mkdir(path.join(repo, 'dir with spaces'), { recursive: true })
    await fs.mkdir(path.join(repo, 'café'), { recursive: true })
    await fs.writeFile(path.join(repo, spaceRel), 'spaces ok\n', 'utf8')
    await fs.writeFile(path.join(repo, accentRel), 'accents ok\n', 'utf8')
    await fs.writeFile(path.join(repo, newlineRel), 'newline ok\n', 'utf8')

    // 4. Uncopyable file (.gitattributes) — should not abort startup and should report which file
    await fs.writeFile(path.join(repo, '.gitattributes'), '* text=auto\n', 'utf8')

    const ctx = new Context()
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'special-names',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'staged-new.txt'), 'utf8')).toBe(
      'staged content\n',
    )
    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'renamed-file.txt'), 'utf8')).toBe(
      'renamed body\n',
    )
    await expect(fs.access(path.join(ws.paths.worktreePath, 'rename-me.txt'))).rejects.toThrow()
    expect(await fs.readFile(path.join(ws.paths.worktreePath, spaceRel), 'utf8')).toBe('spaces ok\n')
    expect(await fs.readFile(path.join(ws.paths.worktreePath, accentRel), 'utf8')).toBe(
      'accents ok\n',
    )
    expect(await fs.readFile(path.join(ws.paths.worktreePath, newlineRel), 'utf8')).toBe(
      'newline ok\n',
    )

    // Blocked control file was NOT copied into the worktree, and the skipped notice names it.
    await expect(fs.access(path.join(ws.paths.worktreePath, '.gitattributes'))).rejects.toThrow()
    expect(ws.paths.uncommittedCopyWarnings?.some((w) => w.includes('.gitattributes'))).toBe(true)
  })
})
