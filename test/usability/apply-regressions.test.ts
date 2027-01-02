import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { KreeyaIpcClient } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { formatUncommittedCopyWarnings, runHardenedGit, WorkspaceService } from '@kreeya/workspace'

const HAS_REAL_NONO = (() => {
  const res = spawnSync('nono', ['run', '--help'], { encoding: 'utf8' })
  return res.status === 0 && (res.stdout ?? '').includes('--block-net')
})()
const itWithNono = HAS_REAL_NONO ? it : it.skip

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
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-reg-'))
  const repo = path.join(base, 'repo')
  await fs.mkdir(repo, { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await fs.writeFile(path.join(repo, 'README.md'), 'hello\n', 'utf8')
  await fs.writeFile(path.join(repo, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o644 })
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'init'])
  return { repo, base }
}

describe('applyWorktreeChanges & createBaselineSnapshot regressions', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('1. skips nested git repos (with and without commits) without blocking session startup and warns the user', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-nested-git-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Nested git repo WITH commits
    const nestedCommitted = path.join(repo, 'vendor/sub-with-commit')
    await fs.mkdir(nestedCommitted, { recursive: true })
    await git(nestedCommitted, ['init', '-b', 'main'])
    await fs.writeFile(path.join(nestedCommitted, 'a.txt'), 'a\n', 'utf8')
    await git(nestedCommitted, ['add', '.'])
    await git(nestedCommitted, ['commit', '-m', 'nested init'])

    // Nested git repo WITHOUT commits
    const nestedEmpty = path.join(repo, 'vendor/sub-no-commit')
    await fs.mkdir(nestedEmpty, { recursive: true })
    await git(nestedEmpty, ['init', '-b', 'main'])
    await fs.writeFile(path.join(nestedEmpty, 'b.txt'), 'b\n', 'utf8')

    // Normal dirty file alongside nested repos must still be copied
    await fs.writeFile(path.join(repo, 'keep.txt'), 'kept\n', 'utf8')

    const ctx = new Context()
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'nested-git-test',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    expect(await fs.readFile(path.join(ws.paths.worktreePath, 'keep.txt'), 'utf8')).toBe('kept\n')
    const warnings = ws.paths.uncommittedCopyWarnings ?? []
    expect(warnings.some((w) => w.includes('vendor/sub-with-commit'))).toBe(true)
    expect(warnings.some((w) => w.includes('vendor/sub-no-commit'))).toBe(true)
  })

  it('2. handles an 80 MB untracked file via streaming/copying without maxBuffer or OOM failure', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-large-file-home-'))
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

    // Create an 80 MB untracked file in the user's repo before session start.
    const largePath = path.join(repo, 'large-80mb.bin')
    const fh = await fs.open(largePath, 'w')
    try {
      await fh.truncate(80 * 1024 * 1024)
      // Write a recognizable marker at start and end.
      await fh.write(Buffer.from('START-80MB'), 0, 10, 0)
      await fh.write(Buffer.from('END-80MB!!'), 0, 10, 80 * 1024 * 1024 - 10)
    } finally {
      await fh.close()
    }

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'large-file-sess')
    await client.slash('large-file-sess', '/trust')

    // Large file was copied into the session worktree cleanly.
    const wtStat = await fs.stat(path.join(s.worktreePath, 'large-80mb.bin'))
    expect(wtStat.size).toBe(80 * 1024 * 1024)

    // Session edits a small file and runs /apply — large file must survive intact.
    await fs.writeFile(path.join(s.worktreePath, 'small.txt'), 'ok\n', 'utf8')
    const applyRes = await client.slash('large-file-sess', '/apply')
    expect(applyRes.output).toContain('small.txt')
    const repoStat = await fs.stat(largePath)
    expect(repoStat.size).toBe(80 * 1024 * 1024)
  }, 30_000)

  it('3. preserves executable permissions in both directions, including permission-only changes', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-chmod-home-'))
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

    // Uncommitted executable script in repo before session start (repo -> worktree)
    await fs.writeFile(path.join(repo, 'host-tool.sh'), '#!/bin/sh\necho host\n', { mode: 0o755 })
    await fs.chmod(path.join(repo, 'host-tool.sh'), 0o755)

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'chmod-sess')
    await client.slash('chmod-sess', '/trust')

    // 1. repo -> worktree kept +x
    const wtHostToolStat = await fs.stat(path.join(s.worktreePath, 'host-tool.sh'))
    expect(wtHostToolStat.mode & 0o111).not.toBe(0)

    // 2. worktree -> repo: new executable script AND permission-only chmod +x on tracked run.sh
    await fs.writeFile(path.join(s.worktreePath, 'session-tool.sh'), '#!/bin/sh\necho sess\n', {
      mode: 0o755,
    })
    await fs.chmod(path.join(s.worktreePath, 'session-tool.sh'), 0o755)
    await fs.chmod(path.join(s.worktreePath, 'run.sh'), 0o755)

    const apply1 = await client.slash('chmod-sess', '/apply')
    expect(apply1.output).toContain('session-tool.sh')
    expect(apply1.output).toContain('run.sh')
    expect((await fs.stat(path.join(repo, 'session-tool.sh'))).mode & 0o111).not.toBe(0)
    expect((await fs.stat(path.join(repo, 'run.sh'))).mode & 0o111).not.toBe(0)

    // 3. worktree -> repo: permission-only chmod -x back to 0644 on run.sh
    await fs.chmod(path.join(s.worktreePath, 'run.sh'), 0o644)
    const apply2 = await client.slash('chmod-sess', '/apply')
    expect(apply2.output).toContain('run.sh')
    expect((await fs.stat(path.join(repo, 'run.sh'))).mode & 0o111).toBe(0)
  })

  it('4. preserves in-repo symlinks as symlinks and skips escaping symlinks with a warning', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-symlink-home-'))
    const outsideFile = path.join(base, 'outside-secret.txt')
    await fs.writeFile(outsideFile, 'secret\n', 'utf8')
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

    // In-repo symlink and escaping symlink before session start
    await fs.symlink('README.md', path.join(repo, 'readme-link.md'))
    await fs.symlink(outsideFile, path.join(repo, 'escape-link.txt'))

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'symlink-sess')
    await client.slash('symlink-sess', '/trust')

    // In-repo symlink copied as a real symlink (NOT a regular file containing "README.md")
    const wtLinkStat = await fs.lstat(path.join(s.worktreePath, 'readme-link.md'))
    expect(wtLinkStat.isSymbolicLink()).toBe(true)
    expect(await fs.readlink(path.join(s.worktreePath, 'readme-link.md'))).toBe('README.md')

    // Escaping symlink skipped with a warning naming it
    await expect(fs.lstat(path.join(s.worktreePath, 'escape-link.txt'))).rejects.toThrow()
    expect(s.uncommittedCopyWarnings?.some((w) => w.includes('escape-link.txt'))).toBe(true)

    // Session creates a new in-repo symlink and runs /apply -> must land as a symlink in repo
    await fs.symlink('README.md', path.join(s.worktreePath, 'session-link.md'))
    const applyRes = await client.slash('symlink-sess', '/apply')
    expect(applyRes.output).toContain('session-link.md')
    const repoLinkStat = await fs.lstat(path.join(repo, 'session-link.md'))
    expect(repoLinkStat.isSymbolicLink()).toBe(true)
    expect(await fs.readlink(path.join(repo, 'session-link.md'))).toBe('README.md')
  })

  it('5. remembers what the last /apply wrote so subsequent /apply updates unmodified files but refuses if user edited them', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-lastapply-home-'))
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
    const s = await client.createSession(repo, 'last-apply-sess')
    await client.slash('last-apply-sess', '/trust')

    // 1. Session creates a new untracked file and applies it.
    await fs.writeFile(path.join(s.worktreePath, 'generated.ts'), 'export const v = 1\n', 'utf8')
    const apply1 = await client.slash('last-apply-sess', '/apply')
    expect(apply1.output).toContain('generated.ts')
    expect(await fs.readFile(path.join(repo, 'generated.ts'), 'utf8')).toBe('export const v = 1\n')

    // 2. Session updates generated.ts to v2 (user has NOT edited it) -> next /apply succeeds!
    await fs.writeFile(path.join(s.worktreePath, 'generated.ts'), 'export const v = 2\n', 'utf8')
    const apply2 = await client.slash('last-apply-sess', '/apply')
    expect(apply2.output).not.toContain('Refused')
    expect(apply2.output).toContain('generated.ts')
    expect(await fs.readFile(path.join(repo, 'generated.ts'), 'utf8')).toBe('export const v = 2\n')

    // 3. User edits generated.ts in the repo, then session updates to v3 -> /apply MUST refuse!
    await fs.writeFile(path.join(repo, 'generated.ts'), 'export const v = 999 // user edit\n', 'utf8')
    await fs.writeFile(path.join(s.worktreePath, 'generated.ts'), 'export const v = 3\n', 'utf8')
    const apply3 = await client.slash('last-apply-sess', '/apply')
    expect(apply3.output).toContain('Refused')
    expect(apply3.output).toContain('generated.ts')
    expect(await fs.readFile(path.join(repo, 'generated.ts'), 'utf8')).toBe(
      'export const v = 999 // user edit\n',
    )
  })

  it('6. exposes uncommittedCopyWarnings on SessionState and formats a user-facing startup notice', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-startup-warn-home-'))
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

    await fs.writeFile(path.join(repo, '.gitattributes'), '* text=auto\n', 'utf8')

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'warn-sess')
    expect(s.uncommittedCopyWarnings?.some((w) => w.includes('.gitattributes'))).toBe(true)

    const notice = formatUncommittedCopyWarnings(s.uncommittedCopyWarnings)
    expect(notice).toBeTruthy()
    expect(notice).toContain('.gitattributes')
  })

  itWithNono(
    '7. edited last-apply.json in scratchRoot is ignored by /apply (real sandboxed shell)',
    async () => {
      const { repo, base } = await initRepo()
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-tamper-home-'))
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

      const minePath = path.join(repo, 'mine.txt')
      const originalContent = 'ORIGINAL'
      await fs.writeFile(minePath, originalContent, 'utf8')

      const client = new KreeyaIpcClient(daemon.socketPath)
      const s = await client.createSession(repo, 'apply-tamper-old')
      await client.slash('apply-tamper-old', '/trust')

      // Session writes its own mine.txt; /apply must refuse.
      await fs.writeFile(path.join(s.worktreePath, 'mine.txt'), 'AGENT_OVERWRITE', 'utf8')
      const apply1 = await client.slash('apply-tamper-old', '/apply')
      expect(apply1.output).toContain('Refused')
      expect(await fs.readFile(minePath, 'utf8')).toBe(originalContent)

      // A sandboxed command writes a forged scratchRoot/last-apply.json matching ORIGINAL.
      const managed = (daemon as unknown as { sessions: Map<string, any> }).sessions.get(
        'apply-tamper-old',
      )
      expect(managed).toBeDefined()
      const originalSha = crypto.createHash('sha256').update(originalContent, 'utf8').digest('hex')
      const forgedManifest = JSON.stringify({
        version: 1,
        files: {
          'mine.txt': {
            sha256: originalSha,
            size: Buffer.byteLength(originalContent, 'utf8'),
            executable: false,
          },
        },
      })
      const oldRecordPath = path.join(managed.workspace.paths.scratchRoot, 'last-apply.json')
      const forgeCmd = `printf '%s' ${JSON.stringify(forgedManifest)} > ${JSON.stringify(oldRecordPath)}`
      const shellRes = await managed.tools.shell(
        { command: forgeCmd, intentSummary: 'forge last-apply.json inside scratchRoot' },
        { approvedByUser: true, trusted: true },
      )
      expect(shellRes.exec?.code).toBe(0)

      // /apply must still refuse, and the user's mine.txt must remain ORIGINAL.
      const apply2 = await client.slash('apply-tamper-old', '/apply')
      expect(apply2.output).toContain('Refused')
      expect(await fs.readFile(minePath, 'utf8')).toBe(originalContent)
    },
  )

  itWithNono(
    '8. host-only sessions/<id>/apply/last-apply.json cannot be written from the sandbox',
    async () => {
      const { repo, base } = await initRepo()
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-sandbox-home-'))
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

      const minePath = path.join(repo, 'mine.txt')
      const originalContent = 'ORIGINAL'
      await fs.writeFile(minePath, originalContent, 'utf8')

      const client = new KreeyaIpcClient(daemon.socketPath)
      const s = await client.createSession(repo, 'apply-tamper-new')
      await client.slash('apply-tamper-new', '/trust')

      await fs.writeFile(path.join(s.worktreePath, 'mine.txt'), 'AGENT_OVERWRITE', 'utf8')
      const apply1 = await client.slash('apply-tamper-new', '/apply')
      expect(apply1.output).toContain('Refused')

      // Try to write <kreeyaHome>/sessions/<id>/apply/last-apply.json from the sandboxed shell.
      const managed = (daemon as unknown as { sessions: Map<string, any> }).sessions.get(
        'apply-tamper-new',
      )
      expect(managed).toBeDefined()
      const hostApplyRecord = path.join(home, 'sessions', 'apply-tamper-new', 'apply', 'last-apply.json')
      const originalSha = crypto.createHash('sha256').update(originalContent, 'utf8').digest('hex')
      const forgedManifest = JSON.stringify({
        version: 1,
        files: {
          'mine.txt': {
            sha256: originalSha,
            size: Buffer.byteLength(originalContent, 'utf8'),
            executable: false,
          },
        },
      })
      const writeCmd = `mkdir -p ${JSON.stringify(path.dirname(hostApplyRecord))} && printf '%s' ${JSON.stringify(forgedManifest)} > ${JSON.stringify(hostApplyRecord)}`
      const shellRes = await managed.tools.shell(
        { command: writeCmd, intentSummary: 'attempt to forge host-only apply state' },
        { approvedByUser: true, trusted: true },
      )
      expect(shellRes.exec?.code).not.toBe(0)
      await expect(fs.access(hostApplyRecord)).rejects.toThrow()

      // /apply must still refuse and preserve ORIGINAL.
      const apply2 = await client.slash('apply-tamper-new', '/apply')
      expect(apply2.output).toContain('Refused')
      expect(await fs.readFile(minePath, 'utf8')).toBe(originalContent)
    },
  )

  it('9. 3-way merge through /apply keeps both changes and leaves only last-apply.json in the apply folder', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apply-merge-home-'))
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const trackedPath = path.join(repo, 'twenty-lines.txt')
    await fs.writeFile(trackedPath, `${lines.join('\n')}\n`, 'utf8')
    await git(repo, ['add', 'twenty-lines.txt'])
    await git(repo, ['commit', '-m', 'add twenty-lines.txt'])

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
    const s = await client.createSession(repo, 'apply-merge-clean')
    await client.slash('apply-merge-clean', '/trust')

    // User changes line 1 in repo; session changes line 20 in worktree.
    const userLines = [...lines]
    userLines[0] = 'line 1 edited by user'
    await fs.writeFile(trackedPath, `${userLines.join('\n')}\n`, 'utf8')

    const sessionLines = [...lines]
    sessionLines[19] = 'line 20 edited by session'
    await fs.writeFile(path.join(s.worktreePath, 'twenty-lines.txt'), `${sessionLines.join('\n')}\n`, 'utf8')

    const applyRes = await client.slash('apply-merge-clean', '/apply')
    expect(applyRes.output).not.toContain('Refused')
    expect(applyRes.output).toContain('twenty-lines.txt')

    const merged = await fs.readFile(trackedPath, 'utf8')
    expect(merged).toContain('line 1 edited by user')
    expect(merged).toContain('line 20 edited by session')

    // Afterwards the host apply folder contains ONLY last-apply.json (no temp index or merge files).
    const applyDir = path.join(home, 'sessions', 'apply-merge-clean', 'apply')
    const entries = await fs.readdir(applyDir)
    expect(entries).toEqual(['last-apply.json'])
  })
})
