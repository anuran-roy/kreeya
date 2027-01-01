import crypto from 'node:crypto'
import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    sandbox: NonoCliSandbox
  }
}

export interface NonoShellSpec {
  sessionId: string
  command: string // Executed via shell -c INSIDE nono (never on host shell)
  scratchRoot: string // ~/.kreeya/scratch/<session-id> (RW)
  worktreeDir: string // Working directory (RW for root/isolated-write; RO for readonly sub-agent)
  readOnlyWorktree?: boolean
  parentGitDir: string // <repo>/.git (NEVER mounted wholesale; only objects/refs/packed-refs/HEAD)
  worktreeGitDir?: string // <repo>/.git/worktrees/<name> (mounted READ-ONLY)
  gitViewDir?: string // Host-owned read-only git common-dir view outside scratchRoot
  extraReadPaths?: string[] // Additional host paths mounted READ-ONLY (e.g. repo node_modules)
  /** Set only when the user trusts the workspace; gates toolchainReadPaths below. Defaults to false. */
  trustedWorkspace?: boolean
  /** Language toolchains (Go, Rust, ...) and user `security.allowRead` paths: READ-ONLY, trusted only. */
  toolchainReadPaths?: string[]
  /**
   * Informational only: whether the host hid skill dirs at provisioning time. It NEVER skips the
   * per-command check below. Every command is refused while `.kreeya/skills` or `.agents/skills`
   * is reachable in `worktreeDir`, because Linux Landlock cannot deny a sub-path of an allowed
   * directory, and a flag set at provisioning can go stale (read-only sessions, recreated dirs).
   */
  skillDirsHidden?: boolean
  allowDomains: string[]
  memoryLimitMb: number
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
  /** Extra environment variables (e.g. agent API keys). Reserved keys like HOME/PATH still win. */
  extraEnv?: Record<string, string>
  /** Streaming callback invoked as stdout/stderr chunks arrive (before output truncation). */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  /** True when the host-side RSS watchdog killed the process tree for exceeding memoryLimitMb. */
  memoryExceeded?: boolean
}

export interface NonoCliSandboxOptions {
  nonoBin?: string
  supportsMemoryFlag?: boolean
  /** Override `ps` binary path for the host-side RSS watchdog (default: `'ps'`). */
  psBin?: string
  /** Override polling interval in ms for the host-side RSS watchdog (default: `250`). */
  rssPollIntervalMs?: number
}

function createNoTmpNonoProfile(isLinux: boolean): string {
  const profilePath = path.join(
    os.tmpdir(),
    `kreeya-nono-profile-${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`,
  )
  const writeFiles = isLinux
    ? ['/dev/null', '/dev/zero', '/dev/full', '/dev/tty', '/dev/stdout', '/dev/stderr']
    : [
        '/dev/null',
        '/dev/zero',
        '/dev/full',
        '/dev/tty',
        '/dev/stdout',
        '/dev/stderr',
        '/dev/random',
        '/dev/urandom',
        '/dev/dtracehelper',
      ]
  const writeDirs = isLinux ? ['/dev/fd', '/dev/pts', '/proc/self/fd'] : ['/dev/fd']
  const profile = {
    meta: { name: 'kreeya-sandbox', version: '1.0.0' },
    extends: 'default',
    groups: {
      exclude: ['system_write_macos', 'system_write_linux'],
    },
    filesystem: {
      write_file: writeFiles.filter((p) => fs.existsSync(p)),
      write: writeDirs.filter((p) => fs.existsSync(p)),
      // NOTE: no `deny` of skill dirs here. Linux Landlock cannot deny a sub-path of an
      // allowed directory, so nono refuses to start any command with such a rule. Skill
      // dirs are instead kept out of the worktree entirely (see @kreeya/workspace
      // hideSkillDirsInWorktree / materializeSkillView), which works on every OS.
    },
  }
  fs.writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  return profilePath
}

