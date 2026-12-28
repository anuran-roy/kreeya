import fs from 'node:fs/promises'
import path from 'node:path'
import { runHardenedGit, runHardenedWorktreeGit } from '@kreeya/workspace'

const SENSITIVE_FILE_PATTERNS: RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)[^/]*$/i,
  /(^|\/)(\.npmrc|\.pypirc|\.netrc)$/i,
  /(^|\/).*?(secret|credential|credentials|token|apikey|api_key).*$/i,
]

export function isSensitivePath(file: string): boolean {
  const norm = file.replace(/\\/g, '/')
  return SENSITIVE_FILE_PATTERNS.some((re) => re.test(norm))
}

/** Max commits rendered in the push preview; the rest are summarised as "...and N more". */
export const PUSH_PREVIEW_COMMIT_CAP = 50

export function stripRemoteCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  try {
    const u = new URL(trimmed)
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
    }
    return u.toString()
  } catch {
    // Handle SCP-style git URLs or plain paths; strip any inline user:pass@ in scheme URLs
    return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, '$1')
  }
}

export interface PushPreview {
  remoteName: string
  sanitizedRemoteUrl: string
  sourceBranch: string
  targetBranch: string
  /** `<short-sha> <subject>` for commits that will be sent, newest first (capped for display). */
  commits: string[]
  /** Total number of commits that will be sent (may exceed `commits.length`). */
  commitCount: number
  changedFiles: string[]
  warnings: string[]
  diverged: boolean
  divergedMessage?: string
}

async function readWorktreeIncludeEntries(repoRoot: string): Promise<Set<string>> {
  const raw = await fs.readFile(path.join(repoRoot, '.worktreeinclude'), 'utf8').catch(() => '')
  const set = new Set<string>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    set.add(trimmed.replace(/\\/g, '/').replace(/^\.\//, ''))
  }
  return set
}

export async function preparePushPreview(opts: {
  repoRoot: string
  worktreePath: string
  worktreeGitDir: string
  baseSha: string
  sourceBranch: string
  targetBranch: string
  remoteName?: string
}): Promise<PushPreview> {
  const remoteName = opts.remoteName ?? 'origin'

  let rawRemoteUrl: string
  try {
    const res = await runHardenedGit(opts.repoRoot, ['remote', 'get-url', remoteName])
    rawRemoteUrl = res.stdout.trim()
  } catch {
    throw new Error(`No git remote "${remoteName}" configured in "${opts.repoRoot}".`)
  }
  const sanitizedRemoteUrl = stripRemoteCredentials(rawRemoteUrl)

  const git = (args: string[]) =>
    runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, args)

  // Check if remote target branch exists and whether it has diverged (never force-push).
  let remoteTipSha: string | undefined
  let diverged = false
  let divergedMessage: string | undefined

  try {
    const targetRef = `refs/heads/${opts.targetBranch}`
    const { stdout: lsOut } = await git(['ls-remote', '--heads', remoteName, targetRef])
    // ls-remote patterns match ref suffixes; only accept the exact target ref.
    const remoteSha = lsOut
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .find(([, ref]) => ref === targetRef)?.[0]
    if (remoteSha && /^[0-9a-f]{40,64}$/i.test(remoteSha)) {
      await git(['fetch', '--no-tags', remoteName, targetRef])
      const isAncestor = await git(['merge-base', '--is-ancestor', remoteSha, 'HEAD'])
        .then(() => true)
        .catch(() => false)

      if (!isAncestor) {
        diverged = true
        divergedMessage = `Refused to push: remote branch ${remoteName}/${opts.targetBranch} (${remoteSha.slice(0, 8)}) has diverged from ${opts.sourceBranch}. Rebase or merge the remote changes first; Kreeya never force-pushes.`
      } else {
        remoteTipSha = remoteSha
      }
    }
  } catch {
    // Remote unreachable during preview: fall back to the conservative "not on any
    // remote-tracking ref" range below; the push itself will surface the real error.
  }

  const range = await resolvePushRange(git, remoteName, remoteTipSha)

  const commitCount = Number.parseInt(
    (await git(['rev-list', '--count', ...range.revArgs]).catch(() => ({ stdout: '0' }))).stdout.trim(),
    10,
  ) || 0

  const { stdout: logOut } = await git([
    'log',
    `--max-count=${PUSH_PREVIEW_COMMIT_CAP}`,
    '--format=%h %s',
    ...range.revArgs,
  ]).catch(() => ({ stdout: '' }))
  const commits = logOut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  const filesArgs = range.filesBase
    ? ['diff', '--name-only', '--no-renames', range.filesBase, 'HEAD']
    : ['ls-tree', '-r', '--name-only', 'HEAD']
  const { stdout: filesOut } = commitCount > 0
    ? await git(filesArgs).catch(() => ({ stdout: '' }))
    : { stdout: '' }
  const changedFiles = filesOut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  // Scan every path touched by every commit that will be sent, not just the net diff:
  // a secret added in one commit and deleted in a later one is still pushed in history.
  const touched = commitCount > 0 ? await collectTouchedPaths(git, range.revArgs) : new Map()
  const { stdout: headTreeOut } = await git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).catch(
    () => ({ stdout: '' }),
  )
  const presentAtHead = new Set(headTreeOut.split('\0').filter(Boolean))

  const worktreeIncludes = await readWorktreeIncludeEntries(opts.repoRoot)
  const warnings: string[] = []
  for (const [file, touch] of touched) {
    const norm = file.replace(/\\/g, '/')
    const reasons: string[] = []
    if (worktreeIncludes.has(norm)) {
      reasons.push('listed in .worktreeinclude')
    }
    if (isSensitivePath(norm)) {
      reasons.push('looks like a secret/env/key/credential file')
    }
    if (reasons.length === 0) continue
    let where: string
    if (touch.introducedBy) {
      where = `introduced in ${touch.introducedBy}`
      if (!presentAtHead.has(file)) {
        where += `; deleted later${touch.deletedBy ? ` in ${touch.deletedBy}` : ''} but still in pushed history`
      }
    } else {
      where = `deleted in ${touch.deletedBy ?? 'a pushed commit'}`
    }
    warnings.push(`⚠ WARNING: ${norm} (${reasons.join('; ')}; ${where})`)
  }

  return {
    remoteName,
    sanitizedRemoteUrl,
    sourceBranch: opts.sourceBranch,
    targetBranch: opts.targetBranch,
    commits,
    commitCount,
    changedFiles,
    warnings,
    diverged,
    divergedMessage,
  }
}

