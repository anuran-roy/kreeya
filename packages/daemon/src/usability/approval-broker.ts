import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    approvalBroker: ApprovalBrokerService
  }
  interface Events {
    'approval/requested'(approval: PendingApproval): void
    'approval/resolved'(resolution: ApprovalResolution): void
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

export interface ApprovalResolution extends ApprovalOutcome {
  sessionId: string
}

export class ApprovalNotFoundError extends Error {
  readonly code = 'APPROVAL_NOT_FOUND' as const

  constructor(approvalId: string) {
    super(`No pending approval found: ${approvalId}`)
    this.name = 'ApprovalNotFoundError'
  }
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

export interface ProjectAllowlistRule {
  tool: string
  prefix: string
  /** Defaults to 'prefix'. 'host' matches an exact URL host (for network tools). */
  match?: 'prefix' | 'host'
}

export interface ProjectAllowlistFile {
  version: 1
  commands: Array<string | ProjectAllowlistRule>
}

export const PROJECT_ALLOWLIST_REL_PATH = path.join('.kreeya', 'allowlist.json')

const SHELL_CHAIN_RE = /(?:&&|\|\||[;|&<>`\n]|\$\()/

/**
 * Matches an exact command or a safe whitespace-delimited prefix (e.g. `pnpm test` matches
 * `pnpm test --watch`) while refusing chained shell payloads, redirections, and backgrounding
 * (`&&`, `||`, `;`, `|`, `&`, `>`, `<`, `$(`, backticks).
 */
export function commandMatchesPrefix(command: string, prefix: string): boolean {
  const cmd = command.trim()
  const rule = prefix.trim()
  if (!cmd || !rule) return false
  if (SHELL_CHAIN_RE.test(cmd)) return false
  if (cmd === rule) return true
  if (!cmd.startsWith(`${rule} `)) return false
  return true
}

export function loadProjectAllowlist(repoRoot: string): ProjectAllowlistRule[] {
  const filePath = path.join(repoRoot, PROJECT_ALLOWLIST_REL_PATH)
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectAllowlistFile>
    if (!Array.isArray(parsed.commands)) return []
    const rules: ProjectAllowlistRule[] = []
    for (const entry of parsed.commands) {
      if (typeof entry === 'string' && entry.trim()) {
        rules.push({ tool: 'run_shell', prefix: entry.trim() })
      } else if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.prefix === 'string' &&
        entry.prefix.trim()
      ) {
        const match = (entry as { match?: unknown }).match === 'host' ? 'host' : undefined
        rules.push({
          tool: typeof entry.tool === 'string' && entry.tool.trim() ? entry.tool.trim() : 'run_shell',
          prefix: entry.prefix.trim(),
          ...(match ? { match } : {}),
        })
      }
    }
    return rules
  } catch {
    return []
  }
}

export function saveProjectAllowlistRule(
  repoRoot: string,
  tool: string,
  prefix: string,
  match?: 'prefix' | 'host',
): void {
  const trimmed = prefix.trim()
  if (!trimmed) return
  const normalizedMatch = match === 'host' ? 'host' : undefined
  const existing = loadProjectAllowlist(repoRoot)
  if (
    existing.some(
      (r) =>
        r.tool === tool &&
        r.prefix === trimmed &&
        (r.match ?? 'prefix') === (normalizedMatch ?? 'prefix'),
    )
  ) {
    return
  }
  existing.push({ tool, prefix: trimmed, ...(normalizedMatch ? { match: normalizedMatch } : {}) })
  existing.sort((a, b) => `${a.tool}:${a.prefix}`.localeCompare(`${b.tool}:${b.prefix}`))
  const filePath = path.join(repoRoot, PROJECT_ALLOWLIST_REL_PATH)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const payload: ProjectAllowlistFile = {
    version: 1,
    commands: existing,
  }
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function ruleMatches(rule: ProjectAllowlistRule, tool: string, command: string): boolean {
  if (rule.tool !== tool) return false
  if ((rule.match ?? 'prefix') === 'host') {
    try {
      return new URL(command).host === rule.prefix
    } catch {
      return false
    }
  }
  return commandMatchesPrefix(command, rule.prefix)
}

export class ApprovalBrokerService extends Service {
  private readonly pending = new Map<string, PendingEntry>()
  // Session-scoped allow-session prefix grants
  private readonly sessionGrants = new Map<string, Array<ProjectAllowlistRule>>()

  constructor(
    ctx: Context,
    private readonly onApprovalRequested?: (approval: PendingApproval) => void,
    private readonly opts?: {
      hasAttachedClient?: (sessionId: string) => boolean
      defaultTimeoutMs?: number
    },
  ) {
    super(ctx, 'approvalBroker')
    this.ctx.effect(() => () => {
      this.clearAll()
    })
  }

  hasSessionGrant(
    sessionId: string,
    tool: string,
    command: string,
    opts?: { repoRoot?: string; isRepoTrusted?: boolean },
  ): boolean {
    const grants = this.sessionGrants.get(sessionId) ?? []
    if (grants.some((g) => ruleMatches(g, tool, command))) {
      return true
    }
    if (opts?.repoRoot && opts.isRepoTrusted) {
      const projectRules = loadProjectAllowlist(opts.repoRoot)
      if (projectRules.some((r) => ruleMatches(r, tool, command))) {
        return true
      }
    }
    return false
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
    repoRoot?: string
    isRepoTrusted?: boolean
    skipAllowlist?: boolean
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
    if (
      !params.skipAllowlist &&
      this.hasSessionGrant(params.sessionId, params.tool, params.command, {
        repoRoot: params.repoRoot,
        isRepoTrusted: params.isRepoTrusted,
      })
    ) {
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
      // Single settlement path for timeout, abort, session clear, and user response so
      // `approval/resolved` is emitted through Cordis exactly once per pending approval.
      const settle = (decision: ApprovalDecision, denialReason?: ApprovalDenialReason) => {
        cleanup()
        if (decision === 'allow-session' && !params.skipAllowlist) {
          let list = this.sessionGrants.get(params.sessionId)
          if (!list) {
            list = []
            this.sessionGrants.set(params.sessionId, list)
          }
          // Network tools are granted per exact host, not per URL prefix: URLs carry query
          // strings with '&' which commandMatchesPrefix deliberately rejects.
          let prefix = params.command.trim()
          let match: 'prefix' | 'host' = 'prefix'
          if (params.tool === 'web_search' || params.tool === 'browse') {
            try {
              prefix = new URL(params.command).host
              match = 'host'
            } catch {
              // Fall back to prefix matching if the command is not a URL.
            }
          }
          if (
            !list.some(
              (g) =>
                g.tool === params.tool &&
                g.prefix === prefix &&
                (g.match ?? 'prefix') === match,
            )
          ) {
            list.push({ tool: params.tool, prefix, ...(match === 'host' ? { match } : {}) })
          }
          if (params.repoRoot && params.isRepoTrusted) {
            try {
              saveProjectAllowlistRule(params.repoRoot, params.tool, prefix, match)
            } catch {
              // Non-fatal if repoRoot is read-only
            }
          }
        }
        const outcome: ApprovalOutcome = {
          approvalId,
          decision,
          ...(decision === 'deny-once' ? { denialReason: denialReason ?? 'user-denied' } : {}),
        }
        this.ctx.emit('approval/resolved', {
          ...outcome,
          sessionId: params.sessionId,
        })
        resolve(outcome)
      }
      const onAbort = () => {
        if (this.pending.delete(approvalId)) {
          settle('deny-once', 'aborted')
        }
      }
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(approvalId)) {
                settle('deny-once', 'timeout')
              }
            }, timeoutMs)
          : null
      timer?.unref?.()
      params.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(approvalId, {
        ...info,
        resolve: settle,
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })

      this.ctx.emit('approval/requested', info)
      this.onApprovalRequested?.(info)
    })
  }

  respond(approvalId: string, decision: ApprovalDecision): PendingApproval {
    const entry = this.pending.get(approvalId)
    if (!entry) {
      throw new ApprovalNotFoundError(approvalId)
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