export function buildNonoArgs(
  spec: NonoShellSpec,
  opts: {
    isLinux: boolean
    supportsMemoryFlag?: boolean
    profilePath?: string
  },
): string[] {
  const args: string[] = ['run', '--silent', '--no-diagnostics']

  if (opts.profilePath) {
    args.push('--profile', opts.profilePath, '--workdir', spec.worktreeDir)
  }

  args.push('--allow', spec.scratchRoot)

  const seenRoDir = new Set<string>()
  const seenRoFile = new Set<string>()
  const addRoDir = (p?: string) => {
    if (!p || seenRoDir.has(p) || !fs.existsSync(p)) return
    seenRoDir.add(p)
    args.push('--read', p)
  }
  const addRoFile = (p?: string) => {
    if (!p || seenRoFile.has(p) || !fs.existsSync(p)) return
    seenRoFile.add(p)
    args.push('--read-file', p)
  }

  // Never grant the entire parent .git directory (protects .git/config tokens/remotes).
  // Grant read access ONLY to the host-owned gitViewDir, objects, refs, packed-refs, HEAD,
  // and this session's specific worktrees/<name> directory.
  if (spec.gitViewDir) {
    addRoDir(spec.gitViewDir)
  }
  addRoDir(path.join(spec.parentGitDir, 'objects'))
  addRoDir(path.join(spec.parentGitDir, 'refs'))
  addRoFile(path.join(spec.parentGitDir, 'packed-refs'))
  addRoFile(path.join(spec.parentGitDir, 'HEAD'))
  if (spec.worktreeGitDir && spec.worktreeGitDir !== spec.parentGitDir) {
    addRoDir(spec.worktreeGitDir)
  } else {
    addRoFile(path.join(spec.parentGitDir, 'index'))
  }

  // Toolchain read+execute grants apply if and only if the user trusts the workspace.
  const toolchainPaths = spec.trustedWorkspace ? (spec.toolchainReadPaths ?? []) : []
  for (const roPath of [...(spec.extraReadPaths ?? []), ...toolchainPaths]) {
    if (!roPath) continue
    let stat: fs.Stats | null = null
    try {
      stat = fs.statSync(roPath)
    } catch {
      // Preserve the historical behavior for paths that do not exist yet (e.g. test fixtures).
    }
    if (stat?.isFile()) {
      if (seenRoFile.has(roPath)) continue
      seenRoFile.add(roPath)
      args.push('--read-file', roPath)
    } else {
      if (seenRoDir.has(roPath)) continue
      seenRoDir.add(roPath)
      args.push('--read', roPath)
    }
  }

  if (spec.readOnlyWorktree) {
    args.push('--read', spec.worktreeDir)
  } else {
    args.push('--allow-cwd')
  }

  if (spec.allowDomains.length > 0) {
    for (const domain of spec.allowDomains) {
      args.push('--allow-domain', domain)
    }
  } else {
    args.push('--block-net')
  }

  const useCgroupMemory = Boolean(opts.isLinux && opts.supportsMemoryFlag && spec.memoryLimitMb > 0)
  if (useCgroupMemory) {
    args.push('--memory', `${spec.memoryLimitMb}M`)
  }

  // Wrap shell execution via argv inside nono so host never parses the command string.
  // Enable pipefail when supported so failed pipeline stages are never hidden.
  //
  // Why we do NOT fall back to `ulimit` / `rlimit` when cgroup v2 is unavailable (macOS or
  // Linux containers without a delegated cgroup v2 subtree):
  //   - `RLIMIT_RSS` (`ulimit -m`) is ignored by macOS (XNU) and modern Linux kernels.
  //   - `RLIMIT_DATA` (`ulimit -d`) does not cover `mmap()` allocations used by V8, Rust, Go,
  //     and modern allocators.
  //   - `RLIMIT_AS` (`ulimit -v`) caps virtual address space rather than resident memory and
  //     crashes Node/V8 and Go runtimes that reserve >2 GiB of virtual address space upfront.
  //   - macOS's `memorystatus_control` (jetsam) requires private entitlements unavailable to
  //     unprivileged user processes.
  //
  // Instead, `NonoCliSandbox.run()` enforces `memoryLimitMb` via a host-side RSS watchdog that
  // polls the child process tree's aggregate RSS and SIGKILLs the process group if it exceeds
  // the limit (`probe.memoryCap === 'rss-watchdog'`, surfaced as `mem:watchdog` in the TUI).
  const shellBin = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
  const wrappedCommand = `set -o pipefail 2>/dev/null || true\n${spec.command}`
  args.push('--', '/usr/bin/env', `HOME=${spec.scratchRoot}`, shellBin, '-c', wrappedCommand)
  return args
}

