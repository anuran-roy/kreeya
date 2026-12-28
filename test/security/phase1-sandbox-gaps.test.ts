import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PACKAGE_REGISTRY_DOMAINS, KreeyaConfigSchema } from '@kreeya/protocol'
import { NonoCliSandbox } from '@kreeya/sandbox-nono'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')

async function makeWorkspaceTempDir(prefix: string): Promise<string> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  return fs.mkdtemp(path.join(SCRATCH_BASE, prefix))
}

async function initTempGitRepo(): Promise<string> {
  const dir = await makeWorkspaceTempDir('kreeya-p1-repo-')
  await runHardenedGit(dir, ['init', '-b', 'main'])
  await fs.writeFile(path.join(dir, 'README.md'), 'hello phase1\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Phase 1: Close the sandbox gaps (real git + real nono)', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true })
    }
  })

  it('1a. hides .git/config tokens via host-owned read-only git view while git status/log/diff work and writes fail', async () => {
    const repo = await initTempGitRepo()
    const home = await makeWorkspaceTempDir('kreeya-p1-home-')
    tmpDirs.push(repo, home)

    const fakeToken = 'ghp_FAKE_SECRET_TOKEN_987654321'
    await fs.appendFile(
      path.join(repo, '.git', 'config'),
      `\n[remote "origin"]\n\turl = https://x-access-token:${fakeToken}@github.com/org/private.git\n`,
      'utf8',
    )

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'p1-gitview',
      repoRoot: repo,
      mode: 'root',
    })

    try {
      // Modify a file in the worktree so git diff has output
      await fs.writeFile(path.join(ws.paths.worktreePath, 'README.md'), 'hello phase1 edited\n', 'utf8')

      const baseSpec = {
        sessionId: 'p1-gitview',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        worktreeGitDir: ws.paths.worktreeGitDir,
        gitViewDir: (ws.paths as { gitViewDir?: string }).gitViewDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      }

      // 1. status, log, diff work
      const st = await sandbox.run({ ...baseSpec, command: 'git status --short' })
      expect(st.code).toBe(0)
      expect(st.stdout).toContain('M README.md')

      const log = await sandbox.run({ ...baseSpec, command: 'git log -n 1 --oneline' })
      expect(log.code).toBe(0)
      expect(log.stdout).toContain('init')

      const diff = await sandbox.run({ ...baseSpec, command: 'git diff' })
      expect(diff.code).toBe(0)
      expect(diff.stdout).toContain('+hello phase1 edited')

      // 2. Fake token in host .git/config is unreadable directly AND absent from git config --list
      const catCfg = await sandbox.run({
        ...baseSpec,
        command: `cat "${path.join(ws.paths.parentGitDir, 'config')}"`,
      })
      expect(catCfg.code).not.toBe(0)
      expect(catCfg.stdout).not.toContain(fakeToken)

      const gitCfg = await sandbox.run({ ...baseSpec, command: 'git config --list' })
      expect(gitCfg.stdout).not.toContain(fakeToken)
      expect(gitCfg.stdout).not.toContain('private.git')

      // 3. Git writes fail inside sandbox
      const commitAttempt = await sandbox.run({
        ...baseSpec,
        command: 'git add README.md && git commit -m "should fail"',
      })
      expect(commitAttempt.code).not.toBe(0)
    } finally {
      await ws.cleanup()
    }
  })

  it('1b. allows default package registries with no config, blocks other hosts, blocks all with allowDomains: [], and bootstrap.sh omits allowDomains: []', async () => {
    const bootstrapRaw = await fs.readFile(
      path.join(import.meta.dirname, '..', '..', 'bootstrap.sh'),
      'utf8',
    )
    expect(bootstrapRaw).not.toContain('"allowDomains": []')

    const defaultCfg = KreeyaConfigSchema.parse({})
    expect(defaultCfg.security.allowDomains).toEqual([...DEFAULT_PACKAGE_REGISTRY_DOMAINS])

    const repo = await initTempGitRepo()
    const home = await makeWorkspaceTempDir('kreeya-p1-net-')
    tmpDirs.push(repo, home)

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'p1-net',
      repoRoot: repo,
      mode: 'root',
    })

    try {
      const common = {
        sessionId: 'p1-net',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        worktreeGitDir: ws.paths.worktreeGitDir,
        gitViewDir: (ws.paths as { gitViewDir?: string }).gitViewDir,
        memoryLimitMb: 512,
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024,
      }

      // With default registries: registry.npmjs.org is reachable
      const regOk = await sandbox.run({
        ...common,
        allowDomains: defaultCfg.security.allowDomains,
        command: 'curl -sSfI --max-time 8 https://registry.npmjs.org/is-odd',
      })
      expect(regOk.code).toBe(0)

      // With default registries: non-registry host is blocked
      const otherBlocked = await sandbox.run({
        ...common,
        allowDomains: defaultCfg.security.allowDomains,
        command: 'curl -sSfI --max-time 5 https://example.com',
      })
      expect(otherBlocked.code).not.toBe(0)

      // With explicit allowDomains: []: even registry.npmjs.org is blocked
      const allBlocked = await sandbox.run({
        ...common,
        allowDomains: [],
        command: 'curl -sSfI --max-time 5 https://registry.npmjs.org/is-odd',
      })
      expect(allBlocked.code).not.toBe(0)
    } finally {
      await ws.cleanup()
    }
  })

  it('1c. blocks writes to /tmp inside nono', async () => {
    const repo = await initTempGitRepo()
    const home = await makeWorkspaceTempDir('kreeya-p1-tmp-')
    tmpDirs.push(repo, home)

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'p1-tmp',
      repoRoot: repo,
      mode: 'root',
    })

    const probeFile = `/tmp/kreeya-p1-tmp-escape-${process.pid}-${Date.now()}`
    try {
      const attempt = await sandbox.run({
        sessionId: 'p1-tmp',
        command: `echo pwn > "${probeFile}"`,
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        worktreeGitDir: ws.paths.worktreeGitDir,
        gitViewDir: (ws.paths as { gitViewDir?: string }).gitViewDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(attempt.code).not.toBe(0)
      const exists = await fs.stat(probeFile).then(() => true).catch(() => false)
      expect(exists).toBe(false)
    } finally {
      await fs.rm(probeFile, { force: true }).catch(() => {})
      await ws.cleanup()
    }
  })

  it('1d. enables pipefail inside the sandbox so failing pipeline stages are not hidden', async () => {
    const repo = await initTempGitRepo()
    const home = await makeWorkspaceTempDir('kreeya-p1-pipe-')
    tmpDirs.push(repo, home)

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'p1-pipe',
      repoRoot: repo,
      mode: 'root',
    })

    try {
      const res = await sandbox.run({
        sessionId: 'p1-pipe',
        command: 'false | true',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        worktreeGitDir: ws.paths.worktreeGitDir,
        gitViewDir: (ws.paths as { gitViewDir?: string }).gitViewDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      })
      expect(res.code).not.toBe(0)
    } finally {
      await ws.cleanup()
    }
  })
})
