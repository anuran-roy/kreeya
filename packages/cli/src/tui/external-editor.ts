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

function runEditor(editor: string, file: string, platform: NodeJS.Platform, cwd?: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    // Like git, run the editor through the shell so `$EDITOR` can carry arguments
    // (`code --wait`, `emacs -nw`). The file path is passed as a positional arg, never interpolated.
    const child =
      platform === 'win32'
        ? spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true, cwd })
        : spawn('/bin/sh', ['-c', `${editor} "$@"`, editor, file], { stdio: 'inherit', cwd })
    child.on('error', (error) => resolve({ code: null, signal: null, error }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
}

/**
 * Opens a private temp file in the user's editor, waits for it to exit, and returns the
 * contents. The caller is responsible for releasing the terminal beforehand (TUI suspend).
 * A non-zero editor exit (e.g. vim `:cq`) is treated as an abort, matching git.
 */
export async function editInExternalEditor(opts: ExternalEditorOptions = {}): Promise<ExternalEditorResult> {
  const platform = opts.platform ?? process.platform
  const editor = resolveEditorCommand(opts.env ?? process.env, platform)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-edit-'))
  const file = path.join(dir, 'PROMPT.md')
  try {
    await fs.writeFile(file, opts.initialText ?? '', { encoding: 'utf8', mode: 0o600 })
    const res = await runEditor(editor, file, platform, opts.cwd)
    if (res.error) {
      return { status: 'failed', editor, message: `Could not start editor "${editor}": ${res.error.message}` }
    }
    if (res.code !== 0) {
      const why = res.signal ? `signal ${res.signal}` : `exit code ${res.code}`
      return { status: 'failed', editor, message: `Editor "${editor}" exited with ${why}; prompt discarded.` }
    }
    const text = normalizeEditedPrompt(await fs.readFile(file, 'utf8'))
    return text ? { status: 'ok', text, editor } : { status: 'empty', editor }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
