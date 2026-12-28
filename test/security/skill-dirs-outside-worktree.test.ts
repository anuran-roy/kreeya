import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { applyWorktreeChanges, runHardenedGit, runHardenedWorktreeGit, WorkspaceService } from '@kreeya/workspace'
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
})
