import { describe, expect, it } from 'vitest'
import {
  formatClockTime,
  formatTimestampPrefix,
  nowIso,
  SettingsModalController,
  TuiTabData,
  TuiTabsController,
} from '@kreeya/cli'
import { SessionState, UiPreferencesSchema } from '@kreeya/protocol'

function session(id: string): SessionState {
  return {
    sessionId: id,
    parentSessionId: null,
    rootSessionId: id,
    depth: 0,
    mode: 'root',
    repoRoot: '/tmp/repo',
    worktreePath: `/tmp/scratch/${id}/worktree`,
    scratchPath: `/tmp/scratch/${id}`,
    configGeneration: 1,
    configHash: 'hash',
    turnCount: 0,
    breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
    approvedSkills: [],
    status: 'idle',
    updatedAt: new Date().toISOString(),
  }
}

function tab(n: number): TuiTabData {
  return { id: `tab-${n}`, session: session(`sess-${n}`), transcript: [], draft: '' }
}

describe('Transcript timestamps', () => {
  it('formats ISO strings, epoch millis and Dates as local HH:MM:SS', () => {
    const local = new Date(2026, 0, 2, 9, 5, 7)
    expect(formatClockTime(local)).toBe('09:05:07')
    expect(formatClockTime(local.toISOString())).toBe('09:05:07')
    expect(formatClockTime(local.getTime())).toBe('09:05:07')
  })

  it('returns null for missing or unparseable timestamps instead of rendering NaN', () => {
    expect(formatClockTime(undefined)).toBeNull()
    expect(formatClockTime(null)).toBeNull()
    expect(formatClockTime('')).toBeNull()
    expect(formatClockTime('not-a-date')).toBeNull()
    expect(formatClockTime(Number.NaN)).toBeNull()
  })

  it('renders a bracketed prefix and honours the showTimestamps preference', () => {
    const ts = new Date(2026, 0, 2, 14, 30, 45).toISOString()
    expect(formatTimestampPrefix(ts)).toBe('[14:30:45] ')
    expect(formatTimestampPrefix(ts, { enabled: true })).toBe('[14:30:45] ')
    expect(formatTimestampPrefix(ts, { enabled: false })).toBe('')
    // Missing timestamp degrades to no prefix rather than a bogus stamp
    expect(formatTimestampPrefix(undefined)).toBe('')
  })

  it('nowIso() produces a parseable ISO-8601 timestamp', () => {
    const ts = nowIso()
    expect(Number.isFinite(Date.parse(ts))).toBe(true)
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  })

  it('defaults showTimestamps to ON and round-trips through UiPreferencesSchema', () => {
    const prefs = UiPreferencesSchema.parse({})
    expect(prefs.showTimestamps).toBe(true)

    const off = UiPreferencesSchema.parse({ showTimestamps: false })
    expect(off.showTimestamps).toBe(false)
  })

  it('exposes a Show Timestamps row in the Settings appearance tab', () => {
    const ctrl = new SettingsModalController('kreeya-dark')
    const rows = ctrl.getRows({
      session: session('sess-1'),
      ui: UiPreferencesSchema.parse({ showTimestamps: false }),
      model: 'openrouter/test-model',
      thinkingLevel: 'off',
      classifierMode: 'enforce',
      netBlocked: true,
      activeSkills: [],
      pendingSkills: [],
    })
    const row = rows.find((r) => r.id === 'showTimestamps')
    expect(row).toBeDefined()
    expect(row?.label).toBe('Show Timestamps')
    expect(row?.value).toBe('OFF')
    expect(row?.hint).toContain('Space/Enter toggle')
    // Row sits in the Appearance tab alongside the other display toggles
    expect(ctrl.activeTab).toBe('appearance')
    expect(rows.map((r) => r.id)).toContain('showThinking')

    const rendered = ctrl.renderContent(
      {
        session: session('sess-1'),
        ui: UiPreferencesSchema.parse({}),
        model: 'openrouter/test-model',
        thinkingLevel: 'off',
        classifierMode: 'enforce',
        netBlocked: true,
        activeSkills: [],
        pendingSkills: [],
      },
      80,
    )
    expect(rendered).toContain('Show Timestamps')
    expect(rendered).toContain('ON')
  })

  it('keeps per-entry timestamps when a tab transcript is replayed on tab switch', () => {
    const tabs = new TuiTabsController<TuiTabData>(tab(1))
    const ts = new Date(2026, 0, 2, 8, 0, 0).toISOString()
    tabs.active.transcript.push({ role: 'user', text: 'hello', ts })
    tabs.active.transcript.push({ role: 'assistant', text: 'hi', ts })

    tabs.add(tab(2))
    tabs.setActiveIndex(0)

    // Replaying the transcript must not drop or rewrite the recorded timestamps
    expect(tabs.active.transcript.map((e) => e.ts)).toEqual([ts, ts])
    expect(tabs.active.transcript.map((e) => e.role)).toEqual(['user', 'assistant'])
  })
})
