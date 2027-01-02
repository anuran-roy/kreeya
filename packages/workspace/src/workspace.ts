import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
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

export interface HardenedGitOptions {
  /**
   * Max bytes of stdout/stderr (default 10 MB). Exceeding it rejects the call (the
   * child is killed); output is never silently truncated.
   */
  maxBuffer?: number
}

const DEFAULT_GIT_MAX_BUFFER = 10 * 1024 * 1024

export async function runHardenedGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  opts?: HardenedGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    },
    maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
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
  opts?: HardenedGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  return runHardenedGit(
    worktreePath,
    ['--git-dir', worktreeGitDir, '--work-tree', worktreePath, ...args],
    env,
    opts,
  )
}

export async function runHardenedGitBuffer(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const { stdout, stderr } = await execFileAsync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    },
    encoding: 'buffer',
    maxBuffer: 25 * 1024 * 1024,
  })
  return { stdout, stderr }
}

export async function runHardenedWorktreeGitBuffer(
  worktreeGitDir: string,
  worktreePath: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return runHardenedGitBuffer(
    worktreePath,
    ['--git-dir', worktreeGitDir, '--work-tree', worktreePath, ...args],
    env,
  )
}

/**
 * Repo-relative skill directories. They are kept OUT of every model-writable worktree
 * (tracked entries are marked skip-worktree and removed from disk) because Linux Landlock
 * cannot deny a sub-path of an allowed directory. Skills are discovered from a host-owned
 * view materialized from git objects instead (see `materializeSkillView`).
 */
export const SKILL_DIR_RELPATHS = ['.kreeya/skills', '.agents/skills'] as const

/** Pathspecs excluding the skill directories, for host-side git index/checkout operations. */
export const SKILL_EXCLUDE_PATHSPECS: string[] = SKILL_DIR_RELPATHS.map((p) => `:(exclude)${p}`)

export function isSkillDirPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  return SKILL_DIR_RELPATHS.some((p) => norm === p || norm.startsWith(`${p}/`))
}

function isInsideOrEqualPath(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

type NoFollowStat =
  | { kind: 'missing' }
  /** A parent component is a symlink or not a directory: the path is NOT a real skill dir. */
  | { kind: 'parent-not-dir' }
  | { kind: 'present'; stat: import('node:fs').Stats }

/**
 * `lstat` of `root/rel` that never follows a symlink in any parent component. `fs.lstat` only
 * refuses to follow the LAST component, so `.kreeya -> elsewhere` would otherwise make
 * `.kreeya/skills` resolve (and be deleted) somewhere else entirely.
 */
async function lstatNoFollow(root: string, rel: string): Promise<NoFollowStat> {
  const parts = rel.split('/').filter(Boolean)
  let cur = root
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!)
    let st: import('node:fs').Stats
    try {
      st = await fs.lstat(cur)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
      throw err
    }
    if (i === parts.length - 1) return { kind: 'present', stat: st }
    if (st.isSymbolicLink() || !st.isDirectory()) return { kind: 'parent-not-dir' }
  }
  return { kind: 'missing' }
}

/**
 * Absolute paths of skill directories that are really present (no symlinked parents) inside
 * `worktreePath`. Used both when hiding them and as the sandbox's fail-closed guard.
 */
export async function presentSkillDirs(worktreePath: string): Promise<string[]> {
  const present: string[] = []
  for (const rel of SKILL_DIR_RELPATHS) {
    if ((await lstatNoFollow(worktreePath, rel)).kind === 'present') {
      present.push(path.join(worktreePath, rel))
    }
  }
  return present
}

async function gitBlobHash(algo: string, content: Buffer): Promise<string> {
  return crypto
    .createHash(algo)
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest('hex')
}

/**
 * True only if everything on disk under `relRoot` is byte-identical to the tracked index entry
 * (same path, same type, same blob hash). Untracked, modified, or special files => false.
 * Never follows symlinks. Tracked files missing on disk are fine (nothing to lose).
 */
async function skillDirMatchesIndex(
  worktreePath: string,
  relRoot: string,
  index: Map<string, { mode: string; sha: string }>,
  objectAlgo: string | null,
): Promise<boolean> {
  if (!objectAlgo) return false
  const walk = async (rel: string): Promise<boolean> => {
    const abs = path.join(worktreePath, rel)
    const st = await fs.lstat(abs)
    if (st.isDirectory()) {
      for (const name of await fs.readdir(abs)) {
        if (!(await walk(`${rel}/${name}`))) return false
      }
      return true
    }
    const tracked = index.get(rel)
    if (!tracked) return false
    if (st.isSymbolicLink()) {
      if (tracked.mode !== '120000') return false
      const target = Buffer.from(await fs.readlink(abs), 'utf8')
      return (await gitBlobHash(objectAlgo, target)) === tracked.sha
    }
    if (!st.isFile() || (tracked.mode !== '100644' && tracked.mode !== '100755')) return false
    return (await gitBlobHash(objectAlgo, await fs.readFile(abs))) === tracked.sha
  }
  return walk(relRoot)
}

async function moveAside(src: string, dst: string): Promise<void> {
  await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 })
  try {
    await fs.rename(src, dst)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: true })
    await fs.rm(src, { recursive: true, force: true })
  }
}

export interface HideSkillDirsResult {
  /** Skill dirs whose contents differed from git and were moved to `backupRoot` (absolute). */
  backedUp: Array<{ from: string; to: string }>
}

/**
 * Marks every tracked file under the skill directories skip-worktree (so git status/add/commit
 * treat them as unchanged and they stay in history and pushes) and removes the directories from
 * the worktree, so no sandboxed process can read them. Idempotent; safe on resume.
 *
 * - Never follows a symlink in a parent component (`.kreeya -> x` leaves `x/skills` alone).
 * - Never silently deletes edits: if anything on disk differs from the tracked content
 *   (modified or untracked files), the directory is MOVED to `backupRoot` and reported.
 * - Fails closed: git errors propagate instead of being treated as "nothing tracked".
 */
export async function hideSkillDirsInWorktree(
  worktreeGitDir: string,
  worktreePath: string,
  backupRoot: string,
): Promise<HideSkillDirsResult> {
  const git = (args: string[]) => runHardenedWorktreeGit(worktreeGitDir, worktreePath, args)
  const { stdout } = await git(['ls-files', '-s', '-z', '--', ...SKILL_DIR_RELPATHS])
  const index = new Map<string, { mode: string; sha: string }>()
  for (const record of stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t')
    if (tab === -1) throw new Error(`Unexpected ls-files output: ${JSON.stringify(record)}`)
    const [mode, sha] = record.slice(0, tab).split(' ')
    if (!mode || !sha) throw new Error(`Unexpected ls-files output: ${JSON.stringify(record)}`)
    index.set(record.slice(tab + 1), { mode, sha })
  }
  const tracked = [...index.keys()]
  for (let i = 0; i < tracked.length; i += 200) {
    await git(['update-index', '--skip-worktree', '--', ...tracked.slice(i, i + 200)])
  }

  // Unknown object format => cannot prove contents are unchanged => back up instead of delete.
  const objectAlgo = await git(['rev-parse', '--show-object-format'])
    .then((r) => (r.stdout.trim() === 'sha256' ? 'sha256' : r.stdout.trim() === 'sha1' ? 'sha1' : null))
    .catch(() => null)

  const result: HideSkillDirsResult = { backedUp: [] }
  for (const rel of SKILL_DIR_RELPATHS) {
    const st = await lstatNoFollow(worktreePath, rel)
    // Missing, or reached through a symlinked/non-dir parent: not a skill dir of this worktree.
    if (st.kind !== 'present') continue
    const abs = path.join(worktreePath, rel)
    if (await skillDirMatchesIndex(worktreePath, rel, index, objectAlgo)) {
      // rm of the final component never follows it (a top-level link is removed as a link).
      await fs.rm(abs, { recursive: true, force: true })
    } else {
      const to = path.join(backupRoot, rel)
      await moveAside(abs, to)
      result.backedUp.push({ from: abs, to })
    }
  }
  return result
}

const skillViewLocks = new Map<string, Promise<unknown>>()

/**
 * Serializes work on one skill view: in-process (promise chain) and across processes
 * (exclusive `<viewRoot>.lock` file, stale after 60 s).
 */
