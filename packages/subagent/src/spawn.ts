import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context } from 'cordis'
import { mergeMonotonic } from '@kreeya/config'
import { ControlSignal } from '@kreeya/control-bus'
import { SessionInstructionsService } from '@kreeya/instructions'
import { ExecPolicyService, RootBreakerBridge } from '@kreeya/policy'
import { FleetUsage, KreeyaConfig, SessionState } from '@kreeya/protocol'
import { SessionStore } from '@kreeya/session-store'
import { SessionSkillsService } from '@kreeya/skills'
import { SessionToolsService } from '@kreeya/tools'
import { applyWorktreeChanges, runHardenedWorktreeGit, WorkspaceService } from '@kreeya/workspace'

export interface SubagentSpec {
  mode: 'readonly' | 'isolated-write'
  role?: 'coder' | 'reviewer'
  task: string
  model?: string
  worktreePath?: string
  readOnlyWorktreePath?: string
  policyOverrides?: Record<string, unknown>
  /** True when this subagent is a `/fleet` member (a Kreeya instance with its own model). */
  fleet?: boolean
}

export interface SubagentRuntimeContext {
  sessionId: string
  childCtx: Context
  childConfig: KreeyaConfig
  signal: AbortSignal
  spec: SubagentSpec
}

export type SubagentRunner = (
  rt: SubagentRuntimeContext,
) => Promise<{
  finalOutput: string
  patchRef?: string
  usage?: FleetUsage
  failed?: boolean
}>

export interface SubagentResult {
  sessionId: string
  childConfig: KreeyaConfig
  signal: AbortSignal
  rootBreaker: RootBreakerBridge
  interrupted: boolean
  finalOutput: string
  patchRef?: string
  usage?: FleetUsage
  failed?: boolean
  model: string
  worktreePath: string
  worktreeGitDir?: string
  baseSha?: string
  changedFiles: string[]
  untrackedFiles: string[]
  diff: string
  patchPath?: string
  cleanupWorktree?: () => Promise<void>
}

export interface SpawnSubagentOptions {
  kreeyaHome: string
  repoRoot: string
  existingSessionId?: string
  /**
   * When false, removes the child worktree immediately on completion.
   * Defaults to true so the parent agent can inspect, follow up, or apply changes
   * before explicitly triggering cleanup via `cleanupSignal`, `cleanupWorktree()`,
   * or `shouldCleanupWorktree`.
   */
  keepWorktree?: boolean
  /**
   * Optional signal that triggers worktree cleanup when aborted.
   */
  cleanupSignal?: AbortSignal
  /** Optional parent abort signal (e.g. fleet run cancellation) honoured even during provisioning. */
  parentSignal?: AbortSignal
  /**
   * Optional policy hook evaluated after worktree diff capture.
   * Return true to clean up the worktree immediately; return false to retain it.
   */
  shouldCleanupWorktree?: (info: {
    sessionId: string
    interrupted: boolean
    worktreePath: string
    changedFiles: string[]
    untrackedFiles: string[]
  }) => boolean | Promise<boolean>
  baseSha?: string
  runner?: SubagentRunner
  onSpawn?: (info: {
    sessionId: string
    spec: SubagentSpec
    depth: number
    worktreePath: string
    worktreeGitDir?: string
    baseSha?: string
    model: string
    abort: (reason: string) => void
    cleanupWorktree?: () => Promise<void>
  }) => void
  onComplete?: (info: {
    sessionId: string
    interrupted: boolean
    finalOutput: string
    usage?: FleetUsage
    failed?: boolean
  }) => void
}