/** Repo-relative skill dirs that must never be readable from a sandboxed shell. */
export const SANDBOX_SKILL_DIR_RELPATHS = ['.kreeya/skills', '.agents/skills'] as const

/**
 * Skill dirs reachable from `worktreeDir` (following symlinks, i.e. as the sandboxed shell
 * would see them). Any stat error other than "does not exist" counts as reachable (fail closed).
 */
export function reachableSkillDirs(worktreeDir: string): string[] {
  const found: string[] = []
  for (const rel of SANDBOX_SKILL_DIR_RELPATHS) {
    try {
      fs.statSync(path.join(worktreeDir, rel))
      found.push(rel)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') found.push(rel)
    }
  }
  return found
}

/**
 * Active memory enforcement backend for sandboxed shell commands:
 * - `'cgroup'`: Kernel-enforced Linux cgroup v2 limit via `nono --memory`.
 * - `'rss-watchdog'`: Host-side polling watchdog summing aggregate RSS across the child process
 *   tree (used on macOS, where `nono --memory` is unavailable, and on Linux containers without
 *   a delegated cgroup v2 subtree). This is a soft cap: a rapid allocation spike can briefly
 *   overshoot between poll ticks before the process group is reaped with SIGKILL.
 * - `'unsupported'`: Neither cgroup v2 nor `ps` is available; only wall-clock timeout and output
 *   byte caps apply.
 */
export type MemoryCapBackend = 'cgroup' | 'rss-watchdog' | 'unsupported'

export interface NonoProbeResult {
  installed: boolean
  version?: string
  binary: string
  memoryCap?: MemoryCapBackend
}

/**
 * Parses POSIX `ps -eo pid=,ppid=,pgid=,rss=` output and returns the aggregate resident memory
 * (in KiB) and PIDs belonging to `rootPid`'s process tree. Takes the union of:
 *   1. All processes with `pgid === rootPid` (catches children reparented to PID 1).
 *   2. All descendants reachable from `rootPid` via `ppid` (catches grandchildren that call
 *      `setsid()` to leave the original process group).
 */
export function parseProcessTreeRssKb(
  psOutput: string,
  rootPid: number,
): { totalRssKb: number; pids: number[] } {
  const byPid = new Map<number, { ppid: number; pgid: number; rssKb: number }>()
  const childrenByPpid = new Map<number, number[]>()

  for (const line of psOutput.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 4) continue
    const pid = Number.parseInt(parts[0], 10)
    const ppid = Number.parseInt(parts[1], 10)
    const pgid = Number.parseInt(parts[2], 10)
    const rssKb = Number.parseInt(parts[3], 10)
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid) || !Number.isFinite(rssKb)) {
      continue
    }
    byPid.set(pid, { ppid, pgid, rssKb })
    let list = childrenByPpid.get(ppid)
    if (!list) {
      list = []
      childrenByPpid.set(ppid, list)
    }
    list.push(pid)
  }

  const matched = new Set<number>()
  const queue: number[] = []
  const enqueue = (pid: number) => {
    if (matched.has(pid)) return
    matched.add(pid)
    queue.push(pid)
  }

  if (byPid.has(rootPid)) enqueue(rootPid)
  for (const [pid, info] of byPid) {
    if (info.pgid === rootPid) enqueue(pid)
  }
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const childPid of childrenByPpid.get(cur) ?? []) {
      enqueue(childPid)
    }
  }

  let totalRssKb = 0
  for (const pid of matched) {
    totalRssKb += byPid.get(pid)?.rssKb ?? 0
  }
  return { totalRssKb, pids: [...matched] }
}

