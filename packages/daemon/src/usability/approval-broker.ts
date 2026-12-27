import crypto from 'node:crypto'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    approvalBroker: ApprovalBrokerService
  }
}

export type ApprovalDecision = 'allow-once' | 'allow-session' | 'deny-once'

export type ApprovalDenialReason =
  | 'user-denied'
  | 'no-approval-channel'
  | 'timeout'
  | 'aborted'
  | 'session-closed'

export interface ApprovalOutcome {
  approvalId: string
  decision: ApprovalDecision
  denialReason?: ApprovalDenialReason
}

export interface PendingApproval {
  approvalId: string
  sessionId: string
  tool: string
  command: string
  reason: string
}

interface PendingEntry extends PendingApproval {
  resolve: (decision: ApprovalDecision, denialReason?: ApprovalDenialReason) => void
  reject: (err: Error) => void
}

export class ApprovalBrokerService extends Service {
  private readonly pending = new Map<string, PendingEntry>()
  // Session-scoped allow-session grants stay in memory only (never written to config.json)
  private readonly sessionGrants = new Map<string, Set<string>>()

  constructor(
    ctx: Context,
    private readonly onApprovalRequested?: (approval: PendingApproval) => void,
    private readonly opts?: {
      hasAttachedClient?: (sessionId: string) => boolean
      defaultTimeoutMs?: number
    },
  ) {
    super(ctx, 'approvalBroker')
  }

  private grantKey(tool: string, command: string): string {
    return `${tool}::${command.trim()}`
  }

  hasSessionGrant(sessionId: string, tool: string, command: string): boolean {
    return this.sessionGrants.get(sessionId)?.has(this.grantKey(tool, command)) ?? false
  }

  clearSession(sessionId: string) {
    this.sessionGrants.delete(sessionId)
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(id)
        entry.resolve('deny-once', 'session-closed')
      }
    }
  }

  clearAll() {
    this.sessionGrants.clear()
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id)
      entry.resolve('deny-once', 'session-closed')
    }
  }

  listPending(sessionId?: string): PendingApproval[] {
    const items = [...this.pending.values()].map(
      ({ approvalId, sessionId: sid, tool, command, reason }) => ({
        approvalId,
        sessionId: sid,
        tool,
        command,
        reason,
      }),
    )
    return sessionId ? items.filter((i) => i.sessionId === sessionId) : items
  }

  requestApproval(params: {
    sessionId: string
    tool: string
    command: string
    reason: string
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<ApprovalOutcome> {
    if (params.signal?.aborted) {
      return Promise.resolve({
        approvalId: `aborted_${crypto.randomUUID().slice(0, 8)}`,
        decision: 'deny-once',
        denialReason: 'aborted',
      })
    }
    if (this.hasSessionGrant(params.sessionId, params.tool, params.command)) {
      return Promise.resolve({
        approvalId: `grant_${crypto.randomUUID().slice(0, 8)}`,
        decision: 'allow-session',
      })
    }
    if (this.opts?.hasAttachedClient && !this.opts.hasAttachedClient(params.sessionId)) {
      return Promise.resolve({
        approvalId: `headless_${crypto.randomUUID().slice(0, 8)}`,
        decision: 'deny-once',
        denialReason: 'no-approval-channel',
      })
    }

    const approvalId = `appr_${crypto.randomUUID().slice(0, 8)}`
    const info: PendingApproval = {
      approvalId,
      sessionId: params.sessionId,
      tool: params.tool,
      command: params.command,
      reason: params.reason,
    }
    const timeoutMs = params.timeoutMs ?? this.opts?.defaultTimeoutMs ?? 120_000

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        params.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (this.pending.delete(approvalId)) {
          cleanup()
          resolve({ approvalId, decision: 'deny-once', denialReason: 'aborted' })
        }
      }
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(approvalId)) {
                cleanup()
                resolve({ approvalId, decision: 'deny-once', denialReason: 'timeout' })
              }
            }, timeoutMs)
          : null
      timer?.unref?.()
      params.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(approvalId, {
        ...info,
        resolve: (decision, denialReason) => {
          cleanup()
          if (decision === 'allow-session') {
            let set = this.sessionGrants.get(params.sessionId)
            if (!set) {
              set = new Set()
              this.sessionGrants.set(params.sessionId, set)
            }
            set.add(this.grantKey(params.tool, params.command))
          }
          resolve({
            approvalId,
            decision,
            ...(decision === 'deny-once' ? { denialReason: denialReason ?? 'user-denied' } : {}),
          })
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })

      this.onApprovalRequested?.(info)
    })
  }

  respond(approvalId: string, decision: ApprovalDecision): PendingApproval {
    const entry = this.pending.get(approvalId)
    if (!entry) {
      throw new Error(`No pending approval found: ${approvalId}`)
    }
    this.pending.delete(approvalId)
    entry.resolve(decision, decision === 'deny-once' ? 'user-denied' : undefined)
    return {
      approvalId: entry.approvalId,
      sessionId: entry.sessionId,
      tool: entry.tool,
      command: entry.command,
      reason: entry.reason,
    }
  }
}
