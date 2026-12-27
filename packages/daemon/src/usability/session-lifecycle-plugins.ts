import { Context } from 'cordis'
import { ManagedSession, resolveOrSynthesizeModelSpec } from '../session'

declare module 'cordis' {
  interface Events {
    'session/turn-completed'(payload: {
      session: ManagedSession
      turn: number
      activeModelId: string
    }): void
    'session/renamed'(payload: { session: ManagedSession; name: string }): void
    'session/client-detached'(payload: { sessionId: string }): void
    'daemon/stopping'(): void | Promise<void>
  }
}

export const SessionAutoNamingPlugin = {
  name: 'session-auto-naming',
  apply(ctx: Context) {
    const inFlight = new Map<string, AbortController>()

    ctx.effect(() => {
      return () => {
        for (const ac of inFlight.values()) {
          ac.abort('plugin disposed')
        }
        inFlight.clear()
      }
    })

    ctx.on('session/turn-completed', ({ session, turn, activeModelId }) => {
      const state = session.getState()
      if (state.mode !== 'root' || turn !== 2 || state.name) return
      if (!session.sessionCtx.llm || inFlight.has(session.sessionId)) return

      const spec = resolveOrSynthesizeModelSpec(
        session.sessionCtx,
        activeModelId,
        session.getTurnConfig(),
      )
      if (!spec) return

      const ac = new AbortController()
      inFlight.set(session.sessionId, ac)

      void (async () => {
        try {
          const events = await session.store.readEvents().catch(() => [])
          const snippetLines: string[] = []
          for (const ev of events) {
            if (ev.type === 'user_message' && ev.text.trim()) {
              snippetLines.push(`User: ${ev.text.trim().slice(0, 300)}`)
            } else if (ev.type === 'assistant_message' && ev.text.trim()) {
              snippetLines.push(`Assistant: ${ev.text.trim().slice(0, 200)}`)
            }
            if (snippetLines.length >= 6) break
          }
          if (snippetLines.length === 0) return

          const timeoutSignal = AbortSignal.timeout(15_000)
          const onTimeout = () => ac.abort('naming timeout')
          timeoutSignal.addEventListener('abort', onTimeout, { once: true })

          let rawTitle = ''
          try {
            for await (const ev of session.sessionCtx.llm.stream(
              {
                model: spec,
                systemPrefix:
                  'Generate a concise 3 to 6 word title for this coding session. Output ONLY the plain title with no quotes, markdown, or trailing punctuation.',
                messages: [
                  {
                    role: 'user',
                    content: `Name this session based on its opening turns:\n\n${snippetLines.join('\n')}`,
                  },
                ],
                tools: [],
                temperature: 0.2,
                thinkingLevel: 'off',
                signal: ac.signal,
              },
              { maxRetries: 1 },
            )) {
              if (ev.type === 'text_delta') rawTitle += ev.text
            }
          } finally {
            timeoutSignal.removeEventListener('abort', onTimeout)
          }

          if (ac.signal.aborted || session.getState().name) return
          const cleaned = rawTitle
            .split('\n')[0]
            .replace(/^["'`#*\s-]+|["'`.\s]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 60)
          if (!cleaned) return

          await session.setName(cleaned)
        } catch {
          // Naming is best-effort and must never disturb the session
        } finally {
          inFlight.delete(session.sessionId)
        }
      })()
    })
  },
}

export interface EmptySessionAutoPruneConfig {
  getSession: (sessionId: string) => ManagedSession | undefined
  listSessions: () => Array<[string, ManagedSession]>
  hasAttachedClients: (sessionId: string) => boolean
  hasPendingInteraction: (sessionId: string) => boolean
  removeSession: (sessionId: string) => void
}

export const EmptySessionAutoPrunePlugin = {
  name: 'empty-session-auto-prune',
  apply(ctx: Context, cfg: EmptySessionAutoPruneConfig) {
    const pruneIfEmpty = async (sessionId: string, forceStopCheck = false) => {
      const session = cfg.getSession(sessionId)
      if (!session) return
      if (!forceStopCheck) {
        if (session.getState().status === 'running') return
        if (cfg.hasAttachedClients(sessionId)) return
        if (cfg.hasPendingInteraction(sessionId)) return
      }
      if (!(await session.isEmpty().catch(() => false))) return
      cfg.removeSession(sessionId)
      await session.close().catch(() => {})
    }

    ctx.on('session/client-detached', ({ sessionId }) => {
      void pruneIfEmpty(sessionId, false)
    })

    ctx.on('daemon/stopping', async () => {
      for (const [sid] of cfg.listSessions()) {
        await pruneIfEmpty(sid, true)
      }
    })
  },
}
