import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FLEET_USAGE,
  formatDetectedAgents,
  formatFleetComparison,
  parseFleetStartArgs,
  resolveFleetMemberRef,
} from '@kreeya/daemon'
import { SLASH_COMMANDS, SubagentSummarySchema } from '@kreeya/protocol'
import { buildNonoArgs } from '@kreeya/sandbox-nono'
import { AgentsModalController, SubagentInspectController } from '@kreeya/cli'

describe('/fleet command catalog and helpers', () => {
  it('registers /fleet in the shared slash command catalog', () => {
    const fleet = SLASH_COMMANDS.find((c) => c.name === 'fleet')
    expect(fleet).toBeDefined()
    expect(fleet?.runsIn).toBe('daemon')
    expect(fleet?.controlOnly).toBe(false)
  })

  it('parses --agents and --models flags out of the task', () => {
    expect(
      parseFleetStartArgs(
        '--agents claude-code,codex --models claude-code=sonnet,codex=gpt-5 Fix the login bug',
      ),
    ).toEqual({
      task: 'Fix the login bug',
      agentIds: ['claude-code', 'codex'],
      models: { 'claude-code': 'sonnet', codex: 'gpt-5' },
    })
    expect(parseFleetStartArgs('--agents=opencode Just a task')).toEqual({
      task: 'Just a task',
      agentIds: ['opencode'],
      models: undefined,
    })
    expect(parseFleetStartArgs('Fix the bug')).toEqual({
      task: 'Fix the bug',
      agentIds: undefined,
      models: undefined,
    })
  })

  it('formats detected agents and models', () => {
    const output = formatDetectedAgents([
      {
        id: 'claude-code',
        label: 'Claude Code',
        installed: true,
        binaryPath: '/usr/local/bin/claude',
        version: '1.2.3',
        models: ['sonnet', 'opus'],
        modelsSource: 'command',
      },
      {
        id: 'codex',
        label: 'Codex',
        installed: false,
        models: ['gpt-5'],
        modelsSource: 'fallback',
      },
    ])
    expect(output).toContain('claude-code — Claude Code')
    expect(output).toContain('/usr/local/bin/claude')
    expect(output).toContain('models [live]: sonnet, opus')
    expect(output).toContain('codex — Codex (not installed)')
  })

  it('formats a fleet comparison with files, diff stat, and usage', () => {
    const output = formatFleetComparison([
      {
        sessionId: 'sub_abc',
        agent: 'claude-code',
        model: 'sonnet',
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
          reportedBy: 'agent-json',
        },
        changesApplied: false,
        worktreeCleaned: false,
      },
      {
        sessionId: 'sub_def',
        agent: 'codex',
        model: 'gpt-5',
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
    expect(output).toContain('claude-code · sonnet · sub_abc [completed]')
    expect(output).toContain('files: src/a.ts, src/new.ts')
    expect(output).toContain('usage (agent-json): in=10 out=5 cost=$0.0100')
    expect(output).toContain('codex · gpt-5 · sub_def [failed]')
    expect(output).toContain('usage: not reported')
    expect(output).toContain('worktree: cleaned up')
  })

  it('resolves fleet members by session id or unique agent id', () => {
    const members = [
      { sessionId: 'sub_1', agent: 'claude-code' },
      { sessionId: 'sub_2', agent: 'codex' },
      { sessionId: 'sub_3', agent: 'codex' },
    ]
    expect(resolveFleetMemberRef('sub_1', members).sessionId).toBe('sub_1')
    expect(resolveFleetMemberRef('claude-code', members).sessionId).toBe('sub_1')
    expect(() => resolveFleetMemberRef('codex', members)).toThrow(/Multiple fleet members/)
    expect(() => resolveFleetMemberRef('nope', members)).toThrow(/Unknown fleet member/)
  })

  it('exposes usage text', () => {
    expect(FLEET_USAGE).toContain('/fleet <task>')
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
    agent: 'claude-code',
    model: 'sonnet',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.02,
      reportedBy: 'agent-json' as const,
    },
  }

  it('accepts fleet metadata in the subagent summary schema', () => {
    const parsed = SubagentSummarySchema.parse(baseSummary)
    expect(parsed.agent).toBe('claude-code')
    expect(parsed.model).toBe('sonnet')
    expect(parsed.usage?.costUsd).toBe(0.02)
    expect(SubagentSummarySchema.parse({ ...baseSummary, status: 'failed' }).status).toBe('failed')
  })

  it('shows fleet agent/model in the agents modal and inspect view', () => {
    const modal = new AgentsModalController([baseSummary])
    const content = modal.renderContent(100, 10)
    expect(content).toContain('fleet/claude-code')
    expect(content).toContain('Fix the login bug')

    const inspect = new SubagentInspectController({
      summary: baseSummary,
      output: 'done',
      thinking: '',
    })
    expect(inspect.renderHeader(120)).toContain('fleet/claude-code · sonnet')
    expect(inspect.renderFooter(160)).toContain('tokens in=100 out=50 cost=$0.0200')
  })

  it('renders a failed badge for failed fleet members', () => {
    const modal = new AgentsModalController([{ ...baseSummary, status: 'failed' }])
    expect(modal.renderContent(100, 10)).toContain('✗ failed')
  })
})

describe('fleet sandbox read grants', () => {
  it('mounts file extraReadPaths with --read-file and directories with --read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kreeya-fleet-grant-'))
    try {
      const file = path.join(dir, 'agent-bin')
      fs.writeFileSync(file, '#!/bin/sh\n')
      const args = buildNonoArgs(
        {
          sessionId: 's1',
          command: 'agent',
          scratchRoot: dir,
          worktreeDir: dir,
          parentGitDir: path.join(dir, '.git'),
          extraReadPaths: [file, dir],
          allowDomains: [],
          memoryLimitMb: 2048,
          timeoutMs: 5000,
          maxOutputBytes: 1024,
        },
        { isLinux: true },
      )
      const readFileIdx = args.indexOf('--read-file')
      expect(readFileIdx).toBeGreaterThan(-1)
      expect(args[readFileIdx + 1]).toBe(file)
      const readIdx = args.indexOf('--read')
      expect(readIdx).toBeGreaterThan(-1)
      expect(args[readIdx + 1]).toBe(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