async function withSkillViewLock<T>(viewRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(viewRoot)
  const prev = skillViewLocks.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(async () => {
    const lockPath = `${key}.lock`
    await fs.mkdir(path.dirname(key), { recursive: true, mode: 0o700 })
    const deadline = Date.now() + 30_000
    for (;;) {
      try {
        const fh = await fs.open(lockPath, 'wx', 0o600)
        await fh.writeFile(String(process.pid))
        await fh.close()
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        const st = await fs.stat(lockPath).catch(() => null)
        if (st && Date.now() - st.mtimeMs > 60_000) {
          await fs.rm(lockPath, { force: true })
          continue
        }
        if (Date.now() > deadline) throw new Error(`Timed out waiting for skill view lock ${lockPath}`)
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    try {
      return await fn()
    } finally {
      await fs.rm(lockPath, { force: true }).catch(() => {})
    }
  })
  skillViewLocks.set(key, run)
  try {
    return await run
  } finally {
    if (skillViewLocks.get(key) === run) skillViewLocks.delete(key)
  }
}

/**
 * Writes the skill directories of `ref` (from git objects, never the worktree) into a
 * host-owned directory outside every sandbox grant, preserving the repo-relative layout so
 * relative symlinks such as `.kreeya/skills/x -> ../../.agents/skills/x` keep resolving.
 *
 * - Fails closed: any git or filesystem error propagates (callers must not hide the skill dirs
 *   from the worktree unless this succeeded).
 * - Safe under concurrent provisioning of the same session: serialized by a lock; if the view
 *   already matches `ref` it is left untouched (readers never see it disappear); otherwise a
 *   complete new view is built in a temp dir and swapped in.
 */
export async function materializeSkillView(
  worktreeGitDir: string,
  worktreePath: string,
  viewRoot: string,
  ref = 'HEAD',
): Promise<void> {
  const { stdout } = await runHardenedWorktreeGit(
    worktreeGitDir,
    worktreePath,
    ['ls-tree', '-r', '-z', '--full-tree', ref, '--', ...SKILL_DIR_RELPATHS],
    undefined,
    { maxBuffer: 64 * 1024 * 1024 },
  )
  const records = stdout.split('\0').filter(Boolean)
  const manifest = records.join('\n')
  const manifestPath = `${viewRoot}.manifest`

  await withSkillViewLock(viewRoot, async () => {
    const currentManifest = await fs.readFile(manifestPath, 'utf8').catch(() => null)
    const viewExists = await fs
      .lstat(viewRoot)
      .then((st) => st.isDirectory())
      .catch(() => false)
    if (viewExists && currentManifest === manifest) return

    const suffix = crypto.randomUUID().slice(0, 8)
    const tmpRoot = `${viewRoot}.tmp-${suffix}`
    await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 })
    try {
      const realTmp = await fs.realpath(tmpRoot)
      for (const record of records) {
        const tab = record.indexOf('\t')
        if (tab === -1) throw new Error(`Unexpected ls-tree output: ${JSON.stringify(record)}`)
        const [mode, type, sha] = record.slice(0, tab).split(' ')
        const rel = record.slice(tab + 1)
        if (type === 'commit') continue // submodule gitlink: no content to materialize
        if (type !== 'blob' || !sha || !isSkillDirPath(rel)) {
          throw new Error(`Unexpected ls-tree entry: ${JSON.stringify(record)}`)
        }
        if (rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
          throw new Error(`Refusing unsafe skill path ${JSON.stringify(rel)}`)
        }
        const dst = path.join(realTmp, rel)
        await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 })
        const realDir = await fs.realpath(path.dirname(dst))
        if (!isInsideOrEqualPath(realDir, realTmp)) {
          throw new Error(`Skill path escapes the view: ${JSON.stringify(rel)}`)
        }
        const { stdout: blob } = await runHardenedWorktreeGitBuffer(worktreeGitDir, worktreePath, [
          'cat-file',
          'blob',
          sha,
        ])
        if (mode === '120000') {
          await fs.symlink(blob.toString('utf8'), dst)
        } else {
          await fs.writeFile(dst, blob, { mode: mode === '100755' ? 0o700 : 0o600, flag: 'wx' })
        }
      }

      // Invalidate the manifest first so a crash mid-swap forces a rebuild next time.
      await fs.rm(manifestPath, { force: true })
      const oldRoot = `${viewRoot}.old-${suffix}`
      if (viewExists) await fs.rename(viewRoot, oldRoot)
      await fs.rename(tmpRoot, viewRoot)
      if (viewExists) await fs.rm(oldRoot, { recursive: true, force: true }).catch(() => {})
      const manifestTmp = `${manifestPath}.tmp-${suffix}`
      await fs.writeFile(manifestTmp, manifest, { mode: 0o600 })
      await fs.rename(manifestTmp, manifestPath)
    } catch (err) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
      throw err
    }
  })
}

/** Removes a skill view and its sibling manifest/lock/temp entries. */
export async function removeSkillView(viewRoot: string): Promise<void> {
  const dir = path.dirname(viewRoot)
  const base = path.basename(viewRoot)
  const entries = await fs.readdir(dir).catch(() => [] as string[])
  for (const name of entries) {
    if (name === base || name.startsWith(`${base}.`)) {
      await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * Formats user-facing startup warnings for files in the host repo that could not be copied
 * into the session worktree (nested git repos, escaping symlinks, blocked git control files).
 */
export function formatUncommittedCopyWarnings(warnings?: string[]): string | null {
  if (!warnings || warnings.length === 0) return null
  const lines = warnings.map((w) => `  - ${w}`)
  return `[workspace] Some uncommitted files were skipped when provisioning this session:\n${lines.join('\n')}`
}

interface LastApplyEntry {
  sha256: string
  size: number
  executable: boolean
  isSymlink?: boolean
  linkTarget?: string
}

interface LastApplyManifest {
  version: 1
  files: Record<string, LastApplyEntry>
}

async function readLastApplyManifest(filePath?: string): Promise<LastApplyManifest> {
  if (!filePath) return { version: 1, files: {} }
  const raw = await fs.readFile(filePath, 'utf8').catch(() => null)
  if (!raw) return { version: 1, files: {} }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 &&
      typeof (parsed as { files?: unknown }).files === 'object' &&
      (parsed as { files?: unknown }).files !== null
    ) {
      return parsed as LastApplyManifest
    }
  } catch {
    // Ignore malformed manifest; treat as empty.
  }
  return { version: 1, files: {} }
}

async function writeLastApplyManifest(filePath: string, manifest: LastApplyManifest): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  await fs.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  await fs.rename(tmp, filePath)
}

/**
 * Recursively discovers nested git repositories (any subdirectory containing a `.git` file
 * or directory) inside `rootDir`, skipping root `.git`, `node_modules`, and skill dirs.
 * Never follows symlinks.
 */
async function findNestedGitRepos(rootDir: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (isSkillDirPath(rel)) continue
      const full = path.join(dir, entry.name)
      const hasGit = await fs
        .lstat(path.join(full, '.git'))
        .then(() => true)
        .catch(() => false)
      if (hasGit) {
        found.push(rel)
        continue
      }
      await walk(full, rel)
    }
  }
  await walk(rootDir, '')
  return found.sort()
}

function spawnHardenedGitStdout(
  cwd: string,
  worktreeGitDir: string | undefined,
  args: string[],
  env?: NodeJS.ProcessEnv,
) {
  const fullArgs = worktreeGitDir
    ? [...HARDENED_GIT_FLAGS, '--git-dir', worktreeGitDir, '--work-tree', cwd, ...args]
    : [...HARDENED_GIT_FLAGS, ...args]
  return spawn('git', fullArgs, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256')
  let size = 0
  const stream = fsSync.createReadStream(filePath)
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    hash.update(buf)
  }
  return { sha256: hash.digest('hex'), size }
}

async function hashGitObjectSha256(
  cwd: string,
  worktreeGitDir: string | undefined,
  revSpec: string,
): Promise<{ sha256: string; size: number }> {
  const child = spawnHardenedGitStdout(cwd, worktreeGitDir, ['cat-file', 'blob', revSpec])
  const hash = crypto.createHash('sha256')
  let size = 0
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString('utf8')
  })
  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  for await (const chunk of child.stdout) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    hash.update(buf)
  }
  const code = await exitPromise
  if (code !== 0) {
    throw new Error(`git cat-file blob ${revSpec} failed (exit ${String(code)}): ${stderr.trim()}`)
  }
  return { sha256: hash.digest('hex'), size }
}

async function streamGitObjectToFile(
  cwd: string,
  worktreeGitDir: string | undefined,
  revSpec: string,
  destPath: string,
): Promise<void> {
  await fs.mkdir(path.dirname(destPath), { recursive: true })
  const child = spawnHardenedGitStdout(cwd, worktreeGitDir, ['cat-file', 'blob', revSpec])
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString('utf8')
  })
  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  await pipeline(child.stdout, fsSync.createWriteStream(destPath))
  const code = await exitPromise
  if (code !== 0) {
    await fs.rm(destPath, { force: true }).catch(() => {})
    throw new Error(`git cat-file blob ${revSpec} failed (exit ${String(code)}): ${stderr.trim()}`)
  }
}

async function readSmallGitObjectText(
  cwd: string,
  worktreeGitDir: string | undefined,
  revSpec: string,
): Promise<string> {
  const { stdout } = worktreeGitDir
    ? await runHardenedWorktreeGitBuffer(worktreeGitDir, cwd, ['cat-file', 'blob', revSpec])
    : await runHardenedGitBuffer(cwd, ['cat-file', 'blob', revSpec])
  return stdout.toString('utf8')
}

