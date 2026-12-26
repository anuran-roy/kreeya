import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    sessionInstructions: SessionInstructionsService
  }
}

export interface InstructionEntry {
  logicalPath: string
  canonicalPath: string
  trust: 'host-global' | 'repo-untrusted'
  sha256: string
  content: string
  bytes: number
}

export interface InstructionDelta {
  added: InstructionEntry[]
  updated: InstructionEntry[]
  removed: string[]
  rejectedSymlinks: string[]
}

const DEFAULT_MAX_PROJECT_BYTES = 64 * 1024
const CANDIDATE_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const
const LOCAL_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md'] as const

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

export function formatInstructionBlock(entry: InstructionEntry): string {
  if (entry.trust === 'host-global') {
    return `<host_instructions path="${entry.logicalPath}" trust="host-global">\n${entry.content}\n</host_instructions>`
  }
  return `<repo_instructions path="${entry.logicalPath}" trust="untrusted">\n${entry.content}\n</repo_instructions>`
}

export function formatInstructionTailUpdate(entry: InstructionEntry): string {
  return `<instruction_update path="${entry.logicalPath}" sha256="${entry.sha256}" trust="${entry.trust}">\n${entry.content}\n</instruction_update>`
}

export class SessionInstructionsService extends Service {
  private readonly loaded = new Map<string, InstructionEntry>()
  private readonly seenRealpaths = new Set<string>()
  private totalProjectBytes = 0

  constructor(
    ctx: Context,
    private readonly opts: {
      hostGlobalPath: string // ~/.kreeya/AGENTS.md
      hostGlobalFallbackPath?: string // Optional ~/.claude/CLAUDE.md if opted in
      worktreeRoot: string // ~/.kreeya/scratch/<id>/worktree
      maxProjectBytes?: number
    },
    initialEntries: InstructionEntry[] = [],
  ) {
    super(ctx, 'sessionInstructions')
    for (const entry of initialEntries) {
      this.loaded.set(entry.logicalPath, entry)
      this.seenRealpaths.add(entry.canonicalPath)
      if (entry.trust === 'repo-untrusted') {
        this.totalProjectBytes += entry.bytes
      }
    }
  }

  getLoadedInstructions(): InstructionEntry[] {
    return [...this.loaded.values()]
  }

  private async resolveSafeRepoFile(
    filePath: string,
    realWorktreeRoot: string,
  ): Promise<{ canonicalPath: string; content: string } | null> {
    const stat = await fs.lstat(filePath).catch(() => null)
    if (!stat) return null

    const canonicalPath = await fs.realpath(filePath).catch(() => null)
    if (!canonicalPath) {
      if (stat.isSymbolicLink()) {
        throw new Error(`Broken symlink rejected for instruction file: ${filePath}`)
      }
      return null
    }

    // Reject symlinks escaping the worktree boundary
    if (!isInsideRoot(canonicalPath, realWorktreeRoot)) {
      throw new Error(`Symlink escape rejected for instruction file: ${filePath}`)
    }

    const targetStat = await fs.stat(canonicalPath).catch(() => null)
    if (!targetStat?.isFile()) return null

    // Never expand @path imports in the unsandboxed host daemon
    const content = await fs.readFile(canonicalPath, 'utf8')
    return { canonicalPath, content }
  }

  private async scanDir(
    dir: string,
    realWorktreeRoot: string,
    rejectedSymlinks: string[],
  ): Promise<InstructionEntry[]> {
    const found: InstructionEntry[] = []

    for (const name of CANDIDATE_NAMES) {
      const full = path.join(dir, name)
      try {
        const res = await this.resolveSafeRepoFile(full, realWorktreeRoot)
        if (res) {
          found.push({
            logicalPath: path.relative(realWorktreeRoot, full),
            canonicalPath: res.canonicalPath,
            trust: 'repo-untrusted',
            sha256: sha256Hex(res.content),
            content: res.content,
            bytes: Buffer.byteLength(res.content, 'utf8'),
          })
          break // AGENTS.md primary wins over CLAUDE.md fallback
        }
      } catch {
        rejectedSymlinks.push(full)
      }
    }

    for (const name of LOCAL_CANDIDATES) {
      const full = path.join(dir, name)
      try {
        const res = await this.resolveSafeRepoFile(full, realWorktreeRoot)
        if (res) {
          found.push({
            logicalPath: path.relative(realWorktreeRoot, full),
            canonicalPath: res.canonicalPath,
            trust: 'repo-untrusted',
            sha256: sha256Hex(res.content),
            content: res.content,
            bytes: Buffer.byteLength(res.content, 'utf8'),
          })
          break
        }
      } catch {
        rejectedSymlinks.push(full)
      }
    }

    return found
  }

