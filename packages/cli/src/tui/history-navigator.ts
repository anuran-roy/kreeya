export interface HistoryEntry {
  id: string
  prompt: string
  sessionId: string
  repoRoot: string
  ts: string
}

export function isOnFirstLine(text: string, cursorOffset: number): boolean {
  const firstNl = text.indexOf('\n')
  return firstNl === -1 || cursorOffset <= firstNl
}

export function isOnLastLine(text: string, cursorOffset: number): boolean {
  const lastNl = text.lastIndexOf('\n')
  return lastNl === -1 || cursorOffset > lastNl
}

export class PromptHistoryNavigator {
  private index = -1 // -1 means user is on the live draft buffer
  private draft = ''

  constructor(private entries: HistoryEntry[] = []) {}

  push(entry: HistoryEntry) {
    const last = this.entries[this.entries.length - 1]
    if (last?.prompt === entry.prompt) return
    this.entries.push(entry)
    this.reset()
  }

  reset() {
    this.index = -1
    this.draft = ''
  }

  /**
   * Call on Up Arrow when cursor is on line 0.
   * Returns the new buffer string, or null if already at oldest entry.
   */
  previous(currentBuffer: string, cursorOffset = 0): string | null {
    if (!isOnFirstLine(currentBuffer, cursorOffset)) return null
    if (this.entries.length === 0) return null
    if (this.index === -1) {
      this.draft = currentBuffer
      this.index = this.entries.length - 1
    } else if (this.index > 0) {
      this.index -= 1
    } else {
      return null
    }
    return this.entries[this.index].prompt
  }

  /**
   * Call on Down Arrow when cursor is on the last line.
   * Returns the next history entry, the preserved draft, or null if already at draft.
   */
  next(currentBuffer = '', cursorOffset = currentBuffer.length): string | null {
    if (!isOnLastLine(currentBuffer, cursorOffset)) return null
    if (this.index === -1) return null
    if (this.index < this.entries.length - 1) {
      this.index += 1
      return this.entries[this.index].prompt
    }
    this.index = -1
    return this.draft
  }

  search(query: string): HistoryEntry[] {
    const q = query.trim().toLowerCase()
    if (!q) return [...this.entries].reverse().slice(0, 20)
    return [...this.entries]
      .reverse()
      .filter((e) => e.prompt.toLowerCase().includes(q))
      .slice(0, 20)
  }
}