async function isSymlinkTargetInsideRoot(
  rel: string,
  linkTarget: string,
  rootDir: string,
  rootReal: string,
): Promise<boolean> {
  const linkDir = path.dirname(path.resolve(rootDir, rel))
  const resolved = path.resolve(linkDir, linkTarget)
  if (!isInsideOrEqualPath(resolved, path.resolve(rootDir)) && !isInsideOrEqualPath(resolved, rootReal)) {
    return false
  }
  // If the target or its parent already exists on disk, verify realpath stays inside rootReal.
  let probe = resolved
  while (true) {
    const real = await fs.realpath(probe).catch(() => null)
    if (real) {
      return isInsideOrEqualPath(real, rootReal)
    }
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return true
}

export interface ApplyWorktreeChangesResult {
  appliedFiles: string[]
  deletedFiles: string[]
  skippedFiles: string[]
  conflicts: string[]
  /** Non-fatal warnings naming files that could not be copied (e.g. blocked git control files, nested git repos, escaping symlinks). */
  warnings?: string[]
  /** Host directory under `~/.kreeya` where overwritten/deleted files were backed up before modification. */
  backupDir?: string
}

/**
 * Single shared, atomic implementation for applying tracked changes (including 3-way merges
 * and newly committed files) and non-conflicting untracked files from a source worktree
 * into a target git directory.
 *
 * Uses streaming git-object/file helpers (never buffers large files in memory), preserves
 * executable bits and in-repo symlinks, and aborts atomically on any conflict.
 */
export async function applyWorktreeChanges(opts: {
  sourceWorktreePath: string
  sourceWorktreeGitDir?: string
  baseSha?: string
  targetDir: string
  targetGitDir?: string
  scratchDir: string
  patchPrefix?: string
  /** When true, skip blocked git control files (.git, .gitattributes, .gitmodules) instead of reporting conflicts. */
  skipBlockedControlFiles?: boolean
  /** When true, skip per-file problems (escaping symlinks, unreadable files, etc.) with warnings instead of aborting. */
  skipProblemFiles?: boolean
  /** When set, back up any existing file in `targetDir` before overwriting or deleting it. */
  backupRootDir?: string
  /** Optional path to a per-session manifest recording what the last `/apply` wrote. */
  applyStatePath?: string
}): Promise<ApplyWorktreeChangesResult> {
  const appliedFiles: string[] = []
  const deletedFiles: string[] = []
  const skippedFiles: string[] = []
  const conflicts: string[] = []
  const warnings: string[] = []

  const runSrcGit = (args: string[], env?: NodeJS.ProcessEnv) =>
    opts.sourceWorktreeGitDir
      ? runHardenedWorktreeGit(opts.sourceWorktreeGitDir, opts.sourceWorktreePath, args, env)
      : runHardenedGit(opts.sourceWorktreePath, args, env)

  const runTargetGit = (args: string[], env?: NodeJS.ProcessEnv) =>
    opts.targetGitDir
      ? runHardenedWorktreeGit(opts.targetGitDir, opts.targetDir, args, env)
      : runHardenedGit(opts.targetDir, args, env)

  const isBlockedControlFile = (rel: string): boolean => {
    const norm = rel.replace(/\\/g, '/')
    return (
      norm === '.git' ||
      norm.startsWith('.git/') ||
      norm === '.gitattributes' ||
      norm === '.gitmodules'
    )
  }

  const targetRootReal = await fs.realpath(opts.targetDir).catch(() => path.resolve(opts.targetDir))
  const sourceRootReal = await fs
    .realpath(opts.sourceWorktreePath)
    .catch(() => path.resolve(opts.sourceWorktreePath))

  /**
   * Rejects any relative path that escapes `opts.targetDir` or traverses an existing symlinked
   * parent component. When `allowLeafSymlink` is true, the leaf itself may be an existing symlink
   * (so updating/deleting a symlink works while symlinked parent directories remain blocked).
   */
  const checkSafeTargetPath = async (
    rel: string,
    allowLeafSymlink = false,
  ): Promise<string | null> => {
    const norm = rel.replace(/\\/g, '/')
    const segments = norm.split('/').filter(Boolean)
    if (path.isAbsolute(rel) || segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
      return `${rel} (path escapes ${opts.targetDir})`
    }
    const candidate = path.resolve(opts.targetDir, ...segments)
    const relFromRoot = path.relative(path.resolve(opts.targetDir), candidate)
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return `${rel} (path escapes ${opts.targetDir})`
    }
    let cur = path.resolve(opts.targetDir)
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx]!
      const isLeaf = idx === segments.length - 1
      cur = path.join(cur, seg)
      const lst = await fs.lstat(cur).catch(() => null)
      if (!lst) break
      if (lst.isSymbolicLink()) {
        if (isLeaf && allowLeafSymlink) break
        return `${rel} (traverses symlink at ${path.relative(opts.targetDir, cur)})`
      }
      const real = await fs.realpath(cur).catch(() => null)
      if (!real) continue
      const realRel = path.relative(targetRootReal, real)
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return `${rel} (resolves outside ${opts.targetDir})`
      }
    }
    return null
  }

  const isNodeModulesPath = (rel: string): boolean => {
    const norm = rel.replace(/\\/g, '/')
    return (
      norm === 'node_modules' ||
      norm.startsWith('node_modules/') ||
      norm.includes('/node_modules/') ||
      norm.endsWith('/node_modules')
    )
  }

  // 0. Discover nested git repos so `git add -A` never aborts on an empty nested repo
  //    or creates a 160000 gitlink that cannot be read as a blob.
  const nestedRepos = await findNestedGitRepos(opts.sourceWorktreePath)
  for (const nested of nestedRepos) {
    skippedFiles.push(nested)
    warnings.push(`Skipped nested git repository ${nested}`)
  }
  const nestedExcludeSpecs = nestedRepos.map((p) => `:(exclude)${p}`)

  // 1. Snapshot the full source working tree (tracked, staged new files, renames, AND
  //    untracked non-ignored files) using the exact same exclusions as `createBaselineSnapshot`.
  const diffBase = opts.baseSha || (await runTargetGit(['rev-parse', 'HEAD'])).stdout.trim()
  const tmpIndex = path.join(opts.scratchDir, `apply-idx-${crypto.randomUUID().slice(0, 8)}`)
  let diffTreeRef = 'HEAD'
  try {
    const idxEnv = { GIT_INDEX_FILE: tmpIndex }
    await runSrcGit(['read-tree', 'HEAD'], idxEnv)
    await runSrcGit(
      ['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS, ...nestedExcludeSpecs],
      idxEnv,
    )
    await unstageNodeModulesInIndex(runSrcGit, idxEnv)
    const { stdout: treeShaRaw } = await runSrcGit(['write-tree'], idxEnv)
    if (treeShaRaw.trim()) {
      diffTreeRef = treeShaRaw.trim()
    }
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {})
  }

  // 2. Compute NUL-delimited `--raw` diff so we get old/new modes (100644, 100755, 120000, 160000),
  //    status, and unquoted paths with spaces, accents, or newlines.
  const { stdout: rawDiffOut } = await runSrcGit([
    'diff',
    '--raw',
    '--no-renames',
    '-z',
    diffBase,
    diffTreeRef,
    '--',
    '.',
    ':!node_modules',
    ...SKILL_EXCLUDE_PATHSPECS,
    ...nestedExcludeSpecs,
  ])

  const lastApply = await readLastApplyManifest(opts.applyStatePath)

  type PlannedAction =
    | {
        kind: 'copy-src'
        rel: string
        src: string
        dst: string
        executable: boolean
        existed: boolean
        sha256: string
        size: number
      }
    | {
        kind: 'stream-obj'
        rel: string
        revSpec: string
        dst: string
        executable: boolean
        existed: boolean
        sha256: string
        size: number
      }
    | {
        kind: 'merged-file'
        rel: string
        tmpPath: string
        dst: string
        executable: boolean
        existed: boolean
        sha256: string
        size: number
      }
    | {
        kind: 'chmod'
        rel: string
        dst: string
        executable: boolean
        sha256: string
        size: number
      }
    | {
        kind: 'symlink'
        rel: string
        dst: string
        linkTarget: string
        existed: boolean
      }
    | {
        kind: 'delete'
        rel: string
        dst: string
        isSymlink: boolean
      }

  const planned: PlannedAction[] = []
  const tempFilesToClean: string[] = []
  const seenInDiff = new Set<string>()

  const tokens = rawDiffOut.split('\0')
  try {
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i]
      const rel = tokens[i + 1]
      if (!meta || !rel) continue
      seenInDiff.add(rel)
      const parts = meta.replace(/^:/, '').trim().split(/\s+/)
      const oldMode = parts[0] ?? ''
      const newMode = parts[1] ?? ''
      const status = parts[4] ?? ''
      if (!status) continue

      if (isNodeModulesPath(rel) || isSkillDirPath(rel)) continue
      if (oldMode === '160000' || newMode === '160000') {
        skippedFiles.push(rel)
        warnings.push(`Skipped nested git repository / gitlink ${rel}`)
        continue
      }
      if (isBlockedControlFile(rel)) {
        if (opts.skipBlockedControlFiles) {
          skippedFiles.push(rel)
          warnings.push(`Skipped ${rel} (git control file cannot be copied into session worktree)`)
        } else {
          conflicts.push(`${rel} (git control file blocked)`)
        }
        continue
      }

      const isNewSymlink = newMode === '120000'
      const isOldSymlink = oldMode === '120000'
      const unsafePath = await checkSafeTargetPath(rel, isNewSymlink || isOldSymlink)
      if (unsafePath) {
        if (opts.skipProblemFiles) {
          skippedFiles.push(rel)
          warnings.push(`Skipped ${rel} (${unsafePath})`)
        } else {
          conflicts.push(unsafePath)
        }
        continue
      }

      const dst = path.join(opts.targetDir, rel)
      const dstLstat = await fs.lstat(dst).catch(() => null)
      const srcPath = path.join(opts.sourceWorktreePath, rel)

      // Helper to check if an existing file in targetDir matches what the last /apply wrote.
      const matchesLastApply = async (
        oursHash: { sha256: string; size: number } | null,
        oursExec: boolean,
        oursLinkTarget: string | null,
      ): Promise<boolean> => {
        const prev = lastApply.files[rel]
        if (!prev) return false
        if (prev.isSymlink) {
          return oursLinkTarget !== null && oursLinkTarget === prev.linkTarget
        }
        return (
          oursHash !== null &&
          oursHash.size === prev.size &&
          oursHash.sha256 === prev.sha256 &&
          oursExec === prev.executable
        )
      }

      try {
        // --- SYMLINK (add / modify / typechange to symlink) ---
        if (status !== 'D' && isNewSymlink) {
          const srcLstat = await fs.lstat(srcPath).catch(() => null)
          const linkTarget =
            srcLstat && srcLstat.isSymbolicLink()
              ? await fs.readlink(srcPath)
              : await readSmallGitObjectText(
                  opts.sourceWorktreePath,
                  opts.sourceWorktreeGitDir,
                  `${diffTreeRef}:${rel}`,
                )

          const safeInSrc = await isSymlinkTargetInsideRoot(
            rel,
            linkTarget,
            opts.sourceWorktreePath,
            sourceRootReal,
          )
          const safeInDst = await isSymlinkTargetInsideRoot(
            rel,
            linkTarget,
            opts.targetDir,
            targetRootReal,
          )
          if (!safeInSrc || !safeInDst) {
            skippedFiles.push(rel)
            warnings.push(`Skipped symlink ${rel} (points outside repository: ${linkTarget})`)
            continue
          }

          if (dstLstat?.isSymbolicLink()) {
            const existingTarget = await fs.readlink(dst)
            if (existingTarget === linkTarget) {
              skippedFiles.push(rel)
              continue
            }
          }
          if (dstLstat !== null && status === 'A') {
            const existingLink = dstLstat.isSymbolicLink() ? await fs.readlink(dst) : null
            const existingHash =
              !dstLstat.isSymbolicLink() && dstLstat.isFile() ? await hashFileSha256(dst) : null
            const existingExec = !dstLstat.isSymbolicLink() && (dstLstat.mode & 0o111) !== 0
            const okToUpdate = await matchesLastApply(existingHash, existingExec, existingLink)
            if (!okToUpdate) {
              conflicts.push(
                `${rel} (newly added symlink already exists in ${opts.targetDir} with different target)`,
              )
              continue
            }
          }
          planned.push({
            kind: 'symlink',
            rel,
            dst,
            linkTarget,
            existed: dstLstat !== null,
          })
          continue
        }

        // --- DELETE ---
        if (status === 'D') {
          if (dstLstat === null) {
            skippedFiles.push(rel)
            continue
          }
          if (dstLstat.isSymbolicLink()) {
            const oursLink = await fs.readlink(dst)
            const baseLink = isOldSymlink
              ? await readSmallGitObjectText(
                  opts.sourceWorktreePath,
                  opts.sourceWorktreeGitDir,
                  `${diffBase}:${rel}`,
                )
              : null
            if (baseLink !== null && oursLink === baseLink) {
              planned.push({ kind: 'delete', rel, dst, isSymlink: true })
            } else {
              conflicts.push(`${rel} (deleted in worktree but modified in ${opts.targetDir})`)
            }
            continue
          }
          const oursHash = await hashFileSha256(dst)
          const baseHash = await hashGitObjectSha256(
            opts.sourceWorktreePath,
            opts.sourceWorktreeGitDir,
            `${diffBase}:${rel}`,
          )
          if (oursHash.size === baseHash.size && oursHash.sha256 === baseHash.sha256) {
            planned.push({ kind: 'delete', rel, dst, isSymlink: false })
          } else {
            conflicts.push(`${rel} (deleted in worktree but modified in ${opts.targetDir})`)
          }
          continue
        }

        // --- REGULAR FILE (A / M / T) ---
        const wantExec = newMode === '100755'
        const srcLstat = await fs.lstat(srcPath).catch(() => null)
        const canCopySrc = Boolean(srcLstat && srcLstat.isFile() && !srcLstat.isSymbolicLink())
        const theirsHash = canCopySrc
          ? await hashFileSha256(srcPath)
          : await hashGitObjectSha256(
              opts.sourceWorktreePath,
              opts.sourceWorktreeGitDir,
              `${diffTreeRef}:${rel}`,
            )

        const planWrite = (existed: boolean): PlannedAction =>
          canCopySrc
            ? {
                kind: 'copy-src',
                rel,
                src: srcPath,
                dst,
                executable: wantExec,
                existed,
                sha256: theirsHash.sha256,
                size: theirsHash.size,
              }
            : {
                kind: 'stream-obj',
                rel,
                revSpec: `${diffTreeRef}:${rel}`,
                dst,
                executable: wantExec,
                existed,
                sha256: theirsHash.sha256,
                size: theirsHash.size,
              }

        if (status === 'A') {
          if (dstLstat === null) {
            planned.push(planWrite(false))
            continue
          }
          if (!dstLstat.isFile() || dstLstat.isSymbolicLink()) {
            conflicts.push(
              `${rel} (newly added file already exists in ${opts.targetDir} with different type)`,
            )
            continue
          }
          const oursHash = await hashFileSha256(dst)
          const oursExec = (dstLstat.mode & 0o111) !== 0
          if (oursHash.size === theirsHash.size && oursHash.sha256 === theirsHash.sha256) {
            if (oursExec === wantExec) {
              skippedFiles.push(rel)
            } else {
              planned.push({
                kind: 'chmod',
                rel,
                dst,
                executable: wantExec,
                sha256: oursHash.sha256,
                size: oursHash.size,
              })
            }
            continue
          }
          // If the last /apply wrote this file and the user hasn't modified it since, allow updating it.
          if (await matchesLastApply(oursHash, oursExec, null)) {
            planned.push(planWrite(true))
          } else {
            conflicts.push(
              `${rel} (newly added file already exists in ${opts.targetDir} with different content)`,
            )
          }
          continue
        }

        // Modified (M / T)
        if (dstLstat === null) {
          conflicts.push(`${rel} (modified in worktree but deleted in ${opts.targetDir})`)
          continue
        }
        if (dstLstat.isSymbolicLink()) {
          // Typechange from symlink to regular file
          if (isOldSymlink) {
            const oursLink = await fs.readlink(dst)
            const baseLink = await readSmallGitObjectText(
              opts.sourceWorktreePath,
              opts.sourceWorktreeGitDir,
              `${diffBase}:${rel}`,
            )
            if (oursLink === baseLink) {
              planned.push(planWrite(true))
            } else {
              conflicts.push(`${rel} (typechanged in worktree but modified in ${opts.targetDir})`)
            }
          } else {
            conflicts.push(`${rel} (symlink conflict in ${opts.targetDir})`)
          }
          continue
        }

        const oursHash = await hashFileSha256(dst)
        const oursExec = (dstLstat.mode & 0o111) !== 0
        const sameContent =
          oursHash.size === theirsHash.size && oursHash.sha256 === theirsHash.sha256

        if (sameContent) {
          if (oursExec === wantExec) {
            skippedFiles.push(rel)
          } else {
            // Permission-only change (e.g. chmod +x or chmod -x)
            planned.push({
              kind: 'chmod',
              rel,
              dst,
              executable: wantExec,
              sha256: oursHash.sha256,
              size: oursHash.size,
            })
          }
          continue
        }

        // Never silently overwrite an untracked file in targetDir whose content differs,
        // unless the last /apply wrote it and the user has not edited it since.
        const trackedInTarget = await runTargetGit(['cat-file', '-e', `HEAD:${rel}`])
          .then(() => true)
          .catch(() => false)
        if (!trackedInTarget && !(await matchesLastApply(oursHash, oursExec, null))) {
          conflicts.push(
            `${rel} (already exists as an untracked file in ${opts.targetDir} with different content)`,
          )
          continue
        }

        const baseHash = await hashGitObjectSha256(
          opts.sourceWorktreePath,
          opts.sourceWorktreeGitDir,
          `${diffBase}:${rel}`,
        )
        if (oursHash.size === baseHash.size && oursHash.sha256 === baseHash.sha256) {
          planned.push(planWrite(true))
          continue
        }

        // Both target and source modified this file: stream to scratch files and run 3-way merge in place.
        const mergeId = crypto.randomUUID().slice(0, 8)
        const oursTmp = path.join(opts.scratchDir, `merge-ours-${mergeId}`)
        const baseTmp = path.join(opts.scratchDir, `merge-base-${mergeId}`)
        const theirsTmp = path.join(opts.scratchDir, `merge-theirs-${mergeId}`)
        tempFilesToClean.push(oursTmp, baseTmp, theirsTmp)
        try {
          await fs.copyFile(dst, oursTmp)
          await streamGitObjectToFile(
            opts.sourceWorktreePath,
            opts.sourceWorktreeGitDir,
            `${diffBase}:${rel}`,
            baseTmp,
          )
          if (canCopySrc) {
            await fs.copyFile(srcPath, theirsTmp)
          } else {
            await streamGitObjectToFile(
              opts.sourceWorktreePath,
              opts.sourceWorktreeGitDir,
              `${diffTreeRef}:${rel}`,
              theirsTmp,
            )
          }
          await runTargetGit(['merge-file', oursTmp, baseTmp, theirsTmp])
          const mergedHash = await hashFileSha256(oursTmp)
          planned.push({
            kind: 'merged-file',
            rel,
            tmpPath: oursTmp,
            dst,
            executable: wantExec,
            existed: true,
            sha256: mergedHash.sha256,
            size: mergedHash.size,
          })
        } catch {
          conflicts.push(`${rel} (overlapping 3-way merge conflict)`)
        }
      } catch (err) {
        if (opts.skipProblemFiles) {
          const msg = err instanceof Error ? err.message : String(err)
          skippedFiles.push(rel)
          warnings.push(`Skipped ${rel} (${msg})`)
        } else {
          throw err
        }
      }
    }

    // 2b. Reconcile files written by a previous `/apply` that the session later reverted
    //     back to `diffBase` (so they no longer appear in `diff(diffBase, diffTreeRef)`),
    //     such as `chmod +x` -> `/apply` -> `chmod -x` -> `/apply`.
    for (const [rel, prev] of Object.entries(lastApply.files)) {
      if (seenInDiff.has(rel)) continue
      if (isNodeModulesPath(rel) || isSkillDirPath(rel) || isBlockedControlFile(rel)) continue
      const dst = path.join(opts.targetDir, rel)
      const dstLstat = await fs.lstat(dst).catch(() => null)
      if (!dstLstat || dstLstat.isSymbolicLink() || !dstLstat.isFile()) continue
      if (prev.isSymlink) continue
      const oursHash = await hashFileSha256(dst)
      const oursExec = (dstLstat.mode & 0o111) !== 0
      // Only touch it if the user has NOT modified it since the last `/apply`.
      if (
        oursHash.size !== prev.size ||
        oursHash.sha256 !== prev.sha256 ||
        oursExec !== prev.executable
      ) {
        continue
      }
      const { stdout: lsOut } = await runSrcGit(['ls-tree', '-z', diffTreeRef, '--', rel], {
        GIT_LITERAL_PATHSPECS: '1',
      }).catch(() => ({ stdout: '' }))
      const entry = lsOut.split('\0')[0] ?? ''
      const modeMatch = /^(\d{6})\s+/.exec(entry)
      if (!modeMatch) continue
      const wantMode = modeMatch[1]!
      if (wantMode !== '100644' && wantMode !== '100755') continue
      const wantExec = wantMode === '100755'
      const theirsHash = await hashGitObjectSha256(
        opts.sourceWorktreePath,
        opts.sourceWorktreeGitDir,
        `${diffTreeRef}:${rel}`,
      )
      if (oursHash.size === theirsHash.size && oursHash.sha256 === theirsHash.sha256) {
        if (oursExec !== wantExec) {
          planned.push({
            kind: 'chmod',
            rel,
            dst,
            executable: wantExec,
            sha256: oursHash.sha256,
            size: oursHash.size,
          })
        }
      } else {
        planned.push({
          kind: 'stream-obj',
          rel,
          revSpec: `${diffTreeRef}:${rel}`,
          dst,
          executable: wantExec,
          existed: true,
          sha256: theirsHash.sha256,
          size: theirsHash.size,
        })
      }
    }

    // 3. Atomic gate: if ANY conflict occurred, abort without touching targetDir or its git index
    if (conflicts.length > 0) {
      return {
        appliedFiles: [],
        deletedFiles: [],
        skippedFiles: [],
        conflicts,
        ...(warnings.length > 0 ? { warnings } : {}),
      }
    }

    // 4. Before overwriting or deleting any existing file in targetDir, save a backup copy under ~/.kreeya.
    let backupDir: string | undefined
    const filesToBackup = planned.filter(
      (a) =>
        a.kind === 'delete' ||
        ((a.kind === 'copy-src' ||
          a.kind === 'stream-obj' ||
          a.kind === 'merged-file' ||
          a.kind === 'symlink') &&
          a.existed),
    )
    if (opts.backupRootDir && filesToBackup.length > 0) {
      await fs.mkdir(opts.backupRootDir, { recursive: true, mode: 0o700 })
      for (const item of filesToBackup) {
        const bakPath = path.join(opts.backupRootDir, item.rel)
        await fs.mkdir(path.dirname(bakPath), { recursive: true, mode: 0o700 })
        const lst = await fs.lstat(item.dst).catch(() => null)
        if (!lst) continue
        if (lst.isSymbolicLink()) {
          const target = await fs.readlink(item.dst)
          await fs.symlink(target, bakPath)
        } else if (lst.isFile()) {
          await fs.copyFile(item.dst, bakPath)
        }
      }
      backupDir = opts.backupRootDir
    }

    // 5. Commit all planned writes, chmods, symlinks, and deletes cleanly.
    const nextManifest: LastApplyManifest = {
      version: 1,
      files: { ...lastApply.files },
    }

    const applyExecMode = async (filePath: string, executable: boolean) => {
      const st = await fs.stat(filePath)
      const nextMode = executable ? st.mode | 0o111 : st.mode & ~0o111
      if (nextMode !== st.mode) {
        await fs.chmod(filePath, nextMode)
      }
    }

    for (const action of planned) {
      if (action.kind === 'copy-src') {
        await fs.mkdir(path.dirname(action.dst), { recursive: true })
        await fs.rm(action.dst, { force: true }).catch(() => {})
        await fs.copyFile(action.src, action.dst)
        await applyExecMode(action.dst, action.executable)
        appliedFiles.push(action.rel)
        nextManifest.files[action.rel] = {
          sha256: action.sha256,
          size: action.size,
          executable: action.executable,
        }
      } else if (action.kind === 'stream-obj') {
        await fs.mkdir(path.dirname(action.dst), { recursive: true })
        await fs.rm(action.dst, { force: true }).catch(() => {})
        await streamGitObjectToFile(
          opts.sourceWorktreePath,
          opts.sourceWorktreeGitDir,
          action.revSpec,
          action.dst,
        )
        await applyExecMode(action.dst, action.executable)
        appliedFiles.push(action.rel)
        nextManifest.files[action.rel] = {
          sha256: action.sha256,
          size: action.size,
          executable: action.executable,
        }
      } else if (action.kind === 'merged-file') {
        await fs.mkdir(path.dirname(action.dst), { recursive: true })
        await fs.copyFile(action.tmpPath, action.dst)
        await applyExecMode(action.dst, action.executable)
        appliedFiles.push(action.rel)
        nextManifest.files[action.rel] = {
          sha256: action.sha256,
          size: action.size,
          executable: action.executable,
        }
      } else if (action.kind === 'chmod') {
        await applyExecMode(action.dst, action.executable)
        appliedFiles.push(action.rel)
        nextManifest.files[action.rel] = {
          sha256: action.sha256,
          size: action.size,
          executable: action.executable,
        }
      } else if (action.kind === 'symlink') {
        await fs.mkdir(path.dirname(action.dst), { recursive: true })
        await fs.rm(action.dst, { force: true }).catch(() => {})
        await fs.symlink(action.linkTarget, action.dst)
        appliedFiles.push(action.rel)
        nextManifest.files[action.rel] = {
          sha256: '',
          size: 0,
          executable: false,
          isSymlink: true,
          linkTarget: action.linkTarget,
        }
      } else if (action.kind === 'delete') {
        await fs.rm(action.dst, { force: true })
        deletedFiles.push(action.rel)
        delete nextManifest.files[action.rel]
      }
    }

    if (opts.applyStatePath && (appliedFiles.length > 0 || deletedFiles.length > 0)) {
      await writeLastApplyManifest(opts.applyStatePath, nextManifest)
    }

    return {
      appliedFiles: [...new Set(appliedFiles)],
      deletedFiles: [...new Set(deletedFiles)],
      skippedFiles: [...new Set(skippedFiles)],
      conflicts: [],
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(backupDir ? { backupDir } : {}),
    }
  } finally {
    await Promise.all(tempFilesToClean.map((p) => fs.rm(p, { force: true }).catch(() => {})))
  }
}

