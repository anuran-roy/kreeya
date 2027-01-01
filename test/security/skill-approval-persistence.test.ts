import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaDaemon } from '@kreeya/daemon'

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  }).trim()
}

async function createRepo(root: string, name: string, skillBody: string): Promise<string> {
  const repo = path.join(root, name)
  await fs.mkdir(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repo, 'README.md'), '# test repo\n', 'utf8')
  const skillDir = path.join(repo, '.agents', 'skills', 'demo')
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    `---\ndescription: Demo skill\n---\n${skillBody}\n`,
    'utf8',
  )
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  return repo
}

async function hostApprovals(kreeyaHome: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs
    .readFile(path.join(kreeyaHome, 'skill-approvals.json'), 'utf8')
    .catch(() => null)
  if (!raw) return []
  const parsed = JSON.parse(raw) as { approvals?: Array<Record<string, unknown>> }
  return parsed.approvals ?? []
}

describe('Skill approvals persist in host-only state', () => {
  const cleanupDirs: string[] = []
  const daemons: KreeyaDaemon[] = []

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {})
    for (const dir of cleanupDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('restores same hash, rejects changed hash, different repo and untrusted repo, and supports revoke', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-skill-approvals-'))
    cleanupDirs.push(root)
    const kreeyaHome = path.join(root, 'home')
    await fs.mkdir(kreeyaHome, { recursive: true })

    const repo = await createRepo(root, 'repo-a', 'Use demo carefully.')
    const repoReal = await fs.realpath(repo)
    const otherRepo = await createRepo(root, 'repo-b', 'Use demo carefully.')

    const daemon = new KreeyaDaemon({
      kreeyaHome,
      repoRoot: repo,
      enableReviewWorkflow: false,
      autoStartClassifier: false,
    })
    daemons.push(daemon)
    // Avoid binding a Unix socket (blocked in some sandboxes); load config directly.
    await fs.mkdir(path.join(kreeyaHome, 'run'), { recursive: true, mode: 0o700 })
    await fs.mkdir(path.join(kreeyaHome, 'sessions'), { recursive: true, mode: 0o700 })
    await fs.mkdir(path.join(kreeyaHome, 'scratch'), { recursive: true, mode: 0o700 })
    await daemon.config.loadAndStage()
    await daemon.config.trustRepo(repo)
    await daemon.config.trustRepo(otherRepo)
    await daemon.reloadConfig(repo)

    // Approve in the first session.
    const session1 = await daemon.createSession(repo)
    const scan1 = await session1.listSkills(true)
    const pending = scan1.pending.find((s) => s.id === 'demo')
    expect(pending).toBeDefined()
    await session1.enableSkill(pending!.id, pending!.sha256)

    const saved = await hostApprovals(kreeyaHome)
    expect(saved).toContainEqual(
      expect.objectContaining({
        repoRealPath: repoReal,
        skillId: 'demo',
        sha256: pending!.sha256,
      }),
    )

    // Same hash in a new session for the same repo restores the approval.
    const session2 = await daemon.createSession(repo)
    expect(session2.skills.getApprovedPins().map((p) => p.id)).toContain('demo')
    expect(session2.skills.getApprovedPins().find((p) => p.id === 'demo')?.sha256).toBe(
      pending!.sha256,
    )
    expect(session2.skills.getPendingSkills().map((p) => p.id)).not.toContain('demo')

    // Revoke removes the active approval and the host record, and stages the skill again.
    const revoke = await daemon.commands.execute('/unapprove demo', session2)
    expect(revoke.output).toContain('Revoked skill "demo"')
    expect(session2.skills.getApprovedPins().map((p) => p.id)).not.toContain('demo')
    expect(session2.skills.getPendingSkills().map((p) => p.id)).toContain('demo')
    expect(await hostApprovals(kreeyaHome)).not.toContainEqual(
      expect.objectContaining({ repoRealPath: repoReal, skillId: 'demo' }),
    )

    // Re-approve so the remaining cases have a saved approval to consider.
    const reapprove = session2.skills.getPendingSkills().find((s) => s.id === 'demo')!
    await session2.enableSkill(reapprove.id, reapprove.sha256)

    // Different repo with the same skill id and hash must not inherit the approval.
    const otherSession = await daemon.createSession(otherRepo)
    const otherScan = await otherSession.listSkills(true)
    expect(otherScan.active.map((p) => p.id)).not.toContain('demo')
    expect(otherScan.pending.map((p) => p.id)).toContain('demo')

    // Untrusted repo must not restore the approval even though the host record exists.
    await fs.rm(path.join(kreeyaHome, 'trusted-repos.json'), { force: true })
    const untrustedSession = await daemon.createSession(repo)
    const untrustedScan = await untrustedSession.listSkills(true)
    expect(untrustedScan.active.map((p) => p.id)).not.toContain('demo')
    expect(untrustedScan.pending.map((p) => p.id)).toContain('demo')

    // Changed hash goes back to pending and drops the stale host approval.
    await daemon.config.trustRepo(repo)
    await daemon.reloadConfig(repo)
    await fs.writeFile(
      path.join(repo, '.agents', 'skills', 'demo', 'SKILL.md'),
      '---\ndescription: Demo skill\n---\nChanged body.\n',
      'utf8',
    )
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'change skill'])
    const changedSession = await daemon.createSession(repo)
    expect(changedSession.skills.getApprovedPins().map((p) => p.id)).not.toContain('demo')
    expect(changedSession.skills.getPendingSkills().map((p) => p.id)).toContain('demo')
    expect(await hostApprovals(kreeyaHome)).not.toContainEqual(
      expect.objectContaining({ repoRealPath: repoReal, skillId: 'demo' }),
    )
  })
})
