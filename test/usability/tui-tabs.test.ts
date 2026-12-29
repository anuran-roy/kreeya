import { describe, expect, it } from 'vitest'
import { SessionState } from '@kreeya/protocol'
import {
  APPROVAL_INPUT_GUARD_MS,
  ApprovalInputGuard,
  displayWidth,
  isStaleApprovalError,
  isStaleQuestionError,
  MAX_TUI_TABS,
  KREEYA_TERMINAL_TITLE,
  KREEYA_TITLE_OSC,
  MAX_PROMPT_INPUT_LENGTH,
  matchTabShortcut,
  restoreTerminalTitle,
  sanitizePromptPaste,
  saveTerminalTitle,
  setTerminalTitle,
  TERMINAL_TITLE_POP,
  TERMINAL_TITLE_PUSH,
  TUI_TAB_SHORTCUT_HINT,
  TuiTabData,
  TuiTabsController,
} from '@kreeya/cli'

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

const TS = '2026-01-02T09:05:07.000Z'

function fakeTty() {
  const writes: string[] = []
  const stream = { isTTY: true, write: (s: string) => writes.push(s) } as unknown as NodeJS.WriteStream
  return { writes, stream }
}

describe('TUI tabs & terminal title', () => {
  it('renames the terminal tab/window title to kreeya', () => {
    expect(KREEYA_TERMINAL_TITLE).toBe('kreeya')
    expect(KREEYA_TITLE_OSC).toBe('\x1b]0;kreeya\x07')

    const { writes, stream } = fakeTty()
    const originalTitle = process.title
    try {
      setTerminalTitle(stream)
      expect(writes).toEqual([KREEYA_TITLE_OSC])
      expect(process.title).toBe('kreeya')
    } finally {
      process.title = originalTitle
    }

    const nonTtyWrites: string[] = []
    setTerminalTitle({ isTTY: false, write: (s: string) => nonTtyWrites.push(s) } as unknown as NodeJS.WriteStream)
    expect(nonTtyWrites).toEqual([])
  })

  it('saves and restores the user terminal title around the session', () => {
    const { writes, stream } = fakeTty()
    saveTerminalTitle(stream)
    restoreTerminalTitle(stream)
    expect(writes).toEqual([TERMINAL_TITLE_PUSH, TERMINAL_TITLE_POP])

    const nonTty: string[] = []
    const off = { isTTY: false, write: (s: string) => nonTty.push(s) } as unknown as NodeJS.WriteStream
    saveTerminalTitle(off)
    restoreTerminalTitle(off)
    expect(nonTty).toEqual([])
  })

  it('creates, switches, cycles, closes tabs and preserves per-tab drafts and transcripts', () => {
    const tabs = new TuiTabsController(tab(1))

    expect(tabs.count).toBe(1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    // A single tab needs no switching hint.
    expect(tabs.renderBar({ width: 100, activeIndex: 0 })).not.toContain('Ctrl+T')

    tabs.appendTranscript({ role: 'user', text: 'hello', ts: TS })
    tabs.setDraft('draft one')

    const second = tabs.add({ session: session('sess-2'), transcript: [], draft: '' }, tabs.active.draft)
    expect(second.id).toBe('tab-2')
    expect(new Set(tabs.list().map((t) => t.id)).size).toBe(2)
    expect(tabs.count).toBe(2)
    expect(tabs.activeIdx).toBe(1)
    expect(tabs.renderBar({ width: 140, activeIndex: 1 })).toContain('Ctrl+T new')

    tabs.setDraft('draft two')
    tabs.appendTranscript({ role: 'assistant', text: 'hi from two', ts: TS })
    expect(tabs.at(0)?.draft).toBe('draft one')
    expect(tabs.at(0)?.transcript).toEqual([{ role: 'user', text: 'hello', ts: TS }])

    tabs.cycle(-1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    expect(tabs.active.draft).toBe('draft one')
    expect(tabs.active.transcript).toEqual([{ role: 'user', text: 'hello', ts: TS }])

    expect(tabs.selectByNumber(2)).toBe(tabs.at(1))
    expect(tabs.active.session.sessionId).toBe('sess-2')
    expect(tabs.active.transcript).toEqual([{ role: 'assistant', text: 'hi from two', ts: TS }])

    const closed = tabs.close()
    expect(closed?.removed.id).toBe('tab-2')
    expect(tabs.count).toBe(1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    expect(tabs.active.draft).toBe('draft one')
    expect(tabs.close()).toBeNull()

    expect(() => tabs.setActiveIndex(5)).toThrow(RangeError)
    expect(() => tabs.setActiveIndex(0.5)).toThrow(RangeError)
  })

  it('keeps tab records by reference so async work can target its own tab', () => {
    const tabs = new TuiTabsController([tab(1), tab(2)])
    const first = tabs.at(0)!
    tabs.setActiveIndex(1)
    // Writing to a captured tab must not touch the active one.
    first.transcript.push({ role: 'assistant', text: 'late reply for tab 1', ts: TS })
    expect(tabs.active.transcript).toEqual([])
    expect(tabs.at(0)?.transcript).toEqual([{ role: 'assistant', text: 'late reply for tab 1', ts: TS }])

    expect(tabs.has(first)).toBe(true)
    tabs.close(0)
    expect(tabs.has(first)).toBe(false)
  })

  it('replaying a transcript snapshot terminates (regression: infinite loop on tab switch)', () => {
    const tabs = new TuiTabsController(tab(1))
    tabs.appendTranscript({ role: 'user', text: 'a', ts: TS })
    tabs.appendTranscript({ role: 'assistant', text: 'b', ts: TS })
    // The old restore path iterated the live list while appending to it. Iterating a
    // snapshot (as the TUI now does) visits each entry exactly once.
    let visited = 0
    for (const entry of [...tabs.active.transcript]) {
      visited += 1
      if (visited > 10) throw new Error('replay did not terminate')
      expect(entry.role === 'user' || entry.role === 'assistant').toBe(true)
    }
    expect(visited).toBe(2)
  })

  it('stores thinking and diff entries alongside text so they survive tab switches', () => {
    const tabs = new TuiTabsController(tab(1))
    tabs.appendTranscript({ role: 'thinking', text: 'pondering', ts: TS })
    tabs.appendTranscript({
      role: 'diff',
      tool: 'edit_file',
      filePath: 'a.ts',
      addedLines: 1,
      removedLines: 0,
      diff: '--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n',
      ts: TS,
    })
    tabs.add({ session: session('sess-2'), transcript: [], draft: '' })
    tabs.setActiveIndex(0)
    expect(tabs.active.transcript.map((e) => e.role)).toEqual(['thinking', 'diff'])
  })

  it('adjusts the active index correctly when closing tabs before, at, and after it', () => {
    const tabs = new TuiTabsController([tab(1), tab(2), tab(3), tab(4)])
    tabs.setActiveIndex(2)
    tabs.close(0)
    expect(tabs.active.id).toBe('tab-3')
    tabs.close(2)
    expect(tabs.active.id).toBe('tab-3')
    tabs.close(tabs.activeIdx)
    expect(tabs.active.id).toBe('tab-2')
    expect(tabs.close(7)).toBeNull()
  })

  it('never hands out an id that collides with a caller-supplied one', () => {
    const tabs = new TuiTabsController([tab(1), tab(2), tab(5)])
    const created = tabs.add({ session: session('x'), transcript: [], draft: '' })
    expect(created.id).toBe('tab-6')
    const explicit = tabs.add({ id: 'tab-6', session: session('y'), transcript: [], draft: '' })
    expect(explicit.id).not.toBe('tab-6')
    expect(new Set(tabs.list().map((t) => t.id)).size).toBe(5)
  })

  it('renders a responsive tab bar with active marker, busy indicator, and overflow count', () => {
    const tabs = new TuiTabsController(Array.from({ length: 6 }, (_, i) => tab(i + 1)))
    const narrow = tabs.renderBar({ width: 60, activeIndex: 0, busyIndices: [0] })
    expect(narrow).toContain('▸')
    expect(narrow).toContain('⋯')
    expect(narrow).toContain('+')

    const wide = tabs.renderBar({ width: 160, activeIndex: 2, hint: 'hint' })
    expect(wide).toContain('hint')
    expect(wide).toContain('▸')
  })

  it('never exceeds the available width and always shows the active tab', () => {
    const tabs = new TuiTabsController(Array.from({ length: 12 }, (_, i) => tab(i + 1)), { maxTabs: 12 })
    for (const width of [20, 40, 60, 80, 120, 200]) {
      for (const activeIndex of [0, 5, 11]) {
        const bar = tabs.renderBar({ width, activeIndex, busyIndices: [activeIndex] })
        expect(displayWidth(bar)).toBeLessThanOrEqual(Math.max(20, width - 2))
        expect(bar).toContain('▸')
        expect(bar).toContain(`Tab ${activeIndex + 1}`)
      }
    }
  })

  it('scrolls the window to the active tab and keeps neighbours visible', () => {
    const tabs = new TuiTabsController(Array.from({ length: 10 }, (_, i) => tab(i + 1)), { maxTabs: 10 })
    const bar = tabs.renderBar({ width: 120, activeIndex: 9 })
    expect(bar).toContain('Tab 10')
    // Neighbours of the active tab are kept instead of collapsing to only the active one.
    expect(bar).toContain('Tab 9')
    // Hidden tabs on the left are counted.
    expect(bar).toMatch(/^\+\d+ /)
  })

  it('identifies the active tab by index even when labels collide', () => {
    const tabs = new TuiTabsController([
      { ...tab(1), label: 'same' },
      { ...tab(2), label: 'same' },
    ])
    const bar = tabs.renderBar({ width: 100, activeIndex: 1 })
    expect(bar.indexOf('[▸ same]')).toBeGreaterThan(bar.indexOf('same'))
  })

  it('marks tabs that are waiting on an approval or question', () => {
    const tabs = new TuiTabsController([tab(1), tab(2)])
    const bar = tabs.renderBar({ width: 140, activeIndex: 0, attentionIndices: [1] })
    expect(bar).toMatch(/Tab 2 · sess-2 !/)
  })

  it('shows the shortcut hint only when there is more than one tab', () => {
    expect(TUI_TAB_SHORTCUT_HINT).not.toMatch(/Ctrl\+W/)
    const tabs = new TuiTabsController([tab(1), tab(2)])
    expect(tabs.renderBar({ width: 160, activeIndex: 0 })).toContain(TUI_TAB_SHORTCUT_HINT)
  })
})

describe('tab limit', () => {
  it('caps open tabs so each Ctrl+T cannot create unbounded root sessions/worktrees', () => {
    expect(MAX_TUI_TABS).toBe(9)
    const tabs = new TuiTabsController(tab(1))
    for (let i = 2; i <= MAX_TUI_TABS; i++) {
      expect(tabs.canAdd).toBe(true)
      tabs.add({ session: session(`sess-${i}`), transcript: [], draft: '' })
    }
    expect(tabs.count).toBe(MAX_TUI_TABS)
    expect(tabs.canAdd).toBe(false)
    expect(() => tabs.add({ session: session('overflow'), transcript: [], draft: '' })).toThrow(RangeError)
    expect(tabs.count).toBe(MAX_TUI_TABS)

    tabs.close()
    expect(tabs.canAdd).toBe(true)
  })

  it('honours a custom limit and rejects oversized initial lists', () => {
    const tabs = new TuiTabsController([tab(1), tab(2)], { maxTabs: 2 })
    expect(tabs.canAdd).toBe(false)
    expect(() => new TuiTabsController([tab(1), tab(2), tab(3)], { maxTabs: 2 })).toThrow(RangeError)
  })
})

describe('approval input guard', () => {
  it('ignores y/s/n typed right after an approval appears, but always honours Esc', () => {
    let now = 1_000
    const guard = new ApprovalInputGuard(() => now)
    expect(guard.accepts('letter')).toBe(false)
    expect(guard.accepts('escape')).toBe(false)

    guard.markShown('appr-1')
    expect(guard.accepts('letter')).toBe(false)
    expect(guard.accepts('escape')).toBe(true)

    now += APPROVAL_INPUT_GUARD_MS - 1
    expect(guard.accepts('letter')).toBe(false)
    now += 1
    expect(guard.accepts('letter')).toBe(true)
  })

  it('does not restart the grace period on re-renders of the same approval', () => {
    let now = 0
    const guard = new ApprovalInputGuard(() => now, 100)
    guard.markShown('appr-1')
    now = 150
    guard.markShown('appr-1')
    expect(guard.accepts('letter')).toBe(true)
  })

  it('restarts the grace period for a new approval or after switching back to one', () => {
    let now = 0
    const guard = new ApprovalInputGuard(() => now, 100)
    guard.markShown('appr-1')
    now = 200
    guard.markShown('appr-2')
    expect(guard.accepts('letter')).toBe(false)

    // Switching to a tab without an approval and back re-arms the guard.
    now = 400
    guard.markShown(null)
    now = 410
    guard.markShown('appr-2')
    expect(guard.accepts('letter')).toBe(false)
    now = 510
    expect(guard.accepts('letter')).toBe(true)
  })
})

describe('tab keyboard shortcuts', () => {
  it('maps OpenTUI Alt (meta/option) combos instead of a nonexistent `alt` flag', () => {
    expect(matchTabShortcut({ name: '3', meta: true })).toEqual({ kind: 'select', index: 2 })
    expect(matchTabShortcut({ name: '1', option: true })).toEqual({ kind: 'select', index: 0 })
    expect(matchTabShortcut({ name: '3', sequence: '3' })).toBeNull()
    expect(matchTabShortcut({ name: '0', meta: true })).toBeNull()
  })

  it('creates, cycles and closes with portable keys', () => {
    expect(matchTabShortcut({ name: 't', ctrl: true })).toEqual({ kind: 'new' })
    expect(matchTabShortcut({ name: 'n', meta: true })).toEqual({ kind: 'cycle', delta: 1 })
    expect(matchTabShortcut({ name: 'p', meta: true })).toEqual({ kind: 'cycle', delta: -1 })
    expect(matchTabShortcut({ name: ']', meta: true })).toEqual({ kind: 'cycle', delta: 1 })
    expect(matchTabShortcut({ name: '[', meta: true })).toEqual({ kind: 'cycle', delta: -1 })
    expect(matchTabShortcut({ name: 'tab', ctrl: true })).toEqual({ kind: 'cycle', delta: 1 })
    expect(matchTabShortcut({ name: 'tab', ctrl: true, shift: true })).toEqual({ kind: 'cycle', delta: -1 })
    expect(matchTabShortcut({ name: 'w', meta: true })).toEqual({ kind: 'close' })
  })

  it('leaves editing keys to the prompt input', () => {
    // Ctrl+W is delete-word-backward in OpenTUI inputs.
    expect(matchTabShortcut({ name: 'w', ctrl: true })).toBeNull()
    expect(matchTabShortcut({ name: 'tab' })).toBeNull()
    expect(matchTabShortcut({ name: 'n' })).toBeNull()
    expect(matchTabShortcut({ name: 't' })).toBeNull()
  })
})

describe('stale approval/question error detection', () => {
  it('recognizes APPROVAL_NOT_FOUND code and legacy not-found messages', () => {
    const coded = Object.assign(new Error('anything'), { code: 'APPROVAL_NOT_FOUND' })
    expect(isStaleApprovalError(coded)).toBe(true)
    expect(isStaleApprovalError(new Error('No pending approval found: appr_1234'))).toBe(true)
    expect(isStaleApprovalError(new Error('IPC request timed out'))).toBe(false)
    expect(isStaleApprovalError(null)).toBe(false)
  })

  it('recognizes QUESTION_NOT_FOUND code and legacy not-found messages', () => {
    const coded = Object.assign(new Error('anything'), { code: 'QUESTION_NOT_FOUND' })
    expect(isStaleQuestionError(coded)).toBe(true)
    expect(isStaleQuestionError(new Error('No pending question found: ask_1234'))).toBe(true)
    expect(isStaleQuestionError(new Error('ECONNREFUSED'))).toBe(false)
    expect(isStaleQuestionError(undefined)).toBe(false)
  })
})

describe('prompt paste sanitization', () => {
  it('preserves long pastes well above 1,000 chars and joins newlines with spaces', () => {
    const longPaste = Array.from({ length: 60 }, (_, i) => `line ${i + 1}: ${'x'.repeat(100)}`).join('\n')
    expect(longPaste.length).toBeGreaterThan(6_000)

    const res = sanitizePromptPaste(longPaste, 0)
    expect(res.truncated).toBe(false)
    expect(res.droppedChars).toBe(0)
    expect(res.lineCount).toBe(60)
    expect(res.text).toContain('line 1: ')
    expect(res.text).toContain('line 60: ')
    expect(res.text).not.toContain('\n')
    expect(res.text).toContain(' line 2: ')
  })

  it('reports truncation when a paste exceeds MAX_PROMPT_INPUT_LENGTH', () => {
    const res = sanitizePromptPaste('a'.repeat(50), 90, 100)
    expect(res.truncated).toBe(true)
    expect(res.text).toHaveLength(10)
    expect(res.droppedChars).toBe(40)
    expect(MAX_PROMPT_INPUT_LENGTH).toBeGreaterThanOrEqual(100_000)
  })
})
