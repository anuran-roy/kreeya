import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyWorktreeChanges,
  hideSkillDirsInWorktree,
  materializeSkillView,
  runHardenedGit,
  runHardenedWorktreeGit,
  WorkspaceService,
} from '@kreeya/workspace'
import { NonoCliSandbox, reachableSkillDirs } from '@kreeya/sandbox-nono'
import { formatSkillBackupNotice } from '@kreeya/cli'
import { CheckpointManager } from '@kreeya/daemon'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function repoWithSkills(): Promise<string> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  const dir = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-'))
  await runHardenedGit(dir, ['init', '-b', 'main'])
  await fs.writeFile(path.join(dir, 'README.md'), 'hi\n')
  const agents = path.join(dir, '.agents', 'skills', 'audit')
  await fs.mkdir(agents, { recursive: true })
  await fs.writeFile(path.join(agents, 'SKILL.md'), '---\ndescription: Audit\n---\n# Audit Skill\n')
  await fs.mkdir(path.join(dir, '.kreeya', 'skills'), { recursive: true })
  await fs.symlink(path.join('..', '..', '.agents', 'skills', 'audit'), path.join(dir, '.kreeya', 'skills', 'audit'))
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], GIT_ENV)
  return dir
}

describe('Skill dirs are kept out of sandbox-writable worktrees (works without Landlock sub-path deny)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
  })

  it('removes skill dirs from the worktree, serves them from a host view, and keeps them in history', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-home-'))
    dirs.push(repo, home)

    const ws = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'skilldirs',
      repoRoot: repo,
      mode: 'root',
    })
    const { worktreePath, worktreeGitDir, skillViewDir, scratchRoot } = ws.paths
    const git = (args: string[]) => runHardenedWorktreeGit(worktreeGitDir, worktreePath, args)

    try {
      // Not on disk in the worktree: nothing a sandboxed shell could cat
      expect(await fs.lstat(path.join(worktreePath, '.agents', 'skills')).catch(() => null)).toBeNull()
      expect(await fs.lstat(path.join(worktreePath, '.kreeya', 'skills')).catch(() => null)).toBeNull()

      // View lives outside the sandbox grants (scratch root + worktree) and keeps relative symlinks working
      expect(path.relative(scratchRoot, skillViewDir).startsWith('..')).toBe(true)
      const viaSymlink = await fs.readFile(path.join(skillViewDir, '.kreeya', 'skills', 'audit', 'SKILL.md'), 'utf8')
      expect(viaSymlink).toContain('# Audit Skill')

      // git sees no deletions, so commits and pushes keep the skills
      expect((await git(['status', '--porcelain'])).stdout.trim()).toBe('')
      await fs.writeFile(path.join(worktreePath, 'feature.ts'), 'export {}\n')
      // A shell that recreates a skill dir must not get it committed or applied
      await fs.mkdir(path.join(worktreePath, '.agents', 'skills', 'evil'), { recursive: true })
      await fs.writeFile(path.join(worktreePath, '.agents', 'skills', 'evil', 'SKILL.md'), 'evil\n')

      const ckpt = new CheckpointManager('skilldirs', worktreePath, worktreeGitDir)
      const { sha } = await ckpt.createCheckpoint(1)
      const tree = (await git(['ls-tree', '-r', '--name-only', sha])).stdout
      expect(tree).toContain('.agents/skills/audit/SKILL.md')
      expect(tree).toContain('.kreeya/skills/audit')
      expect(tree).toContain('feature.ts')
      expect(tree).not.toContain('evil')

      const target = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-target-'))
      dirs.push(target)
      await runHardenedGit(repo, ['worktree', 'add', '--detach', target, 'HEAD'])
      const applied = await applyWorktreeChanges({
        sourceWorktreePath: worktreePath,
        sourceWorktreeGitDir: worktreeGitDir,
        baseSha: ws.paths.baseSha,
        targetDir: target,
        scratchDir: scratchRoot,
      })
      expect(applied.conflicts).toEqual([])
      expect(applied.appliedFiles).toContain('feature.ts')
      expect(applied.appliedFiles.some((f) => f.includes('skills'))).toBe(false)
      expect(await fs.readFile(path.join(target, '.agents', 'skills', 'audit', 'SKILL.md'), 'utf8')).toContain('Audit')
      await runHardenedGit(repo, ['worktree', 'remove', '--force', target]).catch(() => {})
    } finally {
      await ws.cleanup()
    }
    expect(await fs.lstat(skillViewDir).catch(() => null)).toBeNull()
  })

  it('read-only session on the user checkout leaves skills in place and is not vouched for', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-home-'))
    dirs.push(repo, home)
    const ws = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'ro',
      repoRoot: repo,
      mode: 'readonly',
    })
    try {
      // Never deletes from the user's checkout...
      expect(await fs.readFile(path.join(repo, '.agents', 'skills', 'audit', 'SKILL.md'), 'utf8')).toContain('Audit')
      // ...so the sandbox must not treat it as hidden.
      expect(ws.paths.skillDirsHidden).toBe(false)
      expect(reachableSkillDirs(ws.paths.worktreePath).sort()).toEqual(['.agents/skills', '.kreeya/skills'])
    } finally {
      await ws.cleanup()
    }
  })

  it('sandbox refuses to run commands where skill dirs are reachable and not hidden', async () => {
    const repo = await repoWithSkills()
    const scratch = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-sbx-'))
    dirs.push(repo, scratch)
    const sandbox = new NonoCliSandbox(new Context())
    const res = await sandbox.run({
      sessionId: 'guard',
      command: 'cat .agents/skills/audit/SKILL.md',
      scratchRoot: scratch,
      worktreeDir: repo,
      readOnlyWorktree: true,
      parentGitDir: path.join(repo, '.git'),
      allowDomains: [],
      memoryLimitMb: 512,
      timeoutMs: 10_000,
      maxOutputBytes: 65_536,
      skillDirsHidden: false,
    })
    expect(res.code).toBe(126)
    expect(res.stdout).toBe('')
    expect(res.stderr).toMatch(/\[sandbox:skills\] Refused to run/)
    // A skill dir reached through a symlinked parent counts too (it is what the shell sees).
    await fs.rm(path.join(repo, '.agents'), { recursive: true, force: true })
    await fs.rm(path.join(repo, '.kreeya'), { recursive: true, force: true })
    const elsewhere = path.join(scratch, 'elsewhere')
    await fs.mkdir(path.join(elsewhere, 'skills'), { recursive: true })
    await fs.symlink(elsewhere, path.join(repo, '.agents'))
    expect(reachableSkillDirs(repo)).toEqual(['.agents/skills'])
  })

  it('sandbox re-checks every command even when the workspace claims skills are hidden', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-home-'))
    dirs.push(repo, home)
    const ws = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'stale-flag',
      repoRoot: repo,
      mode: 'root',
    })
    try {
      expect(ws.paths.skillDirsHidden).toBe(true)
      // A skill dir reappears inside the Kreeya scratch worktree after provisioning.
      const back = path.join(ws.paths.worktreePath, '.agents', 'skills', 'audit')
      await fs.mkdir(back, { recursive: true })
      await fs.writeFile(path.join(back, 'SKILL.md'), '# Audit Skill\n')
      const sandbox = new NonoCliSandbox(new Context())
      const res = await sandbox.run({
        sessionId: 'stale-flag',
        command: 'cat .agents/skills/audit/SKILL.md',
        scratchRoot: ws.paths.scratchRoot,
        worktreeDir: ws.paths.worktreePath,
        parentGitDir: ws.paths.parentGitDir,
        allowDomains: [],
        memoryLimitMb: 512,
        timeoutMs: 10_000,
        maxOutputBytes: 65_536,
        skillDirsHidden: true, // stale/forged flag must not bypass the check
      })
      expect(res.code).toBe(126)
      expect(res.stdout).toBe('')
      expect(res.stderr).toMatch(/\[sandbox:skills\] Refused to run: \.agents\/skills/)
    } finally {
      await ws.cleanup()
    }
  })

  it('read-only session on a Kreeya scratch worktree with skills present is not vouched for', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-home-'))
    dirs.push(repo, home)
    // A scratch-located checkout that still has skills (never hidden because it is read-only).
    const scratchWt = path.join(home, 'scratch', 'ro-scratch', 'worktree')
    await fs.mkdir(path.dirname(scratchWt), { recursive: true })
    await runHardenedGit(repo, ['worktree', 'add', '--detach', scratchWt, 'HEAD'])
    const ws = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'ro-scratch',
      repoRoot: repo,
      mode: 'readonly',
      existingWorktreePath: scratchWt,
    })
    try {
      expect(await fs.readFile(path.join(scratchWt, '.agents', 'skills', 'audit', 'SKILL.md'), 'utf8')).toContain('Audit')
      expect(ws.paths.skillDirsHidden).toBe(false)
      expect(reachableSkillDirs(scratchWt).sort()).toEqual(['.agents/skills', '.kreeya/skills'])
    } finally {
      await ws.cleanup()
      await runHardenedGit(repo, ['worktree', 'remove', '--force', scratchWt]).catch(() => {})
    }
  })

  it('never follows a symlinked parent component when hiding (H2) and backs up local edits', async () => {
    const repo = await repoWithSkills()
    const outside = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-outside-'))
    const backups = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-bak-'))
    dirs.push(repo, outside, backups)
    const gitDir = path.join(repo, '.git')

    // `.kreeya -> outside`: hiding must leave outside/skills (and the link) untouched.
    await fs.mkdir(path.join(outside, 'skills', 'victim'), { recursive: true })
    await fs.writeFile(path.join(outside, 'skills', 'victim', 'keep.txt'), 'precious\n')
    await fs.rm(path.join(repo, '.kreeya'), { recursive: true, force: true })
    await fs.symlink(outside, path.join(repo, '.kreeya'))
    // Locally modified + untracked content under a real skill dir is moved, not deleted.
    await fs.appendFile(path.join(repo, '.agents', 'skills', 'audit', 'SKILL.md'), 'local edit\n')
    await fs.writeFile(path.join(repo, '.agents', 'skills', 'audit', 'notes.md'), 'untracked\n')

    const res = await hideSkillDirsInWorktree(gitDir, repo, backups)
    expect(await fs.readFile(path.join(outside, 'skills', 'victim', 'keep.txt'), 'utf8')).toBe('precious\n')
    expect((await fs.lstat(path.join(repo, '.kreeya'))).isSymbolicLink()).toBe(true)
    expect(await fs.lstat(path.join(repo, '.agents', 'skills')).catch(() => null)).toBeNull()
    expect(res.backedUp).toHaveLength(1)
    const bak = path.join(res.backedUp[0]!.to, 'audit')
    expect(await fs.readFile(path.join(bak, 'SKILL.md'), 'utf8')).toContain('local edit')
    expect(await fs.readFile(path.join(bak, 'notes.md'), 'utf8')).toBe('untracked\n')
  })

  it('a parent symlink to another in-worktree dir is left alone and the sandbox still refuses (finding 7)', async () => {
    const repo = await repoWithSkills()
    const backups = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-bak-'))
    dirs.push(repo, backups)

    // Tracked, unrelated in-worktree dir that happens to have a `skills` subtree.
    const docsSkills = path.join(repo, 'docs', 'skills')
    await fs.mkdir(docsSkills, { recursive: true })
    await fs.writeFile(path.join(docsSkills, 'guide.md'), 'unrelated tracked file\n')
    await runHardenedGit(repo, ['add', 'docs'])
    await runHardenedGit(repo, ['commit', '-m', 'docs'], GIT_ENV)
    // `.kreeya -> docs` (relative, stays inside the worktree).
    await fs.rm(path.join(repo, '.kreeya'), { recursive: true, force: true })
    await fs.symlink('docs', path.join(repo, '.kreeya'))

    const res = await hideSkillDirsInWorktree(path.join(repo, '.git'), repo, backups)
    expect(await fs.readFile(path.join(docsSkills, 'guide.md'), 'utf8')).toBe('unrelated tracked file\n')
    expect((await fs.lstat(path.join(repo, '.kreeya'))).isSymbolicLink()).toBe(true)
    expect(res.backedUp).toEqual([])
    // Not deleted, but still reachable through the link, so the sandbox must refuse to run.
    expect(reachableSkillDirs(repo)).toContain('.kreeya/skills')
  })

  it('records skill backups on the workspace when a scratch worktree had local skill edits (finding 6)', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-home-'))
    dirs.push(repo, home)
    const first = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'edits',
      repoRoot: repo,
      mode: 'root',
    })
    expect(first.paths.skillDirBackups).toEqual([])
    // A skill edit reappears in the worktree before the session is resumed.
    const edited = path.join(first.paths.worktreePath, '.agents', 'skills', 'audit')
    await fs.mkdir(edited, { recursive: true })
    await fs.writeFile(path.join(edited, 'SKILL.md'), '# Audit Skill\nmy local edit\n')

    // Each WorkspaceService registers itself on its own Context.
    const resumed = await WorkspaceService.provision(new Context(), {
      kreeyaHome: home,
      sessionId: 'edits',
      repoRoot: repo,
      mode: 'root',
      existingWorktreePath: first.paths.worktreePath,
    })
    try {
      expect(resumed.paths.skillDirBackups).toHaveLength(1)
      const { to } = resumed.paths.skillDirBackups[0]!
      expect(await fs.readFile(path.join(to, 'audit', 'SKILL.md'), 'utf8')).toContain('my local edit')
      expect(path.relative(resumed.paths.scratchRoot, to).startsWith('..')).toBe(true)
      expect(await fs.lstat(path.join(resumed.paths.worktreePath, '.agents', 'skills')).catch(() => null)).toBeNull()

      const notice = formatSkillBackupNotice(resumed.paths.skillDirBackups)
      expect(notice).toContain('Moved 1 skill folder')
      expect(notice).toContain(to)
      expect(notice).toContain('Nothing was deleted')
      expect(formatSkillBackupNotice([])).toBeNull()
      expect(formatSkillBackupNotice(undefined)).toBeNull()
    } finally {
      await resumed.cleanup()
    }
  })

  it('removes unmodified skill dirs without a backup', async () => {
    const repo = await repoWithSkills()
    const backups = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-bak-'))
    dirs.push(repo, backups)
    const res = await hideSkillDirsInWorktree(path.join(repo, '.git'), repo, backups)
    expect(res.backedUp).toEqual([])
    expect(await fs.lstat(path.join(repo, '.agents', 'skills')).catch(() => null)).toBeNull()
    expect(await fs.lstat(path.join(repo, '.kreeya', 'skills')).catch(() => null)).toBeNull()
    expect(await fs.readdir(backups)).toEqual([])
  })

  it('skill view fails closed on git errors and is stable under concurrent provisioning', async () => {
    const repo = await repoWithSkills()
    const home = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-skilldirs-view-'))
    dirs.push(repo, home)
    const gitDir = path.join(repo, '.git')
    const view = path.join(home, 'skill-views', 's1')

    await expect(materializeSkillView(gitDir, repo, view, 'no-such-ref')).rejects.toThrow()
    expect(await fs.lstat(view).catch(() => null)).toBeNull()

    await Promise.all(Array.from({ length: 6 }, () => materializeSkillView(gitDir, repo, view, 'HEAD')))
    const file = path.join(view, '.kreeya', 'skills', 'audit', 'SKILL.md')
    expect(await fs.readFile(file, 'utf8')).toContain('# Audit Skill')
    const ino = (await fs.stat(file)).ino
    // Re-materializing the same ref leaves the existing view in place (no window where it is gone).
    await materializeSkillView(gitDir, repo, view, 'HEAD')
    expect((await fs.stat(file)).ino).toBe(ino)
    const leftovers = (await fs.readdir(path.dirname(view))).filter((n) => /\.(tmp|old)-|\.lock$/.test(n))
    expect(leftovers).toEqual([])
  })
})
