import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { runHardenedGit } from '@kreeya/workspace'

declare module 'cordis' {
  interface Context {
    usageLedger: UsageLedgerService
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

  constructor(
    private readonly sessionId: string,
    private readonly worktreePath: string,
  ) {}

  async createCheckpoint(turn: number): Promise<{ ref: string; sha: string }> {
    const ref = `refs/kreeya/sessions/${this.sessionId}/turn-${turn}`
    const tmpIndex = path.join(os.tmpdir(), `kreeya-idx-${crypto.randomUUID().slice(0, 8)}`)
    const idxEnv = { GIT_INDEX_FILE: tmpIndex }
    try {
      await runHardenedGit(this.worktreePath, ['read-tree', 'HEAD'], idxEnv)
      await runHardenedGit(this.worktreePath, ['add', '-A'], idxEnv)
      const { stdout: treeSha } = await runHardenedGit(this.worktreePath, ['write-tree'], idxEnv)
      const { stdout: parentSha } = await runHardenedGit(this.worktreePath, ['rev-parse', 'HEAD'])
      const { stdout: commitSha } = await runHardenedGit(
        this.worktreePath,
        ['commit-tree', treeSha.trim(), '-p', parentSha.trim(), '-m', `kreeya checkpoint turn-${turn}`],
        {
          GIT_AUTHOR_NAME: 'kreeya',
          GIT_AUTHOR_EMAIL: 'kreeya@local',
          GIT_COMMITTER_NAME: 'kreeya',
          GIT_COMMITTER_EMAIL: 'kreeya@local',
        },
      )
      const sha = commitSha.trim()
      await runHardenedGit(this.worktreePath, ['update-ref', ref, sha])
      this.refs.push({ turn, ref, sha })
      return { ref, sha }
    } finally {
      await fs.rm(tmpIndex, { force: true }).catch(() => {})
    }
  }

  async diff(): Promise<string> {
    const { stdout } = await runHardenedGit(this.worktreePath, ['diff', 'HEAD'])
    return stdout
  }

  async undo(turns = 1): Promise<{ ref: string; sha: string } | null> {
    if (this.refs.length === 0) return null
    const targetIdx = Math.max(0, this.refs.length - turns)
    const target = this.refs[targetIdx]
    await runHardenedGit(this.worktreePath, ['checkout', target.sha, '--', '.'])
    await runHardenedGit(this.worktreePath, ['clean', '-fd'])
    this.refs.splice(targetIdx)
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

  summarizeMessages(messages: Array<{ role: string; text: string }>, focus?: string): string {
    const header = focus ? `Compacted summary (focus: ${focus}):` : 'Compacted summary:'
    const lines = messages.slice(-10).map((m) => `- [${m.role}] ${m.text.slice(0, 140)}`)
    return [header, ...lines].join('\n')
  }
}
