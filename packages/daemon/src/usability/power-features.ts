import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { runHardenedGit, runHardenedWorktreeGit, SKILL_EXCLUDE_PATHSPECS } from '@kreeya/workspace'

declare module 'cordis' {
  interface Context {
    usageLedger: UsageLedgerService
    checkpoint: SessionCheckpointService
    compaction: SessionCompactionService
  }
  interface Events {
    'session/turn-starting'(payload: {
      session: { sessionId: string }
      turn: number
    }): void | Promise<void>
  }
}

export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  reasoningTokens: number
  costUsd: number
}

export class UsageLedgerService extends Service {
  private readonly byRoot = new Map<string, UsageTotals>()

  constructor(ctx: Context) {
    super(ctx, 'usageLedger')
  }

  record(rootSessionId: string, delta: UsageTotals) {
    const cur = this.byRoot.get(rootSessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
    }
    cur.inputTokens += delta.inputTokens
    cur.outputTokens += delta.outputTokens
    cur.cachedTokens += delta.cachedTokens
    cur.reasoningTokens += delta.reasoningTokens
    cur.costUsd += delta.costUsd
    this.byRoot.set(rootSessionId, cur)
  }

  getTotals(rootSessionId: string): UsageTotals {
    return (
      this.byRoot.get(rootSessionId) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
      }
    )
  }
}

export class CheckpointManager {
  private readonly refs: Array<{ turn: number; ref: string; sha: string }> = []
  private hydrated = false

  constructor(
    private readonly sessionId: string,
    private readonly worktreePath: string,
    private readonly worktreeGitDir?: string,
  ) {}

  private git(args: string[], env?: NodeJS.ProcessEnv) {
    if (this.worktreeGitDir) {
      return runHardenedWorktreeGit(this.worktreeGitDir, this.worktreePath, args, env)
    }
    return runHardenedGit(this.worktreePath, args, env)
  }

  async hydrateFromGitRefs(): Promise<void> {
    if (this.hydrated) return
    this.hydrated = true
    const prefix = `refs/kreeya/sessions/${this.sessionId}/`
    try {
      const { stdout } = await this.git([
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        prefix,
      ])
      const existingByRef = new Set(this.refs.map((r) => r.ref))
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const [ref, sha] = trimmed.split(/\s+/)
        if (!ref || !sha || existingByRef.has(ref)) continue
        const m = /\/turn-(\d+)$/.exec(ref)
        if (!m) continue
        this.refs.push({ turn: Number.parseInt(m[1], 10), ref, sha })
      }
      this.refs.sort((a, b) => a.turn - b.turn)
    } catch {
      // Ignore if repo has no checkpoint refs yet
    }
  }

  async createCheckpoint(turn: number): Promise<{ ref: string; sha: string }> {
    const ref = `refs/kreeya/sessions/${this.sessionId}/turn-${turn}`
    const tmpIndex = path.join(os.tmpdir(), `kreeya-idx-${crypto.randomUUID().slice(0, 8)}`)
    const idxEnv = { GIT_INDEX_FILE: tmpIndex }
    try {
      await this.git(['read-tree', 'HEAD'], idxEnv)
      await this.git(['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS], idxEnv)
      await this.git(['reset', '-q', '--', 'node_modules'], idxEnv).catch(() => {})
      try {
        const { stdout: staged } = await this.git(['diff', '--cached', '--name-only'], idxEnv)
        const nmPaths = staged
          .split('\n')
          .map((s) => s.trim())
          .filter((p) => p === 'node_modules' || p.endsWith('/node_modules'))
        if (nmPaths.length > 0) {
          await this.git(['reset', '-q', '--', ...nmPaths], idxEnv).catch(() => {})
        }
      } catch {
        // Ignore
      }
      const { stdout: treeSha } = await this.git(['write-tree'], idxEnv)
      const { stdout: parentSha } = await this.git(['rev-parse', 'HEAD'])
      const { stdout: commitSha } = await this.git(
        ['commit-tree', treeSha.trim(), '-p', parentSha.trim(), '-m', `kreeya checkpoint turn-${turn}`],
        {
          GIT_AUTHOR_NAME: 'kreeya',
          GIT_AUTHOR_EMAIL: 'kreeya@local',
          GIT_COMMITTER_NAME: 'kreeya',
          GIT_COMMITTER_EMAIL: 'kreeya@local',
        },
      )
      const sha = commitSha.trim()
      await this.git(['update-ref', ref, sha])
      this.refs.push({ turn, ref, sha })
      return { ref, sha }
    } finally {
      await fs.rm(tmpIndex, { force: true }).catch(() => {})
    }
  }

  async diff(): Promise<string> {
    const { stdout } = await this.git(['diff', 'HEAD'])
    return stdout
  }

  async undo(turns = 1): Promise<{ ref: string; sha: string } | null> {
    await this.hydrateFromGitRefs()
    if (this.refs.length === 0) return null
    const targetIdx = Math.max(0, this.refs.length - turns)
    const target = this.refs[targetIdx]
    await this.git(['checkout', target.sha, '--', '.', ...SKILL_EXCLUDE_PATHSPECS])
    await this.git(['clean', '-fd', '--', '.', ...SKILL_EXCLUDE_PATHSPECS])
    const removed = this.refs.splice(targetIdx)
    for (const item of removed) {
      await this.git(['update-ref', '-d', item.ref]).catch(() => {})
    }
    return { ref: target.ref, sha: target.sha }
  }
}

export class CompactionManager {
  constructor(
    private readonly scratchRoot: string,
    private readonly spillThresholdBytes = 16 * 1024,
  ) {}

  async spillToolOutputIfLarge(toolName: string, output: string): Promise<string> {
    if (Buffer.byteLength(output, 'utf8') <= this.spillThresholdBytes) {
      return output
    }
    const dir = path.join(this.scratchRoot, 'tmp', 'tool-outputs')
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, `${toolName}-${crypto.randomUUID().slice(0, 8)}.log`)
    await fs.writeFile(file, output, 'utf8')
    const preview = output.slice(0, 1024)
    return `${preview}\n\n[output truncated; full ${Buffer.byteLength(output, 'utf8')} bytes spilled to ${file}]`
  }

  summarizeMessages(
    messages: Array<{ role: string; text: string }>,
    focus?: string,
    priorSummary?: string,
  ): string {
    const parts: string[] = [
      focus ? `Compacted summary (focus: ${focus}):` : 'Compacted summary:',
    ]
    if (priorSummary) {
      parts.push('', 'Prior summary:', priorSummary)
    }
    if (messages.length > 0) {
      parts.push('', 'Recent turns:')
      for (const m of messages.slice(-20)) {
        const clipped = m.text.length > 500 ? `${m.text.slice(0, 497)}...` : m.text
        parts.push(`- [${m.role}] ${clipped}`)
      }
    }
    return parts.join('\n')
  }
}

