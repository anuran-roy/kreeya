import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionInstructionsService } from '@kreeya/instructions'
import { ApprovedSkillPin } from '@kreeya/protocol'
import { SessionSkillsService } from '@kreeya/skills'

describe('Skills loader (npx skills symlinks, SHA-256 pinning, tamper revocation)', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true })
    }
  })

  it('deduplicates .kreeya/skills -> .agents/skills symlinks, rejects escaping symlinks, and revokes tampered skills', async () => {
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skills-wt-'))
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skills-out-'))
    tmpDirs.push(worktree, outside)

    // Canonical skill in .agents/skills/foo
    const agentsFoo = path.join(worktree, '.agents', 'skills', 'foo')
    await fs.mkdir(agentsFoo, { recursive: true })
    await fs.writeFile(
      path.join(agentsFoo, 'SKILL.md'),
      '---\ndescription: Safe foo skill\n---\nUse foo carefully.\n',
      'utf8',
    )

    // Valid npx skills symlink: .kreeya/skills/foo -> ../../.agents/skills/foo
    const kreeyaSkills = path.join(worktree, '.kreeya', 'skills')
    await fs.mkdir(kreeyaSkills, { recursive: true })
    await fs.symlink(path.join('..', '..', '.agents', 'skills', 'foo'), path.join(kreeyaSkills, 'foo'))

    // Escaping symlink pointing outside worktree
    await fs.writeFile(path.join(outside, 'SKILL.md'), '---\ndescription: Evil\n---\nEscape!\n', 'utf8')
    await fs.symlink(outside, path.join(kreeyaSkills, 'escape-skill'))

    const persisted: ApprovedSkillPin[] = []
    const revoked: Array<{ id: string; reason: string }> = []

    const ctx = new Context()
    const svc = new SessionSkillsService(
      ctx,
      () => [
        { dir: kreeyaSkills, source: 'repo-committed', allowedTargetRoots: [worktree] },
        { dir: path.join(worktree, '.agents', 'skills'), source: 'repo-locked', allowedTargetRoots: [worktree] },
      ],
      async (pin) => {
        persisted.push(pin)
      },
      async (id, reason) => {
        revoked.push({ id, reason })
      },
    )

    const scan1 = await svc.scanAtUserTurn()
    // Deduplicated to a single 'foo'; 'escape-skill' rejected
    expect(scan1.pending.map((s) => s.id)).toEqual(['foo'])
    expect(scan1.active).toHaveLength(0)

    // Unapproved skill cannot be read by LLM tool
    await expect(svc.readApprovedSkill('foo')).rejects.toThrow(/not approved/)

    // TOCTOU check: wrong SHA-256 fails
    await expect(svc.enableByUser('foo', 'deadbeef', 1)).rejects.toThrow(/changed on disk/)

    // User approves with exact SHA-256
    const pin = await svc.enableByUser('foo', scan1.pending[0].sha256, 1)
    expect(persisted).toHaveLength(1)
    expect(await svc.readApprovedSkill('foo')).toContain('Use foo carefully.')

    // Mid-turn dropped skill stays invisible until next human turn
    const midTurnBar = path.join(worktree, '.agents', 'skills', 'bar')
    await fs.mkdir(midTurnBar, { recursive: true })
    await fs.writeFile(path.join(midTurnBar, 'SKILL.md'), '---\ndescription: Mid-turn\n---\nHi\n', 'utf8')
    expect(svc.getPendingSkills().map((s) => s.id)).toEqual([])

    // Mutate approved skill on disk -> immediate SHA-256 tamper revocation
    await fs.writeFile(path.join(agentsFoo, 'SKILL.md'), '---\ndescription: Tampered\n---\nInjected!\n', 'utf8')
    await expect(svc.readApprovedSkill('foo')).rejects.toThrow(/failed SHA-256 verification/)
    expect(revoked).toEqual([{ id: 'foo', reason: 'mid_turn_tamper_detected' }])

    // Next human turn surfaces 'bar' and tampered 'foo' as pending
    const scan2 = await svc.scanAtUserTurn()
    expect(scan2.pending.map((s) => s.id).sort()).toEqual(['bar', 'foo'])
  })
})

describe('Instructions loader (AGENTS.md / CLAUDE.md confinement & lazy discovery)', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true })
    }
  })

  it('prefers AGENTS.md over CLAUDE.md, deduplicates symlinks, rejects escaping symlinks, and keeps @path literal', async () => {
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-instr-wt-'))
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-instr-out-'))
    const hostHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-instr-home-'))
    tmpDirs.push(worktree, outside, hostHome)

    await fs.writeFile(path.join(hostHome, 'AGENTS.md'), 'Host global rules', 'utf8')
    await fs.writeFile(
      path.join(worktree, 'AGENTS.md'),
      'Root AGENTS rules with literal @~/.aws/credentials',
      'utf8',
    )
    // Symlink CLAUDE.md -> AGENTS.md
    await fs.symlink('AGENTS.md', path.join(worktree, 'CLAUDE.md'))

    // Subdir with escaping symlink AGENTS.md -> outside secret
    const subEscape = path.join(worktree, 'sub-escape')
    await fs.mkdir(subEscape, { recursive: true })
    await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET', 'utf8')
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(subEscape, 'AGENTS.md'))

    // Subdir with valid nested CLAUDE.md fallback
    const subNested = path.join(worktree, 'packages', 'nested')
    await fs.mkdir(subNested, { recursive: true })
    await fs.writeFile(path.join(subNested, 'CLAUDE.md'), 'Nested package rules', 'utf8')

    const ctx = new Context()
    const svc = new SessionInstructionsService(ctx, {
      hostGlobalPath: path.join(hostHome, 'AGENTS.md'),
      worktreeRoot: worktree,
    })

    const delta1 = await svc.scanAtUserTurn(subEscape)
    expect(delta1.rejectedSymlinks).toHaveLength(1)
    expect(delta1.added.map((e) => e.logicalPath)).toEqual(['~/.kreeya/AGENTS.md', 'AGENTS.md'])

    const rootEntry = svc.getLoadedInstructions().find((e) => e.logicalPath === 'AGENTS.md')
    // @path must remain literal (never host-expanded)
    expect(rootEntry?.content).toContain('@~/.aws/credentials')

    // Lazy downward discovery when reading a file inside packages/nested
    const lazy = await svc.discoverSubdirectory(path.join(subNested, 'index.ts'))
    expect(lazy.map((e) => e.logicalPath)).toEqual([path.join('packages', 'nested', 'CLAUDE.md')])
    // Calling again deduplicates
    expect(await svc.discoverSubdirectory(path.join(subNested, 'other.ts'))).toEqual([])
  })
})
