import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import {
  BrowseAuthorizeNavigation,
  BrowseBackend,
  BrowsePage,
  createBrowseBackend,
} from '@kreeya/browser'
import { InstructionEntry } from '@kreeya/instructions'
import { PolicyDecision, validateSearxngBaseUrl } from '@kreeya/policy'
import { BrowseBackendId, KreeyaConfig } from '@kreeya/protocol'
import { ExecResult, reachableSkillDirs } from '@kreeya/sandbox-nono'
import {
  hideSkillDirsInWorktree,
  runHardenedGit,
  runHardenedWorktreeGit,
  SKILL_EXCLUDE_PATHSPECS,
} from '@kreeya/workspace'
import {
  BrowseRequest,
  formatUntrustedPageBlock,
  getWebSearchProvider,
  NETWORK_TOOL_NAMES,
  NetworkToolName,
  NetworkToolResult,
  truncateWithNotice,
} from './network-tools'

declare module 'cordis' {
  interface Context {
    tools: SessionToolsService
  }
  interface Events {
    'instructions/discovered'(entries: InstructionEntry[]): void
  }
}

export interface ShellToolOutput {
  decision: PolicyDecision
  exec?: ExecResult
}

export interface GrepMatch {
  file: string
  line: number
  text: string
}

function isInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isBlockedSkillPath(relFromWorktree: string): boolean {
  const norm = relFromWorktree.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    norm === '.kreeya/skills' ||
    norm.startsWith('.kreeya/skills/') ||
    norm === '.agents/skills' ||
    norm.startsWith('.agents/skills/')
  )
}

/** Same wording as the session-start backup notice shown by the CLI. */
function formatSkillBackupNotice(backups: ReadonlyArray<{ from: string; to: string }>): string {
  return [
    `Moved ${backups.length} skill folder${backups.length === 1 ? '' : 's'} with uncommitted changes out of the session worktree (shells can't read skill folders). Nothing was deleted:`,
    ...backups.map((b) => `  ${b.from} -> ${b.to}`),
    'Kreeya uses the committed versions. To use your changes, commit them in the repo and start a new session.',
  ].join('\n')
}

export class SessionToolsService extends Service {
  static readonly inject = ['execPolicy', 'sandbox', 'workspace'] as const
  private readonly loadedSkillIds = new Set<string>()
  /** browse(): lazily created driver + the single page it currently has open. */
  private browseBackend: BrowseBackend | null = null
  private browseBackendId: BrowseBackendId | null = null
  private browsePage: BrowsePage | null = null

  constructor(
    ctx: Context,
    private readonly opts: {
      readOnly: boolean
      getTurnConfig: () => KreeyaConfig
      onLazyInstructions?: (entries: InstructionEntry[]) => void
      resolveSecret?: (authRef: string) => Promise<string | undefined>
      /** Test seam: override how the browse() driver is constructed. */
      createBrowseBackend?: (id: BrowseBackendId) => BrowseBackend
    },
  ) {
    super(ctx, 'tools')
    // Tear the browser down with the session so no headless Chromium outlives it.
    this.ctx.effect(() => () => {
      void this.closeBrowse()
    })
  }

  private isNetworkToolEnabled(name: NetworkToolName): boolean {
    const cfg = this.opts.getTurnConfig()
    if (name === 'web_search') return cfg.tools.webSearch.enabled
    if (name === 'browse') return cfg.tools.browse.enabled
    return false
  }

  get availableToolNames(): string[] {
    const base = ['read', 'grep', 'glob', 'load_skill', 'shell', 'gitStatus', 'gitDiff', 'gitHeadSha']
    const network = NETWORK_TOOL_NAMES.filter((n) => this.isNetworkToolEnabled(n))
    if (this.opts.readOnly) return [...base, ...network]
    return [...base, ...network, 'edit', 'writeFile', 'gitSnapshotCommit', 'gitCommit']
  }

  private async resolveExistingAncestorRealpath(target: string): Promise<string> {
    const trailing: string[] = []
    let cur = target
    while (true) {
      const real = await fs.realpath(cur).catch(() => null)
      if (real) {
        return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real
      }
      const parent = path.dirname(cur)
      if (parent === cur) return target
      trailing.push(path.basename(cur))
      cur = parent
    }
  }

  private async resolveExtraReadRoots(): Promise<string[]> {
    const raw = this.ctx.workspace.paths.extraReadPaths ?? []
    const roots: string[] = []
    for (const p of raw) {
      const real = await fs.realpath(p).catch(() => path.resolve(p))
      roots.push(real)
    }
    return roots
  }

  private async resolveLoadedSkillRoots(): Promise<string[]> {
    if (!this.ctx.sessionSkills || this.loadedSkillIds.size === 0) return []
    const roots: string[] = []
    for (const pin of this.ctx.sessionSkills.getApprovedPins()) {
      if (!this.loadedSkillIds.has(pin.id)) continue
      const real = await fs.realpath(pin.canonicalDir).catch(() => path.resolve(pin.canonicalDir))
      roots.push(real)
    }
    return roots
  }

