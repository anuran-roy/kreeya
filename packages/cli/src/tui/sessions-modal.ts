import path from 'node:path'
import { SavedSessionSummary } from '@kreeya/protocol'
import { padEndToWidth, truncateToWidth } from './layout'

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

  renderContent(width = 76, maxVisibleRows = 10, nowMs = Date.now()): string {
    const innerWidth = Math.max(44, width - 4)
    const filtered = this.getFilteredEntries()
    const total = this.entries.length
    const lines: string[] = []

    const headerDir = truncateToWidth(this.sessionsDir, Math.max(20, innerWidth - 22))
    lines.push(`Sessions (${filtered.length}/${total})  ·  ${headerDir}`)
    lines.push('─'.repeat(Math.min(innerWidth, 88)))

    if (filtered.length === 0) {
      lines.push('')
      lines.push(
        this.query.trim()
          ? `  No sessions match "${this.query.trim()}".`
          : '  No saved sessions found. Press Ctrl+N to start a new session.',
      )
      lines.push('')
    } else {
      const start = Math.max(0, Math.min(this.scrollOffset, Math.max(0, filtered.length - 1)))
      const end = Math.min(filtered.length, start + maxVisibleRows)

      for (let i = start; i < end; i++) {
        const s = filtered[i]
        const selected = i === this.selectedIndex
        const cursor = selected ? '▸' : ' '
        const isCurrent = s.sessionId === this.currentSessionId
        const badge = isCurrent ? '[current]' : `[${s.status}]`
        const turns = `${s.turnCount}t`
        const rel = formatRelativeTime(s.updatedAt, nowMs)
        const repoName = path.basename(s.repoRoot)
        const idCol = padEndToWidth(truncateToWidth(s.sessionId, 20), 21)
        const metaCol = padEndToWidth(`${badge} ${turns} ${rel}`, 22)
        const previewBudget = Math.max(10, innerWidth - 46)
        const rawPreview = s.name
          ? s.name
          : s.lastPrompt
            ? `"${s.lastPrompt.replace(/\s+/g, ' ')}"`
            : `(${repoName})`
        const preview = truncateToWidth(rawPreview, previewBudget)
        lines.push(`${cursor} ${idCol} ${metaCol} ${preview}`)
      }

      if (filtered.length > maxVisibleRows) {
        const shownStart = start + 1
        const shownEnd = end
        lines.push(`  … showing ${shownStart}-${shownEnd} of ${filtered.length}`)
      }
    }

    if (this.statusMessage) {
      lines.push('')
      lines.push(`  ${truncateToWidth(this.statusMessage, innerWidth - 2)}`)
    }

    lines.push('─'.repeat(Math.min(innerWidth, 88)))
    lines.push('↑↓ Navigate · Type to filter · Enter Resume · Ctrl+N New session · Esc Close')
    return lines.join('\n')
  }
}
