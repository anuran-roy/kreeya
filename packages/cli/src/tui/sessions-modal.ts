import path from 'node:path'
import { SavedSessionSummary } from '@kreeya/protocol'
import { displayWidth, padEndToWidth, wrapTextToWidth } from './layout'

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDays = Math.floor(diffHr / 24)
  return `${diffDays}d ago`
}

export class SessionsModalController {
  query = ''
  selectedIndex = 0
  scrollOffset = 0
  statusMessage = ''
  readonly currentSessionId: string
  readonly sessionsDir: string

  private entries: SavedSessionSummary[]

  constructor(opts: {
    sessions: SavedSessionSummary[]
    currentSessionId: string
    sessionsDir: string
  }) {
    this.entries = [...opts.sessions]
    this.currentSessionId = opts.currentSessionId
    this.sessionsDir = opts.sessionsDir
  }

  setSessions(sessions: SavedSessionSummary[]) {
    this.entries = [...sessions]
    this.clampSelection()
  }

  setQuery(q: string) {
    this.query = q
    this.selectedIndex = 0
    this.scrollOffset = 0
  }

  getFilteredEntries(): SavedSessionSummary[] {
    const q = this.query.trim().toLowerCase()
    if (!q) return this.entries
    const tokens = q.split(/\s+/).filter(Boolean)
    return this.entries.filter((s) => {
      const repoName = path.basename(s.repoRoot)
      const haystack = `${s.sessionId} ${s.name ?? ''} ${s.status} ${repoName} ${s.repoRoot} ${s.lastPrompt}`.toLowerCase()
      return tokens.every((tok) => haystack.includes(tok))
    })
  }

  getSelectedEntry(): SavedSessionSummary | null {
    const filtered = this.getFilteredEntries()
    if (filtered.length === 0) return null
    const idx = Math.max(0, Math.min(this.selectedIndex, filtered.length - 1))
    return filtered[idx] ?? null
  }

