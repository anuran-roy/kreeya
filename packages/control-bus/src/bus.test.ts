import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { ControlBus } from './bus.js'

describe('ControlBus', () => {
  it('latches all registered sessions synchronously on critical signal before any await', async () => {
    const ctx = new Context()
    const bus = new ControlBus(ctx)
    const order: string[] = []

    const s1 = ctx.extend()
    bus.register(s1, {
      sessionId: 's1',
      latchClosedSync(reason) {
        order.push(`latch:s1:${reason}`)
      },
      async onSignal(sig) {
        await Promise.resolve()
        order.push(`signal:s1:${sig.level}`)
      },
    })

    const s2 = ctx.extend()
    bus.register(s2, {
      sessionId: 's2',
      latchClosedSync(reason) {
        order.push(`latch:s2:${reason}`)
      },
      async onSignal(sig) {
        await Promise.resolve()
        order.push(`signal:s2:${sig.level}`)
      },
    })

    const broadcastPromise = bus.broadcast({
      level: 'critical',
      generation: 2,
      reason: 'hardDeny added',
      killInFlight: true,
    })

    // Synchronous latching must have already occurred before awaiting
    expect(order).toEqual(['latch:s1:hardDeny added', 'latch:s2:hardDeny added'])
    await broadcastPromise
    expect(order).toEqual([
      'latch:s1:hardDeny added',
      'latch:s2:hardDeny added',
      'signal:s1:critical',
      'signal:s2:critical',
    ])
  })
})