export async function spawnSubagent(
  parentCtx: Context,
  parentMeta: { sessionId: string; rootSessionId: string; depth: number },
  parentConfig: KreeyaConfig,
  spec: SubagentSpec,
  rootBreaker: RootBreakerBridge,
  activeChildren: Set<string>,
  opts?: SpawnSubagentOptions,
): Promise<SubagentResult> {
  if (parentMeta.depth >= parentConfig.security.maxSubagentDepth) {
    throw new Error(
      `Sub-agent recursion depth limit (${parentConfig.security.maxSubagentDepth}) reached`,
    )
  }
  if (activeChildren.size >= parentConfig.security.maxConcurrentSubagents) {
    throw new Error(
      `Max concurrent sub-agents (${parentConfig.security.maxConcurrentSubagents}) reached`,
    )
  }

  // Strictly monotonic attenuation from the parent's frozen turn config
  const baseChildConfig = mergeMonotonic(parentConfig, spec.policyOverrides ?? {}, false)
  const requestedModel = spec.model?.trim()
  const childConfig = requestedModel
    ? {
        ...baseChildConfig,
        preferences: {
          ...baseChildConfig.preferences,
          model: requestedModel,
        },
      }
    : baseChildConfig
  const childId = opts?.existingSessionId ?? `sub_${crypto.randomUUID().slice(0, 8)}`
  const abortController = new AbortController()
  activeChildren.add(childId)

  const childCtx = parentCtx
    .extend()
    .isolate('execPolicy')
    .isolate('sessionStore')
    .isolate('workspace')
    .isolate('sessionSkills')
    .isolate('sessionInstructions')
    .isolate('tools')

  const kreeyaHome =
    opts?.kreeyaHome ??
    (parentCtx.workspace ? path.resolve(parentCtx.workspace.paths.scratchRoot, '../..') : '')
  const repoRoot = opts?.repoRoot ?? parentCtx.workspace?.paths.repoRoot ?? process.cwd()

  let interrupted = false
  let provisionedWorkspace: WorkspaceService | null = null
  let cleanupTransferred = false
  let cleanupPromise: Promise<void> | null = null
  const ownsWorktree = !spec.worktreePath && spec.mode === 'isolated-write'
  const runCleanupOnce = (): Promise<void> => {
    if (!ownsWorktree || !provisionedWorkspace) return Promise.resolve()
    if (!cleanupPromise) {
      cleanupPromise = provisionedWorkspace.cleanup()
    }
    return cleanupPromise
  }

  // Tie child lifecycle directly to parent Cordis fiber
  const disposeLink = parentCtx.effect(() => {
    return () => {
      interrupted = true
      abortController.abort('parent session disposed')
      parentCtx.sandbox?.killBySession(childId)
    }
  })

  const onParentAbort = () => {
    interrupted = true
    abortController.abort(opts?.parentSignal?.reason ?? 'parent fleet cancelled')
    parentCtx.sandbox?.killBySession(childId)
  }
  if (opts?.parentSignal) {
    if (opts.parentSignal.aborted) {
      onParentAbort()
    } else {
      opts.parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  try {
    if (abortController.signal.aborted) {
      throw new Error(`Subagent ${childId} aborted before provisioning`)
    }
    // 1. Provision ~/.kreeya/scratch/<childId>/ (reuse worktreePath for multi-round coder).
    // For fresh isolated-write children, branch from the parent worktree's current HEAD
    // (not repoRoot's HEAD) so commits already made in the parent session are visible to the child.
    let resolvedBaseRef = opts?.baseSha
    let childBaselineSha: string | undefined
    if (kreeyaHome && parentCtx.workspace) {
      if (!resolvedBaseRef && ownsWorktree) {
        try {
          const { stdout: parentHead } = await runHardenedWorktreeGit(
            parentCtx.workspace.paths.worktreeGitDir,
            parentCtx.workspace.paths.worktreePath,
            ['rev-parse', 'HEAD'],
          )
          resolvedBaseRef = parentHead.trim() || undefined
        } catch {
          // Fall back to WorkspaceService's default baseRef resolution if parent HEAD cannot be read.
        }
      }
      provisionedWorkspace = await WorkspaceService.provision(childCtx, {
        kreeyaHome,
        sessionId: childId,
        repoRoot,
        mode: spec.mode,
        baseRef: ownsWorktree ? resolvedBaseRef : undefined,
        existingWorktreePath:
          spec.mode === 'readonly'
            ? spec.readOnlyWorktreePath ?? parentCtx.workspace.paths.worktreePath
            : spec.worktreePath,
      })
      if (abortController.signal.aborted) {
        throw new Error(`Subagent ${childId} aborted during provisioning`)
      }

      // If the parent worktree also has uncommitted edits, mirror them into the fresh child
      // worktree and record a detached baseline commit so diff capture and apply_subagent_changes
      // only include the child's own delta on top of the parent's current working tree.
      if (ownsWorktree && !opts?.baseSha && resolvedBaseRef) {
        const parentWtGitDir = parentCtx.workspace.paths.worktreeGitDir
        const parentWtPath = parentCtx.workspace.paths.worktreePath
        const { stdout: parentDirty } = await runHardenedWorktreeGit(parentWtGitDir, parentWtPath, [
          'status',
          '--porcelain',
          '-z',
          '--untracked-files=normal',
        ]).catch(() => ({ stdout: '' }))
        if (parentDirty.length > 0) {
          const mirrored = await applyWorktreeChanges({
            sourceWorktreePath: parentWtPath,
            sourceWorktreeGitDir: parentWtGitDir,
            baseSha: resolvedBaseRef,
            targetDir: provisionedWorkspace.paths.worktreePath,
            targetGitDir: provisionedWorkspace.paths.worktreeGitDir,
            scratchDir: provisionedWorkspace.paths.scratchRoot,
            patchPrefix: 'parent-baseline',
            skipBlockedControlFiles: true,
          })
          const mirroredPaths = [...mirrored.appliedFiles, ...mirrored.deletedFiles]
          if (mirroredPaths.length > 0) {
            await runHardenedWorktreeGit(
              provisionedWorkspace.paths.worktreeGitDir,
              provisionedWorkspace.paths.worktreePath,
              ['add', '-A', '--', ...mirroredPaths],
              { GIT_LITERAL_PATHSPECS: '1' },
            )
            const { stdout: stagedStatus } = await runHardenedWorktreeGit(
              provisionedWorkspace.paths.worktreeGitDir,
              provisionedWorkspace.paths.worktreePath,
              ['diff', '--cached', '--name-only', '-z'],
            )
            if (stagedStatus.length > 0) {
              await runHardenedWorktreeGit(
                provisionedWorkspace.paths.worktreeGitDir,
                provisionedWorkspace.paths.worktreePath,
                ['commit', '--no-verify', '-m', 'kreeya: snapshot parent uncommitted state'],
                {
                  GIT_AUTHOR_NAME: 'kreeya',
                  GIT_AUTHOR_EMAIL: 'kreeya@local',
                  GIT_COMMITTER_NAME: 'kreeya',
                  GIT_COMMITTER_EMAIL: 'kreeya@local',
                },
              )
              const { stdout: snapSha } = await runHardenedWorktreeGit(
                provisionedWorkspace.paths.worktreeGitDir,
                provisionedWorkspace.paths.worktreePath,
                ['rev-parse', 'HEAD'],
              )
              childBaselineSha = snapSha.trim() || undefined
            }
          }
        }
      }
    }

    const worktreePath =
      provisionedWorkspace?.paths.worktreePath ??
      spec.readOnlyWorktreePath ??
      spec.worktreePath ??
      parentCtx.workspace?.paths.worktreePath ??
      repoRoot
    const scratchPath =
      provisionedWorkspace?.paths.scratchRoot ??
      (kreeyaHome ? path.join(kreeyaHome, 'scratch', childId) : worktreePath)

    // 2. SessionStore (flat under ~/.kreeya/sessions/<childId>/)
    let childStore: SessionStore | null = null
    let childState: SessionState | null = null
    if (kreeyaHome) {
      childStore = new SessionStore(childCtx, path.join(kreeyaHome, 'sessions', childId))
      childState = {
        sessionId: childId,
        parentSessionId: parentMeta.sessionId,
        rootSessionId: parentMeta.rootSessionId,
        depth: parentMeta.depth + 1,
        mode: spec.mode,
        role: spec.role,
        repoRoot,
        worktreePath,
        scratchPath,
        configGeneration: 0,
        configHash: '',
        turnCount: 0,
        breaker: {
          consecutiveBlocks: 0,
          sessionBlocks: rootBreaker.getRootSessionBlocks(),
        },
        approvedSkills: parentCtx.sessionSkills?.getApprovedPins() ?? [],
        status: 'running',
        updatedAt: new Date().toISOString(),
      }
      await childStore.init(childState)
    }

    // 3. Mount child ExecPolicyService with rootBreaker rollup & sandbox envelope
    const childPolicy = new ExecPolicyService(childCtx, () => childConfig, {
      rootBreaker,
      getSandboxEnvelope: () => ({
        scratchRoot: scratchPath,
        parentGitDir:
          provisionedWorkspace?.paths.parentGitDir ??
          parentCtx.workspace?.paths.parentGitDir ??
          path.join(repoRoot, '.git'),
        role: spec.role,
      }),
      onClassifierVerdict: async (command, verdict) => {
        await childStore?.appendEvent({
          type: 'classifier_verdict',
          command,
          risk: verdict.risk,
          category: verdict.category,
          confidence: verdict.confidence,
          reason: verdict.reason,
          latencyMs: verdict.latencyMs,
          modelId: verdict.modelId,
          ts: new Date().toISOString(),
        })
      },
    })

    // 4. Inherit attenuated subset of parent's approved skills & verified instruction snapshots
    const inheritedPins = parentCtx.sessionSkills?.getApprovedPins() ?? []
    new SessionSkillsService(
      childCtx,
      () => [], // Sub-agents never run skill discovery
      async () => {
        throw new Error('Sub-agents cannot approve new skills')
      },
      async (id, reason) => {
        await childStore?.appendEvent({
          type: 'skill_revoked',
          id,
          reason,
          ts: new Date().toISOString(),
        })
      },
      inheritedPins,
    )

    const inheritedInstructions = parentCtx.sessionInstructions?.getLoadedInstructions() ?? []
    new SessionInstructionsService(
      childCtx,
      {
        hostGlobalPath: path.join(kreeyaHome || '.', 'AGENTS.md'),
        worktreeRoot: worktreePath,
        maxProjectBytes: childConfig.security.maxProjectInstructionBytes,
      },
      inheritedInstructions,
    )

    // 5. Strip mutating tools if spec.mode === 'readonly'
    if (provisionedWorkspace && parentCtx.sandbox) {
      new SessionToolsService(childCtx, {
        readOnly: spec.mode === 'readonly',
        getTurnConfig: () => childConfig,
      })
    }

    // 6. Register child handle with root ControlBus so critical signals latch it synchronously
    const unregisterBus = parentCtx.controlBus?.register(childCtx, {
      sessionId: childId,
      latchClosedSync(reason: string) {
        childPolicy.latchClosedSync(reason)
      },
      async onSignal(sig: ControlSignal) {
        if (sig.level === 'critical') {
          interrupted = true
          abortController.abort(`critical signal: ${sig.reason}`)
          parentCtx.sandbox?.killBySession(childId)
          await childStore?.appendEvent({
            type: 'turn_interrupted',
            turn: 1,
            reason: sig.reason,
            ts: new Date().toISOString(),
          })
        }
      },
    })

    const effectiveBaseSha = childBaselineSha ?? opts?.baseSha ?? provisionedWorkspace?.paths.baseSha

    await parentCtx.sessionStore?.appendEvent({
      type: 'subagent_spawn',
      childId,
      mode: spec.mode,
      role: spec.role,
      task: spec.task,
      baseSha: effectiveBaseSha,
      ...(spec.fleet ? { fleet: true } : {}),
      model: childConfig.preferences.model,
      ts: new Date().toISOString(),
    })

    opts?.onSpawn?.({
      sessionId: childId,
      spec,
      depth: parentMeta.depth + 1,
      worktreePath,
      worktreeGitDir: provisionedWorkspace?.paths.worktreeGitDir,
      baseSha: effectiveBaseSha,
      model: childConfig.preferences.model,
      abort: (reason: string) => {
        interrupted = true
        abortController.abort(reason)
        parentCtx.sandbox?.killBySession(childId)
      },
      cleanupWorktree: ownsWorktree && provisionedWorkspace ? runCleanupOnce : undefined,
    })
    cleanupTransferred = true

    let finalOutput = ''
    let patchRef: string | undefined
    let usage: FleetUsage | undefined
    let failed = false

    try {
      if (opts?.runner) {
        const res = await opts.runner({
          sessionId: childId,
          childCtx,
          childConfig,
          signal: abortController.signal,
          spec,
        })
        finalOutput = res.finalOutput
        patchRef = res.patchRef
        usage = res.usage
        failed = res.failed === true
      }
    } finally {
      unregisterBus?.()
      const wasInterrupted = interrupted || abortController.signal.aborted
      if (childStore && childState) {
        childState.status = wasInterrupted ? 'interrupted' : 'closed'
        childState.breaker = childPolicy.getBreakerState()
        childState.updatedAt = new Date().toISOString()
        await childStore.writeStateAtomic(childState)
      }
      opts?.onComplete?.({
        sessionId: childId,
        interrupted: wasInterrupted,
        finalOutput,
        usage,
        failed: wasInterrupted ? false : failed,
      })
    }

    // Collect worktree change summary + patch before returning to the parent agent
    const effectiveWorktreeGitDir = provisionedWorkspace?.paths.worktreeGitDir
    let changedFiles: string[] = []
    let untrackedFiles: string[] = []
    let diff = ''
    let patchPath: string | undefined

    if (spec.mode === 'isolated-write' && effectiveWorktreeGitDir && effectiveBaseSha) {
      try {
        const [{ stdout: namesOut }, { stdout: untrackedOut }, { stdout: diffOut }] =
          await Promise.all([
            runHardenedWorktreeGit(effectiveWorktreeGitDir, worktreePath, [
              'diff',
              '--name-only',
              effectiveBaseSha,
            ]),
            runHardenedWorktreeGit(effectiveWorktreeGitDir, worktreePath, [
              'ls-files',
              '--others',
              '--exclude-standard',
            ]),
            runHardenedWorktreeGit(effectiveWorktreeGitDir, worktreePath, [
              'diff',
              '--binary',
              effectiveBaseSha,
            ]),
          ])
        changedFiles = namesOut
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        untrackedFiles = untrackedOut
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        if (diffOut.trim()) {
          diff = diffOut.slice(0, 24_000)
          patchPath = path.join(scratchPath, 'subagent.patch')
          await fs.writeFile(patchPath, diffOut, 'utf8')
        }
      } catch {
        // Best-effort diff capture; never fail subagent completion if git diff fails
      }
    }

    const wasInterrupted = interrupted || abortController.signal.aborted
    await parentCtx.sessionStore?.appendEvent({
      type: 'subagent_complete',
      childId,
      ok: !wasInterrupted && !failed,
      summary: finalOutput.slice(0, 500),
      patchRef: patchRef ?? patchPath,
      ...(usage ? { usage } : {}),
      ...(failed && !wasInterrupted ? { failed: true } : {}),
      ts: new Date().toISOString(),
    })

    // Decide whether to clean up immediately via explicit hook/opt-out, or retain until signaled
    const explicitDelete = opts?.keepWorktree === false
    const hookSaysCleanup =
      !explicitDelete && opts?.shouldCleanupWorktree
        ? await opts.shouldCleanupWorktree({
            sessionId: childId,
            interrupted: interrupted || abortController.signal.aborted,
            worktreePath,
            changedFiles,
            untrackedFiles,
          })
        : false
    const signalAlreadyAborted = Boolean(opts?.cleanupSignal?.aborted)

    if (explicitDelete || hookSaysCleanup || signalAlreadyAborted) {
      await runCleanupOnce()
    } else if (opts?.cleanupSignal && ownsWorktree && provisionedWorkspace) {
      opts.cleanupSignal.addEventListener(
        'abort',
        () => {
          void runCleanupOnce().catch(() => {})
        },
        { once: true },
      )
    }

    return {
      sessionId: childId,
      childConfig,
      signal: abortController.signal,
      rootBreaker,
      interrupted: wasInterrupted,
      finalOutput,
      patchRef: patchRef ?? patchPath,
      usage,
      failed: wasInterrupted ? false : failed,
      model: childConfig.preferences.model,
      worktreePath,
      worktreeGitDir: effectiveWorktreeGitDir,
      baseSha: effectiveBaseSha,
      changedFiles,
      untrackedFiles,
      diff,
      patchPath,
      cleanupWorktree: ownsWorktree && provisionedWorkspace ? runCleanupOnce : undefined,
    }
  } catch (err) {
    // If setup failed after provisioning a worktree but before ownership was transferred
    // to the parent record via onSpawn, clean it up so it is never orphaned on disk.
    if (!cleanupTransferred && ownsWorktree && provisionedWorkspace) {
      await runCleanupOnce().catch(() => {})
    }
    throw err
  } finally {
    opts?.parentSignal?.removeEventListener('abort', onParentAbort)
    disposeLink()
    activeChildren.delete(childId)
  }
}
