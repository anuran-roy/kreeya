import { spawn } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

export type ExternalEditorResult =
  | { status: 'ok'; text: string; editor: string }
  | { status: 'empty'; editor: string }
  | { status: 'failed'; editor: string; message: string }

export interface ExternalEditorOptions {
  /** Text to pre-fill the temp file with (e.g. the current prompt draft). */
  initialText?: string
  /** Environment used to resolve $VISUAL / $EDITOR (defaults to process.env). */
  env?: NodeJS.ProcessEnv
  /** Platform override, for tests. */
  platform?: NodeJS.Platform
  /** Working directory for the editor process. */
  cwd?: string
}

/**
 * Formats a human-readable prompt filename like `prompt-20261229-13-37.md`.
 */
export function formatPromptFilename(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}`
  return `prompt-${date}-${time}.md`
}

/**
 * Resolves the user's editor the same way git does: $VISUAL, then $EDITOR, then a
 * platform default. The value may include arguments (e.g. `code --wait`).
 */
export function resolveEditorCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromEnv = (env.VISUAL ?? '').trim() || (env.EDITOR ?? '').trim()
  if (fromEnv) return fromEnv
  return platform === 'win32' ? 'notepad' : 'vi'
}

/** Normalizes editor output: CRLF -> LF and trims surrounding blank space. */
export function normalizeEditedPrompt(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim()
}

/**
 * A `NodeJS.ReadStream`-compatible proxy for OpenTUI backed by an independent, non-blocking
 * `/dev/tty` file descriptor rather than `process.stdin`.
 *
 * Why: under Bun on macOS, once `process.stdin` has been read, Bun's internal stdin poller keeps
 * reading fd 0 even after `removeListener`/`pause()`/`spawnSync`, stealing bytes from `$EDITOR`.
 * Because this proxy never reads `process.stdin` and synchronously closes its `/dev/tty` fd in
 * `stop()`, Bun has zero open readers on the TTY while the editor runs (0 lost bytes, no EIO,
 * and no SIGSTOP/shell suspension).
 */
export class SuspendableTtyInput extends PassThrough {
  isTTY = true
  isRaw = false
  private fd: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly buf = Buffer.allocUnsafe(8192)

  constructor(private readonly ttyPath = '/dev/tty') {
    super()
    this.start()
  }

  setRawMode(mode: boolean): this {
    this.isRaw = mode
    if (typeof process.stdin.setRawMode === 'function') {
      process.stdin.setRawMode(mode)
    }
    return this
  }

  ref(): this {
    return this
  }

  unref(): this {
    return this
  }

  start(): void {
    if (this.fd !== null) return
    const fd = fsSync.openSync(this.ttyPath, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK)
    this.fd = fd
    this.timer = setInterval(() => this.drain(), 8)
  }

  private drain(): void {
    if (this.fd === null) return
    while (this.fd !== null) {
      try {
        const n = fsSync.readSync(this.fd, this.buf, 0, this.buf.length, null)
        if (n <= 0) break
        this.write(Buffer.from(this.buf.subarray(0, n)))
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') break
        break
      }
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    const fd = this.fd
    this.fd = null
    if (fd !== null) {
      try {
        fsSync.closeSync(fd)
      } catch {
        // Already closed
      }
    }
  }
}

/**
 * Creates a `SuspendableTtyInput` when running interactively on a POSIX TTY.
 * Returns `null` on Windows, non-TTY environments, or if `/dev/tty` is unavailable.
 */
export function createSuspendableTtyInput(): SuspendableTtyInput | null {
  if (process.platform === 'win32' || !process.stdin.isTTY) return null
  try {
    return new SuspendableTtyInput('/dev/tty')
  } catch {
    return null
  }
}

/**
 * Fallback stdin detach for environments without `SuspendableTtyInput`.
 * Detaches `data`/`readable` listeners, pauses the stream, and returns an idempotent restore
 * function that preserves listener multiplicity without duplicating re-attached handlers.
 */
export function detachStdin(stdin: NodeJS.ReadStream = process.stdin): () => void {
  const events = ['data', 'readable'] as const
  const saved = events.map((event) => {
    const listeners = stdin.listeners(event) as ((...args: unknown[]) => void)[]
    for (const fn of listeners) stdin.removeListener(event, fn)
    return { event, listeners }
  })
  stdin.pause()
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const { event, listeners } of saved) {
      const currentCounts = new Map<(...args: unknown[]) => void, number>()
      for (const fn of stdin.listeners(event) as ((...args: unknown[]) => void)[]) {
        currentCounts.set(fn, (currentCounts.get(fn) ?? 0) + 1)
      }
      for (const fn of listeners) {
        const alreadyPresent = currentCounts.get(fn) ?? 0
        if (alreadyPresent > 0) {
          currentCounts.set(fn, alreadyPresent - 1)
        } else {
          stdin.on(event, fn)
        }
      }
    }
  }
}

/** Drops bytes that were read into the stream buffer while the editor owned the terminal. */
export function discardBufferedStdin(stdin: NodeJS.ReadStream = process.stdin): void {
  try {
    while (stdin.readableLength > 0 && stdin.read() !== null) {
      // discard
    }
  } catch {
    // Best effort: some stream states disallow read(); nothing useful to drop then.
  }
}

/** Signals whose default action does NOT terminate the process (stop/continue/ignore). */
const NON_TERMINATING_SIGNALS = new Set([
  'SIGCHLD',
  'SIGCLD',
  'SIGCONT',
  'SIGSTOP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGURG',
  'SIGWINCH',
  'SIGINFO',
])

/**
 * Maps a shell's conventional `128 + n` exit status back to the terminating signal that killed
 * the editor (e.g. 129 SIGHUP, 130 SIGINT, 137 SIGKILL, 143 SIGTERM).
 */
export function signalFromExitCode(code: number | null): NodeJS.Signals | null {
  if (code === null || code <= 128 || code > 128 + 64) return null
  const num = code - 128
  for (const [name, value] of Object.entries(os.constants.signals)) {
    if (value === num && !NON_TERMINATING_SIGNALS.has(name)) return name as NodeJS.Signals
  }
  return null
}

const TERMINAL_SIGNALS = ['SIGINT', 'SIGQUIT'] as const
type TerminalSignal = (typeof TERMINAL_SIGNALS)[number]

/**
 * Ignore terminal-generated SIGINT/SIGQUIT in Kreeya while a child editor owns the TTY so
 * Ctrl+C / Ctrl+\ only affect the editor. Returns an idempotent restore function.
 */
export function ignoreTerminalSignals(proc: NodeJS.Process = process): () => void {
  const noop = () => {}
  const saved = TERMINAL_SIGNALS.map((signal) => {
    const listeners = proc.rawListeners(signal) as ((...args: unknown[]) => void)[]
    proc.removeAllListeners(signal)
    proc.on(signal, noop)
    return { signal, listeners }
  })
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const { signal, listeners } of saved) {
      proc.removeListener(signal as TerminalSignal, noop)
      for (const fn of listeners) proc.on(signal, fn)
    }
  }
}

function runEditor(editor: string, file: string, platform: NodeJS.Platform, cwd?: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    // Run through the shell so `$EDITOR` can carry arguments (`code --wait`, `emacs -nw`);
    // the file path is passed as a positional arg, never interpolated.
    const child =
      platform === 'win32'
        ? spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true, cwd })
        : spawn('/bin/sh', ['-c', `${editor} "$@"`, editor, file], { stdio: 'inherit', cwd })
    child.on('error', (error) => resolve({ code: null, signal: null, error }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
}

/**
 * Opens a private timestamped prompt file (`prompt-YYYYMMDD-HH-MM.md`) in the user's editor,
 * waits for it to exit, and returns the contents. The caller is responsible for releasing the
 * terminal beforehand (TUI suspend + stopping `SuspendableTtyInput`).
 */
export async function editInExternalEditor(opts: ExternalEditorOptions = {}): Promise<ExternalEditorResult> {
  const platform = opts.platform ?? process.platform
  const editor = resolveEditorCommand(opts.env ?? process.env, platform)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-edit-'))
  const file = path.join(dir, formatPromptFilename())
  let keepDraft = false
  try {
    await fs.writeFile(file, opts.initialText ?? '', { encoding: 'utf8', mode: 0o600 })
    const restoreSignals = ignoreTerminalSignals()
    let res: Awaited<ReturnType<typeof runEditor>>
    try {
      res = await runEditor(editor, file, platform, opts.cwd)
    } finally {
      restoreSignals()
    }
    if (res.error) {
      return { status: 'failed', editor, message: `Could not start editor "${editor}": ${res.error.message}` }
    }
    const signal = res.signal ?? signalFromExitCode(res.code)
    if (signal) {
      const draft = await fs.readFile(file, 'utf8').catch(() => '')
      if (normalizeEditedPrompt(draft)) {
        keepDraft = true
        return {
          status: 'failed',
          editor,
          message: `Editor "${editor}" was killed by signal ${signal}; draft kept at ${file}`,
        }
      }
      return { status: 'failed', editor, message: `Editor "${editor}" exited with signal ${signal}; prompt discarded.` }
    }
    if (res.code !== 0) {
      return { status: 'failed', editor, message: `Editor "${editor}" exited with exit code ${res.code}; prompt discarded.` }
    }
    const text = normalizeEditedPrompt(await fs.readFile(file, 'utf8'))
    return text ? { status: 'ok', text, editor } : { status: 'empty', editor }
  } finally {
    if (!keepDraft) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
