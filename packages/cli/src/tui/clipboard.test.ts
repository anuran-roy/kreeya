import { describe, expect, it } from 'vitest'
import type { ClipboardReadResult, HostClipboardService } from '@opentui/core'
import { PROMPT_IMAGE_MAX_BYTES } from '@kreeya/protocol'
import { readClipboardForPrompt, type ClipboardPromptContent } from './clipboard'

const PNG_BYTES = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

function hostReturning(result: ClipboardReadResult): HostClipboardService & {
  calls: Array<{ preferredTypes: readonly string[]; selection?: string }>
} {
  const calls: Array<{ preferredTypes: readonly string[]; selection?: string }> = []
  return {
    calls,
    maxWriteBytes: 1024,
    async read(options) {
      calls.push({ preferredTypes: options.preferredTypes, selection: options.selection })
      return result
    },
    async writeText() {
      return { status: 'unsupported' as const }
    },
    async clear() {
      return { status: 'unsupported' as const }
    },
    async dispose() {},
  }
}

const noFallback = async (): Promise<ClipboardPromptContent | null> => null

describe('readClipboardForPrompt', () => {
  it('returns image bytes when the host clipboard has an image', async () => {
    const host = hostReturning({
      status: 'read',
      representation: { mimeType: 'image/png', bytes: PNG_BYTES },
    })
    const res = await readClipboardForPrompt(host, noFallback)
    expect(res.kind).toBe('image')
    if (res.kind === 'image') expect(Buffer.from(res.bytes).equals(PNG_BYTES)).toBe(true)
    // asks for images before text, and reads the regular clipboard
    expect(host.calls[0].preferredTypes[0]).toBe('image/png')
    expect(host.calls[0].preferredTypes[host.calls[0].preferredTypes.length - 1]).toBe(
      'text/plain',
    )
    expect(host.calls[0].selection).toBe('clipboard')
  })

  it('accepts any supported image MIME the host reports', async () => {
    const host = hostReturning({
      status: 'read',
      representation: { mimeType: 'image/jpeg', bytes: PNG_BYTES },
    })
    const res = await readClipboardForPrompt(host, noFallback)
    expect(res.kind).toBe('image')
  })

  it('returns text for text/plain clipboard contents', async () => {
    const host = hostReturning({
      status: 'read',
      representation: { mimeType: 'text/plain', bytes: new TextEncoder().encode('hello') },
    })
    const res = await readClipboardForPrompt(host, noFallback)
    expect(res).toEqual({ kind: 'text', text: 'hello' })
  })

  it('reports unsupported image formats without falling back', async () => {
    const host = hostReturning({
      status: 'read',
      representation: { mimeType: 'image/bmp', bytes: new Uint8Array([0x42, 0x4d]) },
    })
    const res = await readClipboardForPrompt(host, noFallback)
    expect(res).toEqual({ kind: 'unsupported', detail: 'image/bmp' })
  })

  it('reports oversized clipboard images as too-large', async () => {
    const big = new Uint8Array(PROMPT_IMAGE_MAX_BYTES + 1)
    const host = hostReturning({
      status: 'read',
      representation: { mimeType: 'image/png', bytes: big },
    })
    const res = await readClipboardForPrompt(host, noFallback)
    expect(res.kind).toBe('too-large')
  })

  it('maps empty, limit-exceeded, cancelled, and failed host statuses', async () => {
    expect(await readClipboardForPrompt(hostReturning({ status: 'empty' }), noFallback)).toEqual({
      kind: 'empty',
    })
    expect(
      await readClipboardForPrompt(hostReturning({ status: 'cancelled' }), noFallback),
    ).toEqual({ kind: 'empty' })
    expect(
      (await readClipboardForPrompt(hostReturning({ status: 'limit-exceeded' }), noFallback)).kind,
    ).toBe('too-large')
    const failed = await readClipboardForPrompt(
      hostReturning({ status: 'failed', error: new Error('no display') }),
      noFallback,
    )
    expect(failed).toEqual({ kind: 'unsupported', detail: 'no display' })
  })

  it('uses the OS fallback when the host is missing or fails', async () => {
    const fallback: ClipboardPromptContent = { kind: 'image', bytes: PNG_BYTES }
    const calls: number[] = []
    const reader = async () => {
      calls.push(1)
      return fallback
    }
    expect(await readClipboardForPrompt(null, reader)).toEqual(fallback)
    expect(
      await readClipboardForPrompt(hostReturning({ status: 'unsupported' }), reader),
    ).toEqual(fallback)
    expect(calls).toHaveLength(2)
  })

  it('reports unsupported when the fallback also finds nothing', async () => {
    const res = await readClipboardForPrompt(null, noFallback)
    expect(res).toEqual({ kind: 'unsupported' })
  })
})