export interface SessionWorkspacePaths {
  sessionId: string
  repoRoot: string
  parentGitDir: string
  worktreeGitDir: string
  gitViewDir: string
  /** Host-owned, sandbox-invisible copy of the repo's skill dirs (repo-relative layout). */
  skillViewDir: string
  /**
   * Informational: whether skill dirs were absent from the worktree after provisioning. The
   * sandbox never trusts this; it refuses any command while a skill dir is reachable.
   */
  skillDirsHidden: boolean
  /** Skill dirs whose on-disk contents differed from git and were moved here instead of deleted. */
  skillDirBackups: Array<{ from: string; to: string }>
  baseSha: string
  /** Files that differed from HEAD in the user's checkout when the session started. */
  userDirtyFiles: string[]
  /** Files in the user's checkout that could not be copied into the session worktree (e.g. blocked control files). */
  uncommittedCopyWarnings?: string[]
  sessionBranch?: string
  baseBranch?: string
  isForeignBranch: boolean
  extraReadPaths: string[]
  scratchRoot: string
  worktreePath: string
  tmpDir: string
  cacheDir: string
  readOnly: boolean
}

/**
 * Builds a host-owned, read-only git common-dir view outside scratchRoot so sandboxed
 * commands can run git status/log/diff without ever having read access to `<repo>/.git/config`
 * (which may contain remote URLs or embedded credentials).
 */