  private async resolveWorktreePath(relOrAbs: string, forWrite = false): Promise<string> {
    const worktreeRoot = await fs.realpath(this.ctx.workspace.paths.worktreePath)
    const candidate = path.isAbsolute(relOrAbs)
      ? relOrAbs
      : path.resolve(worktreeRoot, relOrAbs)

    // Always resolve through existing symlinks (or nearest existing ancestor for new files)
    const resolved = await this.resolveExistingAncestorRealpath(candidate)
    const inWorktree = isInsideOrEqual(resolved, worktreeRoot)
    const inExtraRead =
      !inWorktree &&
      !forWrite &&
      (await this.resolveExtraReadRoots()).some((root) => isInsideOrEqual(resolved, root))
    const inLoadedSkill =
      !inWorktree &&
      !inExtraRead &&
      !forWrite &&
      (await this.resolveLoadedSkillRoots()).some((root) => isInsideOrEqual(resolved, root))
    if (!inWorktree && !inExtraRead && !inLoadedSkill) {
      throw new Error(`Path escapes worktree boundary: ${relOrAbs}`)
    }

    // Re-verify full-directory SHA-256 on every read inside a loaded approved skill directory
    // (ARCHITECTURE.md §9). Skill dirs are never added to workspace.paths.extraReadPaths, so
    // sandboxed shell commands cannot bypass load_skill, and revoked pins are rejected immediately.
    if (inLoadedSkill && this.ctx.sessionSkills) {
      await this.ctx.sessionSkills.verifyApprovedSkillPath(resolved)
    }

    // Block all file-tool access (read & write) to .kreeya/skills and .agents/skills so
    // load_skill is the only route to approved skills.
    const relFromWorktree = path.relative(worktreeRoot, resolved)
    const candidateRelFromWorktree = path.relative(worktreeRoot, candidate)
    if (
      (inWorktree && isBlockedSkillPath(relFromWorktree)) ||
      isBlockedSkillPath(candidateRelFromWorktree)
    ) {
      throw new Error(
        `Access to skill directory "${relOrAbs}" is blocked; use load_skill("<skillId>") to read approved skills.`,
      )
    }

    if (forWrite) {
      // Block writes to git control files (.git, .git/*, .gitattributes, .gitmodules)
      const segments = relFromWorktree.split(path.sep).filter(Boolean)
      const leaf = segments[segments.length - 1]
      if (
        segments.includes('.git') ||
        leaf === '.gitattributes' ||
        leaf === '.gitmodules'
      ) {
        throw new Error(`Write to git control file is forbidden: ${relOrAbs}`)
      }

      // Also guard against existing symlink at candidate pointing outside worktree
      const lstat = await fs.lstat(candidate).catch(() => null)
      if (lstat?.isSymbolicLink()) {
        const linkTarget = await fs.realpath(candidate).catch(() => null)
        if (!linkTarget || !isInsideOrEqual(linkTarget, worktreeRoot)) {
          throw new Error(`Symlink write target escapes worktree boundary: ${relOrAbs}`)
        }
      }
    }

    return candidate
  }

  private async notifyLazyInstructions(absPath: string) {
    if (!this.ctx.sessionInstructions) return
    const newly = await this.ctx.sessionInstructions.discoverSubdirectory(absPath)
    if (newly.length > 0) {
      this.ctx.emit('instructions/discovered', newly)
      this.opts.onLazyInstructions?.(newly)
    }
  }

