import { formatClockTime, TranscriptEntry } from '@kreeya/protocol'

/**
 * Display options for the transcript. `showThinking` doubles as the Ctrl+O expand switch for
 * thinking blocks, truncated diffs and tool results; `showTimestamps` controls the stamps.
 */
export interface TranscriptViewOptions {
  showThinking: boolean
  showTimestamps: boolean
}

/** Semantic colour slots; the adapter maps them to the active theme at draw time. */
export type TranscriptTone =
  | 'stamp'
  | 'user'
  | 'assistant'
  | 'system'
  | 'error'
  | 'thinking'
  | 'tool'
  | 'toolMuted'

/** One coloured run of text on a line. */
export interface TextSpan {
  text: string
  tone: TranscriptTone
}

/**
 * What the view asks the renderer to draw for one entry. Kept declarative so the adapter is a
 * dumb mapping onto OpenTUI nodes, and tests can assert on these values without a terminal.
 */
export type TranscriptBlock =
  | { kind: 'line'; spans: TextSpan[] }
  | { kind: 'text'; text: string; tone: TranscriptTone }
  | { kind: 'markdown'; text: string; streaming: boolean }
  | { kind: 'diff'; diff: string; mode: 'full' | 'preview' }

/** Handle to one entry's drawn nodes. The view updates it in place while streaming / toggling. */
export interface RenderedEntryHandle {
  update(blocks: TranscriptBlock[]): void
  remove(): void
}

/**
 * The renderer seam. Two adapters: the OpenTUI adapter in tui.ts, and an in-memory fake in tests.
 */
export interface TranscriptRenderer {
  draw(blocks: TranscriptBlock[]): RenderedEntryHandle
  /** Called after any change so the adapter can schedule a repaint. */
  requestRender(): void
}

const DIFF_PREVIEW_LINES = 10
const TOOL_OUTPUT_LIMIT = 4000

const ROLE_GLYPH = { user: '❯ ', system: '● ', error: '✗ ' } as const
const ROLE_TONE = { user: 'user', system: 'system', error: 'error' } as const

function stampSpan(entry: TranscriptEntry, opts: TranscriptViewOptions): TextSpan[] {
  if (!opts.showTimestamps) return []
  const clock = formatClockTime(entry.ts)
  return clock ? [{ text: `[${clock}] `, tone: 'stamp' }] : []
}

function diffPreview(diff: string): { preview: string; truncated: boolean } {
  const lines = diff.replace(/\r\n/g, '\n').split('\n')
  if (lines.length <= DIFF_PREVIEW_LINES) return { preview: diff, truncated: false }
  const hidden = lines.length - DIFF_PREVIEW_LINES
  return {
    preview: [...lines.slice(0, DIFF_PREVIEW_LINES), `… +${hidden} more lines`].join('\n'),
    truncated: true,
  }
}

/**
 * Pure: the blocks one entry renders as under the given options. Every entry kind gets the
 * same muted `[HH:MM:SS] ` span at the start of its first line, inline.
 */
export function blocksForEntry(
  entry: TranscriptEntry,
  opts: TranscriptViewOptions,
  state: { streaming?: boolean } = {},
): TranscriptBlock[] {
  const stamp = stampSpan(entry, opts)
  switch (entry.role) {
    case 'user':
    case 'system':
    case 'error':
      return [
        {
          kind: 'line',
          spans: [...stamp, { text: `${ROLE_GLYPH[entry.role]}${entry.text}`, tone: ROLE_TONE[entry.role] }],
        },
      ]
    case 'assistant':
      // The stamp leads the reply on a one-line header; the markdown body follows unchanged so
      // stamping never perturbs markdown block layout (lists, fences, tables).
      return [
        ...(stamp.length ? [{ kind: 'line' as const, spans: [...stamp, { text: '⏺ reply', tone: 'stamp' as const }] }] : []),
        { kind: 'markdown', text: entry.text, streaming: Boolean(state.streaming) },
      ]
    case 'thinking':
      if (!opts.showThinking) return []
      return [
        { kind: 'line', spans: [...stamp, { text: '┄ thinking ┄', tone: 'thinking' }] },
        { kind: 'text', text: entry.text, tone: 'thinking' },
      ]
    case 'tool_call':
      return [
        {
          kind: 'line',
          spans: [
            ...stamp,
            { text: `⚙ ${entry.tool}`, tone: 'tool' },
            ...(entry.target ? [{ text: ` ${entry.target}`, tone: 'toolMuted' as const }] : []),
          ],
        },
      ]
    case 'tool_result': {
      const expanded = opts.showThinking || entry.isError
      const lineCount = entry.output ? entry.output.split('\n').length : 0
      const summary = entry.isError ? 'error' : `${lineCount} line${lineCount === 1 ? '' : 's'}`
      const target = entry.target ? ` (${entry.target})` : ''
      const hint = entry.isError ? '' : expanded ? ' · Ctrl+O hide' : ' · Ctrl+O show'
      const output =
        entry.output.length > TOOL_OUTPUT_LIMIT
          ? `${entry.output.slice(0, TOOL_OUTPUT_LIMIT)}\n… [${entry.output.length - TOOL_OUTPUT_LIMIT} more chars]`
          : entry.output
      return [
        {
          kind: 'line',
          spans: [
            ...stamp,
            {
              text: `  ⎿ ${entry.tool}${target}: ${summary}${hint}`,
              tone: entry.isError ? 'error' : 'toolMuted',
            },
          ],
        },
        ...(expanded && output ? [{ kind: 'text' as const, text: output, tone: entry.isError ? ('error' as const) : ('thinking' as const) }] : []),
      ]
    }
    case 'diff': {
      const { preview, truncated } = diffPreview(entry.diff)
      const expanded = opts.showThinking || !truncated
      const hint = truncated ? (expanded ? ' · Ctrl+O collapse' : ' · Ctrl+O expand') : ''
      return [
        {
          kind: 'line',
          spans: [
            ...stamp,
            { text: `✎ ${entry.tool} ${entry.filePath} (+${entry.addedLines} -${entry.removedLines})${hint}`, tone: 'tool' },
          ],
        },
        expanded ? { kind: 'diff', diff: entry.diff, mode: 'full' } : { kind: 'diff', diff: preview, mode: 'preview' },
      ]
    }
  }
}