  moveSelection(delta: 1 | -1, maxVisibleRows = 10) {
    const filtered = this.getFilteredEntries()
    if (filtered.length === 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
      return
    }
    this.selectedIndex = (this.selectedIndex + delta + filtered.length) % filtered.length
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex
    } else if (this.selectedIndex >= this.scrollOffset + maxVisibleRows) {
      this.scrollOffset = this.selectedIndex - maxVisibleRows + 1
    }
  }

  private clampSelection() {
    const filtered = this.getFilteredEntries()
    if (filtered.length === 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
      return
    }
    if (this.selectedIndex >= filtered.length) {
      this.selectedIndex = filtered.length - 1
    }
    if (this.scrollOffset > this.selectedIndex) {
      this.scrollOffset = this.selectedIndex
    }
  }

  private renderHeaderLines(innerWidth: number, filteredCount: number, total: number): string[] {
    return wrapTextToWidth(
      `Sessions (${filteredCount}/${total})  ·  ${this.sessionsDir}`,
      innerWidth,
      { continuationPrefix: '  ' },
    )
  }

  private renderFooterLines(innerWidth: number): string[] {
    return wrapTextToWidth(
      '↑↓ Navigate · Type to filter · Enter Resume · Ctrl+N New session · Esc Close',
      innerWidth,
      { continuationPrefix: '  ' },
    )
  }

  private renderRowLines(
    s: SavedSessionSummary,
    innerWidth: number,
    selected: boolean,
    nowMs: number,
  ): string[] {
    const cursor = selected ? '▸' : ' '
    const isCurrent = s.sessionId === this.currentSessionId
    const badge = isCurrent ? '[current]' : `[${s.status}]`
    const turns = `${s.turnCount}t`
    const rel = formatRelativeTime(s.updatedAt, nowMs)
    const repoName = path.basename(s.repoRoot)
    const rawPreview = s.name
      ? s.name
      : s.lastPrompt
        ? `"${s.lastPrompt.replace(/\s+/g, ' ')}"`
        : `(${repoName})`
    // Shrink the fixed columns on narrow terminals so the preview always has room.
    const idWidth = Math.min(21, Math.max(12, Math.floor(innerWidth * 0.28)))
    const metaWidth = Math.min(22, Math.max(14, Math.floor(innerWidth * 0.32)))
    const metaText = `${badge} ${turns} ${rel}`
    const columnsFit =
      displayWidth(s.sessionId) <= idWidth &&
      displayWidth(metaText) <= metaWidth &&
      2 + idWidth + 1 + metaWidth + 1 + 12 <= innerWidth
    if (columnsFit) {
      const idCol = padEndToWidth(s.sessionId, idWidth)
      const metaCol = padEndToWidth(metaText, metaWidth)
      return wrapTextToWidth(rawPreview, innerWidth, {
        firstPrefix: `${cursor} ${idCol} ${metaCol} `,
        continuationPrefix: '  ',
      })
    }
    // Compact fallback: drop the fixed columns rather than truncating the session id.
    return wrapTextToWidth(`${s.sessionId} ${metaText} ${rawPreview}`, innerWidth, {
      firstPrefix: `${cursor} `,
      continuationPrefix: '  ',
    })
  }

  /** Entries that fit in the modal after accounting for wrapped header/footer/rows. */
  effectiveMaxVisibleRows(width: number, baseLineBudget: number, nowMs = Date.now()): number {
    const innerWidth = Math.max(44, width - 4)
    const filtered = this.getFilteredEntries()
    if (filtered.length === 0) return 1
    const headerLines = this.renderHeaderLines(
      innerWidth,
      filtered.length,
      this.entries.length,
    ).length
    const footerLines = this.renderFooterLines(innerWidth).length
    const extraChrome = Math.max(0, headerLines - 1) + Math.max(0, footerLines - 1)
    const lineBudget = Math.max(1, baseLineBudget - extraChrome)
    const start = Math.max(0, Math.min(this.scrollOffset, filtered.length - 1))
    let used = 0
    let count = 0
    for (let i = start; i < filtered.length; i++) {
      const rowLines = this.renderRowLines(
        filtered[i],
        innerWidth,
        i === this.selectedIndex,
        nowMs,
      )
      if (count > 0 && used + rowLines.length > lineBudget) break
      used += rowLines.length
      count++
    }
    return Math.max(1, count)
  }

  renderContent(width = 76, maxVisibleRows = 10, nowMs = Date.now()): string {
    const innerWidth = Math.max(44, width - 4)
    const filtered = this.getFilteredEntries()
    const total = this.entries.length
    const lines: string[] = []

    lines.push(...this.renderHeaderLines(innerWidth, filtered.length, total))
    lines.push('─'.repeat(Math.min(innerWidth, 88)))

    if (filtered.length === 0) {
      lines.push('')
      lines.push(
        ...wrapTextToWidth(
          this.query.trim()
            ? `  No sessions match "${this.query.trim()}".`
            : '  No saved sessions found. Press Ctrl+N to start a new session.',
          innerWidth,
          { continuationPrefix: '  ' },
        ),
      )
      lines.push('')
    } else {
      const start = Math.max(0, Math.min(this.scrollOffset, Math.max(0, filtered.length - 1)))
      const end = Math.min(filtered.length, start + maxVisibleRows)

      for (let i = start; i < end; i++) {
        lines.push(
          ...this.renderRowLines(filtered[i], innerWidth, i === this.selectedIndex, nowMs),
        )
      }

      if (filtered.length > maxVisibleRows) {
        const shownStart = start + 1
        const shownEnd = end
        lines.push(`  … showing ${shownStart}-${shownEnd} of ${filtered.length}`)
      }
    }

    if (this.statusMessage) {
      lines.push('')
      lines.push(
        ...wrapTextToWidth(`  ${this.statusMessage}`, innerWidth, { continuationPrefix: '  ' }),
      )
    }

    lines.push('─'.repeat(Math.min(innerWidth, 88)))
    lines.push(...this.renderFooterLines(innerWidth))
    return lines.join('\n')
  }
}
