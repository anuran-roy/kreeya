import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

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
  /**
   * Run the editor in its own foreground process group (`sh -m`). Defaults to true on POSIX
   * when stdin is a TTY; tests can force it.
   */
  jobControl?: boolean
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
 * Fully releases the parent's hold on stdin while a child editor owns the TTY.
 *
 * Pausing the renderer is not enough on its own: any remaining `data`/`readable` listener keeps
 * the stream flowing (and under Bun, a paused stdin can keep reading), so the parent and the
 * editor race for the same bytes. The parent's share ends up in the prompt input, where every
 * newline acts as Enter and gets queued as a separate prompt. This detaches every listener,
 * pauses the stream, and returns a restore function that hands the listeners back (skipping any
 * the renderer already re-attached on resume). Call `discardBufferedStdin` before resuming.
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
      // Track how many times each listener was already re-attached (e.g. by renderer.resume())
      // so we restore the original multiplicity without duplicating re-attached handlers.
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
 * the editor (e.g. 129 SIGHUP, 130 SIGINT, 137 SIGKILL, 143 SIGTERM). The editor runs under
 * `/bin/sh -c`, so a signal death is often reported as an exit code rather than `signal`.
 * Returns null for ordinary exit codes and for non-terminating signals.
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
 * Like git's `sigchain_push_common`, ignore terminal-generated SIGINT/SIGQUIT in Kreeya while a
 * child editor owns the TTY: Ctrl+C / Ctrl+\ reach the whole foreground process group, and only
 * the editor should react to them. Existing listeners (e.g. the CLI's "SIGINT => exit" handler)
 * are detached and a no-op listener is installed so Node does not apply its default
 * terminate-on-SIGINT behaviour. Returns an idempotent restore function that puts back exactly
 * the original listeners (raw listeners, so `once` semantics survive).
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

const BACKGROUND_TTY_SIGNALS = ['SIGTTIN', 'SIGTTOU'] as const

/**
 * While the editor's process group owns the terminal, Kreeya is a *background* process group.
 * Any TTY read it still makes (Bun keeps an eager reader on fd 0 even after pause()) gets
 * SIGTTIN, and a stray tcsetattr/write gets SIGTTOU; both default to *stopping* the process,
 * which would freeze Kreeya behind the editor. Install no-op handlers so those reads just fail
 * (EIO) instead of stealing keystrokes or stopping us. Returns an idempotent restore function.
 */
export function guardBackgroundTty(proc: NodeJS.Process = process): () => void {
  const noop = () => {}
  const installed: (typeof BACKGROUND_TTY_SIGNALS)[number][] = []
  for (const signal of BACKGROUND_TTY_SIGNALS) {
    try {
      proc.on(signal, noop)
      installed.push(signal)
    } catch {
      // Signal unsupported on this platform/runtime: nothing to guard.
    }
  }
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const signal of installed) proc.removeListener(signal, noop)
  }
}

export interface EditorSpawnPlan {
  command: string
  args: string[]
  shell: boolean
}

/**
 * Builds the editor invocation. Like git, the editor runs through the shell so `$EDITOR` can
 * carry arguments (`code --wait`, `emacs -nw`); the file path is a positional arg, never
 * interpolated.
 *
 * With `jobControl` (POSIX + stdin is a TTY), the shell runs with `-m`, so it puts the editor
 * in its own process group and makes that the terminal's foreground group, the way an
 * interactive shell runs `vim`. Then the kernel delivers keystrokes and pastes *only* to the
 * editor. Without this, Kreeya and the editor share the foreground group and Bun's lingering
 * stdin reader splits a paste with the editor; the stolen newlines came back as queued prompts.
 * When the job ends, the shell hands the terminal back to Kreeya's group. The trailing
 * `exit $?` keeps the shell from exec'ing the editor in place (which would skip job control)
 * while still passing on the editor's exit status (and 128+n for signal deaths).
 */
export function buildEditorSpawn(
  editor: string,
  file: string,
  platform: NodeJS.Platform,
  jobControl: boolean,
): EditorSpawnPlan {
  if (platform === 'win32') return { command: `${editor} "${file}"`, args: [], shell: true }
  if (jobControl) {
    return { command: '/bin/sh', args: ['-m', '-c', `${editor} "$@"; exit $?`, editor, file], shell: false }
  }
  return { command: '/bin/sh', args: ['-c', `${editor} "$@"`, editor, file], shell: false }
}

function runEditor(editor: string, file: string, platform: NodeJS.Platform, cwd?: string, jobControl = false) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    const plan = buildEditorSpawn(editor, file, platform, jobControl)
    const child = spawn(plan.command, plan.args, { stdio: 'inherit', shell: plan.shell, cwd })
    child.on('error', (error) => resolve({ code: null, signal: null, error }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
}

/**
 * Opens a private temp file in the user's editor, waits for it to exit, and returns the
 * contents. The caller is responsible for releasing the terminal beforehand (TUI suspend).
 * A non-zero editor exit (e.g. vim `:cq`) is treated as an abort, matching git. SIGINT/SIGQUIT
 * are ignored by Kreeya while the editor runs, so Ctrl+C only reaches the editor. If the editor
 * is killed by a signal after content was written, the draft file is kept and its path reported.
 */
export async function editInExternalEditor(opts: ExternalEditorOptions = {}): Promise<ExternalEditorResult> {
  const platform = opts.platform ?? process.platform
  const editor = resolveEditorCommand(opts.env ?? process.env, platform)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-edit-'))
  const file = path.join(dir, 'PROMPT.md')
  let keepDraft = false
  try {
    await fs.writeFile(file, opts.initialText ?? '', { encoding: 'utf8', mode: 0o600 })
    const jobControl = opts.jobControl ?? (platform !== 'win32' && process.stdin.isTTY === true)
    const restoreSignals = ignoreTerminalSignals()
    const restoreTtyGuard = jobControl ? guardBackgroundTty() : () => {}
    let res: Awaited<ReturnType<typeof runEditor>>
    try {
      res = await runEditor(editor, file, platform, opts.cwd, jobControl)
    } finally {
      restoreTtyGuard()
      restoreSignals()
    }
    if (res.error) {
      return { status: 'failed', editor, message: `Could not start editor "${editor}": ${res.error.message}` }
    }
    // Killed by a signal — directly, or reported by the wrapping shell as 128 + <signal number>
    // (SIGHUP when the terminal closes, SIGTERM/SIGKILL from another process, SIGINT, ...).
    const signal = res.signal ?? signalFromExitCode(res.code)
    if (signal) {
      // Not a deliberate `:cq`-style abort: don't throw away a draft that has content.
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
