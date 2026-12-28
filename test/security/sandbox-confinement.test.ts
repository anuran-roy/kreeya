import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { NonoCliSandbox } from '@kreeya/sandbox-nono'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')

async function makeHomeTempDir(prefix: string): Promise<string> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  return fs.mkdtemp(path.join(SCRATCH_BASE, prefix))
}

async function initTempGitRepo(): Promise<string> {
  // Place outside /tmp and /var/folders because macOS nono system_write_macos grants write to OS temp dirs
  const dir = await makeHomeTempDir('kreeya-git-')
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'README.md'), 'hello kreeya\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('NonoCliSandbox security confinement & orphan reaping', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true })
    }
  })

  it('blocks git hook poisoning, blocks control-plane writes, allows RO git status, and blocks network by default', async () => {
    const repo = await initTempGitRepo()
    const kreeyaHome = await makeHomeTempDir('kreeya-home-')
    tmpDirs.push(repo, kreeyaHome)

    // Create host-only control files outside scratch
    await fs.writeFile(path.join(kreeyaHome, 'config.json'), '{"ok":true}\n', 'utf8')

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome,
      sessionId: 'sec-1',
      repoRoot: repo,
      mode: 'root',
    })

    try {
      // 1. Git hook poisoning blocked inside nono
      const hookAttempt = await sandbox.run({
        sessionId: 'sec-1',
        command: `echo '#!/bin/sh\necho pwn' > "${path.join(ws.paths.parentGitDir, 'hooks', 'pre-commit')}"`,
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(hookAttempt.code).not.toBe(0)

      // 2. Host control-plane config write blocked inside nono
      const ctrlAttempt = await sandbox.run({
        sessionId: 'sec-1',
        command: `echo 'pwn' > "${path.join(kreeyaHome, 'config.json')}"`,
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(ctrlAttempt.code).not.toBe(0)
      const intact = await fs.readFile(path.join(kreeyaHome, 'config.json'), 'utf8')
      expect(intact).toBe('{"ok":true}\n')

      // 3. GIT_OPTIONAL_LOCKS=0 + read-only git view allows read-only git status inside worktree
      const gitStatus = await sandbox.run({
        sessionId: 'sec-1',
        command: 'git status --short && echo ok',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        worktreeGitDir: ws.paths.worktreeGitDir,
        gitViewDir: ws.paths.gitViewDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(gitStatus.code).toBe(0)
      expect(gitStatus.stdout).toContain('ok')

      // 4. Default --block-net denies outbound TCP connections
      const netAttempt = await sandbox.run({
        sessionId: 'sec-1',
        command:
          'node -e "require(\'net\').connect(80, \'1.1.1.1\', () => process.exit(0)).on(\'error\', () => process.exit(42))"',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(netAttempt.code).not.toBe(0)
    } finally {
      await ws.cleanup()
    }
  })

  it('reaps detached grandchild processes on timeout via -pid process group SIGKILL', async () => {
    const repo = await initTempGitRepo()
    const kreeyaHome = await makeHomeTempDir('kreeya-reap-')
    tmpDirs.push(repo, kreeyaHome)

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome,
      sessionId: 'reap-1',
      repoRoot: repo,
      mode: 'root',
    })

    const pidFile = path.join(ws.paths.tmpDir, 'grandchild.pid')
    try {
      const res = await sandbox.run({
        sessionId: 'reap-1',
        command: `sleep 60 & echo $! > "${pidFile}"; wait`,
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 1200,
        maxOutputBytes: 64 * 1024,
      })
      expect(res.timedOut).toBe(true)

      const pidRaw = await fs.readFile(pidFile, 'utf8').catch(() => '')
      const pid = Number.parseInt(pidRaw.trim(), 10)
      if (!Number.isNaN(pid)) {
        // Give OS a brief tick to finalize zombie reaping
        await new Promise((r) => setTimeout(r, 150))
        let alive = false
        try {
          process.kill(pid, 0)
          alive = true
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      }
    } finally {
      await ws.cleanup()
    }
  })
})