function probePsAvailable(psBin: string): boolean {
  try {
    execFileSync(psBin, ['-eo', 'pid=,ppid=,pgid=,rss='], {
      timeout: 2_000,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

function measureProcessTreeRssKb(
  rootPid: number,
  psBin: string,
): Promise<{ totalRssKb: number; pids: number[] } | null> {
  return new Promise((resolve) => {
    execFile(
      psBin,
      ['-eo', 'pid=,ppid=,pgid=,rss='],
      { encoding: 'utf8', timeout: 2_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        resolve(parseProcessTreeRssKb(stdout, rootPid))
      },
    )
  })
}

export function probeNonoBinary(nonoBin = 'nono'): NonoProbeResult {
  try {
    const out = execFileSync(nonoBin, ['--version'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    const match = /(\d+\.\d+\.\d+(?:-[^\s]+)?)/.exec(out)
    return {
      installed: true,
      version: match ? match[1] : out.split(/\s+/)[1] || out || undefined,
      binary: nonoBin,
    }
  } catch {
    return { installed: false, binary: nonoBin }
  }
}

function probeNonoSupportsMemoryFlag(nonoBin: string): boolean {
  try {
    execFileSync(
      nonoBin,
      [
        'run',
        '--silent',
        '--no-diagnostics',
        '--allow-cwd',
        '--block-net',
        '--memory',
        '256M',
        '--',
        '/bin/sh',
        '-c',
        'true',
      ],
      {
        timeout: 3_000,
        stdio: 'ignore',
      },
    )
    return true
  } catch {
    return false
  }
}

export function detectToolchainReadPaths(): string[] {
  const roots = new Set<string>()
  const home = os.homedir()
  const candidates = [process.execPath]
  for (const bin of ['node', 'bun', 'pnpm']) {
    try {
      const resolved = execFileSync('/usr/bin/which', [bin], {
        encoding: 'utf8',
        timeout: 1_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (resolved) candidates.push(resolved)
    } catch {
      // Binary not installed
    }
  }
  for (const binPath of candidates) {
    try {
      const real = fs.realpathSync(binPath)
      const binDir = path.dirname(real)
      const prefix = path.basename(binDir) === 'bin' ? path.dirname(binDir) : binDir
      if (
        prefix !== '/' &&
        prefix !== '/usr' &&
        prefix !== '/usr/local' &&
        prefix !== '/bin' &&
        prefix !== '/sbin' &&
        prefix !== home
      ) {
        roots.add(prefix)
      }
    } catch {
      // Ignore unresolvable binary
    }
  }
  return [...roots]
}

const SYSTEM_PREFIXES = new Set(['/', '/usr', '/usr/local', '/bin', '/sbin'])

/** C headers and GCC/linker helper dirs (collect2, cc1) that cgo, cargo, and native builds need. */
export const SYSTEM_HEADER_DIRS = [
  '/usr/include',
  '/usr/local/include',
  '/usr/libexec/gcc',
  '/usr/lib/gcc',
] as const

/**
 * Language toolchains the sandboxed shell may read and execute (never write), granted only in a
 * trusted workspace. Covers every directory on PATH: outside $HOME the toolchain prefix (the `bin`
 * dir's parent, e.g. /usr/local/go) is granted, inside $HOME only the bin dir itself, so dotfiles
 * such as ~/.local/share stay unreadable. Also grants the Rust toolchain store and the cargo/Go
 * module caches, which those tools need even though the shell's HOME is the scratch dir, and the
 * system C headers (cgo and native builds need them).
 */
export function detectLanguageToolchainPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  headerDirs: readonly string[] = SYSTEM_HEADER_DIRS,
): string[] {
  const out = new Set<string>()
  const underHome = (p: string) => p === home || p.startsWith(`${home}${path.sep}`)
  const addBinDir = (binDir: string) => {
    if (underHome(binDir)) {
      if (binDir !== home) out.add(binDir)
      return
    }
    const prefix = path.basename(binDir) === 'bin' ? path.dirname(binDir) : binDir
    if (!SYSTEM_PREFIXES.has(prefix)) out.add(prefix)
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    let realDir: string
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      continue
    }
    addBinDir(realDir)
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue
      try {
        addBinDir(path.dirname(fs.realpathSync(path.join(realDir, entry.name))))
      } catch {
        // Dangling symlink
      }
    }
  }
  for (const p of Object.values(toolchainHomes(env, home))) out.add(p)
  for (const p of headerDirs) out.add(p)
  return [...out].filter((p) => p !== home && fs.existsSync(p))
}

/** Real toolchain stores/caches that must be visible (read-only) from the scratch HOME. */
export function toolchainHomes(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): { RUSTUP_HOME?: string; GOMODCACHE?: string; CARGO_REGISTRY?: string; CARGO_GIT?: string } {
  const existing = (p?: string) => (p && fs.existsSync(p) ? p : undefined)
  const cargoHome = env.CARGO_HOME || path.join(home, '.cargo')
  const goPath = (env.GOPATH || path.join(home, 'go')).split(path.delimiter)[0]
  const res = {
    RUSTUP_HOME: existing(env.RUSTUP_HOME || path.join(home, '.rustup')),
    GOMODCACHE: existing(env.GOMODCACHE || path.join(goPath, 'pkg', 'mod')),
    CARGO_REGISTRY: existing(path.join(cargoHome, 'registry')),
    CARGO_GIT: existing(path.join(cargoHome, 'git')),
  }
  return Object.fromEntries(Object.entries(res).filter(([, v]) => v)) as typeof res
}

/**
 * Points the shell's scratch CARGO_HOME at the real registry/git caches (read-only symlinks), so
 * cargo builds offline from what is installed while its lock files stay writable in scratch.
 */
function linkCargoCaches(scratchRoot: string, homes: ReturnType<typeof toolchainHomes>) {
  const cargoHome = path.join(scratchRoot, '.cargo')
  for (const [name, target] of [
    ['registry', homes.CARGO_REGISTRY],
    ['git', homes.CARGO_GIT],
  ] as const) {
    if (!target) continue
    const link = path.join(cargoHome, name)
    if (fs.existsSync(link)) continue
    fs.mkdirSync(cargoHome, { recursive: true })
    fs.symlinkSync(target, link)
  }
}

export class NonoCliSandbox extends Service {
  private readonly isLinux = process.platform === 'linux'
  private readonly activeBySession = new Map<string, Set<number>>()
  private readonly nonoBin: string
  private readonly psBin: string
  private readonly rssPollIntervalMs: number
  private readonly supportsMemoryFlag: boolean
  private readonly toolchainReadPaths: string[]
  private readonly languageToolchainPaths: string[]
  private readonly profilePath: string | undefined
  readonly probe: NonoProbeResult

  constructor(ctx: Context, opts: NonoCliSandboxOptions = {}) {
    super(ctx, 'sandbox')
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new Error(`kreeya supports Linux and macOS only (got ${process.platform})`)
    }
    this.nonoBin = opts.nonoBin ?? 'nono'
    this.psBin = opts.psBin ?? 'ps'
    this.rssPollIntervalMs = Math.max(25, opts.rssPollIntervalMs ?? 250)
    this.probe = probeNonoBinary(this.nonoBin)
    this.supportsMemoryFlag =
      opts.supportsMemoryFlag ??
      (this.isLinux && this.probe.installed ? probeNonoSupportsMemoryFlag(this.nonoBin) : false)
    this.probe.memoryCap = this.supportsMemoryFlag
      ? 'cgroup'
      : probePsAvailable(this.psBin)
        ? 'rss-watchdog'
        : 'unsupported'
    this.toolchainReadPaths = detectToolchainReadPaths()
    this.languageToolchainPaths = detectLanguageToolchainPaths()
    this.profilePath = this.probe.installed ? createNoTmpNonoProfile(this.isLinux) : undefined
    this.ctx.effect(() => () => {
      this.killAllActive()
      if (this.profilePath) {
        try {
          fs.rmSync(this.profilePath, { force: true })
        } catch {
          // Ignore cleanup errors
        }
      }
    })
  }

  activePidsForSession(sessionId: string): number[] {
    return [...(this.activeBySession.get(sessionId) ?? [])]
  }

  killBySession(sessionId: string) {
    const pids = this.activeBySession.get(sessionId)
    if (!pids) return
    for (const pid of pids) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // Process already exited
      }
    }
    this.activeBySession.delete(sessionId)
  }

  killAllActive() {
    for (const sessionId of [...this.activeBySession.keys()]) {
      this.killBySession(sessionId)
    }
  }

  async run(spec: NonoShellSpec): Promise<ExecResult> {
    if (spec.signal?.aborted) {
      return { code: null, stdout: '', stderr: '', timedOut: false, aborted: true }
    }

    // Checked on EVERY command, regardless of any provisioning-time flag (fail closed).
    const exposed = reachableSkillDirs(spec.worktreeDir)
    if (exposed.length > 0) {
      return {
        code: 126,
        stdout: '',
        stderr: `[sandbox:skills] Refused to run: ${exposed.join(', ')} is reachable in ${spec.worktreeDir}, and the sandbox cannot hide it on every OS. Repository skills are only readable via load_skill. Remove that directory from the worktree (or run /undo to clear this), or run this session on a Kreeya-managed worktree (the default) instead of the repository checkout.\n`,
        timedOut: false,
        aborted: false,
      }
    }

    const tmpDir = path.join(spec.scratchRoot, 'tmp')
    const cacheDir = path.join(spec.scratchRoot, 'cache')

    const args = buildNonoArgs(
      {
        ...spec,
        extraReadPaths: [...(spec.extraReadPaths ?? []), ...this.toolchainReadPaths],
        toolchainReadPaths: [
          ...this.languageToolchainPaths,
          ...(spec.toolchainReadPaths ?? []).filter((p) => path.isAbsolute(p) && fs.existsSync(p)),
        ],
      },
      {
        isLinux: this.isLinux,
        supportsMemoryFlag: this.supportsMemoryFlag,
        profilePath: this.profilePath,
      },
    )

    const effectiveGitDir =
      spec.worktreeGitDir && spec.worktreeGitDir !== spec.parentGitDir
        ? spec.worktreeGitDir
        : spec.gitViewDir

    const env: NodeJS.ProcessEnv = {
      ...(spec.extraEnv ?? {}),
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? os.homedir(),
      TMPDIR: tmpDir,
      XDG_CACHE_HOME: cacheDir,
      npm_config_cache: path.join(cacheDir, 'npm'),
      PIP_CACHE_DIR: path.join(cacheDir, 'pip'),
      CARGO_TARGET_DIR: path.join(cacheDir, 'cargo-target'),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_WORK_TREE: spec.worktreeDir,
      ...(effectiveGitDir ? { GIT_DIR: effectiveGitDir } : {}),
      ...(spec.gitViewDir ? { GIT_COMMON_DIR: spec.gitViewDir } : {}),
    }
    if (spec.trustedWorkspace) {
      const homes = toolchainHomes()
      if (homes.RUSTUP_HOME) env.RUSTUP_HOME = homes.RUSTUP_HOME
      if (homes.GOMODCACHE) env.GOMODCACHE = homes.GOMODCACHE
      if (process.env.GOROOT) env.GOROOT = process.env.GOROOT
      linkCargoCaches(spec.scratchRoot, homes)
    }

    return new Promise((resolve, reject) => {
      const child: ChildProcess = spawn(this.nonoBin, args, {
        cwd: spec.worktreeDir,
        env,
        detached: true, // Own process group so -pid reaps detached grandchildren
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      if (child.pid) {
        let set = this.activeBySession.get(spec.sessionId)
        if (!set) {
          set = new Set()
          this.activeBySession.set(spec.sessionId, set)
        }
        set.add(child.pid)
      }

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let aborted = false
      let memoryExceeded = false
      let finished = false
      let rssTimer: NodeJS.Timeout | undefined

      const collectTreePids = (): number[] => {
        if (!child.pid) return []
        try {
          const out = execFileSync(this.psBin, ['-eo', 'pid=,ppid=,pgid=,rss='], {
            encoding: 'utf8',
            timeout: 1_000,
          })
          return parseProcessTreeRssKb(out, child.pid).pids
        } catch {
          return []
        }
      }

      const reap = (extraPids?: number[]) => {
        // Snapshot descendant PIDs before killing the group leader so grandchildren that called
        // setsid()/setpgid() cannot escape by reparenting to PID 1 after the leader exits.
        const pidsToKill = extraPids ?? collectTreePids()
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            // Process already exited
          }
        }
        for (const pid of pidsToKill) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Process already exited
          }
        }
      }

      const onAbort = () => {
        aborted = true
        reap()
      }
      spec.signal?.addEventListener('abort', onAbort, { once: true })

      const append = (cur: string, chunk: Buffer) =>
        cur.length >= spec.maxOutputBytes
          ? cur
          : (cur + chunk.toString('utf8')).slice(0, spec.maxOutputBytes)

      child.stdout?.on('data', (d: Buffer) => {
        const text = d.toString('utf8')
        stdout = append(stdout, d)
        try {
          spec.onOutput?.('stdout', text)
        } catch {
          // Streaming callbacks must never break process collection.
        }
      })
      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString('utf8')
        stderr = append(stderr, d)
        try {
          spec.onOutput?.('stderr', text)
        } catch {
          // Streaming callbacks must never break process collection.
        }
      })

      const timer = setTimeout(() => {
        timedOut = true
        reap()
      }, spec.timeoutMs)

      // Host-side RSS watchdog fallback when Linux cgroup v2 (`nono --memory`) is unavailable.
      // Polls aggregate resident memory across the child's process group and descendant tree;
      // uses chained setTimeout (not setInterval) so slow `ps` invocations never pile up.
      const useRssWatchdog =
        this.probe.memoryCap === 'rss-watchdog' && spec.memoryLimitMb > 0 && Boolean(child.pid)
      const limitKb = spec.memoryLimitMb * 1024
      const scheduleRssPoll = () => {
        if (!useRssWatchdog || finished || timedOut || aborted || memoryExceeded || !child.pid) {
          return
        }
        rssTimer = setTimeout(async () => {
          if (finished || timedOut || aborted || memoryExceeded || !child.pid) return
          const sample = await measureProcessTreeRssKb(child.pid, this.psBin)
          if (finished || timedOut || aborted || memoryExceeded) return
          if (sample && sample.totalRssKb > limitKb) {
            memoryExceeded = true
            const rssMb = Math.round(sample.totalRssKb / 1024)
            stderr += `\n[sandbox:memory] Process tree killed: resident memory (${rssMb} MiB) exceeded security.memoryLimitMb (${spec.memoryLimitMb} MiB) [rss-watchdog]\n`
            reap(sample.pids)
            return
          }
          scheduleRssPoll()
        }, this.rssPollIntervalMs)
        rssTimer.unref?.()
      }
      scheduleRssPoll()

      const cleanup = () => {
        finished = true
        clearTimeout(timer)
        if (rssTimer) clearTimeout(rssTimer)
        spec.signal?.removeEventListener('abort', onAbort)
        if (child.pid) {
          const set = this.activeBySession.get(spec.sessionId)
          set?.delete(child.pid)
          if (set?.size === 0) this.activeBySession.delete(spec.sessionId)
        }
      }

      child.on('error', (err) => {
        cleanup()
        reject(err)
      })

      child.on('close', (code) => {
        cleanup()
        resolve({
          code,
          stdout,
          stderr,
          timedOut,
          aborted,
          ...(memoryExceeded ? { memoryExceeded: true } : {}),
        })
      })
    })
  }
}
