import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    historyStore: HistoryStoreService
  }
}

export interface StoredHistoryEntry {
  id: string
  prompt: string
  sessionId: string
  repoRoot: string
  ts: string
}

export function isSensitivePrompt(prompt: string): boolean {
  const trimmed = prompt.trim()
  return trimmed.startsWith('/login ') || /sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}/.test(trimmed)
}

export class HistoryStoreService extends Service {
  private readonly historyPath: string
  private readonly lastPromptBySession = new Map<string, string>()

  constructor(ctx: Context, kreeyaHome: string) {
    super(ctx, 'historyStore')
    this.historyPath = path.join(kreeyaHome, 'history.jsonl')
  }

  async append(entry: Omit<StoredHistoryEntry, 'id' | 'ts'>): Promise<StoredHistoryEntry | null> {
    const prompt = entry.prompt.trim()
    if (!prompt || isSensitivePrompt(prompt)) return null
    if (this.lastPromptBySession.get(entry.sessionId) === prompt) return null
    this.lastPromptBySession.set(entry.sessionId, prompt)

    const full: StoredHistoryEntry = {
      id: `hist_${crypto.randomUUID().slice(0, 8)}`,
      prompt,
      sessionId: entry.sessionId,
      repoRoot: entry.repoRoot,
      ts: new Date().toISOString(),
    }

    await fs.mkdir(path.dirname(this.historyPath), { recursive: true, mode: 0o700 })
    await fs.appendFile(this.historyPath, `${JSON.stringify(full)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    return full
  }

  async readAll(): Promise<StoredHistoryEntry[]> {
    const raw = await fs.readFile(this.historyPath, 'utf8').catch(() => '')
    if (!raw) return []
    const entries: StoredHistoryEntry[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        entries.push(JSON.parse(trimmed) as StoredHistoryEntry)
      } catch {
        // Ignore malformed lines
      }
    }
    return entries
  }

  async list(opts: { sessionId?: string; repoRoot?: string; limit?: number } = {}): Promise<StoredHistoryEntry[]> {
    const all = await this.readAll()
    const limit = opts.limit ?? 100
    if (!opts.sessionId && !opts.repoRoot) {
      return all.slice(-limit)
    }

    // Current session prompts ordered last (most recent), preceded by same-repo history
    const sessionEntries = opts.sessionId ? all.filter((e) => e.sessionId === opts.sessionId) : []
    const repoEntries = opts.repoRoot
      ? all.filter((e) => e.repoRoot === opts.repoRoot && e.sessionId !== opts.sessionId)
      : []

    return [...repoEntries, ...sessionEntries].slice(-limit)
  }

  async search(query: string, limit = 20): Promise<StoredHistoryEntry[]> {
    const all = await this.readAll()
    const q = query.trim().toLowerCase()
    const reversed = [...all].reverse()
    if (!q) return reversed.slice(0, limit)
    return reversed.filter((e) => e.prompt.toLowerCase().includes(q)).slice(0, limit)
  }
}
