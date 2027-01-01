import { SubagentSummary } from '@kreeya/protocol'
import { displayWidth, padEndToWidth, truncateToWidth, wrapTextToWidth } from './layout'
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
  if (status === 'failed') return '✗ failed '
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

  private renderHeaderLines(innerWidth: number, total: number, runningCount: number): string[] {
    return wrapTextToWidth(
      `Subagents (${total} total · ${runningCount} running)`,
      innerWidth,
      { continuationPrefix: '  ' },
    )
  }

  private renderFooterLines(innerWidth: number): string[] {
    return wrapTextToWidth(
      '↑↓ Navigate · Enter View live progress · d Clean up worktree · Esc Close',
      innerWidth,
      { continuationPrefix: '  ' },
    )
  }

  private renderRowLines(
    a: SubagentSummary,
    innerWidth: number,
    selected: boolean,
    nowMs: number,
  ): string[] {
    const cursor = selected ? '▸' : ' '
    const badge = padEndToWidth(statusBadge(a.status), 9)
    const modeRole = a.agent
      ? `fleet/${a.agent}`
      : a.role
        ? `${a.mode}/${a.role}`
        : a.mode
    const rel = formatRelativeTime(a.updatedAt, nowMs)
    const task = a.task.replace(/\s+/g, ' ').trim()
    // Shrink the fixed columns on narrow terminals so the task preview always has room.
    const idWidth = Math.min(15, Math.max(8, Math.floor(innerWidth * 0.16)))
    const modeWidth = Math.min(24, Math.max(10, Math.floor(innerWidth * 0.24)))
    const columnsFit =
      displayWidth(a.sessionId) <= idWidth &&
      displayWidth(modeRole) <= modeWidth &&
      2 + 9 + 1 + idWidth + 1 + modeWidth + 1 + 7 + 1 + 12 <= innerWidth
    if (columnsFit) {
      const idCol = padEndToWidth(a.sessionId, idWidth)
      const modeCol = padEndToWidth(modeRole, modeWidth)
      const relCol = padEndToWidth(rel, 7)
      return wrapTextToWidth(task, innerWidth, {
        firstPrefix: `${cursor} ${badge} ${idCol} ${modeCol} ${relCol} `,
        continuationPrefix: '  ',
      })
    }
    // Compact fallback: drop the fixed columns rather than truncating the id/mode.
    return wrapTextToWidth(
      `${badge.trim()} ${a.sessionId} ${modeRole} ${rel} ${task}`,
      innerWidth,
      {
        firstPrefix: `${cursor} `,
        continuationPrefix: '  ',
      },
    )
  }

  /** Entries that fit in the modal after accounting for wrapped header/footer/rows. */
  effectiveMaxVisibleRows(width: number, baseLineBudget: number, nowMs = Date.now()): number {
    const innerWidth = Math.max(44, width - 4)
    const total = this.entries.length
    if (total === 0) return 1
    const runningCount = this.entries.filter((e) => e.status === 'running').length
    const headerLines = this.renderHeaderLines(innerWidth, total, runningCount).length
    const footerLines = this.renderFooterLines(innerWidth).length
    const extraChrome = Math.max(0, headerLines - 1) + Math.max(0, footerLines - 1)
    const lineBudget = Math.max(1, baseLineBudget - extraChrome)
    const start = Math.max(0, Math.min(this.scrollOffset, total - 1))
    let used = 0
    let count = 0
    for (let i = start; i < total; i++) {
      const rowLines = this.renderRowLines(
        this.entries[i],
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
    const total = this.entries.length
    const runningCount = this.entries.filter((e) => e.status === 'running').length
    const lines: string[] = []

    lines.push(...this.renderHeaderLines(innerWidth, total, runningCount))
    lines.push('─'.repeat(Math.min(innerWidth, 88)))

    if (total === 0) {
      lines.push('')
      lines.push('  No subagents spawned in this session yet.')
      lines.push('')
    } else {
      const start = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total - 1)))
      const end = Math.min(total, start + maxVisibleRows)

      for (let i = start; i < end; i++) {
        lines.push(
          ...this.renderRowLines(this.entries[i], innerWidth, i === this.selectedIndex, nowMs),
        )
      }

      if (total > maxVisibleRows) {
        lines.push(`  … showing ${start + 1}-${end} of ${total}`)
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
    const modeRole = this.summary.agent
      ? `fleet/${this.summary.agent}${this.summary.model ? ` · ${this.summary.model}` : ''}`
      : this.summary.role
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
      const usage = this.summary.usage
      const usageText =
        usage && usage.reportedBy !== 'unavailable'
          ? ` · tokens in=${usage.inputTokens ?? '?'} out=${usage.outputTokens ?? '?'}${usage.costUsd !== undefined ? ` cost=$${usage.costUsd.toFixed(4)}` : ''}`
          : ''
      raw = `READ-ONLY SUBAGENT VIEW [${this.summary.status}]${usageText} · Typing disabled · Esc/Backspace Back to main session · PgUp/PgDn Scroll`
    }
    return truncateToWidth(raw, Math.max(20, width - 2))
  }
}