type GitRunner = (args: string[]) => Promise<{ stdout: string; stderr: string }>

/**
 * Determines exactly which commits `git push` will send:
 * - target branch exists on the remote: `<remoteTip>..HEAD`
 * - otherwise: `HEAD --not --remotes=<remote>` (everything not reachable from any
 *   remote-tracking ref of that remote; if it has none, all of HEAD's history).
 * `filesBase` is the commit the file list is diffed against (undefined = all files at HEAD).
 */
async function resolvePushRange(
  git: GitRunner,
  remoteName: string,
  remoteTipSha: string | undefined,
): Promise<{ revArgs: string[]; filesBase?: string }> {
  if (remoteTipSha) {
    return { revArgs: [`${remoteTipSha}..HEAD`], filesBase: remoteTipSha }
  }

  const revArgs = ['HEAD', '--not', `--remotes=${remoteName}`]
  const { stdout: refsOut } = await git([
    'for-each-ref',
    '--format=%(objectname)',
    `refs/remotes/${remoteName}/`,
  ]).catch(() => ({ stdout: '' }))
  const remoteTips = [...new Set(refsOut.split('\n').map((l) => l.trim()).filter(Boolean))]

  // Pick the merge-base with the remote that is closest to HEAD (fewest commits in between).
  let best: { sha: string; distance: number } | undefined
  for (const tip of remoteTips) {
    const mb = (await git(['merge-base', 'HEAD', tip]).catch(() => ({ stdout: '' }))).stdout.trim()
    if (!mb) continue
    const distance = Number.parseInt(
      (await git(['rev-list', '--count', `${mb}..HEAD`]).catch(() => ({ stdout: '' }))).stdout.trim(),
      10,
    )
    if (Number.isNaN(distance)) continue
    if (!best || distance < best.distance) best = { sha: mb, distance }
  }
  return { revArgs, filesBase: best?.sha }
}

