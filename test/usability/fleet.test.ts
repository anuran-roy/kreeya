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

  it('formats available Kreeya models and marks the current one', () => {
    const output = formatFleetModels(
      ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
      'openai/gpt-5',
    )
    expect(output).toContain('Available Kreeya models:')
    expect(output).toContain('anthropic/claude-sonnet-4-5')
    expect(output).toContain('● openai/gpt-5 (current)')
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
    expect(output).toContain('anthropic/claude-sonnet-4-5 · sub_abc [completed]')
    expect(output).toContain('files: src/a.ts, src/new.ts')
    expect(output).toContain('usage (internal): in=10 out=5 cost=$0.0100')
    expect(output).toContain('openai/gpt-5 · sub_def [failed]')
    expect(output).toContain('usage: not reported')
    expect(output).toContain('worktree: cleaned up')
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