/**
 * The transcript view module: owns one tab's visible entries and the live stream block, and
 * redraws them through a TranscriptRenderer when content or display options change.
 *
 * Interface: `append`, `streamDelta`, `endStream`, `setOptions`, `replace`, `clear`.
 */
export class TranscriptView {
  private drawn: Array<{ entry: TranscriptEntry; handle: RenderedEntryHandle }> = []
  private live: { kind: 'text' | 'thinking'; turn: number; index: number } | null = null

  constructor(
    private readonly renderer: TranscriptRenderer,
    private options: TranscriptViewOptions,
  ) {}

  get entries(): TranscriptEntry[] {
    return this.drawn.map((d) => d.entry)
  }

  get size(): number {
    return this.drawn.length
  }

  /** Appends a complete entry (closing any open stream block first). */
  append(entry: TranscriptEntry): void {
    this.endStream()
    this.push(entry)
  }

  /**
   * Appends a streamed delta. Consecutive deltas of the same kind and turn grow one block,
   * stamped with the first delta's `ts`; a different kind or turn starts a new block.
   */
  streamDelta(delta: { kind: 'text' | 'thinking'; turn: number; text: string; ts: string }): void {
    const live = this.live
    if (live && live.kind === delta.kind && live.turn === delta.turn) {
      const slot = this.drawn[live.index]
      const entry = slot.entry as Extract<TranscriptEntry, { role: 'assistant' | 'thinking' }>
      entry.text += delta.text
      slot.handle.update(this.blocks(entry, true))
      this.renderer.requestRender()
      return
    }
    this.endStream()
    const role = delta.kind === 'text' ? 'assistant' : 'thinking'
    this.push({ role, text: delta.text, ts: delta.ts }, true)
    this.live = { kind: delta.kind, turn: delta.turn, index: this.drawn.length - 1 }
  }

  /** Closes the open stream block so its markdown is flushed as final. */
  endStream(): void {
    if (!this.live) return
    const slot = this.drawn[this.live.index]
    this.live = null
    if (slot) slot.handle.update(this.blocks(slot.entry, false))
    this.renderer.requestRender()
  }

  /** Resumes live streaming from an existing trailing entry (e.g. after switching tabs back). */
  resumeStream(turn: number): void {
    const idx = this.drawn.length - 1
    if (idx < 0) return
    const slot = this.drawn[idx]
    if (slot.entry.role !== 'assistant' && slot.entry.role !== 'thinking') return
    const kind = slot.entry.role === 'assistant' ? 'text' : 'thinking'
    this.live = { kind, turn, index: idx }
    slot.handle.update(this.blocks(slot.entry, true))
    this.renderer.requestRender()
  }

  /** True while a streamed block is open. */
  get streaming(): boolean {
    return this.live !== null
  }

  /** Changes display options and redraws only if something visible changed. */
  setOptions(next: Partial<TranscriptViewOptions>): void {
    const merged = { ...this.options, ...next }
    if (merged.showThinking === this.options.showThinking && merged.showTimestamps === this.options.showTimestamps) {
      return
    }
    this.options = merged
    this.redraw()
  }

  /** Redraws every entry with the current options (e.g. after a theme change). */
  redraw(): void {
    this.drawn.forEach((slot, i) => slot.handle.update(this.blocks(slot.entry, this.live?.index === i)))
    this.renderer.requestRender()
  }

  /** Replaces the whole transcript (tab switch, session switch, resume). */
  replace(entries: readonly TranscriptEntry[]): void {
    this.clear()
    for (const entry of entries) this.push(entry)
  }

  clear(): void {
    for (const slot of this.drawn) slot.handle.remove()
    this.drawn = []
    this.live = null
    this.renderer.requestRender()
  }

  private blocks(entry: TranscriptEntry, streaming: boolean): TranscriptBlock[] {
    return blocksForEntry(entry, this.options, { streaming })
  }

  private push(entry: TranscriptEntry, streaming = false): void {
    const copy = { ...entry }
    const handle = this.renderer.draw(this.blocks(copy, streaming))
    this.drawn.push({ entry: copy, handle })
    this.renderer.requestRender()
  }
}