export class SessionCheckpointService extends Service {
  readonly manager: CheckpointManager
  readonly sessionId: string

  constructor(
    ctx: Context,
    sessionId: string,
    worktreePath: string,
    worktreeGitDir?: string,
  ) {
    super(ctx, 'checkpoint')
    this.sessionId = sessionId
    this.manager = new CheckpointManager(sessionId, worktreePath, worktreeGitDir)
    this.ctx.on('session/turn-starting', async ({ session, turn }) => {
      if (session.sessionId !== this.sessionId) return
      try {
        const cp = await this.manager.createCheckpoint(turn)
        const store = (
          session as { store?: { appendEvent: (ev: Record<string, unknown>) => Promise<void> } }
        ).store
        if (store) {
          await store.appendEvent({
            type: 'checkpoint_created',
            turn,
            ref: cp.ref,
            sha: cp.sha,
            ts: new Date().toISOString(),
          })
        }
      } catch {
        // Best-effort checkpointing must not disrupt turn execution
      }
    })
  }

  hydrateFromGitRefs(): Promise<void> {
    return this.manager.hydrateFromGitRefs()
  }

  createCheckpoint(turn: number): Promise<{ ref: string; sha: string }> {
    return this.manager.createCheckpoint(turn)
  }

  diff(): Promise<string> {
    return this.manager.diff()
  }

  undo(turns = 1): Promise<{ ref: string; sha: string } | null> {
    return this.manager.undo(turns)
  }
}

export class SessionCompactionService extends Service {
  readonly manager: CompactionManager

  constructor(ctx: Context, scratchRoot: string, spillThresholdBytes = 16 * 1024) {
    super(ctx, 'compaction')
    this.manager = new CompactionManager(scratchRoot, spillThresholdBytes)
  }

  spillToolOutputIfLarge(toolName: string, output: string): Promise<string> {
    return this.manager.spillToolOutputIfLarge(toolName, output)
  }

  summarizeMessages(
    messages: Array<{ role: string; text: string }>,
    focus?: string,
    priorSummary?: string,
  ): string {
    return this.manager.summarizeMessages(messages, focus, priorSummary)
  }
}
