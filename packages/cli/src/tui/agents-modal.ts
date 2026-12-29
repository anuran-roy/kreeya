import { SubagentSummary } from '@kreeya/protocol'
import { padEndToWidth, truncateToWidth } from './layout'
import { formatRelativeTime } from './sessions-modal'

function sortSubagents(list: SubagentSummary[]): SubagentSummary[] {
  return [...list].sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1
    if (a.status !== 'running' && b.status === 'running') return 1
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  })
}

function statusBadge(status: SubagentSummary['status']): string {
  if (status === 'running') return '● running'
  if (status === 'interrupted') return '✕ stopped'
  return '✓ done   '
}

export class AgentsModalController {
  selectedIndex = 0
  scrollOffset = 0
  statusMessage = ''
  private entries: SubagentSummary[]

  constructor(subagents: SubagentSummary[]) {
    this.entries = sortSubagents(subagents)
  }

  getEntries(): readonly SubagentSummary[] {
    return this.entries
  }

  setEntries(subagents: SubagentSummary[]) {
    this.entries = sortSubagents(subagents)
    this.clampSelection()
  }

  upsertSubagent(subagent: SubagentSummary) {
    const idx = this.entries.findIndex((e) => e.sessionId === subagent.sessionId)
    if (idx >= 0) {
      this.entries[idx] = { ...subagent }
    } else {
      this.entries.push({ ...subagent })
    }
    this.entries = sortSubagents(this.entries)
    this.clampSelection()
  }

  getSelected(): SubagentSummary | null {
    if (this.entries.length === 0) return null
    const idx = Math.max(0, Math.min(this.selectedIndex, this.entries.length - 1))
    return this.entries[idx] ?? null
  }

  moveSelection(delta: 1 | -1, maxVisibleRows = 10) {
    if (this.entries.length === 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
      return
    }
    this.selectedIndex = (this.selectedIndex + delta + this.entries.length) % this.entries.length
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex
    } else if (this.selectedIndex >= this.scrollOffset + maxVisibleRows) {
      this.scrollOffset = this.selectedIndex - maxVisibleRows + 1
    }
  }

  private clampSelection() {
    if (this.entries.length === 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
      return
    }
    if (this.selectedIndex >= this.entries.length) {
      this.selectedIndex = this.entries.length - 1
    }
    if (this.scrollOffset > this.selectedIndex) {
      this.scrollOffset = this.selectedIndex
    }
  }

  renderContent(width = 76, maxVisibleRows = 10, nowMs = Date.now()): string {
    const innerWidth = Math.max(44, width - 4)
    const total = this.entries.length
    const runningCount = this.entries.filter((e) => e.status === 'running').length
    const lines: string[] = []

    lines.push(`Subagents (${total} total · ${runningCount} running)`)
    lines.push('─'.repeat(Math.min(innerWidth, 88)))

    if (total === 0) {
      lines.push('')
      lines.push('  No subagents spawned in this session yet.')
      lines.push('')
    } else {
      const start = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total - 1)))
      const end = Math.min(total, start + maxVisibleRows)

      for (let i = start; i < end; i++) {
        const a = this.entries[i]
        const cursor = i === this.selectedIndex ? '▸' : ' '
        const badge = padEndToWidth(statusBadge(a.status), 10)
        const idCol = padEndToWidth(truncateToWidth(a.sessionId, 14), 15)
        const modeRole = a.role ? `${a.mode}/${a.role}` : a.mode
        const modeCol = padEndToWidth(truncateToWidth(modeRole, 23), 24)
        const rel = padEndToWidth(formatRelativeTime(a.updatedAt, nowMs), 7)
        const taskBudget = Math.max(10, innerWidth - 61)
        const taskPreview = truncateToWidth(a.task.replace(/\s+/g, ' ').trim(), taskBudget)
        lines.push(`${cursor} ${badge} ${idCol} ${modeCol} ${rel} ${taskPreview}`)
      }

      if (total > maxVisibleRows) {
        lines.push(`  … showing ${start + 1}-${end} of ${total}`)
      }
    }

    if (this.statusMessage) {
      lines.push('')
      lines.push(`  ${truncateToWidth(this.statusMessage, innerWidth - 2)}`)
    }

    lines.push('─'.repeat(Math.min(innerWidth, 88)))
    lines.push('↑↓ Navigate · Enter View live progress · d Clean up worktree · Esc Close')
    return lines.join('\n')
  }
}

export class SubagentInspectController {
  summary: SubagentSummary
  output: string
  thinking: string
  interruptRequested = false

  constructor(params: { summary: SubagentSummary; output: string; thinking: string }) {
    this.summary = { ...params.summary }
    this.output = params.output
    this.thinking = params.thinking
  }

  applyUpdate(summary: SubagentSummary) {
    if (summary.sessionId !== this.summary.sessionId) return
    this.summary = { ...summary }
  }

  appendDelta(kind: 'text' | 'thinking', text: string) {
    if (kind === 'thinking') {
      this.thinking += text
    } else {
      this.output += text
    }
    this.summary.updatedAt = new Date().toISOString()
  }

  /**
   * Read-only subagent view key semantics:
   * - Esc / Backspace always return to the parent (main session) view without touching
   *   the subagent, which keeps running in the background.
   * - `x` interrupts the subagent while it is running (once).
   */
  handleEscape(): 'exit' {
    return 'exit'
  }

  /** Returns true when an interrupt should be sent (running and not already requested). */
  requestInterrupt(): boolean {
    if (this.summary.status === 'running' && !this.interruptRequested) {
      this.interruptRequested = true
      return true
    }
    return false
  }

  renderHeader(width = 90): string {
    const modeRole = this.summary.role
      ? `${this.summary.mode}/${this.summary.role}`
      : this.summary.mode
    const status = this.summary.status.toUpperCase()
    const prefix = `Subagent ${this.summary.sessionId} [${status}] (${modeRole}) · `
    const taskBudget = Math.max(12, width - prefix.length - 2)
    return `${prefix}${truncateToWidth(this.summary.task.replace(/\s+/g, ' ').trim(), taskBudget)}`
  }

  renderFooter(width = 90): string {
    let raw: string
    if (this.summary.status === 'running') {
      raw = this.interruptRequested
        ? `Interrupting ${this.summary.sessionId}… · Esc/Backspace Back to main session · PgUp/PgDn Scroll`
        : `READ-ONLY SUBAGENT VIEW · Typing disabled · Esc/Backspace Back to main session · x Interrupt subagent · PgUp/PgDn Scroll`
    } else {
      raw = `READ-ONLY SUBAGENT VIEW [${this.summary.status}] · Typing disabled · Esc/Backspace Back to main session · PgUp/PgDn Scroll`
    }
    return truncateToWidth(raw, Math.max(20, width - 2))
  }
}
