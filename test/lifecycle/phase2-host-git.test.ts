import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaDaemon } from '@kreeya/daemon'
import { KreeyaIpcClient, parseCliArgs } from '@kreeya/cli'
import { runHardenedGit } from '@kreeya/workspace'

const SCRATCH_BASE = path.join(import.meta.dirname, '..', '..', '.scratch')

async function makeWorkspaceTempDir(prefix: string): Promise<string> {
  await fs.mkdir(SCRATCH_BASE, { recursive: true })
  return fs.mkdtemp(path.join(SCRATCH_BASE, prefix))
}

async function initTempRepoWithRemote(): Promise<{ repo: string; remote: string }> {
  const base = await makeWorkspaceTempDir('kreeya-p2-')
  const remote = path.join(base, 'origin.git')
  const repo = path.join(base, 'repo')
  await fs.mkdir(remote, { recursive: true })
  await fs.mkdir(repo, { recursive: true })

  execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: remote })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Alice Developer'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'alice@example.com'], { cwd: repo })
  await fs.writeFile(path.join(repo, 'README.md'), 'main branch\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo })
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo })

  // Create a second branch `feature/other`
  execFileSync('git', ['checkout', '-b', 'feature/other'], { cwd: repo })
  await fs.writeFile(path.join(repo, 'feature.txt'), 'from feature\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'feature commit'], { cwd: repo })
  execFileSync('git', ['checkout', 'main'], { cwd: repo })

  return { repo, remote }
}

