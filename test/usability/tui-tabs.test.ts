import { describe, expect, it } from 'vitest'
import { SessionState } from '@kreeya/protocol'
import {
  KREEYA_TERMINAL_TITLE,
  KREEYA_TITLE_OSC,
  setTerminalTitle,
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

describe('TUI tabs & terminal title', () => {
  it('renames the terminal tab/window title to kreeya', () => {
    expect(KREEYA_TERMINAL_TITLE).toBe('kreeya')
    expect(KREEYA_TITLE_OSC).toBe('\x1b]0;kreeya\x07')

    const writes: string[] = []
    const stream = { isTTY: true, write: (s: string) => writes.push(s) } as unknown as NodeJS.WriteStream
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

  it('creates, switches, cycles, closes tabs and preserves per-tab drafts and transcripts', () => {
    const tabs = new TuiTabsController({
      id: 'tab-1',
      session: session('sess-1'),
      transcript: [],
      draft: '',
    })

    expect(tabs.count).toBe(1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    expect(tabs.renderBar({ width: 100, activeIndex: 0 })).not.toContain('Ctrl+T')

    tabs.appendTranscript({ role: 'user', text: 'hello' })
    tabs.setDraft('draft one')

    const second = tabs.add({ session: session('sess-2'), transcript: [], draft: '' }, tabs.active.draft)
    expect(second.id).toBe('tab-2')
    expect(new Set(tabs.list().map((t) => t.id)).size).toBe(2)
    expect(tabs.count).toBe(2)
    expect(tabs.activeIdx).toBe(1)
    expect(tabs.renderBar({ width: 100, activeIndex: 1 })).toContain('Ctrl+T new')

    tabs.setDraft('draft two')
    tabs.appendTranscript({ role: 'assistant', text: 'hi from two' })
    expect(tabs.at(0)?.draft).toBe('draft one')
    expect(tabs.at(0)?.transcript).toEqual([{ role: 'user', text: 'hello' }])

    tabs.cycle(-1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    expect(tabs.active.draft).toBe('draft one')
    expect(tabs.active.transcript).toEqual([{ role: 'user', text: 'hello' }])

    expect(tabs.selectByNumber(2)).toBe(tabs.at(1))
    expect(tabs.active.session.sessionId).toBe('sess-2')
    expect(tabs.active.transcript).toEqual([{ role: 'assistant', text: 'hi from two' }])

    const closed = tabs.close()
    expect(closed?.removed.id).toBe('tab-2')
    expect(tabs.count).toBe(1)
    expect(tabs.active.session.sessionId).toBe('sess-1')
    expect(tabs.active.draft).toBe('draft one')
    expect(tabs.close()).toBeNull()

    expect(() => tabs.setActiveIndex(5)).toThrow(RangeError)
  })

  it('renders a responsive tab bar with active marker, busy indicator, and overflow count', () => {
    const tabs = new TuiTabsController(
      Array.from({ length: 6 }, (_, i) => ({
        id: `tab-${i + 1}`,
        session: session(`sess-${i + 1}`),
        transcript: [],
        draft: '',
      })),
    )
    const narrow = tabs.renderBar({ width: 60, activeIndex: 0, busyIndices: [0] })
    expect(narrow).toContain('▸')
    expect(narrow).toContain('⋯')
    expect(narrow).toContain('+')

    const wide = tabs.renderBar({ width: 160, activeIndex: 2, hint: 'hint' })
    expect(wide).toContain('hint')
    expect(wide).toContain('▸')
  })
})
