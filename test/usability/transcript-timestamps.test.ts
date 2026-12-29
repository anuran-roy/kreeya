import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { ConfigService } from '@kreeya/config'
import {
  blocksForEntry,
  RenderedEntryHandle,
  SettingsModalController,
  TranscriptBlock,
  TranscriptRenderer,
  TranscriptView,
  TuiTabData,
  TuiTabsController,
} from '@kreeya/cli'
import {
  formatClockTime,
  formatTranscriptMarkdown,
  SessionEvent,
  SessionState,
  TranscriptEntry,
  transcriptFromEvents,
  UiPreferencesSchema,
} from '@kreeya/protocol'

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

function fakeTranscriptRenderer() {
  const slots: Array<{ blocks: TranscriptBlock[] }> = []
  let renders = 0
  const renderer: TranscriptRenderer = {
    draw(blocks): RenderedEntryHandle {
      const slot = { blocks }
      slots.push(slot)
      return {
        update(next) {
          slot.blocks = next
        },
        remove() {
          const i = slots.indexOf(slot)
          if (i !== -1) slots.splice(i, 1)
        },
      }
    },
    requestRender() {
      renders += 1
    },
  }
  const lineTexts = () =>
    slots.flatMap((s) =>
      s.blocks
        .filter((b): b is Extract<TranscriptBlock, { kind: 'line' }> => b.kind === 'line')
        .map((b) => b.spans.map((sp) => sp.text).join('')),
    )
  return { renderer, slots, lineTexts, getRenders: () => renders }
}