export async function buildReadOnlyGitView(
  parentGitDir: string,
  gitViewDir: string,
): Promise<void> {
  await fs.rm(gitViewDir, { recursive: true, force: true }).catch(() => {})
  await fs.mkdir(gitViewDir, { recursive: true, mode: 0o700 })

  for (const name of ['objects', 'refs', 'packed-refs', 'HEAD']) {
    const src = path.join(parentGitDir, name)
    const exists = await fs.lstat(src).then(() => true).catch(() => false)
    if (!exists) continue
    await fs.symlink(src, path.join(gitViewDir, name))
  }

  // Copy info/exclude into the host-owned git view (never symlink or mutate parentGitDir/info,
  // which is outside nono's Landlock read grants on Linux and keeps the host repo's .git untouched).
  // Also exclude bare `node_modules` (no trailing slash) so hydrated node_modules symlinks don't
  // show up as untracked in `git status` when `.gitignore` only has `node_modules/`.
  const parentExclude = path.join(parentGitDir, 'info', 'exclude')
  const existingExclude = await fs.readFile(parentExclude, 'utf8').catch(() => '')
  const lines = existingExclude.split(/\r?\n/).map((l) => l.trim())
  const needsNm = !lines.includes('node_modules')
  const prefix = existingExclude.length > 0 && !existingExclude.endsWith('\n') ? '\n' : ''
  const finalExclude = needsNm ? `${existingExclude}${prefix}node_modules\n` : existingExclude
  await fs.mkdir(path.join(gitViewDir, 'info'), { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(gitViewDir, 'info', 'exclude'), finalExclude, {
    encoding: 'utf8',
    mode: 0o600,
  })

  // Extract ONLY core.repositoryformatversion and extensions.* from parent .git/config
  let formatVersion = '0'
  const extensions: Array<[string, string]> = []
  const parentConfigPath = path.join(parentGitDir, 'config')
  try {
    const { stdout } = await runHardenedGit(parentGitDir, [
      'config',
      '--file',
      parentConfigPath,
      '--get-regexp',
      '^(core\\.repositoryformatversion|extensions\\.)',
    ])
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      const sp = line.indexOf(' ')
      if (sp === -1) continue
      const key = line.slice(0, sp).toLowerCase()
      const val = line.slice(sp + 1).trim()
      if (key === 'core.repositoryformatversion' && val) {
        formatVersion = val
      } else if (key.startsWith('extensions.')) {
        const extKey = key.slice('extensions.'.length)
        if (extKey && val) extensions.push([extKey, val])
      }
    }
  } catch {
    // Missing config or no matching keys -> use safe defaults
  }

  const configLines = [
    '[core]',
    `\trepositoryformatversion = ${formatVersion}`,
    '\tfilemode = true',
    '\tbare = false',
  ]
  if (extensions.length > 0) {
    configLines.push('[extensions]')
    for (const [k, v] of extensions) {
      configLines.push(`\t${k} = ${v}`)
    }
  }
  await fs.writeFile(path.join(gitViewDir, 'config'), `${configLines.join('\n')}\n`, {
    encoding: 'utf8',
    mode: 0o444,
  })
}