  async read(
    filePath: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<string> {
    const abs = await this.resolveWorktreePath(filePath, false)
    await this.notifyLazyInstructions(abs)
    const raw = await fs.readFile(abs, 'utf8')
    if (opts?.offset === undefined && opts?.limit === undefined) {
      return raw
    }
    const lines = raw.split('\n')
    const totalLines = lines.length
    const startLine = Math.max(1, Math.floor(opts.offset ?? 1))
    const startIdx = startLine - 1
    if (startIdx >= totalLines) {
      return `[lines ${startLine}-${startLine} of ${totalLines}: offset beyond end of file]`
    }
    const limit =
      opts.limit !== undefined && opts.limit > 0 ? Math.floor(opts.limit) : totalLines - startIdx
    const slice = lines.slice(startIdx, startIdx + limit)
    const endLine = startIdx + slice.length
    const body = slice.join('\n')
    const header = `[lines ${startLine}-${endLine} of ${totalLines}]\n`
    const footer =
      endLine < totalLines
        ? `\n[truncated: showing lines ${startLine}-${endLine} of ${totalLines}. Pass offset=${endLine + 1} to read more.]`
        : ''
    return `${header}${body}${footer}`
  }

  async edit(filePath: string, target: string, replacement: string): Promise<void> {
    if (this.opts.readOnly) {
      throw new Error('Tool "edit" is stripped in readonly mode')
    }
    if (!target) {
      throw new Error('Target text must not be empty')
    }
    const abs = await this.resolveWorktreePath(filePath, true)
    await this.notifyLazyInstructions(abs)
    const existing = await fs.readFile(abs, 'utf8')
    const firstIdx = existing.indexOf(target)
    if (firstIdx === -1) {
      throw new Error(`Target text not found in ${filePath}`)
    }
    if (existing.indexOf(target, firstIdx + 1) !== -1) {
      throw new Error(
        `Target text is ambiguous in ${filePath} (matched multiple occurrences; include more surrounding context)`,
      )
    }
    await fs.writeFile(abs, existing.replace(target, () => replacement), 'utf8')
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    if (this.opts.readOnly) {
      throw new Error('Tool "writeFile" is stripped in readonly mode')
    }
    const abs = await this.resolveWorktreePath(filePath, true)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
    await this.notifyLazyInstructions(abs)
  }

  async glob(pattern: string): Promise<string[]> {
    if (path.isAbsolute(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern)) {
      throw new Error(`Path escapes worktree boundary: ${pattern}`)
    }
    const worktreeRoot = await fs.realpath(this.ctx.workspace.paths.worktreePath)
    const regex = globToRegex(pattern)
    const out: string[] = []

    async function walk(dir: string) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        const full = path.join(dir, entry.name)
        const rel = path.relative(worktreeRoot, full)
        if (isBlockedSkillPath(rel)) continue
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile() && regex.test(rel)) {
          out.push(rel)
        }
      }
    }

    await walk(worktreeRoot)
    return out.sort()
  }

  async grep(pattern: string, subPath = '.'): Promise<GrepMatch[]> {
    const absDir = await this.resolveWorktreePath(subPath, false)
    const worktreeRoot = await fs.realpath(this.ctx.workspace.paths.worktreePath)
    const extraRoots = await this.resolveExtraReadRoots()
    const skillRoots = await this.resolveLoadedSkillRoots()
    const allowedRoots = [worktreeRoot, ...extraRoots, ...skillRoots]
    const re = new RegExp(pattern)
    const matches: GrepMatch[] = []
    const visitedDirs = new Set<string>()

    const walk = async (logicalPath: string) => {
      const real = await fs.realpath(logicalPath).catch(() => null)
      if (!real || !allowedRoots.some((root) => isInsideOrEqual(real, root))) return
      if (skillRoots.some((root) => isInsideOrEqual(real, root)) && this.ctx.sessionSkills) {
        await this.ctx.sessionSkills.verifyApprovedSkillPath(real)
      }
      const stat = await fs.stat(real).catch(() => null)
      if (!stat) return
      if (stat.isFile()) {
        if (isInsideOrEqual(real, worktreeRoot)) {
          await this.notifyLazyInstructions(real)
        }
        const content = await fs.readFile(real, 'utf8').catch(() => '')
        const lines = content.split('\n')
        const displayFile = isInsideOrEqual(logicalPath, worktreeRoot)
          ? path.relative(worktreeRoot, logicalPath)
          : path.relative(worktreeRoot, real)
        lines.forEach((text, idx) => {
          if (re.test(text)) {
            matches.push({ file: displayFile, line: idx + 1, text })
          }
        })
        return
      }
      if (visitedDirs.has(real)) return
      visitedDirs.add(real)
      const entries = await fs.readdir(real, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        const nextLogical = path.join(logicalPath, entry.name)
        const nextRel = path.relative(worktreeRoot, nextLogical)
        if (isBlockedSkillPath(nextRel)) continue
        await walk(nextLogical)
      }
    }

    await walk(absDir)
    return matches
  }

  async load_skill(skillId: string): Promise<string> {
    if (!this.ctx.sessionSkills) {
      throw new Error('sessionSkills service is not mounted')
    }
    try {
      const content = await this.ctx.sessionSkills.readApprovedSkill(skillId)
      this.loadedSkillIds.add(skillId)
      return content
    } catch (err) {
      this.loadedSkillIds.delete(skillId)
      throw err
    }
  }

  private runWtGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
    const excludeFile = this.ctx.workspace.paths.gitViewDir
      ? path.join(this.ctx.workspace.paths.gitViewDir, 'info', 'exclude')
      : null
    const fullArgs = excludeFile ? ['-c', `core.excludesFile=${excludeFile}`, ...args] : args
    if (cwd === this.ctx.workspace.paths.worktreePath && this.ctx.workspace.paths.worktreeGitDir) {
      return runHardenedWorktreeGit(this.ctx.workspace.paths.worktreeGitDir, cwd, fullArgs, env)
    }
    return runHardenedGit(cwd, fullArgs, env)
  }

  async gitHeadSha(cwd = this.ctx.workspace.paths.worktreePath): Promise<string> {
    const { stdout } = await this.runWtGit(cwd, ['rev-parse', 'HEAD'])
    return stdout.trim()
  }

  async gitStatus(cwd = this.ctx.workspace.paths.worktreePath): Promise<string> {
    const { stdout } = await this.runWtGit(cwd, ['status', '--short'])
    return stdout
  }

  async gitDiff(
    baseSha?: string,
    headSha?: string,
    cwd = this.ctx.workspace.paths.worktreePath,
  ): Promise<string> {
    const args = baseSha && headSha ? ['diff', `${baseSha}..${headSha}`] : ['diff']
    const { stdout } = await this.runWtGit(cwd, args)
    return stdout
  }

  private async unstageNodeModules(cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
    await this.runWtGit(cwd, ['reset', '-q', '--', 'node_modules'], env).catch(() => {})
    try {
      const { stdout: staged } = await this.runWtGit(cwd, ['diff', '--cached', '--name-only'], env)
      const nmPaths = staged
        .split('\n')
        .map((s) => s.trim())
        .filter((p) => p === 'node_modules' || p.endsWith('/node_modules'))
      if (nmPaths.length > 0) {
        await this.runWtGit(cwd, ['reset', '-q', '--', ...nmPaths], env).catch(() => {})
      }
    } catch {
      // Ignore
    }
  }

  private async revParseBlob(
    cwd: string,
    rev: string,
    relPath: string,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.runWtGit(cwd, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${rev}:${relPath}`,
      ])
      return stdout.trim() || null
    } catch {
      return null
    }
  }

  /**
   * Paths the session should commit: every working-tree change relative to HEAD except files
   * that still match the user's starting dirty state and have never been committed by the session.
   */
  private async sessionCommitPaths(cwd: string): Promise<string[] | null> {
    const baseSha = this.ctx.workspace.paths.baseSha
    if (!baseSha) return null
    const tmpIndex = path.join(
      os.tmpdir(),
      `kreeya-commit-idx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tmpIndex }
    try {
      await this.runWtGit(cwd, ['read-tree', 'HEAD'], env)
      await this.runWtGit(cwd, ['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS], env)
      await this.unstageNodeModules(cwd, env)
      const { stdout: treeShaOut } = await this.runWtGit(cwd, ['write-tree'], env)
      const workingTreeSha = treeShaOut.trim()
      const { stdout: changedOut } = await this.runWtGit(cwd, [
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        'HEAD',
        workingTreeSha,
      ])
      const workingChanged = changedOut.split('\0').filter(Boolean)
      const userDirty = new Set(this.ctx.workspace.paths.userDirtyFiles ?? [])
      if (userDirty.size === 0) return workingChanged

      const originalHead = await this.runWtGit(cwd, ['rev-parse', `${baseSha}^`])
        .then((r) => r.stdout.trim())
        .catch(() => '')
      const included: string[] = []
      for (const rel of workingChanged) {
        if (!userDirty.has(rel)) {
          included.push(rel)
          continue
        }
        const workingBlob = await this.revParseBlob(cwd, workingTreeSha, rel)
        const baselineBlob = await this.revParseBlob(cwd, baseSha, rel)
        const headBlob = await this.revParseBlob(cwd, 'HEAD', rel)
        const originalHeadBlob = originalHead
          ? await this.revParseBlob(cwd, originalHead, rel)
          : null
        // Untouched user dirty file: still matches the baseline and the session never committed it.
        if (workingBlob === baselineBlob && headBlob === originalHeadBlob) continue
        included.push(rel)
      }
      return included
    } finally {
      await fs.rm(tmpIndex, { force: true }).catch(() => {})
    }
  }

  async gitSnapshotCommit(worktreePath: string, refName: string): Promise<string> {
    if (this.opts.readOnly) {
      throw new Error('Mutating git tools are stripped in readonly mode')
    }
    await this.runWtGit(worktreePath, ['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS])
    await this.unstageNodeModules(worktreePath)
    const { stdout: treeSha } = await this.runWtGit(worktreePath, ['write-tree'])
    const { stdout: parentSha } = await this.runWtGit(worktreePath, ['rev-parse', 'HEAD'])
    const { stdout: commitSha } = await this.runWtGit(
      worktreePath,
      ['commit-tree', treeSha.trim(), '-p', parentSha.trim(), '-m', `kreeya snapshot ${refName}`],
      {
        GIT_AUTHOR_NAME: 'kreeya',
        GIT_AUTHOR_EMAIL: 'kreeya@local',
        GIT_COMMITTER_NAME: 'kreeya',
        GIT_COMMITTER_EMAIL: 'kreeya@local',
      },
    )
    const sha = commitSha.trim()
    await this.runWtGit(worktreePath, ['update-ref', refName, sha])
    return sha
  }

  async gitCommit(
    message: string,
    cwd = this.ctx.workspace.paths.worktreePath,
  ): Promise<{ sha: string; branch: string }> {
    if (this.opts.readOnly) {
      throw new Error('Mutating git tools are stripped in readonly mode')
    }
    const commitPaths = await this.sessionCommitPaths(cwd)
    if (commitPaths !== null) {
      // Reset any pre-staged index entries (for example from a snapshot commit) so only the
      // session's own paths are committed.
      await this.runWtGit(cwd, ['read-tree', 'HEAD'])
      if (commitPaths.length > 0) {
        // Pass GIT_LITERAL_PATHSPECS=1 so filenames containing git pathspec magic
        // (e.g. `:(glob)**`) are treated strictly as literal paths and cannot stage
        // untouched user edits outside `commitPaths`.
        await this.runWtGit(cwd, ['add', '-A', '--', ...commitPaths], {
          GIT_LITERAL_PATHSPECS: '1',
        })
      }
    } else {
      await this.runWtGit(cwd, ['add', '-A', '--', '.', ...SKILL_EXCLUDE_PATHSPECS])
      await this.unstageNodeModules(cwd)
    }

    // Use the user's configured git name and email from the host repo/global config
    const repoRoot = this.ctx.workspace.paths.repoRoot
    const userName = await runHardenedGit(repoRoot, ['config', '--get', 'user.name'])
      .then((r) => r.stdout.trim())
      .catch(() => '')
    const userEmail = await runHardenedGit(repoRoot, ['config', '--get', 'user.email'])
      .then((r) => r.stdout.trim())
      .catch(() => '')

    const authorName = userName || 'kreeya'
    const authorEmail = userEmail || 'kreeya@local'

    await this.runWtGit(cwd, ['commit', '-m', message], {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    })
    const sha = await this.gitHeadSha(cwd)
    const branch = await this.runWtGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
      .then((r) => r.stdout.trim())
      .catch(() => this.ctx.workspace.paths.sessionBranch ?? 'HEAD')
    return { sha, branch }
  }

  async shell(
    req: { command: string; intentSummary: string },
    opts?: { approvedByUser?: boolean; signal?: AbortSignal; trusted?: boolean },
  ): Promise<ShellToolOutput> {
    const cfg = this.opts.getTurnConfig()
    const decision = await this.ctx.execPolicy.evaluate({
      command: req.command,
      cwd: this.ctx.workspace.paths.worktreePath,
      intentSummary: req.intentSummary,
    })

    if (decision.action === 'deny') {
      return { decision }
    }
    if (decision.action === 'ask' && !opts?.approvedByUser) {
      return { decision }
    }

    const paths = this.ctx.workspace.paths
    // A command can recreate a skill folder inside a Kreeya-managed worktree. Move it out of
    // the way before the next command, exactly as session start does. If the move fails we
    // leave it exposed and sandbox.run refuses to execute (fail closed).
    let skillBackups: Array<{ from: string; to: string }> = []
    if (
      isInsideOrEqual(paths.worktreePath, paths.scratchRoot) &&
      reachableSkillDirs(paths.worktreePath).length > 0
    ) {
      const kreeyaHome = path.dirname(path.dirname(paths.scratchRoot))
      const backupRoot = path.join(
        kreeyaHome,
        'skill-backups',
        paths.sessionId,
        String(Date.now()),
      )
      try {
        const hidden = await hideSkillDirsInWorktree(
          paths.worktreeGitDir,
          paths.worktreePath,
          backupRoot,
        )
        skillBackups = hidden.backedUp
      } catch {
        // Keep refusing: sandbox.run re-checks and will not run while the folder is reachable.
      }
    }

    let exec = await this.ctx.sandbox.run({
      sessionId: this.ctx.workspace.paths.sessionId,
      command: req.command,
      scratchRoot: this.ctx.workspace.paths.scratchRoot,
      worktreeDir: this.ctx.workspace.paths.worktreePath,
      readOnlyWorktree: this.opts.readOnly,
      parentGitDir: this.ctx.workspace.paths.parentGitDir,
      worktreeGitDir: this.ctx.workspace.paths.worktreeGitDir,
      gitViewDir: this.ctx.workspace.paths.gitViewDir,
      extraReadPaths: this.ctx.workspace.paths.extraReadPaths,
      trustedWorkspace: opts?.trusted === true,
      toolchainReadPaths: cfg.security.allowRead.map((p) => p.replace(/^~(?=$|\/)/, os.homedir())),
      skillDirsHidden: this.ctx.workspace.paths.skillDirsHidden,
      allowDomains: cfg.security.allowDomains,
      memoryLimitMb: cfg.security.memoryLimitMb,
      timeoutMs: cfg.security.timeoutMs,
      maxOutputBytes: cfg.security.maxOutputBytes,
      signal: opts?.signal,
    })

    if (skillBackups.length > 0) {
      const notice = formatSkillBackupNotice(skillBackups)
      exec = {
        ...exec,
        stderr: `${exec.stderr}${exec.stderr && !exec.stderr.endsWith('\n') ? '\n' : ''}${notice}\n`,
      }
    }

    if (exec.code !== 0 && /\bgit\s+push\b/.test(req.command)) {
      const hint =
        '\n[sandbox:git] git push is not permitted inside the sandbox (.git is read-only). Ask the user to run /push from Kreeya instead.'
      return {
        decision,
        exec: {
          ...exec,
          stderr: `${exec.stderr}${hint}`,
        },
      }
    }

    return { decision, exec }
  }

  async webSearch(
    query: string,
    opts?: {
      signal?: AbortSignal
      approvedByUser?: boolean
      trusted?: boolean
      maxResults?: number
      nativeSearchAvailable?: boolean
      /** When true, every query requires explicit approval even if the host is allowlisted. */
      requireApproval?: boolean
      /** Destination binding for an approved retry: if provider/url changed, require fresh approval. */
      expectedProvider?: string
      expectedUrl?: string
    },
  ): Promise<NetworkToolResult> {
    const cfg = this.opts.getTurnConfig()
    const wsCfg = cfg.tools.webSearch
    if (!wsCfg.enabled) {
      return {
        text: 'Web search is disabled in config (tools.webSearch.enabled=false).',
        isError: true,
        meta: { decision: 'deny', reason: 'web search disabled' },
      }
    }
    const trimmedQuery = query.trim()
    if (!trimmedQuery) {
      return { text: 'web_search requires a non-empty query.', isError: true }
    }

    const providerId = wsCfg.provider
    if (opts?.expectedProvider && providerId !== opts.expectedProvider) {
      const reason = `web_search provider changed from "${opts.expectedProvider}" to "${providerId}" while approval was pending`
      return {
        text: `[policy:ask] ${reason}`,
        isError: true,
        meta: { provider: providerId, decision: 'ask', reason },
      }
    }
    if (providerId === 'native') {
      if (opts?.nativeSearchAvailable) {
        if (opts?.requireApproval && !opts?.approvedByUser) {
          const reason = 'web_search requires approval for every query'
          return {
            text: `[policy:ask] ${reason}`,
            isError: true,
            meta: { provider: 'native', decision: 'ask', reason },
          }
        }
        return {
          text: 'Native web search is enabled for this model provider; the provider performs searches automatically. No third-party search provider is configured.',
          isError: false,
          meta: { provider: 'native', decision: 'allow' },
        }
      }
      return {
        text: 'Web search is not configured. Set tools.webSearch.provider to "brave", "tavily", "exa", or "searxng" (and configure the API key), or use a model provider with native search (Anthropic, OpenAI, Gemini).',
        isError: true,
        meta: { provider: 'native', decision: 'deny', reason: 'not configured' },
      }
    }

    const provider = getWebSearchProvider(providerId)
    if (!provider) {
      return { text: `Unknown web search provider: ${providerId}`, isError: true }
    }

    let apiKey: string | undefined
    if (provider.requiresApiKey) {
      apiKey = await this.resolveSearchApiKey(providerId)
      if (!apiKey) {
        return {
          text: `Web search provider "${providerId}" is not configured: set ${providerId.toUpperCase()}_API_KEY or store the key in ~/.kreeya/auth.json.`,
          isError: true,
          meta: { provider: providerId, decision: 'deny', reason: 'missing api key' },
        }
      }
    }

    let baseUrl: string | undefined
    if (providerId === 'searxng') {
      if (!wsCfg.searxngBaseUrl) {
        return {
          text: 'Web search provider "searxng" is not configured: set tools.webSearch.searxngBaseUrl.',
          isError: true,
          meta: { provider: providerId, decision: 'deny', reason: 'missing searxngBaseUrl' },
        }
      }
      const validated = validateSearxngBaseUrl(wsCfg.searxngBaseUrl)
      if (!validated.ok) {
        return {
          text: `Invalid tools.webSearch.searxngBaseUrl: ${validated.reason}`,
          isError: true,
          meta: { provider: providerId, decision: 'deny', reason: validated.reason },
        }
      }
      baseUrl = validated.url.toString().replace(/\/$/, '')
    }

    const maxResults = Math.max(1, Math.min(opts?.maxResults ?? wsCfg.maxResults, 20))
    const request = provider.buildRequest({ query: trimmedQuery, maxResults, apiKey, baseUrl })
    let host: string
    try {
      host = new URL(request.url).host
    } catch {
      return { text: `Invalid search request URL: ${request.url}`, isError: true }
    }

    // Every outbound request goes through the network policy (and the fail-closed exec gate).
    const decision = this.ctx.execPolicy.evaluateNetwork({
      tool: 'web_search',
      url: request.url,
      host,
    })
    if (decision.action === 'deny') {
      return {
        text: `[policy:deny] ${decision.reason}`,
        isError: true,
        meta: { provider: providerId, decision: 'deny', reason: decision.reason, url: request.url, host },
      }
    }
    if (decision.action === 'ask' && !opts?.approvedByUser) {
      return {
        text: `[policy:ask] ${decision.reason}`,
        isError: true,
        meta: { provider: providerId, decision: 'ask', reason: decision.reason, url: request.url, host },
      }
    }
    if (opts?.expectedUrl && request.url !== opts.expectedUrl) {
      const reason = 'web_search destination URL changed while approval was pending'
      return {
        text: `[policy:ask] ${reason}`,
        isError: true,
        meta: { provider: providerId, decision: 'ask', reason, url: request.url, host },
      }
    }
    if (decision.action === 'allow' && opts?.requireApproval && !opts?.approvedByUser) {
      const reason = 'web_search requires approval for every query'
      return {
        text: `[policy:ask] ${reason}`,
        isError: true,
        meta: { provider: providerId, decision: 'ask', reason, url: request.url, host },
      }
    }

    const timeoutMs = wsCfg.timeoutMs
    const controller = new AbortController()
    const onAbort = () => controller.abort(opts?.signal?.reason)
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort(opts.signal.reason)
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(
      () => controller.abort(new Error(`web search timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    timer.unref?.()

    try {
      const res = await fetch(request.url, { ...request.init, signal: controller.signal })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        return {
          text: `Web search provider "${providerId}" returned HTTP ${res.status}: ${body.slice(0, 300)}`,
          isError: true,
          meta: { provider: providerId, decision: 'allow', url: request.url, host },
        }
      }
      const payload = await res.json()
      const results = provider.parseResponse(payload).slice(0, maxResults)
      if (results.length === 0) {
        return {
          text: `No web results for "${trimmedQuery}".`,
          isError: false,
          meta: { provider: providerId, decision: 'allow', url: request.url, host, results: [] },
        }
      }
      const formatted = results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
        .join('\n\n')
      return {
        text: truncateWithNotice(formatted, wsCfg.maxTotalChars),
        isError: false,
        meta: { provider: providerId, decision: 'allow', url: request.url, host, results },
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        text: `Web search failed: ${msg}`,
        isError: true,
        meta: { provider: providerId, decision: 'allow', url: request.url, host },
      }
    } finally {
      clearTimeout(timer)
      opts?.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Tear down the browse() driver and any open page. Idempotent. */
  async closeBrowse(): Promise<void> {
    const page = this.browsePage
    this.browsePage = null
    if (page) await page.close().catch(() => {})
    const backend = this.browseBackend
    this.browseBackend = null
    this.browseBackendId = null
    if (backend) await backend.close().catch(() => {})
  }

  private ensureBrowseBackend(id: BrowseBackendId): BrowseBackend {
    if (this.browseBackend && this.browseBackendId === id) return this.browseBackend
    if (this.browseBackend) {
      void this.browseBackend.close().catch(() => {})
      this.browseBackend = null
      this.browsePage = null
    }
    const factory = this.opts.createBrowseBackend ?? ((bid: BrowseBackendId) => createBrowseBackend(bid))
    this.browseBackend = factory(id)
    this.browseBackendId = id
    return this.browseBackend
  }

  /**
   * `browse()` — roadmap feature #40.
   *
   * Read vs act split:
   *   - `read` may be auto-approved for an allowlisted host (the network policy returns
   *     `allow`, so no prompt is needed).
   *   - `click` / `type` ALWAYS require a fresh approval (`approvedByUser: true`). They are
   *     never satisfied by an allow-session grant, even on an allowlisted host.
   *
   * Egress: every request the page makes — the initial document, redirect hops, and
   * sub-resource loads — is handed to `authorizeNavigation`, which calls
   * `execPolicy.evaluateNetwork({ tool: 'browse', ... })`. There is no out-of-band fetch
   * path. Sub-resources and redirects must be on the allowlist; only the exact URL the user
   * approved may be reached on an `ask` decision.
   */
  async browse(
    req: BrowseRequest,
    opts?: { signal?: AbortSignal; approvedByUser?: boolean; trusted?: boolean },
  ): Promise<NetworkToolResult> {
    const cfg = this.opts.getTurnConfig()
    const bCfg = cfg.tools.browse
    if (!bCfg.enabled) {
      return {
        text: 'browse is disabled in config (tools.browse.enabled=false).',
        isError: true,
        meta: { decision: 'deny', reason: 'browse disabled', action: req.action },
      }
    }

    const action = req.action
    if (action !== 'read' && action !== 'click' && action !== 'type') {
      return {
        text: `Unknown browse action: ${String(action)}. Use "read", "click", or "type".`,
        isError: true,
        meta: { decision: 'deny', reason: 'unknown action' },
      }
    }

    // ---- act surface: always a fresh approval, never an allow-session grant ----------
    if (action !== 'read' && opts?.approvedByUser !== true) {
      const reason = `browse action "${action}" always requires fresh user approval (never covered by an allow-session grant)`
      return {
        text: `[policy:ask] ${reason}`,
        isError: true,
        meta: { decision: 'ask', reason, action, url: this.browsePage?.url },
      }
    }

    if (action === 'click' || action === 'type') {
      const selector = (req.selector ?? '').trim()
      if (!selector) {
        return {
          text: `browse action "${action}" requires a non-empty selector.`,
          isError: true,
          meta: { decision: 'deny', reason: 'missing selector', action },
        }
      }
      if (action === 'type' && typeof req.text !== 'string') {
        return {
          text: 'browse action "type" requires a text value.',
          isError: true,
          meta: { decision: 'deny', reason: 'missing text', action },
        }
      }
      const page = this.browsePage
      if (!page) {
        return {
          text: `No page is open. Call browse with action "read" and a url first.`,
          isError: true,
          meta: { decision: 'deny', reason: 'no open page', action },
        }
      }
      // Defense in depth: re-check the current page against the policy before acting on it
      // (a hardDeny rule may have been added since the page was opened).
      const currentUrl = page.url
      const currentHost = safeHost(currentUrl)
      if (currentHost) {
        const recheck = this.ctx.execPolicy.evaluateNetwork({
          tool: 'browse',
          url: currentUrl,
          host: currentHost,
        })
        if (recheck.action === 'deny') {
          return {
            text: `[policy:deny] ${recheck.reason}`,
            isError: true,
            meta: { decision: 'deny', reason: recheck.reason, action, url: currentUrl, host: currentHost },
          }
        }
      }
      try {
        if (action === 'click') await page.click(selector)
        else await page.type(selector, req.text ?? '')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          text: `browse ${action} failed: ${msg}`,
          isError: true,
          meta: { decision: 'allow', action, url: page.url, backend: bCfg.backend },
        }
      }
      return this.readOpenPage(page, bCfg, action)
    }

    // ---- read surface ----------------------------------------------------------------
    const explicitUrl = (req.url ?? '').trim()
    if (!explicitUrl && this.browsePage) {
      // Re-read the page that is already open, without navigating anywhere new.
      const currentUrl = this.browsePage.url
      const currentHost = safeHost(currentUrl)
      if (currentHost) {
        const recheck = this.ctx.execPolicy.evaluateNetwork({
          tool: 'browse',
          url: currentUrl,
          host: currentHost,
        })
        if (recheck.action === 'deny') {
          return {
            text: `[policy:deny] ${recheck.reason}`,
            isError: true,
            meta: { decision: 'deny', reason: recheck.reason, action, url: currentUrl, host: currentHost },
          }
        }
      }
      return this.readOpenPage(this.browsePage, bCfg, action)
    }
    const rawUrl = explicitUrl
    if (!rawUrl) {
      return {
        text: 'browse action "read" requires a url (no page is currently open).',
        isError: true,
        meta: { decision: 'deny', reason: 'missing url', action },
      }
    }
    const normalized = normalizeBrowseUrl(rawUrl)
    if (!normalized.ok) {
      return {
        text: `[policy:deny] ${normalized.reason}`,
        isError: true,
        meta: { decision: 'deny', reason: normalized.reason, action, url: rawUrl },
      }
    }
    const targetUrl = normalized.url
    const host = safeHost(targetUrl) ?? ''

    const decision = this.ctx.execPolicy.evaluateNetwork({ tool: 'browse', url: targetUrl, host })
    if (decision.action === 'deny') {
      return {
        text: `[policy:deny] ${decision.reason}`,
        isError: true,
        meta: { decision: 'deny', reason: decision.reason, action, url: targetUrl, host },
      }
    }
    if (decision.action === 'ask' && opts?.approvedByUser !== true) {
      return {
        text: `[policy:ask] ${decision.reason}`,
        isError: true,
        meta: { decision: 'ask', reason: decision.reason, action, url: targetUrl, host },
      }
    }

    // Every request the page makes goes through the network policy. Only the exact URL the
    // user approved may be reached on an `ask` decision; redirects, click-triggered
    // navigations, and sub-resources must be on the allowlist.
    const authorizeNavigation: BrowseAuthorizeNavigation = (requestUrl, kind) => {
      const requestHost = safeHost(requestUrl)
      if (!requestHost) return { allow: false, reason: `invalid URL: ${requestUrl}` }
      const d = this.ctx.execPolicy.evaluateNetwork({
        tool: 'browse',
        url: requestUrl,
        host: requestHost,
      })
      if (d.action === 'allow') return { allow: true }
      if (
        d.action === 'ask' &&
        opts?.approvedByUser === true &&
        kind === 'document' &&
        requestUrl === targetUrl
      ) {
        return { allow: true }
      }
      return { allow: false, reason: `[${kind}] ${d.action}: ${d.reason}` }
    }

    let page: BrowsePage
    try {
      const backend = this.ensureBrowseBackend(bCfg.backend)
      // Close the previous page before opening a new one so only one page is ever live.
      const previous = this.browsePage
      this.browsePage = null
      if (previous) await previous.close().catch(() => {})
      page = await backend.open(targetUrl, {
        authorizeNavigation,
        timeoutMs: bCfg.timeoutMs,
        signal: opts?.signal,
      })
      this.browsePage = page
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        text: `browse failed: ${msg}`,
        isError: true,
        meta: { decision: 'allow', action, url: targetUrl, host, backend: bCfg.backend },
      }
    }

    return this.readOpenPage(page, bCfg, action)
  }

  /** Read the open page, wrap it in the trust boundary, and cap it. */
  private async readOpenPage(
    page: BrowsePage,
    bCfg: KreeyaConfig['tools']['browse'],
    action: BrowseRequest['action'],
  ): Promise<NetworkToolResult> {
    const finalUrl = page.url
    const host = safeHost(finalUrl) ?? ''
    const title = await page.title().catch(() => '')
    const rawText = await page.text().catch(() => '')

    // Cap the page text at maxPageChars, then make sure the whole block (trust-boundary
    // tags included) also fits inside maxTotalChars. `truncateWithNotice` appends a notice
    // on top of the limit, so shrink the budget until the block actually fits.
    const overhead = formatUntrustedPageBlock({ url: finalUrl, title, text: '' }).length
    const textBudget = Math.max(0, bCfg.maxTotalChars - overhead)
    let pageText = truncateWithNotice(rawText, Math.min(bCfg.maxPageChars, textBudget))
    for (let i = 0; i < 6 && pageText.length > textBudget; i++) {
      const excess = pageText.length - textBudget
      const next = Math.min(bCfg.maxPageChars, textBudget) - excess - 8
      if (next < 1) {
        // No room left for a notice: hard-slice so the cap still holds.
        pageText = `${rawText.slice(0, Math.max(0, textBudget - 1))}…`
        break
      }
      pageText = truncateWithNotice(rawText, next)
    }
    const block = formatUntrustedPageBlock({ url: finalUrl, title, text: pageText })

    return {
      text: block,
      isError: false,
      meta: {
        decision: 'allow',
        action,
        url: finalUrl,
        host,
        title,
        backend: bCfg.backend,
      },
    }
  }

  private async resolveSearchApiKey(provider: string): Promise<string | undefined> {
    if (this.opts.resolveSecret) {
      const key = await this.opts.resolveSecret(provider).catch(() => undefined)
      if (key) return key
    }
    const authStore = (
      this.ctx as unknown as {
        authStore?: { resolveSecret(ref: string): Promise<string | undefined> }
      }
    ).authStore
    if (authStore) {
      const key = await authStore.resolveSecret(provider).catch(() => undefined)
      if (key) return key
    }
    const envMap: Record<string, string[]> = {
      brave: ['BRAVE_API_KEY'],
      tavily: ['TAVILY_API_KEY'],
      exa: ['EXA_API_KEY'],
    }
    for (const envVar of envMap[provider] ?? []) {
      if (process.env[envVar]) return process.env[envVar]
    }
    return undefined
  }
}

/** Lower-cased host of a URL, or null when it does not parse. */
function safeHost(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

/**
 * `browse()` only speaks http(s). `file:`, `data:`, `javascript:`, `chrome:`, and friends are
 * rejected before the policy is even consulted — a headless browser pointed at `file://`
 * would read the host filesystem, which is outside the worktree boundary.
 */
function normalizeBrowseUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: `not a valid URL: ${raw}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `browse only supports http: and https: URLs (got ${parsed.protocol})`,
    }
  }
  return { ok: true, url: parsed.toString() }
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__GLOBSTAR_SLASH__/g, '(?:.*/)?')
    .replace(/__GLOBSTAR__/g, '.*')
  return new RegExp(`^${escaped}$`)
}
