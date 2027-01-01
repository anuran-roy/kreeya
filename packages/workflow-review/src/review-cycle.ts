import { Context, Service } from 'cordis'
import { RootBreakerBridge } from '@kreeya/policy'
import { KreeyaConfig, ReviewFinding, ReviewVerdict, ReviewVerdictSchema } from '@kreeya/protocol'
import { spawnSubagent, SubagentRunner } from '@kreeya/subagent'

declare module 'cordis' {
  interface Context {
    reviewWorkflow?: ReviewWorkflowService
  }
}

export interface ReviewCycleSpec {
  task: string
  acceptanceCriteria: string[]
  verifyCommand: string // Executed via shell(command: string) inside nono
  maxRounds?: number // Clamped monotonically by security.maxReviewRounds
  coderModel?: string
  reviewerModel?: string
}

export interface ReviewCycleOutcome {
  status: 'approved' | 'escalated_max_rounds' | 'interrupted'
  rounds: number
  headSha: string
  diff: string
  lastVerdict?: ReviewVerdict
}

export interface ReviewCycleRunners {
  coderRunner?: SubagentRunner
  reviewerRunner?: SubagentRunner
  kreeyaHome: string
  repoRoot: string
}

export async function runReviewCycle(
  coordCtx: Context,
  parentMeta: { sessionId: string; rootSessionId: string; depth: number },
  coordConfig: KreeyaConfig,
  spec: ReviewCycleSpec,
  signal: AbortSignal,
  rootBreaker: RootBreakerBridge,
  activeChildren: Set<string>,
  runners: ReviewCycleRunners,
): Promise<ReviewCycleOutcome> {
  const maxRounds = Math.min(
    spec.maxRounds ?? coordConfig.security.maxReviewRounds,
    coordConfig.security.maxReviewRounds,
  )
  const baseSha = await coordCtx.tools.gitHeadSha()
  let feedback: ReviewFinding[] = []
  let headSha = baseSha
  let lastVerdict: ReviewVerdict | undefined

  const coderWorktree = await coordCtx.workspace.createChildWorktree(baseSha)

  try {
    for (let round = 1; round <= maxRounds; round++) {
      if (signal.aborted) {
        return { status: 'interrupted', rounds: round - 1, headSha, diff: '', lastVerdict }
      }

      // 1. Coder pass (isolated-write, warm build caches across rounds)
      const coderPrompt =
        round === 1
          ? spec.task
          : `Fix these blocking review findings on the existing worktree:\n${JSON.stringify(feedback, null, 2)}`

      const coderRes = await spawnSubagent(
        coordCtx,
        parentMeta,
        coordConfig,
        {
          mode: 'isolated-write',
          role: 'coder',
          worktreePath: coderWorktree.path,
          task: coderPrompt,
          policyOverrides: spec.coderModel ? { preferences: { model: spec.coderModel } } : {},
        },
        rootBreaker,
        activeChildren,
        {
          kreeyaHome: runners.kreeyaHome,
          repoRoot: runners.repoRoot,
          runner: runners.coderRunner,
        },
      )
      if (coderRes.interrupted || signal.aborted) {
        return { status: 'interrupted', rounds: round, headSha, diff: '', lastVerdict }
      }

      // 2. Freeze immutable snapshot via hardened host git (coder is paused here)
      headSha = await coordCtx.tools.gitSnapshotCommit(
        coderWorktree.path,
        `refs/kreeya/sessions/${coderRes.sessionId}/round-${round}`,
      )
      // Diff against the child worktree's baseline snapshot so pre-existing uncommitted
      // parent edits copied into the child are not treated as candidate changes.
      const diff = await coordCtx.tools.gitDiff(coderWorktree.baseSha, headSha, coderWorktree.path)

      // 3. Deterministic verification gate inside nono BEFORE spending reviewer LLM tokens
      const verify = await coordCtx.sandbox.run({
        sessionId: coderRes.sessionId,
        command: spec.verifyCommand,
        scratchRoot: coderWorktree.scratchRoot,
        worktreeDir: coderWorktree.path,
        parentGitDir: coderWorktree.parentGitDir,
        worktreeGitDir: coderWorktree.worktreeGitDir,
        gitViewDir: coderWorktree.gitViewDir,
        allowDomains: [],
        memoryLimitMb: coordConfig.security.memoryLimitMb,
        timeoutMs: coordConfig.security.timeoutMs,
        maxOutputBytes: coordConfig.security.maxOutputBytes,
        signal,
      })

      if (verify.aborted || signal.aborted) {
        return { status: 'interrupted', rounds: round, headSha, diff, lastVerdict }
      }

      if (verify.code !== 0) {
        feedback = [
          {
            id: `verify-r${round}`,
            severity: 'blocker',
            file: '<verification>',
            line: 0,
            issue: `Verification command failed (exit ${verify.code})`,
            reproOrEvidence: `${verify.stdout}\n${verify.stderr}`.slice(-4000),
          },
        ]
        continue
      }

      // 4. Fresh readonly reviewer (no coder transcript, untrusted diff boundary)
      const reviewerPrompt = [
        `Review the candidate patch against the task and acceptance criteria.`,
        `Prior blocking finding IDs to verify fixed: ${JSON.stringify(feedback.map((f) => f.id))}`,
        `<task>${spec.task}</task>`,
        `<acceptance_criteria>${JSON.stringify(spec.acceptanceCriteria)}</acceptance_criteria>`,
        `<verification exit="${verify.code}">${verify.stdout.slice(-2000)}</verification>`,
        `<candidate_diff trust="untrusted" base="${baseSha}" head="${headSha}">\n${diff}\n</candidate_diff>`,
        `Respond strictly with JSON matching ReviewVerdictSchema.`,
      ].join('\n\n')

      const reviewRes = await spawnSubagent(
        coordCtx,
        parentMeta,
        coordConfig,
        {
          mode: 'readonly',
          role: 'reviewer',
          readOnlyWorktreePath: coderWorktree.path,
          task: reviewerPrompt,
          policyOverrides: {
            preferences: {
              ...(spec.reviewerModel ? { model: spec.reviewerModel } : {}),
              temperature: 0.1,
            },
          },
        },
        rootBreaker,
        activeChildren,
        {
          kreeyaHome: runners.kreeyaHome,
          repoRoot: runners.repoRoot,
          runner: runners.reviewerRunner,
        },
      )
      if (reviewRes.interrupted || signal.aborted) {
        return { status: 'interrupted', rounds: round, headSha, diff, lastVerdict }
      }

      lastVerdict = ReviewVerdictSchema.parse(JSON.parse(reviewRes.finalOutput))
      await coordCtx.sessionStore.appendEvent({
        type: 'review_verdict',
        round,
        headSha,
        verdict: lastVerdict.verdict,
        findingCount: lastVerdict.findings.length,
        ts: new Date().toISOString(),
      })

      const blocking = lastVerdict.findings.filter(
        (f) => f.severity === 'blocker' || f.severity === 'major',
      )
      if (lastVerdict.verdict === 'approve' && blocking.length === 0) {
        return { status: 'approved', rounds: round, headSha, diff, lastVerdict }
      }

      feedback = blocking
    }

    return {
      status: 'escalated_max_rounds',
      rounds: maxRounds,
      headSha,
      diff: await coordCtx.tools.gitDiff(baseSha, headSha, coderWorktree.path),
      lastVerdict,
    }
  } finally {
    // Cleanup worktree dir while preserving git snapshot refs under refs/kreeya/sessions/*
    await coderWorktree.cleanup()
  }
}

/**
 * Optional, opt-in Cordis workflow plugin.
 * Disabled on standard turns; invoked only via explicit /cycle or API op.
 */
export class ReviewWorkflowService extends Service {
  static readonly name = 'reviewWorkflow'

  constructor(
    ctx: Context,
    private readonly defaultRunners?: Partial<ReviewCycleRunners>,
  ) {
    super(ctx, 'reviewWorkflow')
  }

  run(
    coordCtx: Context,
    parentMeta: { sessionId: string; rootSessionId: string; depth: number },
    coordConfig: KreeyaConfig,
    spec: ReviewCycleSpec,
    signal: AbortSignal,
    rootBreaker: RootBreakerBridge,
    activeChildren: Set<string>,
    runners: ReviewCycleRunners,
  ): Promise<ReviewCycleOutcome> {
    return runReviewCycle(coordCtx, parentMeta, coordConfig, spec, signal, rootBreaker, activeChildren, {
      ...this.defaultRunners,
      ...runners,
    })
  }
}
