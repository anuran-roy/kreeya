import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { Context, Service } from 'cordis'

const execFileAsync = promisify(execFile)

declare module 'cordis' {
  interface Context {
    workspace: WorkspaceService
  }
}

export const HARDENED_GIT_FLAGS = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'protocol.ext.allow=never',
] as const

export async function runHardenedGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    },
    maxBuffer: 10 * 1024 * 1024,
  })
  return { stdout, stderr }
}

/**
 * Runs host-side git pinned to an immutable `--git-dir` outside the model-writable worktree,
 * so tampering with `.git` inside the worktree cannot redirect git config or filters.
 */
export async function runHardenedWorktreeGit(
  worktreeGitDir: string,
  worktreePath: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return runHardenedGit(
    worktreePath,
    ['--git-dir', worktreeGitDir, '--work-tree', worktreePath, ...args],
    env,
  )
}

export interface SessionWorkspacePaths {
  sessionId: string
  repoRoot: string
  parentGitDir: string
  worktreeGitDir: string
  baseSha: string
  scratchRoot: string
  worktreePath: string
  tmpDir: string
  cacheDir: string
  readOnly: boolean
}

export interface ChildWorktreeHandle {
  childId: string
  path: string
  scratchRoot: string
  parentGitDir: string
  cleanup: () => Promise<void>
}

export class WorkspaceService extends Service {
  readonly paths: SessionWorkspacePaths

  constructor(ctx: Context, paths: SessionWorkspacePaths) {
    super(ctx, 'workspace')
    this.paths = paths
  }

  static async provision(
    ctx: Context,
    opts: {
      kreeyaHome: string
      sessionId: string
      repoRoot: string
      mode: 'root' | 'readonly' | 'isolated-write'
      baseRef?: string
      existingWorktreePath?: string
    },
  ): Promise<WorkspaceService> {
    const scratchRoot = path.join(opts.kreeyaHome, 'scratch', opts.sessionId)
    const tmpDir = path.join(scratchRoot, 'tmp')
    const cacheDir = path.join(scratchRoot, 'cache')

    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

    const { stdout: gitCommonRaw } = await runHardenedGit(opts.repoRoot, [
      'rev-parse',
      '--git-common-dir',
    ])
    const parentGitDir = path.resolve(opts.repoRoot, gitCommonRaw.trim())

    let worktreePath: string
    const readOnly = opts.mode === 'readonly'

    if (readOnly) {
      worktreePath = opts.existingWorktreePath ?? opts.repoRoot
    } else if (opts.existingWorktreePath) {
      worktreePath = opts.existingWorktreePath
    } else {
      worktreePath = path.join(scratchRoot, 'worktree')
      const ref = opts.baseRef ?? (await resolveBaseRef(opts.repoRoot))
      await runHardenedGit(opts.repoRoot, ['worktree', 'add', '--detach', worktreePath, ref])
    }

    const { stdout: wtGitDirRaw } = await runHardenedGit(worktreePath, ['rev-parse', '--git-dir'])
    const worktreeGitDir = path.resolve(worktreePath, wtGitDirRaw.trim())
    const { stdout: baseShaRaw } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
      'rev-parse',
      'HEAD',
    ])
    const baseSha = baseShaRaw.trim()

    const svc = new WorkspaceService(ctx, {
      sessionId: opts.sessionId,
      repoRoot: opts.repoRoot,
      parentGitDir,
      worktreeGitDir,
      baseSha,
      scratchRoot,
      worktreePath,
      tmpDir,
      cacheDir,
      readOnly,
    })

    return svc
  }

  async createChildWorktree(baseRef?: string): Promise<ChildWorktreeHandle> {
    const childId = `wt_${crypto.randomUUID().slice(0, 8)}`
    const scratchRoot = path.join(path.dirname(this.paths.scratchRoot), childId)
    const tmpDir = path.join(scratchRoot, 'tmp')
    const cacheDir = path.join(scratchRoot, 'cache')
    const worktreePath = path.join(scratchRoot, 'worktree')

    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

    const ref = baseRef ?? (await resolveBaseRef(this.paths.worktreePath))
    await runHardenedGit(this.paths.repoRoot, ['worktree', 'add', '--detach', worktreePath, ref])

    return {
      childId,
      path: worktreePath,
      scratchRoot,
      parentGitDir: this.paths.parentGitDir,
      cleanup: async () => {
        await runHardenedGit(this.paths.repoRoot, [
          'worktree',
          'remove',
          '--force',
          worktreePath,
        ]).catch(() => {})
        await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => {})
      },
    }
  }

  async cleanup(): Promise<void> {
    if (!this.paths.readOnly && this.paths.worktreePath.startsWith(this.paths.scratchRoot)) {
      await runHardenedGit(this.paths.repoRoot, [
        'worktree',
        'remove',
        '--force',
        this.paths.worktreePath,
      ]).catch(() => {})
    }
    await fs.rm(this.paths.scratchRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function resolveBaseRef(repoOrWorktree: string): Promise<string> {
  // Capture uncommitted changes via git stash create if dirty
  const { stdout: statusOut } = await runHardenedGit(repoOrWorktree, ['status', '--porcelain'])
  if (statusOut.trim().length > 0) {
    const { stdout: stashSha } = await runHardenedGit(repoOrWorktree, ['stash', 'create'])
    if (stashSha.trim().length > 0) {
      return stashSha.trim()
    }
  }
  const { stdout: headSha } = await runHardenedGit(repoOrWorktree, ['rev-parse', 'HEAD'])
  return headSha.trim()
}