/**
 * Discovers workspace package relative paths from `pnpm-workspace.yaml` and/or `package.json` `workspaces`.
 */
async function discoverWorkspacePackageDirs(repoRoot: string): Promise<string[]> {
  const patterns: string[] = []
  const canonicalRepo = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot))

  // 1. pnpm-workspace.yaml
  const pnpmWsRaw = await fs.readFile(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8').catch(() => null)
  if (pnpmWsRaw) {
    let inPackages = false
    for (const rawLine of pnpmWsRaw.split('\n')) {
      const stripped = rawLine.replace(/#.*$/, '')
      const trimmed = stripped.trim()
      if (!trimmed) continue
      if (/^packages\s*:\s*$/.test(trimmed)) {
        inPackages = true
        continue
      }
      if (inPackages) {
        if (/^[a-zA-Z0-9_-]+\s*:/.test(trimmed) && !trimmed.startsWith('-')) {
          inPackages = false
          continue
        }
        const m = /^-\s*['"]?([^'"]+)['"]?\s*$/.exec(trimmed)
        if (m && m[1] && !m[1].startsWith('!')) {
          patterns.push(m[1].trim())
        }
      }
    }
  }

  // 2. package.json workspaces
  const pkgJsonRaw = await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8').catch(() => null)
  if (pkgJsonRaw) {
    try {
      const parsed = JSON.parse(pkgJsonRaw) as { workspaces?: string[] | { packages?: string[] } }
      const ws = Array.isArray(parsed.workspaces)
        ? parsed.workspaces
        : Array.isArray(parsed.workspaces?.packages)
          ? parsed.workspaces.packages
          : []
      for (const p of ws) {
        if (typeof p === 'string' && p.trim() && !p.trim().startsWith('!')) {
          patterns.push(p.trim())
        }
      }
    } catch {
      // ignore invalid package.json
    }
  }

  const dirs = new Set<string>()

  const addIfInsideRepo = async (absDir: string) => {
    const stat = await fs.stat(absDir).catch(() => null)
    if (!stat?.isDirectory()) return
    const real = await fs.realpath(absDir).catch(() => null)
    if (!real) return
    if (real !== canonicalRepo && !real.startsWith(`${canonicalRepo}${path.sep}`)) return
    const rel = path.relative(canonicalRepo, real)
    if (rel && !rel.startsWith('..')) {
      dirs.add(rel)
    }
  }

  const walkDirs = async (base: string, depth = 0) => {
    if (depth > 4) return
    const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = path.join(base, entry.name)
      await addIfInsideRepo(full)
      await walkDirs(full, depth + 1)
    }
  }

  for (const rawPattern of patterns) {
    const pat = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!pat || pat.includes('..')) continue
    if (pat.endsWith('/**')) {
      const base = path.resolve(repoRoot, pat.slice(0, -3))
      await walkDirs(base)
    } else if (pat.endsWith('/*')) {
      const base = path.resolve(repoRoot, pat.slice(0, -2))
      const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') continue
        await addIfInsideRepo(path.join(base, entry.name))
      }
    } else if (!pat.includes('*')) {
      await addIfInsideRepo(path.resolve(repoRoot, pat))
    }
  }

  return Array.from(dirs).sort()
}

/**
 * Collects host `node_modules` directories (root + monorepo workspace packages) for read-only mounting.
 */
async function collectHostNodeModulesPaths(repoRoot: string): Promise<Array<{ relPkg: string; realNm: string }>> {
  const results: Array<{ relPkg: string; realNm: string }> = []
  const seen = new Set<string>()
  const canonicalRepo = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot))
  const relDirs = ['', ...(await discoverWorkspacePackageDirs(repoRoot))]

  for (const relPkg of relDirs) {
    const nm = relPkg ? path.join(repoRoot, relPkg, 'node_modules') : path.join(repoRoot, 'node_modules')
    const hasNm = await fs
      .stat(nm)
      .then((s) => s.isDirectory())
      .catch(() => false)
    if (!hasNm) continue
    const realNm = await fs.realpath(nm).catch(() => null)
    if (!realNm) continue
    // Never admit a node_modules symlink that resolves outside the repository root.
    if (realNm !== canonicalRepo && !realNm.startsWith(`${canonicalRepo}${path.sep}`)) continue
    if (seen.has(realNm)) continue
    seen.add(realNm)
    results.push({ relPkg, realNm })
  }

  return results
}

/**
 * Copies ignored/local files listed in `<repoRoot>/.worktreeinclude` (e.g. `.env`, `.npmrc`)
 * into a freshly provisioned worktree, rejecting path traversal, escaping symlinks, and `.git*`.
 */
