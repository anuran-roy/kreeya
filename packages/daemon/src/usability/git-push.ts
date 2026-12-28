import fs from 'node:fs/promises'
import path from 'node:path'
import { runHardenedGit, runHardenedWorktreeGit } from '@kreeya/workspace'

const SENSITIVE_FILE_PATTERNS: RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/i,
  /(^|\/)(\.npmrc|\.pypirc|\.netrc)$/i,
  /(^|\/).*?(secret|credential|credentials|token|apikey|api_key).*$/i,
]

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
  commits: string[]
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

  // Check if remote target branch exists and whether it has diverged (never force-push)
  let compareBase = opts.baseSha
  let diverged = false
  let divergedMessage: string | undefined

  try {
    const { stdout: lsOut } = await runHardenedWorktreeGit(
      opts.worktreeGitDir,
      opts.worktreePath,
      ['ls-remote', '--heads', remoteName, opts.targetBranch],
    )
    const remoteSha = lsOut.trim().split(/\s+/)[0]
    if (remoteSha && /^[0-9a-f]{40}$/i.test(remoteSha)) {
      await runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, [
        'fetch',
        '--no-tags',
        remoteName,
        `refs/heads/${opts.targetBranch}`,
      ])
      const isAncestor = await runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, [
        'merge-base',
        '--is-ancestor',
        'FETCH_HEAD',
        'HEAD',
      ])
        .then(() => true)
        .catch(() => false)

      if (!isAncestor) {
        diverged = true
        divergedMessage = `Refused to push: remote branch ${remoteName}/${opts.targetBranch} (${remoteSha.slice(0, 8)}) has diverged from ${opts.sourceBranch}. Rebase or merge the remote changes first; Kreeya never force-pushes.`
      } else {
        compareBase = 'FETCH_HEAD'
      }
    }
  } catch {
    // If remote is unreachable during preview, let push surface the real error or fall back to baseSha
  }

  const { stdout: logOut } = await runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, [
    'log',
    '--oneline',
    `${compareBase}..HEAD`,
  ]).catch(() => ({ stdout: '' }))
  const commits = logOut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  const { stdout: filesOut } = await runHardenedWorktreeGit(
    opts.worktreeGitDir,
    opts.worktreePath,
    ['diff', '--name-only', `${compareBase}..HEAD`],
  ).catch(() => ({ stdout: '' }))
  const changedFiles = filesOut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  const worktreeIncludes = await readWorktreeIncludeEntries(opts.repoRoot)
  const warnings: string[] = []
  for (const file of changedFiles) {
    const norm = file.replace(/\\/g, '/')
    const reasons: string[] = []
    if (worktreeIncludes.has(norm)) {
      reasons.push('listed in .worktreeinclude')
    }
    if (SENSITIVE_FILE_PATTERNS.some((re) => re.test(norm))) {
      reasons.push('looks like a secret/env/key/credential file')
    }
    if (reasons.length > 0) {
      warnings.push(`⚠ WARNING: ${norm} (${reasons.join('; ')})`)
    }
  }

  return {
    remoteName,
    sanitizedRemoteUrl,
    sourceBranch: opts.sourceBranch,
    targetBranch: opts.targetBranch,
    commits,
    changedFiles,
    warnings,
    diverged,
    divergedMessage,
  }
}

export function formatPushPreview(preview: PushPreview): string {
  const lines = [
    `Push ${preview.sourceBranch} -> ${preview.remoteName}/${preview.targetBranch}`,
    `Remote: ${preview.sanitizedRemoteUrl}`,
    `Commits (${preview.commits.length}):`,
    ...(preview.commits.length > 0
      ? preview.commits.map((c) => `  ${c}`)
      : ['  (none)']),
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
