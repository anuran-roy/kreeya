import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AutoSuggestEngine,
  detachStdin,
  discardBufferedStdin,
  dispatchCliInput,
  editInExternalEditor,
  HELP_TEXT,
  KreeyaIpcClient,
  normalizeEditedPrompt,
  resolveEditorCommand,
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

  it('reports empty buffers and non-zero exits without submitting', async () => {
    const empty = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`: > "$1"`) } })
    expect(empty.status).toBe('empty')

    const aborted = await editInExternalEditor({ env: { EDITOR: await fakeEditor(`printf 'x' > "$1"; exit 1`) } })
    expect(aborted.status).toBe('failed')
    if (aborted.status === 'failed') expect(aborted.message).toMatch(/exit code 1/)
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
