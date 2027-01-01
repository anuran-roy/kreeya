import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { KreeyaConfig } from '@kreeya/protocol'
import {
  evaluateNetworkPolicy,
  NetworkPolicyDecision,
  NetworkRequest,
} from './network-policy'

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

export interface SandboxEnvelopeSource {
  scratchRoot: string
  parentGitDir: string
  role?: 'coordinator' | 'coder' | 'reviewer'
}

export interface ClassifierWireRequest {
  command: string
  cwd: string
  intentSummary?: string
  sandboxEnvelope: {
    scratchRoot: string
    readOnlyPaths: string[]
    denyPaths: string[]
    allowDomains: string[]
    netBlocked: boolean
  }
  role?: 'coordinator' | 'coder' | 'reviewer'
}

export interface RootBreakerBridge {
  getRootSessionBlocks(): number
  incrementRootSessionBlocks(): void
}

export interface ClassifierVerdict {
  risk: 'low' | 'high'
  category?: string
  confidence?: number
  reason: string
  latencyMs?: number
  modelId?: string
}

export interface ClassifierHealthResult {
  ok: boolean
  modelId: string
  inFlight: number
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function sendUdsJson<T>(socketPath: string, payload: unknown, timeoutMs: number): Promise<T> {
  const resolved = expandHome(socketPath)
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.createConnection(resolved)
    let buf = ''

    const done = (err: Error | null, res?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(res as T)
    }

    const timer = setTimeout(() => {
      done(new Error(`classifier timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`)
    })

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        const line = buf.slice(0, nl)
        try {
          done(null, JSON.parse(line) as T)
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

export async function queryClassifierHealthUds(
  socketPath: string,
  timeoutMs = 1_500,
): Promise<ClassifierHealthResult> {
  return sendUdsJson<ClassifierHealthResult>(socketPath, { op: 'health' }, timeoutMs)
}

export async function queryClassifierUds(
  socketPath: string,
  req: ClassifierWireRequest,
  timeoutMs = 2_500,
): Promise<ClassifierVerdict> {
  const parsed = await sendUdsJson<ClassifierVerdict>(socketPath, req, timeoutMs)
  if (parsed.risk !== 'low' && parsed.risk !== 'high') {
    throw new Error('invalid classifier verdict')
  }
  return parsed
}

export interface ExecPolicyOptions {
  rootBreaker?: RootBreakerBridge
  initialBreaker?: { consecutiveBlocks: number; sessionBlocks: number }
  classifierTimeoutMs?: number
  getSandboxEnvelope?: () => SandboxEnvelopeSource
  onClassifierVerdict?: (command: string, verdict: ClassifierVerdict) => void | Promise<void>
}

export class ExecPolicyService extends Service {
  private gateOpen = true
  private gateReason = ''
  private consecutiveBlocks = 0
  private localSessionBlocks = 0
  private readonly rootBreaker?: RootBreakerBridge
  private readonly classifierTimeoutMs: number
  private readonly getSandboxEnvelope?: () => SandboxEnvelopeSource
  private readonly onClassifierVerdict?: (
    command: string,
    verdict: ClassifierVerdict,
  ) => void | Promise<void>

  constructor(
    ctx: Context,
    private readonly getTurnConfig: () => KreeyaConfig,
    rootBreakerOrOpts?: RootBreakerBridge | ExecPolicyOptions,
    classifierTimeoutMs = 2_500,
  ) {
    super(ctx, 'execPolicy')
    if (rootBreakerOrOpts && 'getRootSessionBlocks' in rootBreakerOrOpts) {
      this.rootBreaker = rootBreakerOrOpts
      this.classifierTimeoutMs = classifierTimeoutMs
    } else {
      const opts = rootBreakerOrOpts ?? {}
      this.rootBreaker = opts.rootBreaker
      this.classifierTimeoutMs = opts.classifierTimeoutMs ?? classifierTimeoutMs
      this.getSandboxEnvelope = opts.getSandboxEnvelope
      this.onClassifierVerdict = opts.onClassifierVerdict
      if (opts.initialBreaker) {
        this.consecutiveBlocks = opts.initialBreaker.consecutiveBlocks
        this.localSessionBlocks = opts.initialBreaker.sessionBlocks
      }
    }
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

  /**
   * Network egress policy for web_search/browse. Respects the same fail-closed gate as shell
   * execution, then delegates to the pure deterministic network policy (no classifier, no I/O).
   */
  evaluateNetwork(req: NetworkRequest): NetworkPolicyDecision {
    if (!this.gateOpen) {
      return { action: 'deny', reason: `exec gate latched closed: ${this.gateReason}` }
    }
    return evaluateNetworkPolicy(this.getTurnConfig(), req)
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
    const mode = cfg.rootServices.classifierMode
    if (mode === 'off') {
      return { action: 'ask', reason: 'classifier disabled (classifierMode=off)' }
    }

    const env = this.getSandboxEnvelope?.() ?? {
      scratchRoot: req.cwd,
      parentGitDir: path.join(req.cwd, '.git'),
      role: 'coordinator' as const,
    }

    try {
      const verdict = await queryClassifierUds(
        cfg.rootServices.classifierSocket,
        {
          command: req.command,
          cwd: req.cwd,
          intentSummary: req.intentSummary,
          sandboxEnvelope: {
            scratchRoot: env.scratchRoot,
            readOnlyPaths: [env.parentGitDir],
            denyPaths: [path.join(env.parentGitDir, 'config'), ...cfg.security.blockedPaths],
            allowDomains: cfg.security.allowDomains,
            netBlocked: cfg.security.allowDomains.length === 0,
          },
          role: env.role,
        },
        this.classifierTimeoutMs,
      )

      await this.onClassifierVerdict?.(req.command, verdict)

      if (mode === 'shadow') {
        return {
          action: 'ask',
          reason: `shadow mode (risk=${verdict.risk}, category=${verdict.category ?? 'unknown'}): ${verdict.reason}`,
        }
      }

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