async function hydrateWorktreeExtras(repoRoot: string, worktreePath: string): Promise<string[]> {
  const extraReadPaths: string[] = []
  const canonicalRepo = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot))

  // 1. Copy files listed in .worktreeinclude
  const includeFile = path.join(repoRoot, '.worktreeinclude')
  const rawInclude = await fs.readFile(includeFile, 'utf8').catch(() => null)
  if (rawInclude) {
    for (const rawLine of rawInclude.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      if (path.isAbsolute(line) || line.includes('..')) continue
      const norm = line.replace(/\\/g, '/').replace(/^\.\//, '')
      if (
        norm === '.git' ||
        norm.startsWith('.git/') ||
        norm === '.gitattributes' ||
        norm === '.gitmodules'
      ) {
        continue
      }
      const src = path.resolve(repoRoot, norm)
      const realSrc = await fs.realpath(src).catch(() => null)
      if (!realSrc) continue
      if (realSrc !== canonicalRepo && !realSrc.startsWith(`${canonicalRepo}${path.sep}`)) {
        continue
      }
      const dst = path.resolve(worktreePath, norm)
      const dstExists = await fs.lstat(dst).then(() => true).catch(() => false)
      if (dstExists) continue
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await fs.cp(realSrc, dst, { recursive: true }).catch(() => {})
    }
  }

  // 2. Link host repo root & workspace package node_modules into the worktree and mount each read-only in nono
  const hostNodeModules = await collectHostNodeModulesPaths(repoRoot)
  for (const { relPkg, realNm } of hostNodeModules) {
    extraReadPaths.push(realNm)
    const wtPkgDir = relPkg ? path.join(worktreePath, relPkg) : worktreePath
    const wtPkgExists = await fs.stat(wtPkgDir).then((s) => s.isDirectory()).catch(() => false)
    if (!wtPkgExists) continue
    const wtNodeModules = path.join(wtPkgDir, 'node_modules')
    const wtHasNodeModules = await fs.lstat(wtNodeModules).then(() => true).catch(() => false)
    if (!wtHasNodeModules) {
      await fs.symlink(realNm, wtNodeModules, 'dir').catch(() => {})
    }
  }

  return extraReadPaths
}

export interface ChildWorktreeHandle {
  childId: string
  path: string
  scratchRoot: string
  parentGitDir: string
  worktreeGitDir: string
  gitViewDir: string
  /** Baseline snapshot commit SHA capturing the child worktree's starting state (including copied parent edits). */
  baseSha: string
  cleanup: () => Promise<void>
}

