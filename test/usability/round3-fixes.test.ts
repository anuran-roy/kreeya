import { describe, expect, it } from 'vitest'
import { formatHeaderSummary } from '@kreeya/cli'
import { DEFAULT_CLASSIFIER_MODE, formatResponsiveTopBar } from '../../packages/cli/src/tui/layout'

describe('Round 3 fixes', () => {
  it('Item 7: header summary and responsive top bar agree on classifier badge (default shadow)', () => {
    const sampleSession = {
      sessionId: 'sess_cls',
      mode: 'root' as const,
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/wt',
      status: 'idle' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      configGeneration: 1,
      turnCount: 0,
    }

    const headerDefault = formatHeaderSummary(sampleSession, 0, 0)
    const topBarDefault = formatResponsiveTopBar({
      sessionId: sampleSession.sessionId,
      status: sampleSession.status,
      netBlocked: true,
      activeSkillsCount: 0,
      pendingSkillsCount: 0,
      busy: false,
      width: 120,
    })

    expect(DEFAULT_CLASSIFIER_MODE).toBe('shadow')
    expect(headerDefault).toContain('cls:shadow')
    expect(topBarDefault).toContain('cls:shadow')

    for (const mode of ['shadow', 'enforce', 'off'] as const) {
      const h = formatHeaderSummary(sampleSession, 0, 0, { classifierMode: mode })
      const t = formatResponsiveTopBar({
        sessionId: sampleSession.sessionId,
        status: sampleSession.status,
        netBlocked: true,
        classifierMode: mode,
        activeSkillsCount: 0,
        pendingSkillsCount: 0,
        busy: false,
        width: 120,
      })
      expect(h).toContain(`cls:${mode}`)
      expect(t).toContain(`cls:${mode}`)
    }
  })
})
