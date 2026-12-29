import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AutoSuggestEngine,
  detachStdin,
  discardBufferedStdin,
  dispatchCliInput,
  editInExternalEditor,
  HELP_TEXT,
  buildEditorSpawn,
  guardBackgroundTty,
  ignoreTerminalSignals,
  KreeyaIpcClient,
  normalizeEditedPrompt,
  resolveEditorCommand,
  signalFromExitCode,
} from '@kreeya/cli'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length) await fs.rm(cleanup.pop()!, { recursive: true, force: true })
})

/** Writes a tiny POSIX-sh "editor" that rewrites the file it is given. */
async function fakeEditor(body: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-fake-editor-'))
  cleanup.push(dir)
  const script = path.join(dir, 'fake editor.sh')
  await fs.writeFile(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return `'${script}'`
}

describe.skipIf(process.platform === 'win32')('/edit external editor', () => {
  it('resolves $VISUAL before $EDITOR before the platform default', () => {
    expect(resolveEditorCommand({ VISUAL: 'nvim', EDITOR: 'nano' }, 'linux')).toBe('nvim')
    expect(resolveEditorCommand({ VISUAL: '  ', EDITOR: 'code --wait' }, 'darwin')).toBe('code --wait')
    expect(resolveEditorCommand({}, 'linux')).toBe('vi')
    expect(resolveEditorCommand({}, 'win32')).toBe('notepad')
  })

  it('normalizes CRLF and trims surrounding whitespace but keeps inner newlines', () => {
    expect(normalizeEditedPrompt('\n line one\r\n\r\nline three  \n\n')).toBe('line one\n\nline three')
  })

  it('returns multi-line text written by the editor and pre-fills the draft', async () => {
    const editor = await fakeEditor(`f="$1"; { cat "$f"; printf '\\nsecond line\\n\\nthird line\\n'; } > "$f.tmp" && mv "$f.tmp" "$f"`)
    const res = await editInExternalEditor({ initialText: 'first line', env: { EDITOR: editor } })
    expect(res).toEqual({ status: 'ok', editor, text: 'first line\nsecond line\n\nthird line' })
  })

  it('supports editor commands with arguments', async () => {
    const editor = await fakeEditor(`[ "$1" = "--wait" ] || exit 9; printf 'with args' > "$2"`)
    const res = await editInExternalEditor({ env: { VISUAL: `${editor} --wait` } })
    expect(res.status).toBe('ok')
    if (res.status === 'ok') expect(res.text).toBe('with args')
  })

  describe('editor in its own foreground process group (paste-leak fix)', () => {
    it('uses `sh -m` with a non-exec tail when job control is on, plain `sh -c` otherwise', () => {
      const on = buildEditorSpawn('vim', '/tmp/P.md', 'darwin', true)
      expect(on.command).toBe('/bin/sh')
      expect(on.args.slice(0, 2)).toEqual(['-m', '-c'])
      // A trailing command stops sh from exec'ing the editor in place (which would skip job control)
      expect(on.args[2]).toBe('vim "$@"; exit $?')
      expect(on.args.slice(3)).toEqual(['vim', '/tmp/P.md'])
      expect(on.shell).toBe(false)

      const off = buildEditorSpawn('vim', '/tmp/P.md', 'linux', false)
      expect(off.args).toEqual(['-c', 'vim "$@"', 'vim', '/tmp/P.md'])

      const win = buildEditorSpawn('notepad', 'C:\\P.md', 'win32', true)
      expect(win).toEqual({ command: 'notepad "C:\\P.md"', args: [], shell: true })
    })

    // `sh -m` only enables job control when it has a controlling terminal, so run the exact
    // command buildEditorSpawn produces under a pty. The probe "editor" reports whether its
    // process group owns the terminal (foreground) and whether that group is separate from the
    // session leader's (the pty child stands in for Kreeya).
    const PTY_PROBE = String.raw`
import json, os, pty, sys
plan = json.loads(sys.argv[1])
try:
    pid, fd = pty.fork()
except OSError as e:
    print("NO_PTY", e); sys.exit(0)
if pid == 0:
    os.execvp(plan["command"], [plan["command"]] + plan["args"])
out = b""
while True:
    try:
        d = os.read(fd, 4096)
    except OSError:
        break
    if not d:
        break
    out += d
os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors="replace"))
`
    // Prints: PROBE <editor group is foreground> <editor group differs from the session's (Kreeya's) group>
    const PROBE_EDITOR = `python3 -c "import os; print('PROBE', int(os.tcgetpgrp(0) == os.getpgrp()), int(os.getpgrp() != os.getsid(0)))"`

    it('under a real TTY, the editor runs as the foreground process group only with job control', async () => {
      const { execFileSync } = await import('node:child_process')
      const run = (jobControl: boolean) =>
        execFileSync('python3', ['-c', PTY_PROBE, JSON.stringify(buildEditorSpawn(PROBE_EDITOR, '/dev/null', 'darwin', jobControl))], {
          encoding: 'utf8',
        })
      const withJc = run(true)
      if (withJc.startsWith('NO_PTY')) {
        console.warn(`skipping pty job-control check: ${withJc.trim()}`)
        return
      }
      // Foreground group == editor's own group, distinct from the session leader's group
      expect(withJc).toMatch(/PROBE 1 1/)
      // Without -m the editor stays in the parent's group (still foreground, but shared with Kreeya)
      expect(run(false)).toMatch(/PROBE 1 0/)
    })

    it('passes the edited text back through the job-control shell', async () => {
      const res = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`printf 'ok' > "$1"`) }, jobControl: true })
      expect(res).toMatchObject({ status: 'ok', text: 'ok' })
    })

    it('keeps exit codes, arguments, and signal deaths intact under job control', async () => {
      const args = await editInExternalEditor({
        env: { VISUAL: `${await fakeEditor(`[ "$1" = "--wait" ] || exit 9; printf 'a' > "$2"`)} --wait` },
        jobControl: true,
      })
      expect(args.status).toBe('ok')

      const aborted = await editInExternalEditor({
        env: { EDITOR: await fakeEditor(`printf 'x' > "$1"; exit 3`) },
        jobControl: true,
      })
      expect(aborted.status).toBe('failed')
      if (aborted.status === 'failed') expect(aborted.message).toMatch(/exit code 3/)

      const killed = await editInExternalEditor({
        env: { EDITOR: await fakeEditor(`printf 'draft' > "$1"; kill -TERM $$`) },
        jobControl: true,
      })
      expect(killed.status).toBe('failed')
      if (killed.status === 'failed') {
        expect(killed.message).toMatch(/SIGTERM/)
        const kept = killed.message.match(/draft kept at (.+)$/)?.[1]
        expect(kept).toBeTruthy()
        if (kept) cleanup.push(path.dirname(kept))
      }
    })

    it('guardBackgroundTty swallows SIGTTIN/SIGTTOU while installed and restores idempotently', () => {
      const before = { ttin: process.listenerCount('SIGTTIN'), ttou: process.listenerCount('SIGTTOU') }
      const restore = guardBackgroundTty()
      expect(process.listenerCount('SIGTTIN')).toBe(before.ttin + 1)
      expect(process.listenerCount('SIGTTOU')).toBe(before.ttou + 1)
      expect(process.emit('SIGTTIN' as NodeJS.Signals)).toBe(true)
      restore()
      restore()
      expect(process.listenerCount('SIGTTIN')).toBe(before.ttin)
      expect(process.listenerCount('SIGTTOU')).toBe(before.ttou)
    })

    it('removes the TTY guard after the editor exits', async () => {
      const before = process.listenerCount('SIGTTIN')
      await editInExternalEditor({ env: { EDITOR: await fakeEditor(`printf 'x' > "$1"`) }, jobControl: true })
      expect(process.listenerCount('SIGTTIN')).toBe(before)
    })
  })

  it('reports empty buffers and non-zero exits without submitting', async () => {
    const empty = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`: > "$1"`) } })
    expect(empty.status).toBe('empty')

    const aborted = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`printf 'x' > "$1"; exit 1`) } })
    expect(aborted.status).toBe('failed')
    if (aborted.status === 'failed') expect(aborted.message).toMatch(/exit code 1/)
  })

  describe('terminal signals while the editor runs', () => {
    const signals = ['SIGINT', 'SIGQUIT'] as const
    const snapshot = () => signals.map((s) => process.rawListeners(s))

    it('ignoreTerminalSignals swaps in a no-op listener and restores the exact original set', () => {
      const before = snapshot()
      const exitSpy = vi.fn()
      process.once('SIGINT', exitSpy)
      const withSentinel = snapshot()

      const restore = ignoreTerminalSignals()
      for (const s of signals) expect(process.listenerCount(s)).toBe(1)
      expect(process.emit('SIGINT')).toBe(true)
      process.emit('SIGQUIT')
      expect(exitSpy).not.toHaveBeenCalled()

      restore()
      restore() // idempotent
      expect(snapshot()).toEqual(withSentinel)
      process.emit('SIGINT') // the original `once` wrapper still works afterwards
      expect(exitSpy).toHaveBeenCalledTimes(1)
      expect(snapshot()).toEqual(before)
    })

    it('a real SIGINT/SIGQUIT sent to Kreeya while the editor is open does not exit or reach old handlers', async () => {
      const before = snapshot()
      const original = vi.fn()
      process.on('SIGINT', original)
      try {
        const editor = await fakeEditor(
          `kill -INT ${process.pid}; kill -QUIT ${process.pid}; sleep 0.3; printf 'survived' > "$1"`,
        )
        const pending = editInExternalEditor({ env: { EDITOR: editor } })
        // While the editor is running only the no-op listener is installed.
        await vi.waitFor(() => expect(process.rawListeners('SIGINT')).not.toContain(original), { timeout: 5_000 })
        expect(process.emit('SIGINT')).toBe(true)
        const res = await pending
        expect(res).toMatchObject({ status: 'ok', text: 'survived' })
        expect(original).not.toHaveBeenCalled()
        expect(process.rawListeners('SIGINT')).toEqual([...before[0], original])
        expect(process.rawListeners('SIGQUIT')).toEqual(before[1])
      } finally {
        process.removeListener('SIGINT', original)
      }
      expect(snapshot()).toEqual(before)
    })

    it('restores listeners on spawn error, non-zero exit, and signal death', async () => {
      const before = snapshot()

      const spawnErr = await editInExternalEditor({
        env: { EDITOR: 'vi' },
        cwd: path.join(os.tmpdir(), 'kreeya-definitely-missing-dir', String(Date.now())),
      })
      expect(spawnErr.status).toBe('failed')
      if (spawnErr.status === 'failed') expect(spawnErr.message).toMatch(/Could not start editor/)
      expect(snapshot()).toEqual(before)

      const nonZero = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`printf 'x' > "$1"; exit 3`) } })
      expect(nonZero.status).toBe('failed')
      if (nonZero.status === 'failed') expect(nonZero.message).toMatch(/exit code 3; prompt discarded/)
      expect(snapshot()).toEqual(before)

      const killedEmpty = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`kill -INT $$`) } })
      expect(killedEmpty.status).toBe('failed')
      if (killedEmpty.status === 'failed') expect(killedEmpty.message).toMatch(/signal SIGINT; prompt discarded/)
      expect(snapshot()).toEqual(before)
    })

    it('keeps the draft file when the editor is killed by a signal after writing content', async () => {
      const res = await editInExternalEditor({
        env: { EDITOR: await fakeEditor(`printf 'precious draft' > "$1"; kill -INT $$`) },
      })
      expect(res.status).toBe('failed')
      if (res.status !== 'failed') return
      const m = /draft kept at (.+)$/.exec(res.message)
      expect(m).not.toBeNull()
      const file = m![1]!
      cleanup.push(path.dirname(file))
      expect(await fs.readFile(file, 'utf8')).toBe('precious draft')
    })
  })

  it('maps conventional 128+signal exit codes to terminating signals only', () => {
    expect(signalFromExitCode(129)).toBe('SIGHUP')
    expect(signalFromExitCode(130)).toBe('SIGINT')
    expect(signalFromExitCode(131)).toBe('SIGQUIT')
    expect(signalFromExitCode(137)).toBe('SIGKILL')
    expect(signalFromExitCode(143)).toBe('SIGTERM')
    // Ordinary failures and non-terminating signals are not treated as signal deaths
    for (const code of [null, 0, 1, 3, 127, 128]) expect(signalFromExitCode(code)).toBeNull()
    expect(signalFromExitCode(128 + os.constants.signals.SIGTSTP)).toBeNull()
    expect(signalFromExitCode(128 + os.constants.signals.SIGCONT)).toBeNull()
    expect(signalFromExitCode(128 + os.constants.signals.SIGWINCH)).toBeNull()
    expect(signalFromExitCode(300)).toBeNull()
  })

  it.each([
    ['SIGHUP (terminal closed)', 129],
    ['SIGTERM', 143],
    ['SIGKILL', 137],
  ])('keeps the draft when the editor reports %s as exit %i', async (_name, code) => {
    const res = await editInExternalEditor({
      env: { EDITOR: await fakeEditor(`printf 'draft for ${code}' > "$1"; exit ${code}`) },
    })
    expect(res.status).toBe('failed')
    if (res.status !== 'failed') return
    const m = /draft kept at (.+)$/.exec(res.message)
    expect(m, res.message).not.toBeNull()
    const file = m![1]!
    cleanup.push(path.dirname(file))
    expect(await fs.readFile(file, 'utf8')).toBe(`draft for ${code}`)
  })

  it('keeps the draft when the editor process is killed by SIGTERM directly', async () => {
    const res = await editInExternalEditor({
      env: { EDITOR: await fakeEditor(`printf 'term draft' > "$1"; kill -TERM $$`) },
    })
    expect(res.status).toBe('failed')
    if (res.status !== 'failed') return
    expect(res.message).toMatch(/signal SIGTERM; draft kept at /)
    cleanup.push(path.dirname(/draft kept at (.+)$/.exec(res.message)![1]!))
  })

  it('is listed in help and autosuggest, and is refused outside the TUI', async () => {
    expect(HELP_TEXT).toMatch(/\/edit/)
    const engine = new AutoSuggestEngine()
    expect(engine.update('/ed', { pendingSkills: [], history: [] }).map((s) => s.value)).toContain('/edit')

    const client = {} as KreeyaIpcClient // must not be touched
    const res = await dispatchCliInput(client, 's1', '/edit')
    expect(res.output).toMatch(/only available in the interactive TUI/)
  })

  it('detaches stdin listeners, preserves repeated handler multiplicity, and skips re-attached duplicates', () => {
    const fakeStdin = new PassThrough() as unknown as NodeJS.ReadStream
    const rendererListener = () => {}
    const repeatedListener = () => {}

    fakeStdin.on('data', rendererListener)
    fakeStdin.on('data', repeatedListener)
    fakeStdin.on('data', repeatedListener)

    const reattach = detachStdin(fakeStdin)
    expect(fakeStdin.listeners('data')).toEqual([])

    // Simulate renderer.resume() re-attaching its own listener and one copy of repeatedListener
    fakeStdin.on('data', rendererListener)
    fakeStdin.on('data', repeatedListener)

    reattach()
    // Calling reattach twice must be a no-op
    reattach()

    const dataListeners = fakeStdin.listeners('data')
    expect(dataListeners.filter((fn) => fn === rendererListener)).toHaveLength(1)
    expect(dataListeners.filter((fn) => fn === repeatedListener)).toHaveLength(2)
  })

  it('discards buffered bytes on stdin', () => {
    const fakeStdin = new PassThrough()
    fakeStdin.pause()
    fakeStdin.write('stale editor keystrokes\n')
    expect(fakeStdin.readableLength).toBeGreaterThan(0)

    discardBufferedStdin(fakeStdin as unknown as NodeJS.ReadStream)
    expect(fakeStdin.readableLength).toBe(0)
  })
})
