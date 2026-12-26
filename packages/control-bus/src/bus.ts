import { Context, Service } from 'cordis'

export type ControlSignal =
  | { level: 'critical'; generation: number; reason: string; killInFlight: boolean }
  | { level: 'drain'; generation: number; reason: string; graceMs: number }
  | { level: 'info'; generation: number; reason: string }
  | { level: 'error' | 'warning'; reason: string }

export interface SessionControlHandle {
  sessionId: string
  // Synchronous hook invoked BEFORE any await on critical signals
  latchClosedSync(reason: string): void
  onSignal(signal: ControlSignal): Promise<void>
}

declare module 'cordis' {
  interface Context {
    controlBus: ControlBus
  }
  interface Events {
    'control/alert'(signal: { level: 'error' | 'warning'; reason: string }): void
  }
}

/**
 * Isolates Cordis cascade/waterfall dispatch behind a single helper
 * to pin against Cordis 3 -> 4 API drift.
 */
export function dispatchCascade<T>(
  ctx: Context,
  event: string,
  ...args: unknown[]
): T {
  const events = (ctx as unknown as Record<symbol, unknown>)[Context.events] as
    | { cascade?: (name: string, ...a: unknown[]) => T }
    | undefined
  if (events?.cascade) {
    return events.cascade(event, ...args)
  }
  return (ctx as unknown as { waterfall: (name: string, ...a: unknown[]) => T }).waterfall(
    event,
    ...args,
  )
}

export class ControlBus extends Service {
  private readonly sessions = new Map<string, SessionControlHandle>()

  constructor(ctx: Context) {
    super(ctx, 'controlBus')
  }

  get registeredSessionIds(): string[] {
    return [...this.sessions.keys()]
  }

  register(sessionCtx: Context, handle: SessionControlHandle) {
    return sessionCtx.effect(() => {
      this.sessions.set(handle.sessionId, handle)
      return () => {
        this.sessions.delete(handle.sessionId)
      }
    })
  }

  async broadcast(signal: ControlSignal): Promise<void> {
    if (signal.level === 'error' || signal.level === 'warning') {
      this.ctx.emit('control/alert', signal)
      return
    }

    const targets = [...this.sessions.values()]

    // Gate all root sessions and sub-agents synchronously on the current tick
    if (signal.level === 'critical') {
      for (const session of targets) {
        session.latchClosedSync(signal.reason)
      }
    }

    await Promise.allSettled(targets.map((s) => s.onSignal(signal)))
  }
}
