import crypto from 'node:crypto'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    approvalBroker: ApprovalBrokerService
  }
}

export type ApprovalDecision = 'allow-once' | 'allow-session' | 'deny-once'

export interface PendingApproval {
  approvalId: string
  sessionId: string
  tool: string
  command: string
  reason: string
}

interface PendingEntry extends PendingApproval {
  resolve: (decision: ApprovalDecision) => void
  reject: (err: Error) => void
}

export class ApprovalBrokerService extends Service {
  private readonly pending = new Map<string, PendingEntry>()
  // Session-scoped allow-session grants stay in memory only (never written to config.json)
  private readonly sessionGrants = new Map<string, Set<string>>()

  constructor(
    ctx: Context,
    private readonly onApprovalRequested?: (approval: PendingApproval) => void,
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
        entry.resolve('deny-once')
      }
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
  }): Promise<{ approvalId: string; decision: ApprovalDecision }> {
    if (params.signal?.aborted) {
      return Promise.resolve({
        approvalId: `aborted_${crypto.randomUUID().slice(0, 8)}`,
        decision: 'deny-once',
      })
    }
    if (this.hasSessionGrant(params.sessionId, params.tool, params.command)) {
      return Promise.resolve({
        approvalId: `grant_${crypto.randomUUID().slice(0, 8)}`,
        decision: 'allow-session',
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

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(approvalId)) {
          resolve({ approvalId, decision: 'deny-once' })
        }
      }
      params.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(approvalId, {
        ...info,
        resolve: (decision) => {
          params.signal?.removeEventListener('abort', onAbort)
          if (decision === 'allow-session') {
            let set = this.sessionGrants.get(params.sessionId)
            if (!set) {
              set = new Set()
              this.sessionGrants.set(params.sessionId, set)
            }
            set.add(this.grantKey(params.tool, params.command))
          }
          resolve({ approvalId, decision })
        },
        reject: (err) => {
          params.signal?.removeEventListener('abort', onAbort)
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
    entry.resolve(decision)
    return {
      approvalId: entry.approvalId,
      sessionId: entry.sessionId,
      tool: entry.tool,
      command: entry.command,
      reason: entry.reason,
    }
  }
}