/** True when `worktreePath` is a Kreeya-owned scratch worktree (never the user's own checkout). */
async function isKreeyaScratchWorktree(kreeyaHome: string, worktreePath: string): Promise<boolean> {
  const scratchBase = await fs
    .realpath(path.join(kreeyaHome, 'scratch'))
    .catch(() => path.resolve(kreeyaHome, 'scratch'))
  const real = await fs.realpath(worktreePath).catch(() => null)
  if (!real) return false
  const rel = path.relative(scratchBase, real)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function baselineRefName(sessionId: string): string {
  return `refs/kreeya/sessions/${sessionId}/base`
}

async function resolveBaselineRef(
  worktreeGitDir: string,
  worktreePath: string,
  sessionId: string,
): Promise<string | null> {
  try {
    const { stdout } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${baselineRefName(sessionId)}^{commit}`,
    ])
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function listSnapshotDirtyFiles(
  worktreeGitDir: string,
  worktreePath: string,
  snapshotSha: string,
): Promise<string[]> {
  const { stdout: parentOut } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
    'rev-parse',
    `${snapshotSha}^`,
  ])
  const parent = parentOut.trim()
  if (!parent) return []
  // Use NUL-delimited output (`-z`) without trimming so filenames containing newlines
  // or surrounding whitespace are preserved intact, and propagate diff errors rather
  // than silently treating them as an empty dirty-file list.
  const { stdout } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    parent,
    snapshotSha,
  ])
  return stdout.split('\0').filter((entry) => entry.length > 0)
}

async function unstageNodeModulesInIndex(
  git: (args: string[], env?: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string }>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await git(['reset', '-q', '--', 'node_modules'], env).catch(() => {})
  try {
    const { stdout } = await git(['diff', '--cached', '--name-only', '-z'], env)
    const nmPaths = stdout
      .split('\0')
      .filter((p) => p === 'node_modules' || p.endsWith('/node_modules'))
    if (nmPaths.length > 0) {
      await git(['reset', '-q', '--', ...nmPaths], { ...env, GIT_LITERAL_PATHSPECS: '1' }).catch(
        () => {},
      )
    }
  } catch {
    // Best effort: node_modules is never part of a baseline snapshot.
  }
}

async function createBaselineSnapshot(
  worktreeGitDir: string,
  worktreePath: string,
  parentSha: string,
  refName: string,
): Promise<string> {
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    runHardenedWorktreeGit(worktreeGitDir, worktreePath, args, env)
  const nestedRepos = await findNestedGitRepos(worktreePath)
  const nestedExcludes = nestedRepos.map((p) => `:(exclude)${p}`)
  const tmpIndex = path.join(os.tmpdir(), `kreeya-base-idx-${crypto.randomUUID().slice(0, 8)}`)
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tmpIndex }
  try {
    await git(['read-tree', 'HEAD'], env)
    await git(['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS, ...nestedExcludes], env)
    await unstageNodeModulesInIndex(git, env)
    const { stdout: treeShaOut } = await git(['write-tree'], env)
    const treeSha = treeShaOut.trim()
    const { stdout: commitShaOut } = await git(
      ['commit-tree', treeSha, '-p', parentSha, '-m', `kreeya baseline ${refName}`],
      {
        ...env,
        GIT_AUTHOR_NAME: 'kreeya',
        GIT_AUTHOR_EMAIL: 'kreeya@local',
        GIT_COMMITTER_NAME: 'kreeya',
        GIT_COMMITTER_EMAIL: 'kreeya@local',
      },
    )
    const commitSha = commitShaOut.trim()
    await git(['update-ref', refName, commitSha])
    return commitSha
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {})
  }
}

async function copyUncommittedChanges(opts: {
  sourceWorktreePath: string
  sourceWorktreeGitDir?: string
  targetWorktreePath: string
  targetWorktreeGitDir: string
  baseSha: string
  scratchDir: string
}): Promise<string[]> {
  try {
    const res = await applyWorktreeChanges({
      sourceWorktreePath: opts.sourceWorktreePath,
      sourceWorktreeGitDir: opts.sourceWorktreeGitDir,
      baseSha: opts.baseSha,
      targetDir: opts.targetWorktreePath,
      targetGitDir: opts.targetWorktreeGitDir,
      scratchDir: opts.scratchDir,
      patchPrefix: 'baseline',
      // No file problem may stop a session from starting: skip blocked control files,
      // nested git repos, escaping symlinks, and unreadable files, naming each one.
      skipBlockedControlFiles: true,
      skipProblemFiles: true,
    })
    const warnings = [...(res.warnings ?? [])]
    for (const c of res.conflicts) {
      warnings.push(`Skipped ${c}`)
    }
    return warnings
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return [`Could not copy some uncommitted changes into session worktree: ${msg}`]
  }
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
      /** Source whose uncommitted changes should be copied into a fresh worktree. */
      uncommittedSource?: { worktreePath: string; worktreeGitDir?: string }
    },
  ): Promise<WorkspaceService> {
    const scratchRoot = path.join(opts.kreeyaHome, 'scratch', opts.sessionId)
    const tmpDir = path.join(scratchRoot, 'tmp')
    const cacheDir = path.join(scratchRoot, 'cache')

    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

    let gitCommonRaw: string
    try {
      const res = await runHardenedGit(opts.repoRoot, ['rev-parse', '--git-common-dir'])
      gitCommonRaw = res.stdout
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/not a git repository/i.test(msg) || /ENOENT/i.test(msg)) {
        throw new Error(
          `"${opts.repoRoot}" is not a git repository. Run kreeya inside a git repository or initialize one with "git init".`,
        )
      }
      throw err
    }
    const parentGitDir = path.resolve(opts.repoRoot, gitCommonRaw.trim())

    let worktreePath: string
    const readOnly = opts.mode === 'readonly'
    let extraReadPaths: string[] = []
    let sessionBranch: string | undefined
    let freshWorktree = false
    const baseBranch = opts.baseRef?.trim() || undefined

    // Determine main repo's currently checked-out branch so we know if --branch targets a foreign branch
    const currentMainBranch = await runHardenedGit(opts.repoRoot, [
      'symbolic-ref',
      '--short',
      '-q',
      'HEAD',
    ])
      .then((r) => r.stdout.trim())
      .catch(() => '')
    const isForeignBranch = Boolean(baseBranch && baseBranch !== currentMainBranch)

    // Verify requested --branch exists before creating any worktree
    if (baseBranch) {
      try {
        await runHardenedGit(opts.repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${baseBranch}^{commit}`,
        ])
      } catch {
        throw new Error(`Branch "${baseBranch}" does not exist in "${opts.repoRoot}".`)
      }
    }

    if (readOnly) {
      worktreePath = opts.existingWorktreePath ?? opts.repoRoot
      const hostNodeModules = await collectHostNodeModulesPaths(opts.repoRoot)
      extraReadPaths.push(...hostNodeModules.map((h) => h.realNm))
    } else if (opts.existingWorktreePath) {
      worktreePath = opts.existingWorktreePath
      extraReadPaths = await hydrateWorktreeExtras(opts.repoRoot, worktreePath)
      const existingBr = await runHardenedGit(worktreePath, [
        'symbolic-ref',
        '--short',
        '-q',
        'HEAD',
      ])
        .then((r) => r.stdout.trim())
        .catch(() => '')
      if (existingBr) sessionBranch = existingBr
    } else {
      worktreePath = path.join(scratchRoot, 'worktree')
      const ref = baseBranch ?? (await resolveBaseRef(opts.repoRoot))
      if (opts.mode === 'root') {
        sessionBranch = `kreeya/${opts.sessionId}`
        const branchExists = await runHardenedGit(opts.repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/heads/${sessionBranch}`,
        ])
          .then(() => true)
          .catch(() => false)
        if (branchExists) {
          await runHardenedGit(opts.repoRoot, ['worktree', 'add', worktreePath, sessionBranch])
        } else {
          freshWorktree = true
          await runHardenedGit(opts.repoRoot, [
            'worktree',
            'add',
            '-b',
            sessionBranch,
            worktreePath,
            ref,
          ])
        }
      } else {
        freshWorktree = true
        await runHardenedGit(opts.repoRoot, ['worktree', 'add', '--detach', worktreePath, ref])
      }
      extraReadPaths = await hydrateWorktreeExtras(opts.repoRoot, worktreePath)
    }

    const { stdout: wtGitDirRaw } = await runHardenedGit(worktreePath, ['rev-parse', '--git-dir'])
    const worktreeGitDir = path.resolve(worktreePath, wtGitDirRaw.trim())
    const gitViewDir = path.join(opts.kreeyaHome, 'git-views', opts.sessionId)
    await buildReadOnlyGitView(parentGitDir, gitViewDir)
    let baseSha: string
    let userDirtyFiles: string[] = []
    let uncommittedCopyWarnings: string[] = []
    if (readOnly) {
      const { stdout: baseShaRaw } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
        'rev-parse',
        'HEAD',
      ])
      baseSha = baseShaRaw.trim()
    } else if (freshWorktree) {
      const { stdout: headRaw } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
        'rev-parse',
        'HEAD',
      ])
      const realHead = headRaw.trim()
      const source =
        opts.uncommittedSource ?? (baseBranch ? undefined : { worktreePath: opts.repoRoot })
      if (source) {
        const sourceHead = await runHardenedGit(source.worktreePath, ['rev-parse', 'HEAD'])
          .then((r) => r.stdout.trim())
          .catch(() => '')
        if (sourceHead === realHead) {
          uncommittedCopyWarnings = await copyUncommittedChanges({
            sourceWorktreePath: source.worktreePath,
            sourceWorktreeGitDir: source.worktreeGitDir,
            targetWorktreePath: worktreePath,
            targetWorktreeGitDir: worktreeGitDir,
            baseSha: realHead,
            scratchDir: scratchRoot,
          })
        }
      }
      baseSha = await createBaselineSnapshot(
        worktreeGitDir,
        worktreePath,
        realHead,
        baselineRefName(opts.sessionId),
      )
      userDirtyFiles = await listSnapshotDirtyFiles(worktreeGitDir, worktreePath, baseSha)
    } else {
      const existingBaseline = await resolveBaselineRef(
        worktreeGitDir,
        worktreePath,
        opts.sessionId,
      )
      if (existingBaseline) {
        baseSha = existingBaseline
        userDirtyFiles = await listSnapshotDirtyFiles(worktreeGitDir, worktreePath, baseSha)
      } else {
        const { stdout: baseShaRaw } = await runHardenedWorktreeGit(
          worktreeGitDir,
          worktreePath,
          ['rev-parse', 'HEAD'],
        )
        baseSha = baseShaRaw.trim()
      }
    }

    // Build the host-owned skill view from git objects, then keep skill dirs out of
    // any writable Kreeya worktree so sandboxed shells cannot read them on any OS.
    // Fails closed: if the view can't be built, provisioning fails and nothing is hidden.
    const skillViewDir = path.join(opts.kreeyaHome, 'skill-views', opts.sessionId)
    try {
      await materializeSkillView(worktreeGitDir, worktreePath, skillViewDir, baseSha)
    } catch (err) {
      throw new Error(
        `Could not load repository skills from ${baseSha.slice(0, 12)}: ${(err as Error).message}`,
      )
    }
    const isScratch = await isKreeyaScratchWorktree(opts.kreeyaHome, worktreePath)
    let skillDirBackups: Array<{ from: string; to: string }> = []
    if (!readOnly && isScratch) {
      const hidden = await hideSkillDirsInWorktree(
        worktreeGitDir,
        worktreePath,
        path.join(opts.kreeyaHome, 'skill-backups', opts.sessionId, String(Date.now())),
      )
      skillDirBackups = hidden.backedUp
    }
    // Informational: true only if skill dirs are verifiably absent right now. The sandbox does
    // not rely on it; it re-checks reachability before every command (read-only sessions,
    // worktrees outside ~/.kreeya/scratch, and later-recreated dirs are all caught there).
    const skillDirsHidden = (await presentSkillDirs(worktreePath)).length === 0

    const svc = new WorkspaceService(ctx, {
      sessionId: opts.sessionId,
      repoRoot: opts.repoRoot,
      parentGitDir,
      worktreeGitDir,
      gitViewDir,
      skillViewDir,
      skillDirsHidden,
      skillDirBackups,
      baseSha,
      userDirtyFiles,
      ...(uncommittedCopyWarnings.length > 0 ? { uncommittedCopyWarnings } : {}),
      sessionBranch,
      baseBranch,
      isForeignBranch,
      extraReadPaths,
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
    const kreeyaHome = path.dirname(path.dirname(this.paths.scratchRoot))
    const scratchRoot = path.join(path.dirname(this.paths.scratchRoot), childId)
    const tmpDir = path.join(scratchRoot, 'tmp')
    const cacheDir = path.join(scratchRoot, 'cache')
    const worktreePath = path.join(scratchRoot, 'worktree')

    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

    const ref = baseRef ?? (await resolveBaseRef(this.paths.worktreePath))
    await runHardenedGit(this.paths.repoRoot, ['worktree', 'add', '--detach', worktreePath, ref])
    const { stdout: wtGitDirRaw } = await runHardenedGit(worktreePath, ['rev-parse', '--git-dir'])
    const worktreeGitDir = path.resolve(worktreePath, wtGitDirRaw.trim())
    const { stdout: headRaw } = await runHardenedWorktreeGit(worktreeGitDir, worktreePath, [
      'rev-parse',
      'HEAD',
    ])
    const realHead = headRaw.trim()
    const parentHead = await runHardenedWorktreeGit(
      this.paths.worktreeGitDir,
      this.paths.worktreePath,
      ['rev-parse', 'HEAD'],
    )
      .then((r) => r.stdout.trim())
      .catch(() => '')
    if (parentHead === realHead) {
      await copyUncommittedChanges({
        sourceWorktreePath: this.paths.worktreePath,
        sourceWorktreeGitDir: this.paths.worktreeGitDir,
        targetWorktreePath: worktreePath,
        targetWorktreeGitDir: worktreeGitDir,
        baseSha: realHead,
        scratchDir: scratchRoot,
      })
    }
    const childBaselineRef = baselineRefName(childId)
    const childBaselineSha = await createBaselineSnapshot(
      worktreeGitDir,
      worktreePath,
      realHead,
      childBaselineRef,
    )
    const gitViewDir = path.join(kreeyaHome, 'git-views', childId)
    await buildReadOnlyGitView(this.paths.parentGitDir, gitViewDir)
    await hideSkillDirsInWorktree(
      worktreeGitDir,
      worktreePath,
      path.join(kreeyaHome, 'skill-backups', childId, String(Date.now())),
    )

    return {
      childId,
      path: worktreePath,
      scratchRoot,
      parentGitDir: this.paths.parentGitDir,
      worktreeGitDir,
      gitViewDir,
      baseSha: childBaselineSha,
      cleanup: async () => {
        await runHardenedGit(this.paths.repoRoot, [
          'worktree',
          'remove',
          '--force',
          worktreePath,
        ]).catch(() => {})
        await runHardenedGit(this.paths.repoRoot, [
          'update-ref',
          '-d',
          childBaselineRef,
        ]).catch(() => {})
        await fs.rm(gitViewDir, { recursive: true, force: true }).catch(() => {})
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
    // Delete session branch kreeya/<session-id> ONLY if it has zero commits of its own
    let removeBaseline = !this.paths.sessionBranch
    if (this.paths.sessionBranch) {
      try {
        const { stdout } = await runHardenedGit(this.paths.repoRoot, [
          'rev-list',
          '--count',
          `${this.paths.baseSha}..${this.paths.sessionBranch}`,
        ])
        if (Number.parseInt(stdout.trim(), 10) === 0) {
          await runHardenedGit(this.paths.repoRoot, [
            'branch',
            '-D',
            this.paths.sessionBranch,
          ]).catch(() => {})
          removeBaseline = true
        }
      } catch {
        // Branch already removed or unreachable
      }
    }
    if (removeBaseline) {
      await runHardenedGit(this.paths.repoRoot, [
        'update-ref',
        '-d',
        baselineRefName(this.paths.sessionId),
      ]).catch(() => {})
    }
    await fs.rm(this.paths.gitViewDir, { recursive: true, force: true }).catch(() => {})
    await removeSkillView(this.paths.skillViewDir)
    await fs.rm(this.paths.scratchRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function resolveBaseRef(repoOrWorktree: string): Promise<string> {
  const { stdout: headSha } = await runHardenedGit(repoOrWorktree, ['rev-parse', 'HEAD'])
  return headSha.trim()
}
