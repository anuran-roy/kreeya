import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildFleetPrompt,
  FLEET_USAGE,
  formatFleetComparison,
  formatFleetModels,
  parseFleetStartArgs,
  resolveFleetMemberRef,
} from '@kreeya/daemon'
import { SLASH_COMMANDS, SubagentSummarySchema } from '@kreeya/protocol'
import { AgentsModalController, SubagentInspectController } from '@kreeya/cli'
import { applyWorktreeChanges, runHardenedGit } from '@kreeya/workspace'

describe('/fleet command catalog and helpers', () => {
  it('registers /fleet in the shared slash command catalog', () => {
    const fleet = SLASH_COMMANDS.find((c) => c.name === 'fleet')
    expect(fleet).toBeDefined()
    expect(fleet?.runsIn).toBe('daemon')
    expect(fleet?.controlOnly).toBe(false)
    expect(fleet?.description).toContain('Kreeya models')
  })

  it('parses --models out of the task', () => {
    expect(
      parseFleetStartArgs('--models anthropic/claude-sonnet-4-5,openai/gpt-5 Fix the login bug'),
    ).toEqual({
      task: 'Fix the login bug',
      models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
    })
    expect(parseFleetStartArgs('--models=opencode/gpt-5 Just a task')).toEqual({
      task: 'Just a task',
      models: ['opencode/gpt-5'],
    })
    expect(parseFleetStartArgs('Fix the bug')).toEqual({
      task: 'Fix the bug',
      models: undefined,
    })
  })

  it('formats available Kreeya models and marks only the current one', () => {
    const output = formatFleetModels(
      ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
      'openai/gpt-5',
    )
    const lines = output.split('\n')
    expect(lines).toContain('Available Kreeya models:')
    expect(lines).toContain('    anthropic/claude-sonnet-4-5')
    expect(lines).not.toContain('  ● anthropic/claude-sonnet-4-5 (current)')
    expect(lines).toContain('  ● openai/gpt-5 (current)')
  })

  it('formats a fleet comparison with files, diff stat, and usage', () => {
    const output = formatFleetComparison([
      {
        sessionId: 'sub_abc',
        model: 'anthropic/claude-sonnet-4-5',
        status: 'completed',
        task: 'Fix bug',
        worktreePath: '/tmp/wt',
        changedFiles: ['src/a.ts'],
        untrackedFiles: ['src/new.ts'],
        diffStat: '1 file changed, 2 insertions(+)',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.01,
          reportedBy: 'internal',
        },
        changesApplied: false,
        worktreeCleaned: false,
      },
      {
        sessionId: 'sub_def',
        model: 'openai/gpt-5',
        status: 'failed',
        task: 'Fix bug',
        worktreePath: '/tmp/wt2',
        changedFiles: [],
        untrackedFiles: [],
        diffStat: '',
        usage: { reportedBy: 'unavailable' },
        changesApplied: false,
        worktreeCleaned: true,
      },
    ])
    const lines = output.split('\n')
    expect(lines).toContain('anthropic/claude-sonnet-4-5 · sub_abc [completed]')
    expect(lines).toContain('  files: src/a.ts, src/new.ts')
    expect(lines).toContain('  usage (internal): in=10 out=5 cost=$0.0100')
    expect(lines).toContain('openai/gpt-5 · sub_def [failed]')
    expect(lines).toContain('  usage: not reported')
    expect(lines).toContain('  worktree: cleaned up')
  })

  it('surfaces git comparison errors explicitly instead of showing empty file lists', () => {
    const output = formatFleetComparison([
      {
        sessionId: 'sub_err',
        model: 'openai/gpt-5',
        status: 'completed',
        task: 'Fix bug',
        worktreePath: '/tmp/wt',
        changedFiles: [],
        untrackedFiles: [],
        diffStat: '',
        comparisonError: 'git diff failed: corrupt index',
        changesApplied: false,
        worktreeCleaned: false,
      },
    ])
    expect(output).toContain('  comparison error: git diff failed: corrupt index')
    expect(output).not.toContain('  files: (none)')
  })

  it('refuses merging changes that traverse a symlinked parent in the target worktree', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-fleet-symlink-'))
    const outsideDir = path.join(tmp, 'outside')
    const targetRepo = path.join(tmp, 'target')
    const srcRepo = path.join(tmp, 'src')
    const scratch = path.join(tmp, 'scratch')
    try {
      await fs.mkdir(outsideDir, { recursive: true })
      await fs.mkdir(targetRepo, { recursive: true })
      await fs.mkdir(srcRepo, { recursive: true })
      await fs.mkdir(scratch, { recursive: true })
      const secretFile = path.join(outsideDir, 'secret.txt')
      await fs.writeFile(secretFile, 'untouched\n', 'utf8')

      // Target has a symlink `linked -> outsideDir`
      await fs.writeFile(path.join(targetRepo, 'README.md'), 'init\n', 'utf8')
      await fs.symlink(outsideDir, path.join(targetRepo, 'linked'), 'dir')
      const gitEnv = {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@local',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@local',
      }
      await runHardenedGit(targetRepo, ['init'])
      await runHardenedGit(targetRepo, ['add', '.'])
      await runHardenedGit(targetRepo, ['commit', '-m', 'init'], gitEnv)
      const { stdout: baseSha } = await runHardenedGit(targetRepo, ['rev-parse', 'HEAD'])

      // Clone into srcRepo, replace symlink with a real directory and add `linked/secret.txt`
      await runHardenedGit(tmp, ['clone', targetRepo, srcRepo])
      await fs.rm(path.join(srcRepo, 'linked'), { force: true })
      await fs.mkdir(path.join(srcRepo, 'linked'), { recursive: true })
      await fs.writeFile(path.join(srcRepo, 'linked', 'secret.txt'), 'pwned\n', 'utf8')

      const res = await applyWorktreeChanges({
        sourceWorktreePath: srcRepo,
        baseSha: baseSha.trim(),
        targetDir: targetRepo,
        scratchDir: scratch,
      })
      expect(res.conflicts.some((c) => c.includes('traverses symlink'))).toBe(true)
      expect(res.appliedFiles).toEqual([])
      expect(await fs.readFile(secretFile, 'utf8')).toBe('untouched\n')
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('resolves fleet members by session id or unique model', () => {
    const members = [
      { sessionId: 'sub_1', model: 'anthropic/claude-sonnet-4-5' },
      { sessionId: 'sub_2', model: 'openai/gpt-5' },
      { sessionId: 'sub_3', model: 'openai/gpt-5' },
    ]
    expect(resolveFleetMemberRef('sub_1', members).sessionId).toBe('sub_1')
    expect(resolveFleetMemberRef('anthropic/claude-sonnet-4-5', members).sessionId).toBe('sub_1')
    expect(() => resolveFleetMemberRef('openai/gpt-5', members)).toThrow(/Multiple fleet members/)
    expect(() => resolveFleetMemberRef('nope', members)).toThrow(/Unknown fleet member/)
  })

  it('builds a prompt that names the model and sandboxed worktree', () => {
    const prompt = buildFleetPrompt({
      task: 'Fix the login bug',
      model: 'openai/gpt-5',
      worktreePath: '/tmp/scratch/fleet/worktree',
      baseBranch: 'main',
      baseSha: 'abc123',
    })
    expect(prompt).toContain('openai/gpt-5')
    expect(prompt).toContain('/tmp/scratch/fleet/worktree')
    expect(prompt).toContain('sandboxed worktree')
    expect(prompt).toContain('Fix the login bug')
    expect(prompt).toContain('abc123')
  })

  it('exposes usage text', () => {
    expect(FLEET_USAGE).toContain('/fleet <task>')
    expect(FLEET_USAGE).toContain('/fleet models')
    expect(FLEET_USAGE).toContain('/fleet compare')
    expect(FLEET_USAGE).toContain('/fleet merge')
  })
})

describe('fleet subagent view', () => {
  const baseSummary = {
    sessionId: 'sub_fleet',
    parentSessionId: 'sess_1',
    rootSessionId: 'sess_1',
    depth: 1,
    mode: 'isolated-write' as const,
    role: 'coder' as const,
    task: 'Fix the login bug',
    status: 'completed' as const,
    startedAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:01:00.000Z',
    outputPreview: 'done',
    fleet: true,
    model: 'openai/gpt-5',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.02,
      reportedBy: 'internal' as const,
    },
  }

  it('accepts fleet metadata in the subagent summary schema', () => {
    const parsed = SubagentSummarySchema.parse(baseSummary)
    expect(parsed.fleet).toBe(true)
    expect(parsed.model).toBe('openai/gpt-5')
    expect(parsed.usage?.costUsd).toBe(0.02)
    expect(SubagentSummarySchema.parse({ ...baseSummary, status: 'failed' }).status).toBe('failed')
  })

  it('shows fleet/model in the agents modal and inspect view', () => {
    const modal = new AgentsModalController([baseSummary])
    const content = modal.renderContent(100, 10)
    expect(content).toContain('fleet')
    expect(content).toContain('Fix the login bug')

    const inspect = new SubagentInspectController({
      summary: baseSummary,
      output: 'done',
      thinking: '',
    })
    expect(inspect.renderHeader(120)).toContain('fleet · openai/gpt-5')
    expect(inspect.renderFooter(160)).toContain('tokens in=100 out=50 cost=$0.0200')
  })

  it('renders a failed badge for failed fleet members', () => {
    const modal = new AgentsModalController([{ ...baseSummary, status: 'failed' }])
    expect(modal.renderContent(100, 10)).toContain('✗ failed')
  })
})
