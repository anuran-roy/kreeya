import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { startClassifierDaemon } from '@kreeya/classifier-daemon'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { ExecPolicyService } from './exec-policy.js'

describe('ExecPolicyService + classifier-daemon', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('enforces gate latch, static rules, per-session breaker, root rollup, and fail-closed outage', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-policy-'))
    const sock = path.join(tmp, 'classifier.sock')
    const daemon = await startClassifierDaemon({
      socketPath: sock,
      scorer: (req) =>
        req.command.includes('danger')
          ? { risk: 'high', reason: 'flagged dangerous' }
          : { risk: 'low', reason: 'safe' },
    })
    cleanups.push(async () => {
      await daemon.close()
      await fs.rm(tmp, { recursive: true, force: true })
    })

    const cfg = KreeyaConfigSchema.parse({
      security: {
        hardDeny: ['rm -rf /'],
        askCheckpoints: ['git push'],
        maxConsecutiveBlocks: 3,
        maxSessionBlocks: 5,
      },
      rootServices: { classifierSocket: sock },
    })

    const ctx = new Context()
    const rootPolicy = new ExecPolicyService(ctx, () => cfg)

    // Static rules run before classifier
    expect(
      await rootPolicy.evaluate({ command: 'rm -rf /', cwd: tmp, intentSummary: 'wipe' }),
    ).toMatchObject({ action: 'deny' })

    expect(
      await rootPolicy.evaluate({ command: 'git push origin main', cwd: tmp, intentSummary: 'push' }),
    ).toMatchObject({ action: 'ask' })

    // Classifier low risk allows
    expect(
      await rootPolicy.evaluate({ command: 'echo hello', cwd: tmp, intentSummary: 'greet' }),
    ).toEqual({ action: 'allow', source: 'classifier' })

    // 3 consecutive high-risk blocks trip the breaker
    for (let i = 0; i < 3; i++) {
      const res = await rootPolicy.evaluate({
        command: 'danger-cmd',
        cwd: tmp,
        intentSummary: 'test',
      })
      expect(res.action).toBe('ask')
    }

    // Even a low-risk command is now short-circuited to ask by the breaker
    const tripped = await rootPolicy.evaluate({
      command: 'echo hello',
      cwd: tmp,
      intentSummary: 'safe after trip',
    })
    expect(tripped).toEqual({ action: 'ask', reason: 'session classifier circuit breaker tripped' })

    // Sub-agent rolls up blocks to root sessionBlocks
    const childCtx = ctx.extend().isolate('execPolicy')
    const childPolicy = new ExecPolicyService(
      childCtx,
      () => cfg,
      rootPolicy.createRootBreakerBridge(),
    )
    await childPolicy.evaluate({ command: 'danger-1', cwd: tmp, intentSummary: 'c1' })
    await childPolicy.evaluate({ command: 'danger-2', cwd: tmp, intentSummary: 'c2' })
    expect(rootPolicy.getBreakerState().sessionBlocks).toBe(5)

    // Latch closed synchronously denies immediately
    rootPolicy.latchClosedSync('critical reload')
    expect(
      await rootPolicy.evaluate({ command: 'echo hi', cwd: tmp, intentSummary: 'post-latch' }),
    ).toMatchObject({ action: 'deny' })

    // Stopping classifier fails closed to ask on a fresh session
    await daemon.close()
    const freshCtx = ctx.extend().isolate('execPolicy')
    const freshPolicy = new ExecPolicyService(freshCtx, () => cfg, undefined, 500)
    const outage = await freshPolicy.evaluate({
      command: 'echo hi',
      cwd: tmp,
      intentSummary: 'during outage',
    })
    expect(outage.action).toBe('ask')
    if (outage.action === 'ask') {
      expect(outage.reason).toContain('fail-closed')
    }
  })
})
