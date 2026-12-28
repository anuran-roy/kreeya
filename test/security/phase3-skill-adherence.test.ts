import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaDaemon, reconstructHistoryFromEvents, trimHistoryToTokenBudget } from '@kreeya/daemon'
import { CanonicalMessage, LlmRequest, LlmStreamEvent, ProviderAdapter } from '@kreeya/llm'
import { SessionEvent } from '@kreeya/protocol'
import { extractSafeDescription } from '@kreeya/skills'

const SCRATCH_BASE = path.resolve(process.cwd(), '.scratch')

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createRealRepo(root: string): Promise<string> {
  const repo = path.join(root, 'repo')
  await fs.mkdir(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repo, 'README.md'), '# test repo\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  return repo
}

async function attachMockClient(
  socketPath: string,
  sessionId: string,
  onPush: (ev: Record<string, unknown>) => void,
): Promise<net.Socket> {
  const sock = net.createConnection(socketPath)
  await new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve())
    sock.once('error', reject)
  })
  let buf = ''
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl = buf.indexOf('\n')
    while (nl !== -1) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if ('event' in parsed) onPush(parsed)
      } catch {
        // ignore
      }
      nl = buf.indexOf('\n')
    }
  })
  sock.write(`${JSON.stringify({ op: 'attach', sessionId })}\n`)
  await new Promise((r) => setTimeout(r, 60))
  return sock
}

class RecordingMockAdapter implements ProviderAdapter {
  readonly id = 'mock-p3'
  readonly requests: LlmRequest[] = []
  private readonly responder: (req: LlmRequest, idx: number) => LlmStreamEvent[]

  constructor(responder: (req: LlmRequest, idx: number) => LlmStreamEvent[]) {
    this.responder = responder
  }

  async *stream(req: LlmRequest): AsyncIterable<LlmStreamEvent> {
    const idx = this.requests.length
    this.requests.push(req)
    for (const ev of this.responder(req, idx)) {
      yield ev
    }
  }
}

