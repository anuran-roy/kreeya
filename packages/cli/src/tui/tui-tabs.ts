import { SessionState } from '@kreeya/protocol'
import { displayWidth, truncateToWidth } from './layout'

export interface TuiTabSnapshot {
  role: 'system' | 'user' | 'assistant' | 'error'
  text: string
}

export interface TuiTabData {
  id: string
  session: SessionState
  transcript: TuiTabSnapshot[]
  draft: string
  label?: string
}

export interface TuiTabBarRenderParams {
  width: number
  activeIndex: number
  busyIndices?: number[]
  hint?: string
}

/**
 * Pure state machine for multiple TUI session tabs. Each tab owns a session, transcript,
 * and draft prompt so switching tabs never loses in-progress input or conversation state.
 */
export class TuiTabsController {
  private tabs: TuiTabData[]
  private activeIndex = 0
  private nextId = 2

  constructor(initial: TuiTabData | TuiTabData[]) {
    const list = Array.isArray(initial) ? initial : [initial]
    if (list.length === 0) throw new Error('At least one tab is required')
    this.tabs = list.map((tab) => ({ ...tab, transcript: [...tab.transcript] }))
  }

  get count(): number {
    return this.tabs.length
  }

  get active(): TuiTabData {
    return this.tabs[this.activeIndex]
  }

  get activeIdx(): number {
    return this.activeIndex
  }

  list(): ReadonlyArray<TuiTabData> {
    return this.tabs
  }

  at(index: number): TuiTabData | undefined {
    return this.tabs[index]
  }

  indexOf(id: string): number {
    return this.tabs.findIndex((tab) => tab.id === id)
  }

  setActiveIndex(index: number): TuiTabData {
    if (index < 0 || index >= this.tabs.length) {
      throw new RangeError(`Tab index ${index} out of range`)
    }
    this.activeIndex = index
    return this.active
  }

  setDraft(draft: string): void {
    this.active.draft = draft
  }

  setSession(session: SessionState): void {
    this.active.session = session
  }

  appendTranscript(entry: TuiTabSnapshot): void {
    this.active.transcript.push(entry)
  }

  clearTranscript(): void {
    this.active.transcript = []
  }

  add(tab: Omit<TuiTabData, 'id'> & { id?: string }, currentDraft?: string): TuiTabData {
    if (currentDraft !== undefined) this.active.draft = currentDraft
    const created: TuiTabData = {
      ...tab,
      id: tab.id ?? `tab-${this.nextId++}`,
      transcript: [...tab.transcript],
    }
    this.tabs.push(created)
    this.activeIndex = this.tabs.length - 1
    return created
  }

  /**
   * Closes the tab at `index` (defaults to active). Returns the removed tab and the
   * newly active tab, or `null` when attempting to close the final tab.
   */
  close(index = this.activeIndex): {
    removed: TuiTabData
    active: TuiTabData
  } | null {
    if (this.tabs.length <= 1) return null
    if (index < 0 || index >= this.tabs.length) return null
    const [removed] = this.tabs.splice(index, 1)
    if (this.activeIndex >= this.tabs.length) {
      this.activeIndex = this.tabs.length - 1
    } else if (index < this.activeIndex) {
      this.activeIndex -= 1
    }
    return { removed, active: this.active }
  }

  cycle(delta: 1 | -1): TuiTabData {
    this.activeIndex =
      (this.activeIndex + delta + this.tabs.length) % this.tabs.length
    return this.active
  }

  selectByNumber(n: number): TuiTabData | null {
    if (!Number.isInteger(n) || n < 1 || n > this.tabs.length) return null
    return this.setActiveIndex(n - 1)
  }

  renderBar(params: TuiTabBarRenderParams): string {
    const busy = new Set(params.busyIndices ?? [])
    const parts = this.tabs.map((tab, idx) => {
      const raw = tab.label ?? `Tab ${idx + 1} · ${tab.session.sessionId.slice(0, 12)}`
      const label = `${idx === params.activeIndex ? '▸ ' : '  '}${raw}${busy.has(idx) ? ' ⋯' : ''}`
      return idx === params.activeIndex ? `[${label}]` : ` ${label} `
    })

    const separator = ' │ '
    const right = params.hint ?? 'Ctrl+T new · Ctrl+Tab next · Ctrl+W close'
    const innerWidth = Math.max(20, params.width - 2)
    const rightWidth = displayWidth(right)

    // Fit as many full tab labels as possible; clip remaining with an overflow counter.
    let visibleParts: string[] = []
    let used = 0
    for (let i = 0; i < parts.length; i++) {
      const candidate = [...visibleParts, parts[i]].join(separator)
      const candidateWidth = displayWidth(candidate)
      const overflow = this.tabs.length - (i + 1)
      const suffix = overflow > 0 ? ` +${overflow}` : ''
      if (candidateWidth + displayWidth(suffix) > innerWidth - rightWidth - 2) break
      visibleParts = [...visibleParts, parts[i]]
      used = candidateWidth
    }
    // Always show the active tab; on very narrow terminals drop the hint to keep it readable.
    let activeIncluded = false
    for (let i = 0; i < visibleParts.length; i++) {
      if (parts.indexOf(visibleParts[i]) === params.activeIndex) {
        activeIncluded = true
        break
      }
    }
    if (!activeIncluded) {
      const maxActive = Math.max(8, innerWidth - 6)
      visibleParts = [truncateToWidth(parts[params.activeIndex], maxActive)]
      used = displayWidth(visibleParts[0])
    }
    const overflow = this.tabs.length - visibleParts.length
    const left = visibleParts.join(separator) + (overflow > 0 ? ` +${overflow}` : '')
    const leftWidth = used + (overflow > 0 ? 4 : 0)
    const gap = innerWidth - leftWidth - rightWidth
    if (gap >= 2) {
      return `${left}${' '.repeat(gap)}${right}`
    }
    return truncateToWidth(left, innerWidth)
  }
}

/** OSC 0 terminal title sequence; restores the tab/window title to `kreeya`. */
export const KREEYA_TERMINAL_TITLE = 'kreeya'
export const KREEYA_TITLE_OSC = `\x1b]0;${KREEYA_TERMINAL_TITLE}\x07`

export function setTerminalTitle(stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return
  try {
    stream.write(KREEYA_TITLE_OSC)
  } catch {
    // Ignore write failures on detached/closing terminals.
  }
  try {
    process.title = KREEYA_TERMINAL_TITLE
  } catch {
    // Ignore platforms that restrict process.title.
  }
}