describe('Transcript timestamps & TranscriptView', () => {
  it('formats ISO-8601 strings as local HH:MM:SS and returns null on invalid input', () => {
    const local = new Date(2026, 0, 2, 9, 5, 7)
    expect(formatClockTime(local.toISOString())).toBe('09:05:07')
    expect(formatClockTime(undefined)).toBeNull()
    expect(formatClockTime('')).toBeNull()
    expect(formatClockTime('not-a-date')).toBeNull()
  })

  it('stamps every TranscriptEntry role when showTimestamps is on and omits stamps when off', () => {
    const ts = new Date(2026, 0, 2, 14, 30, 45).toISOString()
    const entries: TranscriptEntry[] = [
      { role: 'user', text: 'hi', ts },
      { role: 'assistant', text: 'hello', ts },
      { role: 'thinking', text: 'ponder', ts },
      { role: 'tool_call', tool: 'read_file', target: 'a.ts', ts },
      { role: 'tool_result', tool: 'read_file', output: 'line1', isError: false, ts },
      {
        role: 'diff',
        tool: 'edit_file',
        filePath: 'a.ts',
        addedLines: 1,
        removedLines: 0,
        diff: '+x',
        ts,
      },
      { role: 'system', text: 'notice', ts },
      { role: 'error', text: 'boom', ts },
    ]
    for (const entry of entries) {
      const onBlocks = blocksForEntry(entry, { showThinking: true, showTimestamps: true })
      expect(onBlocks[0].kind).toBe('line')
      if (onBlocks[0].kind === 'line') {
        expect(onBlocks[0].spans[0]).toEqual({ text: '[14:30:45] ', tone: 'stamp' })
      }
      const offBlocks = blocksForEntry(entry, { showThinking: true, showTimestamps: false })
      for (const b of offBlocks) {
        if (b.kind === 'line') {
          expect(b.spans.some((s) => s.tone === 'stamp' && s.text.includes('14:30:45'))).toBe(false)
        }
      }
    }
  })

  it('streams deltas under the first delta timestamp and redraws on setOptions (Ctrl+O / timestamps)', () => {
    const t1 = new Date(2026, 0, 2, 10, 0, 1).toISOString()
    const t2 = new Date(2026, 0, 2, 10, 0, 9).toISOString()
    const t3 = new Date(2026, 0, 2, 10, 0, 15).toISOString()
    const fake = fakeTranscriptRenderer()
    const view = new TranscriptView(fake.renderer, { showThinking: false, showTimestamps: true })

    view.streamDelta({ kind: 'thinking', turn: 1, text: 'step 1', ts: t1 })
    view.streamDelta({ kind: 'thinking', turn: 1, text: ' step 2', ts: t2 })
    // Hidden while showThinking=false
    expect(fake.slots[0].blocks).toEqual([])

    view.streamDelta({ kind: 'text', turn: 1, text: 'Hello ', ts: t2 })
    view.streamDelta({ kind: 'text', turn: 1, text: 'world', ts: t3 })
    expect(view.streaming).toBe(true)
    expect(fake.lineTexts()).toEqual(['[10:00:09] ⏺ reply'])
    expect(fake.slots[1].blocks[1]).toEqual({ kind: 'markdown', text: 'Hello world', streaming: true })

    view.endStream()
    expect(view.streaming).toBe(false)
    expect(fake.slots[1].blocks[1]).toEqual({ kind: 'markdown', text: 'Hello world', streaming: false })

    // Toggling showThinking reveals the thinking block with its original first-delta stamp
    view.setOptions({ showThinking: true })
    expect(fake.lineTexts()).toEqual(['[10:00:01] ┄ thinking ┄', '[10:00:09] ⏺ reply'])

    // Toggling showTimestamps off strips stamps without touching underlying entry.ts
    view.setOptions({ showTimestamps: false })
    expect(fake.lineTexts()).toEqual(['┄ thinking ┄'])
    expect(view.entries.map((e) => e.ts)).toEqual([t1, t2])
  })

  it('rebuilds TranscriptEntry[] from SessionEvent[] with startedAt stamps and exports Markdown', () => {
    const tUser = new Date(2026, 0, 2, 11, 0, 0).toISOString()
    const tTool = new Date(2026, 0, 2, 11, 0, 2).toISOString()
    const tReplyStart = new Date(2026, 0, 2, 11, 0, 3).toISOString()
    const tReplyEnd = new Date(2026, 0, 2, 11, 0, 8).toISOString()
    const events: SessionEvent[] = [
      { type: 'user_message', turn: 1, text: 'check a.ts', ts: tUser },
      { type: 'tool_call', turn: 1, tool: 'read_file', args: { path: 'a.ts' }, ts: tTool },
      { type: 'tool_result', turn: 1, tool: 'read_file', ok: true, output: 'ok', ts: tTool },
      {
        type: 'assistant_message',
        turn: 1,
        text: 'Done.\n> tool `read_file` (a.ts): ok\n',
        ts: tReplyEnd,
        startedAt: tReplyStart,
      },
    ]
    const entries = transcriptFromEvents(events)
    expect(entries).toEqual([
      { role: 'user', text: 'check a.ts', ts: tUser },
      { role: 'tool_call', tool: 'read_file', target: 'a.ts', ts: tTool },
      { role: 'tool_result', tool: 'read_file', output: 'ok', isError: false, ts: tTool },
      { role: 'assistant', text: 'Done.', ts: tReplyStart },
    ])

    const md = formatTranscriptMarkdown(entries, {
      sessionId: 'sess-1',
      repoRoot: '/tmp/repo',
      turnCount: 1,
      exportedAt: new Date(tReplyEnd),
    })
    expect(md).toContain('## [11:00:00] User')
    expect(md).toContain('### [11:00:02] Tool call: `read_file` (a.ts)')
    expect(md).toContain('## [11:00:03] Assistant')
  })

  it('defaults showTimestamps to ON and exposes Show Timestamps in Settings appearance tab', () => {
    const prefs = UiPreferencesSchema.parse({})
    expect(prefs.showTimestamps).toBe(true)

    const ctrl = new SettingsModalController('kreeya-dark')
    const viewOff = {
      session: session('sess-1'),
      ui: UiPreferencesSchema.parse({ showTimestamps: false }),
      model: 'openrouter/test-model',
      thinkingLevel: 'off' as const,
      classifierMode: 'enforce' as const,
      netBlocked: true,
      activeSkills: [],
      pendingSkills: [],
    }
    const rows = ctrl.getRows(viewOff)
    const row = rows.find((r) => r.id === 'showTimestamps')
    expect(row).toBeDefined()
    expect(row?.label).toBe('Show Timestamps')
    expect(row?.value).toBe('OFF')
    expect(ctrl.renderContent(viewOff, 90)).toMatch(/Show Timestamps.*\bOFF\b/)

    const viewOn = { ...viewOff, ui: UiPreferencesSchema.parse({ showTimestamps: true }) }
    expect(ctrl.renderContent(viewOn, 90)).toMatch(/Show Timestamps.*\bON\b/)
  })

  it('keeps per-entry timestamps when a tab transcript is replayed into TranscriptView on tab switch', () => {
    const tabs = new TuiTabsController<TuiTabData>(tab(1))
    const ts = new Date(2026, 0, 2, 8, 0, 0).toISOString()
    tabs.active.transcript.push({ role: 'user', text: 'hello', ts })
    tabs.active.transcript.push({ role: 'assistant', text: 'hi', ts })

    const fake = fakeTranscriptRenderer()
    const view = new TranscriptView(fake.renderer, { showThinking: true, showTimestamps: true })
    view.replace(tabs.active.transcript)

    // Switch to tab 2 (empty), then switch back to tab 1 and replay its transcript
    tabs.add(tab(2))
    view.replace(tabs.active.transcript)
    expect(fake.lineTexts()).toEqual([])

    tabs.setActiveIndex(0)
    view.replace(tabs.active.transcript)
    expect(fake.lineTexts()).toEqual(['[08:00:00] ❯ hello', '[08:00:00] ⏺ reply'])
  })

  it('serializes concurrent config patches and atomic toggles without losing updates', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-cfg-serial-'))
    try {
      const ctx = new Context()
      const cfg = new ConfigService(ctx, { kreeyaHome: home })
      await cfg.loadAndStage()

      // Two concurrent global patches on different UI keys must both survive
      const [r1, r2] = await Promise.all([
        cfg.applyConfigPatch('global', { preferences: { ui: { showTimestamps: false } } }),
        cfg.applyConfigPatch('global', { preferences: { ui: { showTokenCounter: false } } }),
      ])
      expect(r1.ok).toBe(true)
      expect(r2.ok).toBe(true)
      expect(cfg.getSnapshot().config.preferences.ui.showTimestamps).toBe(false)
      expect(cfg.getSnapshot().config.preferences.ui.showTokenCounter).toBe(false)

      // Two concurrent atomic toggles must apply both flips (false -> true -> false)
      const [t1, t2] = await Promise.all([
        cfg.applyConfigUpdate('global', (snap) => ({
          preferences: { ui: { showTimestamps: !snap.config.preferences.ui.showTimestamps } },
        })),
        cfg.applyConfigUpdate('global', (snap) => ({
          preferences: { ui: { showTimestamps: !snap.config.preferences.ui.showTimestamps } },
        })),
      ])
      expect(t1?.ok).toBe(true)
      expect(t2?.ok).toBe(true)
      expect(cfg.getSnapshot().config.preferences.ui.showTimestamps).toBe(false)
    } finally {
      await fs.rm(home, { recursive: true, force: true })
    }
  })
})