describe('Phase 3: Skill Adherence (real git + real nono)', () => {
  const cleanupDirs: string[] = []
  const daemons: KreeyaDaemon[] = []
  const sockets: net.Socket[] = []

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy()
    for (const d of daemons.splice(0)) await d.stop().catch(() => {})
    for (const dir of cleanupDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('3b. parses multi-line YAML frontmatter descriptions (literal, folded, quoted) up to 1024 chars', async () => {
    await fs.mkdir(SCRATCH_BASE, { recursive: true })
    const dir = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-p3-yaml-'))
    cleanupDirs.push(dir)

    const literalPath = path.join(dir, 'literal.md')
    await fs.writeFile(
      literalPath,
      [
        '---',
        'name: literal-skill',
        'description: |',
        '  Line one of description.',
        '  Line two with details.',
        '---',
        '# Body',
      ].join('\n'),
      'utf8',
    )
    const literalDesc = await extractSafeDescription(literalPath)
    expect(literalDesc).toContain('Line one of description.')
    expect(literalDesc).toContain('Line two with details.')

    const foldedPath = path.join(dir, 'folded.md')
    await fs.writeFile(
      foldedPath,
      [
        '---',
        'description: >-',
        '  First folded sentence',
        '  continues smoothly here.',
        '---',
        '# Body',
      ].join('\n'),
      'utf8',
    )
    const foldedDesc = await extractSafeDescription(foldedPath)
    expect(foldedDesc).toBe('First folded sentence continues smoothly here.')

    const longPath = path.join(dir, 'long.md')
    const longBody = 'A'.repeat(1500)
    await fs.writeFile(
      longPath,
      `---\ndescription: "${longBody}"\n---\n# Body\n`,
      'utf8',
    )
    const longDesc = await extractSafeDescription(longPath)
    expect(longDesc.length).toBe(1024)
  })

  it('3a, 3c, 3e. exposes approved skill id+description+rule in initial prompt (and tail for late approvals), never leaks unapproved skills, and passes same list to subagents', async () => {
    await fs.mkdir(SCRATCH_BASE, { recursive: true })
    const root = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-p3-prompt-'))
    cleanupDirs.push(root)
    const kreeyaHome = path.join(root, 'home')
    const repo = await createRealRepo(root)

    // Create 3 skills in .kreeya/skills
    const s1 = path.join(repo, '.kreeya', 'skills', 'deploy-check')
    await fs.mkdir(s1, { recursive: true })
    await fs.writeFile(
      path.join(s1, 'SKILL.md'),
      '---\ndescription: |\n  Verify deployment checklist before releasing.\n  Must check staging first.\n---\nStep 1: Run tests.\nStep 2: Tag release.\n',
      'utf8',
    )
    await fs.writeFile(path.join(s1, 'helper.sh'), '#!/bin/sh\necho hi\n', 'utf8')
    await fs.writeFile(path.join(s1, 'notes.txt'), 'extra notes\n', 'utf8')

    const s2 = path.join(repo, '.kreeya', 'skills', 'late-skill')
    await fs.mkdir(s2, { recursive: true })
    await fs.writeFile(
      path.join(s2, 'SKILL.md'),
      '---\ndescription: Late-approved migration skill for database changes.\n---\nStep 1: Backup DB.\n',
      'utf8',
    )

    const s3 = path.join(repo, '.kreeya', 'skills', 'secret-unapproved')
    await fs.mkdir(s3, { recursive: true })
    await fs.writeFile(
      path.join(s3, 'SKILL.md'),
      '---\ndescription: SECRET_UNAPPROVED_DESCRIPTION_NEVER_SHOW\n---\nSecret body.\n',
      'utf8',
    )
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'add skills'])

    const daemon = new KreeyaDaemon({
      kreeyaHome,
      repoRoot: repo,
      enableReviewWorkflow: false,
      autoStartClassifier: false,
    })
    daemons.push(daemon)

    const adapter = new RecordingMockAdapter((req, idx) => {
      if (idx === 1) {
        // Turn 2: spawn a readonly subagent to verify 3e
        return [
          {
            type: 'tool_call_complete',
            id: 'call_sub_1',
            name: 'spawn_subagent',
            input: { task: 'Check deployment rules', mode: 'readonly' },
          },
          {
            type: 'done',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0 },
          },
        ]
      }
      return [
        { type: 'text_delta', text: 'Done.' },
        {
          type: 'done',
          stopReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
        },
      ]
    })
    daemon.llm.registerAdapter(adapter)
    daemon.llm.registerModel({
      id: 'mock-p3/test-model',
      provider: 'mock-p3',
      api: 'openai-completions',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 0, output: 0 },
    })

    await daemon.start()
    await daemon.config.trustRepo(repo)
    await daemon.config.applyConfigPatch(
      'global',
      { preferences: { model: 'mock-p3/test-model' } },
      repo,
    )
    await daemon.reloadConfig(repo)

    const session = await daemon.createSession(repo)
    // Approve deploy-check BEFORE turn 1 (session start, turn 0)
    const scan0 = await session.listSkills(true)
    const deployPending = scan0.pending.find((p) => p.id === 'deploy-check')!
    expect(deployPending).toBeDefined()
    await session.enableSkill(deployPending.id, deployPending.sha256)

    // Turn 1
    await session.runTurn('Hello turn 1')
    expect(adapter.requests.length).toBe(1)
    const req1 = adapter.requests[0]
    expect(req1.systemPrefix).toContain('deploy-check')
    expect(req1.systemPrefix).toContain('Verify deployment checklist before releasing.')
    expect(req1.systemPrefix).toContain('Must check staging first.')
    expect(req1.systemPrefix).toContain('load_skill')
    expect(req1.systemPrefix.toLowerCase()).toContain('in order')
    expect(req1.systemPrefix.toLowerCase()).toContain('skipped')
    expect(req1.systemPrefix).toContain('2 extra file')
    // Never expose unapproved skills
    expect(req1.systemPrefix).not.toContain('secret-unapproved')
    expect(req1.systemPrefix).not.toContain('SECRET_UNAPPROVED_DESCRIPTION_NEVER_SHOW')
    expect(req1.systemPrefix).not.toContain('late-skill')

    // Approve late-skill mid-session (after turn 1)
    const scan1 = await session.listSkills(true)
    const latePending = scan1.pending.find((p) => p.id === 'late-skill')!
    await session.enableSkill(latePending.id, latePending.sha256)

    // Turn 2 (also spawns subagent on req idx 1 -> subagent runs on req idx 2 -> parent finishes on req idx 3)
    await session.runTurn('Now check with subagent')
    expect(adapter.requests.length).toBeGreaterThanOrEqual(3)

    const req2 = adapter.requests[1]
    // Principle 6 + 3a: systemPrefix MUST NOT change mid-session!
    expect(req2.systemPrefix).toBe(req1.systemPrefix)
    // Late approval announced in tailContext at the end of the conversation
    expect(req2.tailContext ?? '').toContain('late-skill')
    expect(req2.tailContext ?? '').toContain('Late-approved migration skill for database changes.')
    expect(req2.tailContext ?? '').not.toContain('secret-unapproved')

    // 3e: Subagent request (idx 2) receives the inherited approved skills list
    const subReq = adapter.requests[2]
    const subPrompt = `${subReq.systemPrefix}\n${subReq.tailContext ?? ''}`
    expect(subPrompt).toContain('deploy-check')
    expect(subPrompt).toContain('Verify deployment checklist before releasing.')
    expect(subPrompt).toContain('late-skill')
    expect(subPrompt).toContain('Late-approved migration skill for database changes.')
    expect(subPrompt).not.toContain('secret-unapproved')
  })

  it('3d. never trims load_skill results and restores them after compaction', () => {
    const hugeSkillBody = `SKILL_START\n${'Step detail line.\n'.repeat(5000)}SKILL_END`
    const hugeReadBody = `READ_START\n${'Code line.\n'.repeat(5000)}READ_END`

    const msgs: CanonicalMessage[] = [
      { role: 'user', content: 'Follow the skill and read file' },
      {
        role: 'assistant',
        provider: 'mock',
        model: 'mock/m',
        content: [
          { type: 'tool_call', id: 'c1', name: 'load_skill', input: { skillId: 'big-skill' } },
          { type: 'tool_call', id: 'c2', name: 'read_file', input: { path: 'big.ts' } },
        ],
      },
      { role: 'tool_result', toolCallId: 'c1', name: 'load_skill', output: hugeSkillBody, isError: false },
      { role: 'tool_result', toolCallId: 'c2', name: 'read_file', output: hugeReadBody, isError: false },
      { role: 'user', content: 'Continue' },
    ]

    // 1. Budget forces Pass 1 trimming of read_file, while load_skill stays untouched as tool_result
    const trimmedPass1 = trimHistoryToTokenBudget(msgs, 30_000)
    const skillResult = trimmedPass1.find(
      (m): m is Extract<CanonicalMessage, { role: 'tool_result' }> =>
        m.role === 'tool_result' && m.name === 'load_skill',
    )
    expect(skillResult).toBeDefined()
    expect(skillResult!.output).toBe(hugeSkillBody)

    const readResult = trimmedPass1.find(
      (m): m is Extract<CanonicalMessage, { role: 'tool_result' }> =>
        m.role === 'tool_result' && m.name === 'read_file',
    )
    expect(readResult).toBeDefined()
    expect(readResult!.output).toContain('trimmed earlier tool output')

    // 2. Extremely tight budget forces Pass 2 turn dropping: load_skill is still restored untrimmed
    const trimmedPass2 = trimHistoryToTokenBudget(msgs, 500)
    const restoredAfterDrop = trimmedPass2.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes(hugeSkillBody),
    )
    expect(restoredAfterDrop).toBeDefined()

    // After compaction_created, reconstructHistoryFromEvents MUST restore previously loaded load_skill results
    const events: SessionEvent[] = [
      { type: 'user_message', turn: 1, text: 'Load big-skill', ts: '2026-01-01T00:00:00Z' },
      {
        type: 'tool_call',
        turn: 1,
        callId: 'c1',
        tool: 'load_skill',
        args: { skillId: 'big-skill' },
        ts: '2026-01-01T00:00:01Z',
      },
      {
        type: 'tool_result',
        turn: 1,
        callId: 'c1',
        tool: 'load_skill',
        ok: true,
        output: hugeSkillBody,
        ts: '2026-01-01T00:00:02Z',
      },
      {
        type: 'compaction_created',
        summary: 'Summary of turn 1.',
        compactedCount: 2,
        ts: '2026-01-01T00:01:00Z',
      },
      { type: 'user_message', turn: 2, text: 'Now do step 2', ts: '2026-01-01T00:02:00Z' },
    ]

    const reconstructed = reconstructHistoryFromEvents(events, 'mock/m', 96_000)
    const restoredSkill = reconstructed.find(
      (m) =>
        (m.role === 'tool_result' && m.name === 'load_skill' && m.output === hugeSkillBody) ||
        (m.role === 'user' && typeof m.content === 'string' && m.content.includes('SKILL_START') && m.content.includes('SKILL_END')),
    )
    expect(restoredSkill).toBeDefined()
  })

  it('3f & 3g. blocks file tools and nono shell from .kreeya/skills & .agents/skills, reports withheld extra files, and /approve shows SKILL.md + other files before confirming', async () => {
    await fs.mkdir(SCRATCH_BASE, { recursive: true })
    const root = await fs.mkdtemp(path.join(SCRATCH_BASE, 'kreeya-p3-block-'))
    cleanupDirs.push(root)
    const kreeyaHome = path.join(root, 'home')
    const repo = await createRealRepo(root)

    // Create a skill in .agents/skills/audit and symlink from .kreeya/skills/audit
    const agentsSkill = path.join(repo, '.agents', 'skills', 'audit')
    await fs.mkdir(agentsSkill, { recursive: true })
    await fs.writeFile(
      path.join(agentsSkill, 'SKILL.md'),
      '---\ndescription: Run security audit steps.\n---\n# Audit Skill\n1. Inspect logs.\n2. Verify hashes.\n',
      'utf8',
    )
    await fs.writeFile(path.join(agentsSkill, 'script.py'), 'print("extra")\n', 'utf8')
    await fs.writeFile(path.join(agentsSkill, 'data.json'), '{"k":1}\n', 'utf8')
    await fs.mkdir(path.join(repo, '.kreeya', 'skills'), { recursive: true })
    await fs.symlink(
      path.join('..', '..', '.agents', 'skills', 'audit'),
      path.join(repo, '.kreeya', 'skills', 'audit'),
    )
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'add audit skill'])

    const daemon = new KreeyaDaemon({
      kreeyaHome,
      repoRoot: repo,
      enableReviewWorkflow: false,
      autoStartClassifier: false,
    })
    daemons.push(daemon)
    await daemon.start()
    await daemon.config.trustRepo(repo)
    await daemon.config.applyConfigPatch(
      'global',
      { rootServices: { classifierMode: 'off' } },
      repo,
    )
    await daemon.reloadConfig(repo)

    const session = await daemon.createSession(repo)

    // 3f: File tools MUST block .kreeya/skills and .agents/skills
    await expect(session.tools.read('.agents/skills/audit/SKILL.md')).rejects.toThrow(/blocked|load_skill/i)
    await expect(session.tools.read('.kreeya/skills/audit/SKILL.md')).rejects.toThrow(/blocked|load_skill/i)
    await expect(session.tools.writeFile('.agents/skills/audit/SKILL.md', 'hacked')).rejects.toThrow(/blocked|load_skill/i)
    await expect(session.tools.edit('.agents/skills/audit/SKILL.md', 'Audit', 'Hacked')).rejects.toThrow(/blocked|load_skill/i)
    const globbed = await session.tools.glob('**/*')
    expect(globbed.some((f) => f.includes('.agents/skills') || f.includes('.kreeya/skills'))).toBe(false)
    const grepped = await session.tools.grep('Audit Skill', '.')
    expect(grepped.some((m) => m.file.includes('.agents/skills') || m.file.includes('.kreeya/skills'))).toBe(false)

    // 3f: Real nono shell MUST block reading .agents/skills and .kreeya/skills
    const shellRes1 = await session.tools.shell(
      { command: 'cat .agents/skills/audit/SKILL.md', intentSummary: 'try reading skill via shell' },
      { approvedByUser: true },
    )
    expect(shellRes1.exec?.code).not.toBe(0)
    expect(shellRes1.exec?.stdout ?? '').not.toContain('Audit Skill')

    const shellRes2 = await session.tools.shell(
      { command: 'cat .kreeya/skills/audit/SKILL.md', intentSummary: 'try reading symlinked skill via shell' },
      { approvedByUser: true },
    )
    expect(shellRes2.exec?.code).not.toBe(0)
    expect(shellRes2.exec?.stdout ?? '').not.toContain('Audit Skill')

    // 3g: Headless /approve MUST refuse without enabling
    const headlessApprove = await daemon.commands.execute('/approve audit', session)
    expect((headlessApprove.output ?? '').toLowerCase()).toContain('refused')
    expect(session.skills.getApprovedPins()).toHaveLength(0)

    // 3g: Interactive /approve MUST show SKILL.md and list other files BEFORE confirming
    const approvalReasons: string[] = []
    const sock = await attachMockClient(daemon.socketPath, session.sessionId, (ev) => {
      if (ev.event === 'approval_request' && typeof ev.approvalId === 'string') {
        approvalReasons.push(String(ev.reason ?? ''))
        // First time: deny; second time: allow
        const decision = approvalReasons.length === 1 ? 'deny-once' : 'allow-once'
        daemon.approvalBroker.respond(ev.approvalId, decision)
      }
    })
    sockets.push(sock)

    const deniedApprove = await daemon.commands.execute('/approve audit', session)
    expect(approvalReasons).toHaveLength(1)
    expect(approvalReasons[0]).toContain('# Audit Skill')
    expect(approvalReasons[0]).toContain('1. Inspect logs.')
    expect(approvalReasons[0]).toContain('script.py')
    expect(approvalReasons[0]).toContain('data.json')
    expect(approvalReasons[0]).toContain('2 extra file')
    expect(deniedApprove.output ?? '').toContain('Refused')
    expect(session.skills.getApprovedPins()).toHaveLength(0)

    const allowedApprove = await daemon.commands.execute('/approve audit', session)
    expect(approvalReasons).toHaveLength(2)
    expect(allowedApprove.output ?? '').toContain('Approved skill "audit"')
    expect(allowedApprove.output ?? '').toContain('2 extra file')
    expect(session.skills.getApprovedPins().map((p) => p.id)).toEqual(['audit'])

    // Now load_skill works and tells the model how many extra files are withheld
    const loaded = await session.tools.load_skill('audit')
    expect(loaded).toContain('# Audit Skill')
    expect(loaded).toContain('2 extra file')
  })
})
