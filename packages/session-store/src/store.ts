import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { SessionEvent, SessionState, SessionStateSchema } from '@kreeya/protocol'

declare module 'cordis' {
  interface Context {
    sessionStore: SessionStore
  }
}

export class SessionStore extends Service {
  readonly statePath: string
  readonly eventsPath: string

  constructor(
    ctx: Context,
    private readonly sessionDir: string,
  ) {
    super(ctx, 'sessionStore')
    this.statePath = path.join(sessionDir, 'session.json')
    this.eventsPath = path.join(sessionDir, 'events.jsonl')
  }

  async init(initial: SessionState) {
    await fs.mkdir(this.sessionDir, { recursive: true, mode: 0o700 })
    await this.writeStateAtomic(initial)
  }

  async writeStateAtomic(state: SessionState) {
    await fs.mkdir(this.sessionDir, { recursive: true, mode: 0o700 })
    const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`
    const handle = await fs.open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, this.statePath)
  }

  async readState(): Promise<SessionState | null> {
    const raw = await fs.readFile(this.statePath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (raw === null) return null
    return SessionStateSchema.parse(JSON.parse(raw))
  }

  async appendEvent(event: SessionEvent) {
    await fs.mkdir(this.sessionDir, { recursive: true, mode: 0o700 })
    await fs.appendFile(this.eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  async readEvents(): Promise<SessionEvent[]> {
    const raw = await fs.readFile(this.eventsPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (raw === null) return []
    const events: SessionEvent[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      events.push(JSON.parse(trimmed) as SessionEvent)
    }
    return events
  }
}

export async function rehydrateAllSessions(
  sessionsRoot: string,
): Promise<Array<{ state: SessionState; events: SessionEvent[] }>> {
  const entries = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
  const results: Array<{ state: SessionState; events: SessionEvent[] }> = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(sessionsRoot, entry.name)
    const statePath = path.join(dir, 'session.json')
    const eventsPath = path.join(dir, 'events.jsonl')
    const stateRaw = await fs.readFile(statePath, 'utf8').catch(() => null)
    if (!stateRaw) continue
    try {
      const state = SessionStateSchema.parse(JSON.parse(stateRaw))
      const eventsRaw = await fs.readFile(eventsPath, 'utf8').catch(() => '')
      const events: SessionEvent[] = eventsRaw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as SessionEvent)
      results.push({ state, events })
    } catch {
      // Skip corrupt session directories rather than crashing daemon startup
    }
  }

  return results
}
