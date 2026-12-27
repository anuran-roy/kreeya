import { ChildProcess, execFileSync, spawn } from 'node:child_process'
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
  command: string // Executed via /bin/sh -c INSIDE nono (never on host shell)
  scratchRoot: string // ~/.kreeya/scratch/<session-id> (RW)
  worktreeDir: string // Working directory (RW for root/isolated-write; RO for readonly sub-agent)
  readOnlyWorktree?: boolean
  parentGitDir: string // <repo>/.git (mounted READ-ONLY)
  extraReadPaths?: string[] // Additional host paths mounted READ-ONLY (e.g. repo node_modules)
  allowDomains: string[]
  memoryLimitMb: number
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}

export interface NonoCliSandboxOptions {
  nonoBin?: string
  supportsDenyFlag?: boolean
  supportsMemoryFlag?: boolean
}

export function buildNonoArgs(
  spec: NonoShellSpec,
  opts: { isLinux: boolean; supportsDenyFlag: boolean; supportsMemoryFlag?: boolean },
): string[] {
  const args: string[] = [
    'run',
    '--silent',
    '--no-diagnostics',
    '--allow',
    spec.scratchRoot,
    '--read',
    spec.parentGitDir,
  ]

  const seenRo = new Set<string>([spec.parentGitDir])
  for (const roPath of spec.extraReadPaths ?? []) {
    if (!roPath || seenRo.has(roPath)) continue
    seenRo.add(roPath)
    args.push('--read', roPath)
  }

  if (spec.readOnlyWorktree) {
    args.push('--read', spec.worktreeDir)
  } else {
    args.push('--allow-cwd')
  }

  if (opts.supportsDenyFlag) {
    args.push('--deny', path.join(spec.parentGitDir, 'config'))
  }

  if (spec.allowDomains.length > 0) {
    for (const domain of spec.allowDomains) {
      args.push('--allow-domain', domain)
    }
  } else {
    args.push('--block-net')
  }

  if (opts.isLinux && opts.supportsMemoryFlag) {
    args.push('--memory', `${spec.memoryLimitMb}M`)
  }

  // Wrap shell execution via argv inside nono so host never parses the command string.
  // Set HOME inside the sandboxed child so nono's own $HOME/.local/state/nono does not
  // overlap --allow <scratchRoot>.
  args.push('--', '/usr/bin/env', `HOME=${spec.scratchRoot}`, '/bin/sh', '-c', spec.command)
  return args
}

export interface NonoProbeResult {
  installed: boolean
  version?: string
  binary: string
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
      ['run', '--silent', '--no-diagnostics', '--block-net', '--memory', '256M', '--', '/bin/sh', '-c', 'true'],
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

export class NonoCliSandbox extends Service {
  private readonly isLinux = process.platform === 'linux'
  private readonly activeBySession = new Map<string, Set<number>>()
  private readonly nonoBin: string
  private readonly supportsDenyFlag: boolean
  private readonly supportsMemoryFlag: boolean
  private readonly toolchainReadPaths: string[]
  readonly probe: NonoProbeResult

  constructor(ctx: Context, opts: NonoCliSandboxOptions = {}) {
    super(ctx, 'sandbox')
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new Error(`kreeya supports Linux and macOS only (got ${process.platform})`)
    }
    this.nonoBin = opts.nonoBin ?? 'nono'
    this.probe = probeNonoBinary(this.nonoBin)
    this.supportsDenyFlag = opts.supportsDenyFlag ?? false
    this.supportsMemoryFlag =
      opts.supportsMemoryFlag ??
      (this.isLinux && this.probe.installed ? probeNonoSupportsMemoryFlag(this.nonoBin) : false)
    this.toolchainReadPaths = detectToolchainReadPaths()
    this.ctx.effect(() => () => {
      this.killAllActive()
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

    const tmpDir = path.join(spec.scratchRoot, 'tmp')
    const cacheDir = path.join(spec.scratchRoot, 'cache')

    const args = buildNonoArgs(
      {
        ...spec,
        extraReadPaths: [...(spec.extraReadPaths ?? []), ...this.toolchainReadPaths],
      },
      {
        isLinux: this.isLinux,
        supportsDenyFlag: this.supportsDenyFlag,
        supportsMemoryFlag: this.supportsMemoryFlag,
      },
    )

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? os.homedir(),
      TMPDIR: tmpDir,
      XDG_CACHE_HOME: cacheDir,
      npm_config_cache: path.join(cacheDir, 'npm'),
      PIP_CACHE_DIR: path.join(cacheDir, 'pip'),
      CARGO_TARGET_DIR: path.join(cacheDir, 'cargo-target'),
      GIT_OPTIONAL_LOCKS: '0',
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

      const reap = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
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
        stdout = append(stdout, d)
      })
      child.stderr?.on('data', (d: Buffer) => {
        stderr = append(stderr, d)
      })

      const timer = setTimeout(() => {
        timedOut = true
        reap()
      }, spec.timeoutMs)

      const cleanup = () => {
        clearTimeout(timer)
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
        resolve({ code, stdout, stderr, timedOut, aborted })
      })
    })
  }
}