  // Called ONLY at human turn boundaries for host-global + root-to-cwd chain
  async scanAtUserTurn(cwd: string): Promise<InstructionDelta> {
    const realWorktreeRoot = await fs.realpath(this.opts.worktreeRoot)
    const realCwd = await fs.realpath(cwd)
    const cap = this.opts.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES

    const rejectedSymlinks: string[] = []
    const discovered: InstructionEntry[] = []
    const dedupRealpaths = new Set<string>()

    let globalContent = await fs.readFile(this.opts.hostGlobalPath, 'utf8').catch(() => null)
    let globalPathUsed = this.opts.hostGlobalPath
    let globalLogical = '~/.kreeya/AGENTS.md'
    if (globalContent === null && this.opts.hostGlobalFallbackPath) {
      globalContent = await fs.readFile(this.opts.hostGlobalFallbackPath, 'utf8').catch(() => null)
      globalPathUsed = this.opts.hostGlobalFallbackPath
      globalLogical = '~/.claude/CLAUDE.md'
    }
    if (globalContent !== null) {
      discovered.push({
        logicalPath: globalLogical,
        canonicalPath: globalPathUsed,
        trust: 'host-global',
        sha256: sha256Hex(globalContent),
        content: globalContent,
        bytes: Buffer.byteLength(globalContent, 'utf8'),
      })
    }

    const dirs: string[] = [realWorktreeRoot]
    if (isInsideRoot(realCwd, realWorktreeRoot)) {
      const parts = path.relative(realWorktreeRoot, realCwd).split(path.sep).filter(Boolean)
      let cur = realWorktreeRoot
      for (const part of parts) {
        cur = path.join(cur, part)
        dirs.push(cur)
      }
    }

    const repoEntries: InstructionEntry[] = []
    for (const dir of dirs) {
      const hits = await this.scanDir(dir, realWorktreeRoot, rejectedSymlinks)
      for (const hit of hits) {
        if (dedupRealpaths.has(hit.canonicalPath)) continue
        dedupRealpaths.add(hit.canonicalPath)
        repoEntries.push(hit)
      }
    }

    // Keep closest (most specific) files first within byte budget
    let usedBytes = 0
    const keptRepo: InstructionEntry[] = []
    for (let i = repoEntries.length - 1; i >= 0; i--) {
      const entry = repoEntries[i]
      if (usedBytes + entry.bytes <= cap) {
        keptRepo.unshift(entry)
        usedBytes += entry.bytes
      } else if (keptRepo.length === 0) {
        const sliced = Buffer.from(entry.content, 'utf8').subarray(0, cap).toString('utf8')
        keptRepo.unshift({
          ...entry,
          content: sliced,
          bytes: Buffer.byteLength(sliced, 'utf8'),
          sha256: sha256Hex(sliced),
        })
        usedBytes = cap
        break
      }
    }
    this.totalProjectBytes = usedBytes

    const nextMap = new Map<string, InstructionEntry>()
    for (const entry of [...discovered, ...keptRepo]) {
      nextMap.set(entry.logicalPath, entry)
    }

    const added: InstructionEntry[] = []
    const updated: InstructionEntry[] = []
    const removed: string[] = []

    for (const [k, entry] of nextMap) {
      const prev = this.loaded.get(k)
      if (!prev) added.push(entry)
      else if (prev.sha256 !== entry.sha256) updated.push(entry)
    }
    for (const k of this.loaded.keys()) {
      if (!nextMap.has(k)) removed.push(k)
    }

    this.loaded.clear()
    this.seenRealpaths.clear()
    for (const [k, entry] of nextMap) {
      this.loaded.set(k, entry)
      this.seenRealpaths.add(entry.canonicalPath)
    }

    return { added, updated, removed, rejectedSymlinks }
  }

  // Called lazily by host read/edit/grep tools when entering deeper subdirectories
  async discoverSubdirectory(targetFilePath: string): Promise<InstructionEntry[]> {
    const realWorktreeRoot = await fs.realpath(this.opts.worktreeRoot)
    const targetDir = path.dirname(targetFilePath)
    const realTargetDir = await fs.realpath(targetDir).catch(() => null)
    if (!realTargetDir || !isInsideRoot(realTargetDir, realWorktreeRoot)) return []

    const cap = this.opts.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES
    const rejected: string[] = []
    const newlyLoaded: InstructionEntry[] = []

    const parts = path.relative(realWorktreeRoot, realTargetDir).split(path.sep).filter(Boolean)
    let cur = realWorktreeRoot
    for (const part of parts) {
      cur = path.join(cur, part)
      const hits = await this.scanDir(cur, realWorktreeRoot, rejected)
      for (const hit of hits) {
        if (this.seenRealpaths.has(hit.canonicalPath)) continue
        if (this.totalProjectBytes + hit.bytes > cap) continue
        this.seenRealpaths.add(hit.canonicalPath)
        this.loaded.set(hit.logicalPath, hit)
        this.totalProjectBytes += hit.bytes
        newlyLoaded.push(hit)
      }
    }

    return newlyLoaded
  }
}
