import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  ApprovalBrokerService,
  CheckpointManager,
  commandMatchesPrefix,
  loadProjectAllowlist,
  saveProjectAllowlistRule,
} from '@kreeya/daemon'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { buildNonoArgs, NonoCliSandbox, parseProcessTreeRssKb } from '@kreeya/sandbox-nono'
import { SessionSkillsService } from '@kreeya/skills'
import { SessionToolsService } from '@kreeya/tools'
import { runHardenedGit, runHardenedWorktreeGit, WorkspaceService } from '@kreeya/workspace'

async function initPnpmMonorepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-mono-'))
  await fs.mkdir(path.join(dir, 'packages/app'), { recursive: true })
  await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf8')
  await fs.writeFile(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf8')
  await fs.writeFile(path.join(dir, 'packages/app/index.ts'), 'export const app = 1\n', 'utf8')
  await runHardenedGit(dir, ['init'])
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  // Host-installed dependencies (gitignored via node_modules/)
  await fs.mkdir(path.join(dir, 'node_modules/zod'), { recursive: true })
  await fs.writeFile(path.join(dir, 'node_modules/zod/index.d.ts'), 'export type ZodType = unknown\n', 'utf8')
  await fs.mkdir(path.join(dir, 'packages/app/node_modules/left-pad'), { recursive: true })
  await fs.writeFile(
    path.join(dir, 'packages/app/node_modules/left-pad/index.js'),
    'module.exports = (s) => s\n',
    'utf8',
  )
  return dir
}

