import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { KreeyaConfig } from '@kreeya/protocol'

declare module 'cordis' {
  interface Context {
    execPolicy: ExecPolicyService
  }
}

export type PolicyDecision =
  | { action: 'allow'; source: 'classifier' }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string }

export interface ShellRequest {
  command: string
  cwd: string
  intentSummary: string
  preflightGrants?: string[]
}

export interface RootBreakerBridge {
  getRootSessionBlocks(): number
  incrementRootSessionBlocks(): void
}

export interface ClassifierVerdict {
  risk: 'low' | 'high'
  reason: string
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

export function queryClassifierUds(
  socketPath: string,
  req: ShellRequest,
  timeoutMs = 3000,
): Promise<ClassifierVerdict> {
  const resolved = expandHome(socketPath)
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.createConnection(resolved)
    let buf = ''

    const done = (err: Error | null, verdict?: ClassifierVerdict) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(verdict!)
    }

    const timer = setTimeout(() => {
      done(new Error(`classifier timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`)
    })

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        const line = buf.slice(0, nl)
        try {
          const parsed = JSON.parse(line) as ClassifierVerdict
          if (parsed.risk !== 'low' && parsed.risk !== 'high') {
            done(new Error('invalid classifier verdict'))
            return
          }
          done(null, parsed)
        } catch (err) {
          done(err as Error)
        }
      }
    })

    socket.on('end', () => {
      if (!settled) done(new Error('classifier closed connection before verdict'))
    })

    socket.on('error', (err) => done(err))
  })
}

export class ExecPolicyService extends Service {
  private gateOpen = true
  private gateReason = ''
  private consecutiveBlocks = 0
  private localSessionBlocks = 0

  constructor(
    ctx: Context,
    private readonly getTurnConfig: () => KreeyaConfig,
    private readonly rootBreaker?: RootBreakerBridge,
    private readonly classifierTimeoutMs = 3000,
  ) {
    super(ctx, 'execPolicy')
  }

  get isGateOpen(): boolean {
    return this.gateOpen
  }

  latchClosedSync(reason: string) {
    this.gateOpen = false
    this.gateReason = reason
  }

  reopenGate() {
    this.gateOpen = true
    this.gateReason = ''
  }

  getBreakerState() {
    return {
      consecutiveBlocks: this.consecutiveBlocks,
      sessionBlocks: this.rootBreaker?.getRootSessionBlocks() ?? this.localSessionBlocks,
    }
  }

  createRootBreakerBridge(): RootBreakerBridge {
    return {
      getRootSessionBlocks: () =>
        this.rootBreaker?.getRootSessionBlocks() ?? this.localSessionBlocks,
      incrementRootSessionBlocks: () => {
        if (this.rootBreaker) {
          this.rootBreaker.incrementRootSessionBlocks()
        } else {
          this.localSessionBlocks += 1
        }
      },
    }
  }

  async evaluate(req: ShellRequest): Promise<PolicyDecision> {
    // 1. Synchronous fail-closed barrier
    if (!this.gateOpen) {
      return { action: 'deny', reason: `exec gate latched closed: ${this.gateReason}` }
    }

    const cfg = this.getTurnConfig()

    // 2. Deterministic static rules (always run before classifier)
    for (const pattern of cfg.security.hardDeny) {
      if (new RegExp(pattern).test(req.command)) {
        return { action: 'deny', reason: `matched hardDeny: ${pattern}` }
      }
    }
    for (const pattern of cfg.security.askCheckpoints) {
      if (new RegExp(pattern).test(req.command)) {
        return { action: 'ask', reason: `matched checkpoint: ${pattern}` }
      }
    }

    // 3. Per-session + root-rolled-up circuit breaker
    const totalBlocks = this.rootBreaker?.getRootSessionBlocks() ?? this.localSessionBlocks
    if (
      this.consecutiveBlocks >= cfg.security.maxConsecutiveBlocks ||
      totalBlocks >= cfg.security.maxSessionBlocks
    ) {
      return { action: 'ask', reason: 'session classifier circuit breaker tripped' }
    }

    // 4. Stateless global classifier over private UDS (fail-closed)
    try {
      const verdict = await queryClassifierUds(
        cfg.rootServices.classifierSocket,
        req,
        this.classifierTimeoutMs,
      )
      if (verdict.risk === 'high') {
        this.consecutiveBlocks += 1
        this.localSessionBlocks += 1
        this.rootBreaker?.incrementRootSessionBlocks()
        return { action: 'ask', reason: verdict.reason }
      }
      this.consecutiveBlocks = 0
      return { action: 'allow', source: 'classifier' }
    } catch (err) {
      return {
        action: 'ask',
        reason: `classifier unavailable (fail-closed): ${(err as Error).message}`,
      }
    }
  }
}