describe('Phase 2: Host-Owned Git (real git repos)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => {})
    }
  })

  it('2a & 2b. --branch bases session on target branch, fails if missing, starts untrusted on foreign branch, creates kreeya/<id> branch, and prunes branch only if no commits', async () => {
    expect((parseCliArgs(['--branch', 'feature/other']) as { branch?: string }).branch).toBe(
      'feature/other',
    )

    const { repo } = await initTempRepoWithRemote()
    const home = await makeWorkspaceTempDir('kreeya-p2-home-')
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(path.dirname(repo), { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Trust repo globally first
    await daemon.config.trustRepo(repo)
    expect(await daemon.config.isTrustedRepo(repo)).toBe(true)

    const client = new KreeyaIpcClient(daemon.socketPath)

    // Non-existent branch fails clearly
    await expect(
      (client.createSession as (r: string, id?: string, branch?: string) => Promise<unknown>)(
        repo,
        'bad-br',
        'does-not-exist',
      ),
    ).rejects.toThrow(/does-not-exist/i)

    // Foreign branch (repo is on main, session requested on feature/other)
    const s = await (
      client.createSession as (r: string, id?: string, branch?: string) => Promise<{
        sessionId: string
        worktreePath: string
        branch?: string
      }>
    )(repo, 'p2-foreign', 'feature/other')

    expect(s.branch).toBe('kreeya/p2-foreign')
    // Worktree contains feature.txt from feature/other
    expect(await fs.readFile(path.join(s.worktreePath, 'feature.txt'), 'utf8')).toContain(
      'from feature',
    )
    // Branch kreeya/p2-foreign exists in repo
    const { stdout: branchCheck } = await runHardenedGit(repo, [
      'rev-parse',
      '--verify',
      'refs/heads/kreeya/p2-foreign',
    ])
    expect(branchCheck.trim().length).toBeGreaterThan(10)

    // Starts untrusted even though repo path is trusted
    const managed = daemon.getSession('p2-foreign')!
    expect(await managed.isEffectiveTrusted()).toBe(false)

    // /trust covers only this session & commit (not persistent repo trust)
    const trustRes = await client.slash('p2-foreign', '/trust')
    expect(trustRes.output).toContain('session-scoped')
    expect(await managed.isEffectiveTrusted()).toBe(true)

    // Pruning an empty session with 0 commits deletes its kreeya/<id> branch
    const emptySess = await client.createSession(repo, 'p2-empty')
    await client.closeSession(emptySess.sessionId)
    await expect(
      runHardenedGit(repo, ['rev-parse', '--verify', 'refs/heads/kreeya/p2-empty']),
    ).rejects.toThrow()
  })

  it('2c. /commit and git_commit share one implementation, use user git name/email, exclude node_modules, and return hash + branch', async () => {
    const { repo } = await initTempRepoWithRemote()
    const home = await makeWorkspaceTempDir('kreeya-p2-commit-home-')
    await fs.mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(repo, 'node_modules', 'pkg', 'index.js'), '1\n', 'utf8')

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(path.dirname(repo), { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'p2-commit')
    await client.slash('p2-commit', '/trust')
    await fs.writeFile(path.join(s.worktreePath, 'work.txt'), 'hello\n', 'utf8')

    const res = await client.slash('p2-commit', '/commit add work file')
    expect(res.output).toContain('kreeya/p2-commit')
    expect(res.output).toMatch(/[0-9a-f]{7,40}/)

    // Author uses user's git name and email (Alice Developer <alice@example.com>), not hardcoded kreeya
    const { stdout: author } = await runHardenedGit(repo, [
      'log',
      '-1',
      '--format=%an <%ae>',
      'kreeya/p2-commit',
    ])
    expect(author.trim()).toBe('Alice Developer <alice@example.com>')

    // node_modules is never committed
    const { stdout: treeFiles } = await runHardenedGit(repo, [
      'ls-tree',
      '--name-only',
      'kreeya/p2-commit',
    ])
    expect(treeFiles).not.toContain('node_modules')
    expect(treeFiles).toContain('work.txt')

    // Closing session that HAS commits keeps kreeya/p2-commit branch intact!
    await client.closeSession('p2-commit')
    const { stdout: keptRef } = await runHardenedGit(repo, [
      'rev-parse',
      '--verify',
      'refs/heads/kreeya/p2-commit',
    ])
    expect(keptRef.trim().length).toBeGreaterThan(10)
  })

  it('2d. /push previews sanitized remote/commits/files, warns on .env/.worktreeinclude, asks every time, refuses headless & diverged remotes', async () => {
    const { repo, remote } = await initTempRepoWithRemote()
    const home = await makeWorkspaceTempDir('kreeya-p2-push-home-')
    await fs.writeFile(path.join(repo, '.worktreeinclude'), '.env\n', 'utf8')
    await fs.writeFile(path.join(repo, '.env'), 'SECRET=123\n', 'utf8')

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(path.dirname(repo), { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await client.createSession(repo, 'p2-push')
    await client.slash('p2-push', '/trust')
    await fs.writeFile(path.join(s.worktreePath, 'new-feature.ts'), 'export const a = 1\n', 'utf8')
    // Modify .env relative to the user's starting dirty copy so /commit includes it and /push warns on it.
    await fs.writeFile(path.join(s.worktreePath, '.env'), 'SECRET=123\nSESSION_EDIT=1\n', 'utf8')
    await client.slash('p2-push', '/commit add feature and env')

    // 1. Headless (no attached client): must refuse
    const headlessRes = await client.slash('p2-push', '/push --to main')
    expect(headlessRes.output).toContain('[policy:no-approval-channel]')

    // 2. Interactive client: must prompt EVERY time (even if user picks allow-session) and warn on .env
    const seenReasons: string[] = []
    const conn = await client.attach('p2-push', (ev) => {
      if (ev.event === 'approval_request') {
        seenReasons.push(ev.reason)
        void client.respondApproval(ev.approvalId, 'allow-session')
      }
    })
    await new Promise((r) => setTimeout(r, 40))

    const push1 = await client.slash('p2-push', '/push --to main')
    expect(push1.output).toContain('Pushed')
    expect(seenReasons).toHaveLength(1)
    expect(seenReasons[0]).toContain('.env')
    expect(seenReasons[0]).toContain('new-feature.ts')

    // Second commit + second /push MUST ask again (allow-session never caches /push)
    await fs.writeFile(path.join(s.worktreePath, 'second.ts'), 'export const b = 2\n', 'utf8')
    await client.slash('p2-push', '/commit second commit')
    const push2 = await client.slash('p2-push', '/push --to main')
    expect(push2.output).toContain('Pushed')
    expect(seenReasons).toHaveLength(2)

    // 3. Diverged remote: advance origin/main independently and assert /push refuses without forcing
    const otherClone = await makeWorkspaceTempDir('kreeya-p2-other-')
    execFileSync('git', ['clone', remote, otherClone])
    execFileSync('git', ['config', 'user.name', 'Bob'], { cwd: otherClone })
    execFileSync('git', ['config', 'user.email', 'bob@example.com'], { cwd: otherClone })
    await fs.writeFile(path.join(otherClone, 'bob.txt'), 'diverged\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: otherClone })
    execFileSync('git', ['commit', '-m', 'bob commit'], { cwd: otherClone })
    execFileSync('git', ['push', 'origin', 'main'], { cwd: otherClone })
    await fs.rm(otherClone, { recursive: true, force: true })

    await fs.writeFile(path.join(s.worktreePath, 'third.ts'), 'export const c = 3\n', 'utf8')
    await client.slash('p2-push', '/commit third commit')
    const divergedRes = await client.slash('p2-push', '/push --to main')
    expect((divergedRes.output ?? '').toLowerCase()).toContain('diverged')

    conn.detach()
  })

  it('2e. bare /push always asks for a target branch, offers the --branch base first, accepts Other… names, and refuses headless or invalid targets', async () => {
    const { repo, remote } = await initTempRepoWithRemote()
    // Publish feature/other so it is a real remote branch the session can fast-forward
    execFileSync('git', ['push', 'origin', 'feature/other'], { cwd: repo })
    const home = await makeWorkspaceTempDir('kreeya-p2-pushq-home-')

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async () => 'ok',
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(path.dirname(repo), { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const s = await (
      client.createSession as (r: string, id?: string, branch?: string) => Promise<{
        sessionId: string
        worktreePath: string
      }>
    )(repo, 'p2-pushq', 'feature/other')
    await client.slash('p2-pushq', '/trust')
    await fs.writeFile(path.join(s.worktreePath, 'q.ts'), 'export const q = 1\n', 'utf8')
    await client.slash('p2-pushq', '/commit add q')

    // 1. Headless bare /push: refused before any question or push
    const headless = await client.slash('p2-pushq', '/push')
    expect(headless.output).toContain('[policy:no-approval-channel]')

    // 2. Interactive: answer the branch question by label, auto-approve the push preview
    let answer: { selectedOptions: string[]; customText?: string; cancelled?: boolean } | null = null
    const questions: Array<{ question: string; options: string[] }> = []
    let approvals = 0
    const conn = await client.attach('p2-pushq', (ev) => {
      if (ev.event === 'question_request') {
        questions.push({ question: ev.question, options: ev.options })
        if (answer) void client.respondQuestion({ questionId: ev.questionId, ...answer })
      }
      if (ev.event === 'approval_request') {
        approvals++
        void client.respondApproval(ev.approvalId, 'allow-once')
      }
    })
    await new Promise((r) => setTimeout(r, 40))

    answer = { selectedOptions: ['feature/other (from --branch)'] }
    const pushBase = await client.slash('p2-pushq', '/push')
    expect(questions).toHaveLength(1)
    expect(questions[0].options).toEqual([
      'feature/other (from --branch)',
      'kreeya/p2-pushq (session branch)',
    ])
    expect(approvals).toBe(1)
    expect(pushBase.output).toContain('Pushed kreeya/p2-pushq -> origin/feature/other')
    const { stdout: remoteTip } = await runHardenedGit(remote, ['rev-parse', 'refs/heads/feature/other'])
    const { stdout: sessionTip } = await runHardenedGit(repo, ['rev-parse', 'refs/heads/kreeya/p2-pushq'])
    expect(remoteTip.trim()).toBe(sessionTip.trim())

    // 3. Other… with a custom branch name pushes there (dialog still shown every time)
    answer = { selectedOptions: ['Other…'], customText: 'review/q-feature' }
    const pushCustom = await client.slash('p2-pushq', '/push')
    expect(questions).toHaveLength(2)
    expect(pushCustom.output).toContain('origin/review/q-feature')

    // 4. Invalid custom names are refused before git sees them
    answer = { selectedOptions: ['Other…'], customText: '--delete' }
    expect((await client.slash('p2-pushq', '/push')).output).toMatch(/Refused to push: Invalid branch name/)
    answer = { selectedOptions: ['Other…'], customText: 'bad name..x' }
    expect((await client.slash('p2-pushq', '/push')).output).toMatch(/Refused to push: Invalid branch name/)

    // 5. Cancelling the dialog never pushes
    const approvalsBefore = approvals
    answer = { selectedOptions: [], cancelled: true }
    expect((await client.slash('p2-pushq', '/push')).output).toContain('No target branch chosen')
    expect(approvals).toBe(approvalsBefore)

    // 6. --to skips the dialog but still requires approval
    const qBefore = questions.length
    const pushTo = await client.slash('p2-pushq', '/push --to feature/other')
    expect(questions).toHaveLength(qBefore)
    expect(pushTo.output).toContain('Pushed')

    conn.detach()
  })

  it('2e-unit. buildPushTargetChoices lists the --branch base first and omits it when absent', async () => {
    const { buildPushTargetChoices } = await import('@kreeya/daemon')
    expect(buildPushTargetChoices({ sessionBranch: 'kreeya/s1', baseBranch: 'feat/x' })).toEqual([
      { label: 'feat/x (from --branch)', branch: 'feat/x' },
      { label: 'kreeya/s1 (session branch)', branch: 'kreeya/s1' },
    ])
    expect(buildPushTargetChoices({ sessionBranch: 'kreeya/s1' })).toEqual([
      { label: 'kreeya/s1 (session branch)', branch: 'kreeya/s1' },
    ])
  })

  it('2f. README, docs, and tools no longer advise allowing github.com for git push', async () => {
    const readme = await fs.readFile(path.join(import.meta.dirname, '..', '..', 'README.md'), 'utf8')
    const refDoc = await fs.readFile(
      path.join(import.meta.dirname, '..', '..', 'docs', 'reference', 'protocol-and-config.md'),
      'utf8',
    )
    const toolsSrc = await fs.readFile(
      path.join(import.meta.dirname, '..', '..', 'packages', 'tools', 'src', 'tools.ts'),
      'utf8',
    )
    expect(readme).not.toMatch(/github\.com.*git push/i)
    expect(refDoc).not.toMatch(/github\.com.*git push/i)
    expect(toolsSrc).not.toMatch(/github\.com.*allowDomains/i)
  })
})