interface PathTouch {
  /** Oldest pushed commit that added/modified the path (`<short-sha> <subject>`). */
  introducedBy?: string
  /** Newest pushed commit that deleted the path. */
  deletedBy?: string
}

async function collectTouchedPaths(git: GitRunner, revArgs: string[]): Promise<Map<string, PathTouch>> {
  const { stdout } = await git([
    'log',
    '-m',
    '--no-renames',
    '--name-status',
    '-z',
    '--format=%x01%h %s',
    ...revArgs,
  ]).catch(() => ({ stdout: '' }))

  const touched = new Map<string, PathTouch>()
  // git log is newest-first; walk oldest-first so the first add/modify wins as "introduced".
  const chunks = stdout.split('\x01').filter(Boolean).reverse()
  for (const chunk of chunks) {
    const headerEnd = chunk.indexOf('\0')
    const commit = (headerEnd === -1 ? chunk : chunk.slice(0, headerEnd)).trim()
    if (headerEnd === -1) continue
    const fields = chunk
      .slice(headerEnd + 1)
      .split('\0')
      .map((f) => f.replace(/^\n+/, ''))
      .filter(Boolean)
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const status = fields[i]!
      const file = fields[i + 1]!
      const entry = touched.get(file) ?? {}
      if (status.startsWith('D')) {
        entry.deletedBy = commit
      } else {
        entry.introducedBy ??= commit
      }
      touched.set(file, entry)
    }
  }
  return touched
}

export function formatPushPreview(preview: PushPreview): string {
  const lines = [
    `Push ${preview.sourceBranch} -> ${preview.remoteName}/${preview.targetBranch}`,
    `Remote: ${preview.sanitizedRemoteUrl}`,
    `Commits (${preview.commitCount}):`,
    ...(preview.commits.length > 0
      ? preview.commits.map((c) => `  ${c}`)
      : ['  (none)']),
    ...(preview.commitCount > preview.commits.length
      ? [`  ...and ${preview.commitCount - preview.commits.length} more`]
      : []),
    `Changed files (${preview.changedFiles.length}):`,
    ...(preview.changedFiles.length > 0
      ? preview.changedFiles.map((f) => `  ${f}`)
      : ['  (none)']),
  ]
  if (preview.warnings.length > 0) {
    lines.push('', ...preview.warnings)
  }
  return lines.join('\n')
}

export interface PushTargetChoice {
  /** Label shown in the TUI question dialog. */
  label: string
  /** Branch name pushed to on the remote. */
  branch: string
}

/**
 * Options offered by `/push` when no `--to` is given. The `--branch` base (if the session was
 * started with one) comes first, because that is almost always where the work belongs.
 */
export function buildPushTargetChoices(opts: {
  sessionBranch: string
  baseBranch?: string
}): PushTargetChoice[] {
  const choices: PushTargetChoice[] = []
  const base = opts.baseBranch?.trim()
  if (base && base !== opts.sessionBranch) {
    choices.push({ label: `${base} (from --branch)`, branch: base })
  }
  choices.push({ label: `${opts.sessionBranch} (session branch)`, branch: opts.sessionBranch })
  return choices
}

/**
 * Validates a push target before it is placed into a refspec. Rejects option-looking names and
 * anything git itself would not accept as a branch name (spaces, `:`, `..`, `~`, `^`, etc.).
 */
export async function validatePushTargetBranch(repoRoot: string, rawName: string): Promise<string> {
  const name = rawName.trim().replace(/^refs\/heads\//, '')
  if (!name) throw new Error('Branch name is empty.')
  if (name.startsWith('-')) throw new Error(`Invalid branch name "${name}".`)
  try {
    await runHardenedGit(repoRoot, ['check-ref-format', '--branch', name])
  } catch {
    throw new Error(`Invalid branch name "${name}".`)
  }
  return name
}

export async function executeHardenedPush(opts: {
  worktreePath: string
  worktreeGitDir: string
  sourceBranch: string
  targetBranch: string
  remoteName?: string
}): Promise<{ stdout: string; stderr: string }> {
  const remoteName = opts.remoteName ?? 'origin'
  // Never pass --force or --force-with-lease; uses hardened git flags & user's existing git credentials
  return runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, [
    'push',
    remoteName,
    `${opts.sourceBranch}:refs/heads/${opts.targetBranch}`,
  ])
}
