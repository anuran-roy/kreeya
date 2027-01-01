import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from 'cordis'
import { ExecPolicyService } from '@kreeya/policy'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import {
  ExecResult,
  NonoShellSpec,
  reachableSkillDirs,
} from '@kreeya/sandbox-nono'
import { SessionToolsService } from '@kreeya/tools'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'

/**
 * Mirrors the real sandbox's fail-closed skill-dir check without requiring nono to be able to
 * initialize inside this test sandbox.
 */
class FakeSandbox extends Service {
  calls: NonoShellSpec[] = []

  constructor(ctx: Context) {
    super(ctx, 'sandbox')
  }

  async run(spec: NonoShellSpec): Promise<ExecResult> {
    this.calls.push(spec)
    const exposed = reachableSkillDirs(spec.worktreeDir)
    if (exposed.length > 0) {
      return {
        code: 126,
        stdout: '',
        stderr: `[sandbox:skills] Refused to run: ${exposed.join(', ')} is reachable in ${spec.worktreeDir}\n`,
        timedOut: false,
        aborted: false,
      }
    }
    return { code: 0, stdout: 'ok\n', stderr: '', timedOut: false, aborted: false }
  }
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function initRepo(): Promise<{ repo: string; base: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skill-lockout-'))
  const repo = path.join(base, 'repo')
  await fs.mkdir(repo, { recursive: true })
  await runHardenedGit(repo, ['init', '-b', 'main'], GIT_ENV)
  await fs.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await runHardenedGit(repo, ['add', '.'], GIT_ENV)
  await runHardenedGit(repo, ['commit', '-m', 'initial'], GIT_ENV)
  return { repo, base }
}

describe('skill folder lockout recovery', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('moves a command-created .agents/skills folder to skill-backups and runs the next command', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skill-lockout-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const cfg = KreeyaConfigSchema.parse({
      rootServices: { classifierMode: 'off' },
      security: { allowDomains: [] },
    })
    const ctx = new Context()
    new ExecPolicyService(ctx, () => cfg)
    const sandbox = new FakeSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'lockout',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })
    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => cfg,
    })

    // Simulate a command creating a skill folder in the session worktree.
    const created = path.join(ws.paths.worktreePath, '.agents', 'skills', 'foo')
    await fs.mkdir(created, { recursive: true })
    await fs.writeFile(path.join(created, 'SKILL.md'), '# Foo\n')

    const res = await tools.shell(
      { command: 'echo ok', intentSummary: 'test lockout recovery' },
      { approvedByUser: true, trusted: true },
    )
    expect(res.exec?.code, res.exec?.stderr).toBe(0)
    expect(res.exec?.stdout).toContain('ok')
    expect(sandbox.calls).toHaveLength(1)
    expect(reachableSkillDirs(sandbox.calls[0]!.worktreeDir)).toEqual([])
    expect(res.exec?.stderr).toContain('Moved 1 skill folder')
    expect(res.exec?.stderr).toContain('Nothing was deleted')
    expect(await fs.lstat(path.join(ws.paths.worktreePath, '.agents', 'skills')).catch(() => null)).toBeNull()

    const backupSessionDir = path.join(home, 'skill-backups', 'lockout')
    const stamps = await fs.readdir(backupSessionDir)
    expect(stamps).toHaveLength(1)
    const backedUp = path.join(backupSessionDir, stamps[0]!, '.agents', 'skills', 'foo', 'SKILL.md')
    expect(await fs.readFile(backedUp, 'utf8')).toBe('# Foo\n')
  })

  it('keeps refusing when the backup move fails', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skill-lockout-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const cfg = KreeyaConfigSchema.parse({
      rootServices: { classifierMode: 'off' },
      security: { allowDomains: [] },
    })
    const ctx = new Context()
    new ExecPolicyService(ctx, () => cfg)
    new FakeSandbox(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'lockout-fail',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })
    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => cfg,
    })

    const created = path.join(ws.paths.worktreePath, '.agents', 'skills', 'foo')
    await fs.mkdir(created, { recursive: true })
    await fs.writeFile(path.join(created, 'SKILL.md'), '# Foo\n')
    // Make the backup root impossible to create so the move fails.
    await fs.writeFile(path.join(home, 'skill-backups'), 'not a directory\n')

    const res = await tools.shell(
      { command: 'echo should-not-run', intentSummary: 'test failed backup' },
      { approvedByUser: true, trusted: true },
    )
    expect(res.exec?.code).toBe(126)
    expect(res.exec?.stdout).toBe('')
    expect(res.exec?.stderr).toMatch(/\[sandbox:skills\] Refused to run/)
    expect(await fs.readFile(path.join(created, 'SKILL.md'), 'utf8')).toBe('# Foo\n')
  })
})
