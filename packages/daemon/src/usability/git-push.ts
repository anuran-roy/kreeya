import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { HARDENED_GIT_FLAGS, runHardenedGit, runHardenedWorktreeGit } from '@kreeya/workspace'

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

/**
 * Output cap for the potentially huge preview calls (history-wide name-status log, ls-tree,
 * ls-remote). Exceeding it fails the preview; output is never truncated.
 */
export const PUSH_PREVIEW_MAX_OUTPUT = 64 * 1024 * 1024

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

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
  /**
   * Immutable commit `sourceBranch` resolved to when the preview was built. Everything in the
   * preview describes this commit, and `executeHardenedPush` pushes exactly this commit, so
   * commits made after the preview are never pushed unreviewed.
   */
  sourceSha: string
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

/**
 * Reads `.worktreeinclude`. Only "file does not exist" means "no entries"; any other error
 * (permissions, a directory in its place, I/O) propagates so the push preview fails closed
 * instead of silently dropping the warnings for files listed there.
 */
async function readWorktreeIncludeEntries(repoRoot: string): Promise<Set<string>> {
  let raw: string
  try {
    raw = await fs.readFile(path.join(repoRoot, '.worktreeinclude'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    raw = ''
  }
  const set = new Set<string>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    set.add(trimmed.replace(/\\/g, '/').replace(/^\.\//, ''))
  }
  return set
}

/**
 * Runs hardened, worktree-pinned git (same flags, `--git-dir/--work-tree` and
 * `GIT_CONFIG_NOSYSTEM` as `runHardenedWorktreeGit`) feeding `input` on stdin, so long
 * revision lists never hit argv-length limits. Rejects on a non-zero exit, on spawn errors,
 * and when stdout exceeds `maxBytes` (the child is killed; output is never truncated).
 */
export function runHardenedWorktreeGitWithStdin(
  worktreeGitDir: string,
  worktreePath: string,
  args: string[],
  input: string,
  maxBytes: number = PUSH_PREVIEW_MAX_OUTPUT,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'git',
      [...HARDENED_GIT_FLAGS, '--git-dir', worktreeGitDir, '--work-tree', worktreePath, ...args],
      {
        cwd: worktreePath,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    const label = `git ${args.join(' ')}`
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        child.kill('SIGKILL')
        fail(new Error(`${label}: output exceeded ${maxBytes} bytes`))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      // Keep only a bounded tail of stderr for the error message.
      stderr = (stderr + chunk.toString('utf8')).slice(-8192)
    })
    child.on('error', (err) => fail(err))
    child.on('close', (code, signal) => {
      if (settled) return
      if (code === 0) {
        settled = true
        resolve(Buffer.concat(chunks).toString('utf8'))
      } else {
        fail(
          new Error(
            `${label} failed (${code !== null ? `exit ${code}` : `signal ${signal}`})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
          ),
        )
      }
    })
    // If git exits before reading all input, the close handler reports the real failure.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

type GitRunner = (args: string[], maxBuffer?: number) => Promise<{ stdout: string; stderr: string }>
type GitStdinRunner = (args: string[], input: string) => Promise<string>

/** A push range expressed as revisions for `git rev-list --stdin` / `git log --stdin`. */
interface PushRange {
  sourceSha: string
  /** Commits whose history is already on the remote (fed as `^<sha>`). */
  exclude: string[]
  /** Commit the file list is diffed against (undefined = all files at `sourceSha`). */
  filesBase?: string
}

function rangeStdin(range: PushRange): string {
  return [range.sourceSha, ...range.exclude.map((sha) => `^${sha}`)].join('\n') + '\n'
}

function exitCodeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code
}

/** `git merge-base --is-ancestor`: exit 1 means "not an ancestor"; any other failure throws. */
async function isAncestor(git: GitRunner, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch (err) {
    if (exitCodeOf(err) === 1) return false
    throw err
  }
}

function parseCount(raw: string, what: string): number {
  const n = Number.parseInt(raw.trim(), 10)
  if (Number.isNaN(n)) throw new Error(`unexpected ${what} output ${JSON.stringify(raw.trim())}`)
  return n
}

function previewError(step: string, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  return new Error(`Cannot build a complete push preview (${step}): ${message.trim()}; refusing to push.`)
}

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw previewError(name, err)
  }
}

export async function preparePushPreview(opts: {
  repoRoot: string
  worktreePath: string
  worktreeGitDir: string
  baseSha: string
  sourceBranch: string
  targetBranch: string
  remoteName?: string
  /** Files that were already dirty in the user's checkout when the session started. */
  userDirtyFiles?: string[]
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

  const git: GitRunner = (args, maxBuffer) =>
    runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, args, undefined, {
      maxBuffer,
    })
  const gitStdin: GitStdinRunner = (args, input) =>
    runHardenedWorktreeGitWithStdin(opts.worktreeGitDir, opts.worktreePath, args, input)

  // Resolve the source branch ONCE to an immutable commit. Everything below (and the push
  // itself) uses this sha, never the moving branch name or HEAD.
  const sourceRef = opts.sourceBranch.startsWith('refs/')
    ? opts.sourceBranch
    : `refs/heads/${opts.sourceBranch}`
  const sourceSha = await step('resolve source branch', async () => {
    const { stdout } = await git(['rev-parse', '--verify', '--quiet', `${sourceRef}^{commit}`])
    const sha = stdout.trim()
    if (!SHA_RE.test(sha)) throw new Error(`could not resolve ${opts.sourceBranch} to a commit`)
    return sha
  })

  // The remote's CURRENT refs (never the possibly stale local remote-tracking refs).
  const remoteRefs = await step('ls-remote', async () =>
    parseLsRemote((await git(['ls-remote', remoteName], PUSH_PREVIEW_MAX_OUTPUT)).stdout),
  )

  // Check whether the target branch exists and whether it has diverged (never force-push).
  const targetRef = `refs/heads/${opts.targetBranch}`
  const remoteTargetSha = remoteRefs.get(targetRef)
  let remoteTipSha: string | undefined
  let diverged = false
  let divergedMessage: string | undefined
  if (remoteTargetSha) {
    await step('fetch target branch', () => git(['fetch', '--no-tags', remoteName, targetRef]))
    const ancestor = await step('merge-base --is-ancestor', () =>
      isAncestor(git, remoteTargetSha, sourceSha),
    )
    if (!ancestor) {
      diverged = true
      divergedMessage = `Refused to push: remote branch ${remoteName}/${opts.targetBranch} (${remoteTargetSha.slice(0, 8)}) has diverged from ${opts.sourceBranch}. Rebase or merge the remote changes first; Kreeya never force-pushes.`
    } else {
      remoteTipSha = remoteTargetSha
    }
  }

  const range = await step('resolve push range', () =>
    resolvePushRange(git, gitStdin, sourceSha, remoteRefs, remoteTipSha),
  )
  const revInput = rangeStdin(range)

  const commitCount = await step('rev-list --count', async () =>
    parseCount(await gitStdin(['rev-list', '--count', '--stdin'], revInput), 'rev-list --count'),
  )

  const commits = await step('log', async () =>
    (
      await gitStdin(
        ['log', `--max-count=${PUSH_PREVIEW_COMMIT_CAP}`, '--format=%h %s', '--stdin'],
        revInput,
      )
    )
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  )

  const changedFiles =
    commitCount > 0
      ? await step(range.filesBase ? 'diff' : 'ls-tree', async () => {
          const args = range.filesBase
            ? ['diff', '--name-only', '--no-renames', '-z', range.filesBase, sourceSha]
            : ['ls-tree', '-r', '-z', '--name-only', sourceSha]
          return (await git(args, PUSH_PREVIEW_MAX_OUTPUT)).stdout.split('\0').filter(Boolean)
        })
      : []

  // Scan every path touched by every commit that will be sent, not just the net diff:
  // a secret added in one commit and deleted in a later one is still pushed in history.
  const touched =
    commitCount > 0
      ? await step('collect touched paths', () => collectTouchedPaths(gitStdin, revInput))
      : new Map<string, PathTouch>()
  const presentAtSource = await step('ls-tree source', async () =>
    new Set(
      (await git(['ls-tree', '-r', '-z', '--name-only', sourceSha], PUSH_PREVIEW_MAX_OUTPUT)).stdout
        .split('\0')
        .filter(Boolean),
    ),
  )

  const worktreeIncludes = await step('read .worktreeinclude', () =>
    readWorktreeIncludeEntries(opts.repoRoot),
  )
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
      if (!presentAtSource.has(file)) {
        where += `; deleted later${touch.deletedBy ? ` in ${touch.deletedBy}` : ''} but still in pushed history`
      }
    } else {
      where = `deleted in ${touch.deletedBy ?? 'a pushed commit'}`
    }
    warnings.push(`⚠ WARNING: ${norm} (${reasons.join('; ')}; ${where})`)
  }

  const userDirty = new Set(
    (opts.userDirtyFiles ?? []).map((file) => file.replace(/\\/g, '/')),
  )
  if (userDirty.size > 0) {
    for (const file of touched.keys()) {
      const norm = file.replace(/\\/g, '/')
      if (userDirty.has(norm)) {
        warnings.push(
          `⚠ WARNING: ${norm} was already modified in your working tree; this push includes your edits to it.`,
        )
      }
    }
  }

  return {
    remoteName,
    sanitizedRemoteUrl,
    sourceBranch: opts.sourceBranch,
    sourceSha,
    targetBranch: opts.targetBranch,
    commits,
    commitCount,
    changedFiles,
    warnings,
    diverged,
    divergedMessage,
  }
}

/**
 * Parses `git ls-remote <remote>` into ref -> sha. For annotated tags the peeled `^{}` entry
 * (the commit the tag points at) replaces the tag object's sha.
 */
function parseLsRemote(stdout: string): Map<string, string> {
  const refs = new Map<string, string>()
  const peeled = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    const tab = line.indexOf('\t')
    if (tab === -1) throw new Error(`malformed ls-remote line ${JSON.stringify(line)}`)
    const sha = line.slice(0, tab).trim()
    const ref = line.slice(tab + 1).trim()
    if (!SHA_RE.test(sha)) throw new Error(`malformed ls-remote line ${JSON.stringify(line)}`)
    if (ref.endsWith('^{}')) peeled.set(ref.slice(0, -3), sha)
    else refs.set(ref, sha)
  }
  for (const [ref, sha] of peeled) refs.set(ref, sha)
  return refs
}

/**
 * Keeps only the shas that name commits present locally, via one `git cat-file --batch-check`
 * process (not one per ref). Returns the resolved commit shas, de-duplicated.
 */
async function filterLocalCommits(gitStdin: GitStdinRunner, shas: string[]): Promise<Set<string>> {
  const unique = [...new Set(shas)]
  const present = new Set<string>()
  if (unique.length === 0) return present
  const out = await gitStdin(
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    unique.map((sha) => `${sha}^{commit}`).join('\n') + '\n',
  )
  const lines = out.split('\n').filter(Boolean)
  if (lines.length !== unique.length) {
    throw new Error(`cat-file --batch-check returned ${lines.length} lines for ${unique.length} objects`)
  }
  for (const line of lines) {
    const [sha, type] = line.trim().split(' ')
    // Unknown objects come back as "<input> missing"; ignore them (see resolvePushRange).
    if (type === 'commit' && sha && SHA_RE.test(sha)) present.add(sha)
  }
  return present
}

/**
 * Determines which commits `git push` will send:
 * - target branch exists on the remote (and is an ancestor): `<remoteTip>..<sourceSha>`
 * - otherwise: `<sourceSha> --not <every commit the remote CURRENTLY advertises>` (from
 *   `ls-remote`, never local remote-tracking refs, which can be stale after the remote
 *   deleted or rewound a branch). If the remote has no refs, that is all of sourceSha's history.
 *
 * Remote shas that are not present locally are ignored. That can only make the range a
 * superset of what is actually transferred (we may list commits the remote already has),
 * never a subset, which is the safe direction for review and the secret scan.
 *
 * `filesBase` is the merge-base, over the remote's current branch heads, closest to
 * `sourceSha` (undefined: list every file at sourceSha).
 */
async function resolvePushRange(
  git: GitRunner,
  gitStdin: GitStdinRunner,
  sourceSha: string,
  remoteRefs: Map<string, string>,
  remoteTipSha: string | undefined,
): Promise<PushRange> {
  if (remoteTipSha) {
    return { sourceSha, exclude: [remoteTipSha], filesBase: remoteTipSha }
  }

  const localRemoteCommits = await filterLocalCommits(gitStdin, [...remoteRefs.values()])
  const exclude = [...localRemoteCommits]

  const headTips = new Set<string>()
  for (const [ref, sha] of remoteRefs) {
    if (ref.startsWith('refs/heads/') && localRemoteCommits.has(sha)) headTips.add(sha)
  }

  // Pick the merge-base with the remote's branches that is closest to sourceSha.
  let best: { sha: string; distance: number } | undefined
  for (const tip of headTips) {
    let mb: string
    try {
      mb = (await git(['merge-base', sourceSha, tip])).stdout.trim()
    } catch (err) {
      // Exit 1 = no common ancestor; anything else is a real failure.
      if (exitCodeOf(err) === 1) continue
      throw err
    }
    if (!SHA_RE.test(mb)) throw new Error(`unexpected merge-base output ${JSON.stringify(mb)}`)
    const distance = parseCount(
      (await git(['rev-list', '--count', `${mb}..${sourceSha}`])).stdout,
      'rev-list --count',
    )
    if (!best || distance < best.distance) best = { sha: mb, distance }
  }
  return { sourceSha, exclude, filesBase: best?.sha }
}

interface PathTouch {
  /** Oldest pushed commit that added/modified the path (`<short-sha> <subject>`). */
  introducedBy?: string
  /** Newest pushed commit that deleted the path. */
  deletedBy?: string
}

async function collectTouchedPaths(
  gitStdin: GitStdinRunner,
  revInput: string,
): Promise<Map<string, PathTouch>> {
  const stdout = await gitStdin(
    ['log', '-m', '--no-renames', '--name-status', '-z', '--format=%x01%h %s', '--stdin'],
    revInput,
  )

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

/** Short form of a commit sha used in previews and approval prompts. */
export function shortSha(sha: string): string {
  return sha.slice(0, 12)
}

export function formatPushPreview(preview: PushPreview): string {
  const lines = [
    `Push ${preview.sourceBranch} @ ${shortSha(preview.sourceSha)} -> ${preview.remoteName}/${preview.targetBranch}`,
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

/**
 * Pushes exactly the reviewed commit (`sourceSha` from `preparePushPreview`), never the branch
 * name, so commits added after the preview cannot slip in. Never uses --force or
 * --force-with-lease; uses hardened git flags and the user's existing git credentials.
 */
export async function executeHardenedPush(opts: {
  worktreePath: string
  worktreeGitDir: string
  sourceSha: string
  targetBranch: string
  remoteName?: string
}): Promise<{ stdout: string; stderr: string }> {
  const remoteName = opts.remoteName ?? 'origin'
  if (!SHA_RE.test(opts.sourceSha ?? '')) {
    throw new Error('Refusing to push: a full reviewed commit sha (sourceSha) is required.')
  }
  return runHardenedWorktreeGit(opts.worktreeGitDir, opts.worktreePath, [
    'push',
    remoteName,
    `${opts.sourceSha}:refs/heads/${opts.targetBranch}`,
  ])
}