describe('Round 2 fixes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('Item 1: excludes nested node_modules symlinks from checkpoint, snapshot, and commit trees with clean git status', async () => {
    const repo = await initPnpmMonorepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-home-'))
    const ctx = new Context()
    cleanups.push(async () => {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const repoExcludeBefore = await fs
      .readFile(path.join(repo, '.git/info/exclude'), 'utf8')
      .catch(() => '')

    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'r2-item1',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    // Host repo's .git/info/exclude must never be mutated by session provisioning
    const repoExcludeAfter = await fs
      .readFile(path.join(repo, '.git/info/exclude'), 'utf8')
      .catch(() => '')
    expect(repoExcludeAfter).toBe(repoExcludeBefore)

    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => KreeyaConfigSchema.parse({}),
    })
    const checkpoints = new CheckpointManager('r2-item1', ws.paths.worktreePath, ws.paths.worktreeGitDir)

    // Clean git status before any edits despite hydrated node_modules symlinks
    expect((await tools.gitStatus()).trim()).toBe('')

    await fs.writeFile(path.join(ws.paths.worktreePath, 'packages/app/index.ts'), 'export const app = 2\n', 'utf8')

    const cp = await checkpoints.createCheckpoint(1)
    const snapSha = await tools.gitSnapshotCommit(ws.paths.worktreePath, 'refs/kreeya/snapshots/r2-1')
    const commit = await tools.gitCommit('update app')

    // Clean git status after commit
    expect((await tools.gitStatus()).trim()).toBe('')

    for (const sha of [cp.sha, snapSha, commit.sha]) {
      const { stdout: tree } = await runHardenedWorktreeGit(
        ws.paths.worktreeGitDir,
        ws.paths.worktreePath,
        ['ls-tree', '-r', '--name-only', sha],
      )
      const entries = tree.split('\n').map((l) => l.trim()).filter(Boolean)
      expect(entries.some((e) => e === 'node_modules' || e.endsWith('/node_modules'))).toBe(false)
      expect(entries).toContain('packages/app/index.ts')
      // Verify each tree actually captured the edited file content (not stale pre-edit HEAD)
      const { stdout: blob } = await runHardenedWorktreeGit(
        ws.paths.worktreeGitDir,
        ws.paths.worktreePath,
        ['show', `${sha}:packages/app/index.ts`],
      )
      expect(blob).toBe('export const app = 2\n')
    }
  })

  it('Item 2: allows read_file and grep inside linked node_modules (extraReadPaths) while rejecting escapes', async () => {
    const repo = await initPnpmMonorepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-item2-home-'))
    const outsideFile = path.join(home, 'outside-secret.txt')
    await fs.writeFile(outsideFile, 'secret\n', 'utf8')
    const ctx = new Context()
    cleanups.push(async () => {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'r2-item2',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => KreeyaConfigSchema.parse({}),
    })

    expect(await tools.read('node_modules/zod/index.d.ts')).toContain('export type ZodType')
    expect(await tools.read('packages/app/node_modules/left-pad/index.js')).toContain('module.exports')

    const grepHits = await tools.grep('ZodType', 'node_modules')
    expect(grepHits.length).toBeGreaterThan(0)
    expect(grepHits[0]?.file).toBe('node_modules/zod/index.d.ts')

    // Writes into linked node_modules and reads outside worktree/extraReadPaths must still throw
    await expect(tools.writeFile('node_modules/zod/pwn.js', 'bad')).rejects.toThrow(
      /escapes worktree boundary/i,
    )
    await expect(tools.read(outsideFile)).rejects.toThrow(/escapes worktree boundary/i)
    await expect(tools.read('../../etc/passwd')).rejects.toThrow(/escapes worktree boundary/i)

    // An escaping repo node_modules symlink pointing outside the repo must NOT be admitted
    const escapingRepo = await initPnpmMonorepo()
    await fs.rm(path.join(escapingRepo, 'node_modules'), { recursive: true, force: true })
    await fs.symlink(home, path.join(escapingRepo, 'node_modules'), 'dir')
    const ctx2 = new Context()
    cleanups.push(async () => {
      await fs.rm(escapingRepo, { recursive: true, force: true })
    })
    const ws2 = await WorkspaceService.provision(ctx2, {
      kreeyaHome: home,
      sessionId: 'r2-item2-escape',
      repoRoot: escapingRepo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws2.cleanup().catch(() => {})
    })
    const tools2 = new SessionToolsService(ctx2, {
      readOnly: false,
      getTurnConfig: () => KreeyaConfigSchema.parse({}),
    })
    const realHome = await fs.realpath(home)
    expect(ws2.paths.extraReadPaths).not.toContain(realHome)
    await expect(tools2.read(outsideFile)).rejects.toThrow(/escapes worktree boundary/i)
    await expect(tools2.read('node_modules/outside-secret.txt')).rejects.toThrow(
      /ENOENT|escapes worktree boundary/i,
    )
  })

  it('Item 3: refuses redirections, backgrounding, and chaining in approval prefix matching', () => {
    expect(commandMatchesPrefix('pnpm test', 'pnpm test')).toBe(true)
    expect(commandMatchesPrefix('pnpm test --watch', 'pnpm test')).toBe(true)

    const blocked = [
      'pnpm test > out.txt',
      'pnpm test >> log.txt',
      'pnpm test < in.txt',
      'pnpm test 2>&1',
      'pnpm test 2> err.txt',
      'pnpm test &',
      'pnpm test && rm -rf /',
      'pnpm test ; echo pwn',
      'pnpm test | cat',
    ]
    for (const cmd of blocked) {
      expect(commandMatchesPrefix(cmd, 'pnpm test'), `expected "${cmd}" to be refused`).toBe(false)
      expect(commandMatchesPrefix(cmd, cmd), `expected exact unsafe "${cmd}" to be refused`).toBe(
        false,
      )
    }
  })

  it('Item 4: exposes approved skill extra files read-only after load_skill without widening writes', async () => {
    const repo = await initPnpmMonorepo()
    // Add a committed skill with a patterns/ subdirectory (matching tui-design layout)
    await fs.mkdir(path.join(repo, '.agents/skills/tui-design/patterns'), { recursive: true })
    await fs.writeFile(
      path.join(repo, '.agents/skills/tui-design/SKILL.md'),
      '---\nname: tui-design\ndescription: TUI design patterns\n---\nSee patterns/layout.md\n',
      'utf8',
    )
    await fs.writeFile(
      path.join(repo, '.agents/skills/tui-design/patterns/layout.md'),
      '# Layout Pattern\nUse sticky bottom scroll.\n',
      'utf8',
    )
    await runHardenedGit(repo, ['add', '.agents/skills/tui-design'])
    await runHardenedGit(repo, ['commit', '-m', 'add tui-design skill'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-item4-home-'))
    const ctx = new Context()
    cleanups.push(async () => {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    })

    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'r2-item4',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })

    const skills = new SessionSkillsService(
      ctx,
      () => [
        {
          dir: path.join(ws.paths.skillViewDir, '.agents/skills'),
          source: 'repo-committed',
          allowedTargetRoots: [ws.paths.skillViewDir],
        },
      ],
      async () => {},
      async () => {},
    )
    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => KreeyaConfigSchema.parse({}),
    })

    const scan = await skills.scanAtUserTurn()
    const tuiSkill = scan.pending.find((s) => s.id === 'tui-design')
    expect(tuiSkill).toBeDefined()

    // Before approval/load_skill, extra files in skillViewDir cannot be read
    const patternPath = path.join(tuiSkill!.canonicalDir, 'patterns/layout.md')
    await expect(tools.read(patternPath)).rejects.toThrow(/escapes worktree boundary/i)

    // Approve and load_skill -> read_file can now read patterns/layout.md, but writes remain forbidden
    // and skill dir is NOT added to workspace.paths.extraReadPaths (so nono shell cannot bypass load_skill)
    await skills.enableByUser(tuiSkill!.id, tuiSkill!.sha256, 1)
    const loaded = await tools.load_skill('tui-design')
    expect(loaded).toContain('1 extra file(s) available read-only under')
    expect(loaded).toContain('patterns/layout.md')
    expect(ws.paths.extraReadPaths).not.toContain(tuiSkill!.canonicalDir)

    expect(await tools.read(patternPath)).toContain('Use sticky bottom scroll.')
    const grepSkill = await tools.grep('sticky bottom', patternPath)
    expect(grepSkill).toHaveLength(1)
    await expect(tools.writeFile(patternPath, 'tampered')).rejects.toThrow(
      /escapes worktree boundary/i,
    )

    // Mid-session tampering with an approved skill's extra file must be caught on the next
    // read_file, revoking both the skill pin and access
    await fs.writeFile(patternPath, '# Tampered\n', 'utf8')
    await expect(tools.read(patternPath)).rejects.toThrow(/SHA-256 verification/i)
    expect(skills.getApprovedPins().find((p) => p.id === 'tui-design')).toBeUndefined()
    await expect(tools.read(patternPath)).rejects.toThrow(/escapes worktree boundary/i)
  })

  it('Item 5: passes --memory when cgroup v2 is supported and falls back to host-side RSS watchdog otherwise', async () => {
    const linuxWithCgroup = buildNonoArgs(
      {
        sessionId: 'r2-mem-cg',
        command: 'echo ok',
        scratchRoot: '/tmp/s',
        worktreeDir: '/tmp/s/wt',
        parentGitDir: '/tmp/repo/.git',
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 5000,
        maxOutputBytes: 1024,
      },
      { isLinux: true, supportsMemoryFlag: true },
    )
    expect(linuxWithCgroup).toContain('--memory')
    expect(linuxWithCgroup).toContain('512M')

    const linuxNoCgroup = buildNonoArgs(
      {
        sessionId: 'r2-mem-nocg',
        command: 'echo ok',
        scratchRoot: '/tmp/s',
        worktreeDir: '/tmp/s/wt',
        parentGitDir: '/tmp/repo/.git',
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 5000,
        maxOutputBytes: 1024,
      },
      { isLinux: true, supportsMemoryFlag: false },
    )
    expect(linuxNoCgroup).not.toContain('--memory')
    expect(linuxNoCgroup[linuxNoCgroup.length - 1]).not.toContain('ulimit -v')

    // Unit test for process-tree RSS aggregation (union of pgid and ppid descendants)
    const fakePs = [
      '  100    1  100  10240', // root nono process
      '  101  100  100  20480', // child in same pgid
      '  102  101  102  30720', // grandchild that called setsid() (different pgid, descendant via ppid)
      '  103    1  100   5120', // reparented to PID 1, still in pgid 100
      '  999    1  999 999999', // unrelated process
    ].join('\n')
    const parsed = parseProcessTreeRssKb(fakePs, 100)
    expect(parsed.totalRssKb).toBe(10240 + 20480 + 30720 + 5120)
    expect(parsed.pids.sort((a, b) => a - b)).toEqual([100, 101, 102, 103])

    const sandboxSupported = new NonoCliSandbox(new Context(), { supportsMemoryFlag: true })
    expect(sandboxSupported.probe.memoryCap).toBe('cgroup')

    const sandboxWatchdog = new NonoCliSandbox(new Context(), {
      supportsMemoryFlag: false,
      rssPollIntervalMs: 50,
    })
    expect(sandboxWatchdog.probe.memoryCap).toBe('rss-watchdog')

    const sandboxUnsupported = new NonoCliSandbox(new Context(), {
      supportsMemoryFlag: false,
      psBin: '/nonexistent/ps-binary',
    })
    expect(sandboxUnsupported.probe.memoryCap).toBe('unsupported')

    // Live sandbox test: RSS watchdog kills a sandboxed process that exceeds memoryLimitMb
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-item5-rss-'))
    cleanups.push(async () => {
      await fs.rm(tmp, { recursive: true, force: true })
    })
    const wt = path.join(tmp, 'wt')
    const gitDir = path.join(tmp, '.git')
    await fs.mkdir(wt, { recursive: true })
    await fs.mkdir(path.join(gitDir, 'objects'), { recursive: true })
    await fs.mkdir(path.join(gitDir, 'refs'), { recursive: true })
    await fs.writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

    const res = await sandboxWatchdog.run({
      sessionId: 'r2-item5-rss',
      command: `${JSON.stringify(process.execPath)} -e "const b = Buffer.alloc(128 * 1024 * 1024, 1); setTimeout(() => console.log(b.length), 10000)"`,
      scratchRoot: tmp,
      worktreeDir: wt,
      parentGitDir: gitDir,
      allowDomains: [],
      memoryLimitMb: 64,
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
    })
    expect(res.memoryExceeded).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(res.stderr).toContain('[sandbox:memory]')
    expect(res.stderr).toContain('[rss-watchdog]')
  })

  it('Item 6: honours committed .kreeya/allowlist.json only in trusted repos and does not gitignore it', async () => {
    const repo = await initPnpmMonorepo()
    cleanups.push(async () => {
      await fs.rm(repo, { recursive: true, force: true })
    })

    saveProjectAllowlistRule(repo, 'run_shell', 'pnpm test')
    const rules = loadProjectAllowlist(repo)
    expect(rules).toEqual([{ tool: 'run_shell', prefix: 'pnpm test' }])

    const ctx = new Context()
    const broker = new ApprovalBrokerService(ctx)
    // Untrusted repo: allowlist must be ignored
    expect(
      broker.hasSessionGrant('s1', 'run_shell', 'pnpm test --watch', {
        repoRoot: repo,
        isRepoTrusted: false,
      }),
    ).toBe(false)
    // Trusted repo: matching prefix is honoured, redirected/chained payload is still refused
    expect(
      broker.hasSessionGrant('s1', 'run_shell', 'pnpm test --watch', {
        repoRoot: repo,
        isRepoTrusted: true,
      }),
    ).toBe(true)
    expect(
      broker.hasSessionGrant('s1', 'run_shell', 'pnpm test > out.txt', {
        repoRoot: repo,
        isRepoTrusted: true,
      }),
    ).toBe(false)

    // Kreeya's own .gitignore must not ignore .kreeya/allowlist.json
    const gitignore = await fs.readFile(path.resolve(process.cwd(), '.gitignore'), 'utf8')
    expect(gitignore.split(/\r?\n/).map((l) => l.trim())).not.toContain('.kreeya/allowlist.json')
  })

  it('Item 7: skill-dir refusal message tells the user to run /undo to clear it', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-r2-item7-'))
    cleanups.push(async () => {
      await fs.rm(tmp, { recursive: true, force: true })
    })
    const wt = path.join(tmp, 'wt')
    await fs.mkdir(path.join(wt, '.agents/skills'), { recursive: true })

    const ctx = new Context()
    const sandbox = new NonoCliSandbox(ctx)
    const res = await sandbox.run({
      sessionId: 'r2-item7',
      command: 'echo hi',
      scratchRoot: tmp,
      worktreeDir: wt,
      parentGitDir: path.join(tmp, '.git'),
      allowDomains: [],
      memoryLimitMb: 512,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    })
    expect(res.code).toBe(126)
    expect(res.stderr).toContain('[sandbox:skills] Refused to run')
    expect(res.stderr).toContain('run /undo to clear this')
  })
})
