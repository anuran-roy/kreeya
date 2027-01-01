import { describe, expect, it } from 'vitest'
import { SettingsModalController } from '@kreeya/cli'
import { PendingSkillSummary, SessionState, UiPreferencesSchema } from '@kreeya/protocol'

const sampleSession: SessionState = {
  sessionId: 'sess_scroll',
  parentSessionId: null,
  rootSessionId: 'sess_scroll',
  depth: 0,
  mode: 'root',
  repoRoot: '/tmp/repo',
  worktreePath: '/tmp/scratch/sess_scroll/worktree',
  scratchPath: '/tmp/scratch/sess_scroll',
  configGeneration: 2,
  configHash: 'hash',
  turnCount: 3,
  breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
  approvedSkills: [],
  status: 'idle',
  updatedAt: '2026-12-27T00:00:00.000Z',
}

function makePendingSkills(count: number): PendingSkillSummary[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(3, '0')
    return {
      id: `skill-${n}`,
      canonicalDir: `/tmp/repo/.agents/skills/skill-${n}`,
      sha256: `sha-${n}`,
      source: 'repo-locked' as const,
      description: `Skill ${n}`,
    }
  })
}

function makeData(pendingSkills: PendingSkillSummary[]) {
  return {
    session: sampleSession,
    ui: UiPreferencesSchema.parse({ showTokenCounter: true }),
    model: 'anthropic/sonnet',
    thinkingLevel: 'medium' as const,
    maxToolCalls: 200,
    classifierMode: 'shadow' as const,
    netBlocked: true,
    activeSkills: [],
    pendingSkills,
    statusMessage: 'Approved skill "skill-061"',
  }
}

describe('Settings Skills tab scrolling', () => {
  it('keeps the selected row, status and key hints visible at 80x24 and 150x40', () => {
    const data = makeData(makePendingSkills(117))
    const modal = new SettingsModalController('kreeya-dark')
    modal.selectTab('skills')

    const innerWidth80 = Math.max(40, Math.floor(80 * 0.84) - 6)
    const innerHeight80 = Math.max(8, Math.floor(24 * 0.82) - 4)
    const maxRows80 = modal.effectiveMaxVisibleRows(data, innerWidth80, innerHeight80)
    expect(maxRows80).toBeGreaterThan(0)

    for (let i = 0; i < 60; i++) modal.moveSelection(1, 117, maxRows80)
    expect(modal.selectedIndex).toBe(60)

    const body80 = modal.renderContent(data, innerWidth80, maxRows80)
    expect(body80).toContain('61/117')
    expect(body80).toContain('skill-061')
    expect(body80).toContain('Approved skill "skill-061"')
    expect(body80).toContain('Keys:')
    expect(body80.split('\n').length).toBeLessThanOrEqual(innerHeight80)

    const innerWidth150 = Math.max(40, Math.floor(150 * 0.84) - 6)
    const innerHeight150 = Math.max(8, Math.floor(40 * 0.82) - 4)
    const maxRows150 = modal.effectiveMaxVisibleRows(data, innerWidth150, innerHeight150)
    expect(maxRows150).toBeGreaterThan(0)

    modal.selectedIndex = 60
    modal.scrollOffset = 0
    modal.ensureSelectionVisible(117, maxRows150)
    const body150 = modal.renderContent(data, innerWidth150, maxRows150)
    expect(body150).toContain('61/117')
    expect(body150).toContain('skill-061')
    expect(body150).toContain('Approved skill "skill-061"')
    expect(body150).toContain('Keys:')
    expect(body150.split('\n').length).toBeLessThanOrEqual(innerHeight150)
  })

  it('returns the selected row that is actually visible', () => {
    const data = makeData(makePendingSkills(117))
    const modal = new SettingsModalController('kreeya-dark')
    modal.selectTab('skills')

    const innerWidth = Math.max(40, Math.floor(80 * 0.84) - 6)
    const innerHeight = Math.max(8, Math.floor(24 * 0.82) - 4)
    const maxRows = modal.effectiveMaxVisibleRows(data, innerWidth, innerHeight)

    modal.selectedIndex = 116
    modal.scrollOffset = 0
    const selected = modal.getSelectedRow(data, maxRows)
    expect(selected?.id).toBe('approve:skill-117')

    const body = modal.renderContent(data, innerWidth, maxRows)
    expect(body).toContain('skill-117')
    expect(body).toContain('117/117')
  })
})
