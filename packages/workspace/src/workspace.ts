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

export interface ApplyWorktreeChangesResult {
  appliedFiles: string[]
  skippedFiles: string[]
  conflicts: string[]
}

/**
 * Single shared implementation for applying tracked diffs (3-way, idempotent) and
 * non-conflicting untracked files from a source worktree into a target git directory.
 * Used by both host `/apply` and `apply_subagent_changes` so the two paths never drift.
 */
export async function applyWorktreeChanges(opts: {
  sourceWorktreePath: string
  sourceWorktreeGitDir?: string
  baseSha?: string
  targetDir: string
  targetGitDir?: string
  scratchDir: string
  patchPrefix?: string
}): Promise<ApplyWorktreeChangesResult> {
  const appliedFiles: string[] = []
  const skippedFiles: string[] = []
  const conflicts: string[] = []

  const runSrcGit = (args: string[]) =>
    opts.sourceWorktreeGitDir
      ? runHardenedWorktreeGit(opts.sourceWorktreeGitDir, opts.sourceWorktreePath, args)
      : runHardenedGit(opts.sourceWorktreePath, args)

  const runTargetGit = (args: string[]) =>
    opts.targetGitDir
      ? runHardenedWorktreeGit(opts.targetGitDir, opts.targetDir, args)
      : runHardenedGit(opts.targetDir, args)

  // 1. Inspect new untracked files first; refuse to overwrite differing files or touch git control files
  const { stdout: untrackedOut } = await runSrcGit([
    'ls-files',
    '--others',
    '--exclude-standard',
  ])
  const untrackedToCopy: Array<{ rel: string; src: string; dst: string }> = []
  for (const rel of untrackedOut.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const normRel = rel.replace(/\\/g, '/')
    if (
      normRel === '.git' ||
      normRel.startsWith('.git/') ||
      normRel === '.gitattributes' ||
      normRel === '.gitmodules'
    ) {
      conflicts.push(`${rel} (git control file blocked)`)
      continue
    }
    const src = path.join(opts.sourceWorktreePath, rel)
    const dst = path.join(opts.targetDir, rel)
    const existing = await fs.readFile(dst).catch(() => null)
    if (existing !== null) {
      const incoming = await fs.readFile(src)
      if (Buffer.compare(existing, incoming) === 0) {
        skippedFiles.push(rel)
      } else {
        conflicts.push(`${rel} (already exists in ${opts.targetDir} with different content)`)
      }
    } else {
      untrackedToCopy.push({ rel, src, dst })
    }
  }

  if (conflicts.length > 0) {
    return { appliedFiles, skippedFiles, conflicts }
  }

  // 2. Diff tracked changes against baseSha (NEVER current target HEAD) and apply via --3way idempotently
  const diffBase = opts.baseSha || (await runTargetGit(['rev-parse', 'HEAD'])).stdout.trim()
  const { stdout: patch } = await runSrcGit(['diff', '--binary', diffBase])
  if (patch.trim()) {
    const tmpPatch = path.join(
      opts.scratchDir,
      `${opts.patchPrefix ?? 'apply'}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.patch`,
    )
    await fs.writeFile(tmpPatch, patch, 'utf8')
    try {
      const alreadyApplied = await runTargetGit(['apply', '--reverse', '--check', tmpPatch])
        .then(() => true)
        .catch(() => false)

      const { stdout: statOut } = await runSrcGit(['diff', '--name-only', diffBase])
      const touched = statOut.split('\n').map((l) => l.trim()).filter(Boolean)

      if (alreadyApplied) {
        skippedFiles.push(...touched)
      } else {
        await runTargetGit(['apply', '--3way', '--whitespace=nowarn', tmpPatch])
        appliedFiles.push(...touched)
      }
    } finally {
      await fs.rm(tmpPatch, { force: true }).catch(() => {})
    }
  }

  // 3. Copy non-conflicting untracked files
  for (const item of untrackedToCopy) {
    await fs.mkdir(path.dirname(item.dst), { recursive: true })
    await fs.copyFile(item.src, item.dst)
    appliedFiles.push(item.rel)
  }

  return {
    appliedFiles: [...new Set(appliedFiles)],
    skippedFiles: [...new Set(skippedFiles)],
    conflicts,
  }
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
