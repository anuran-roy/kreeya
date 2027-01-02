import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  formatByteSize,
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGE_MAX_COUNT,
  PROMPT_IMAGE_MAX_TOTAL_BYTES,
  type PromptImageAttachment,
} from '@kreeya/protocol'
import {
  addPendingAttachment,
  createPendingAttachment,
  formatPendingAttachmentBar,
  parseImageFilePathFromPaste,
  pendingAttachmentsForIpc,
  type PendingAttachment,
} from './attachments'

// 1x1 transparent PNG
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

function pending(name: string, bytes = 1024): PendingAttachment {
  return {
    mediaType: 'image/png',
    data: 'AAAA',
    name,
    bytes,
    sha256: name.padEnd(64, '0').slice(0, 64),
  }
}

describe('createPendingAttachment', () => {
  it('sniffs the media type and base64-encodes the bytes', () => {
    const res = createPendingAttachment(PNG_BYTES, { index: 1 })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.attachment.mediaType).toBe('image/png')
    expect(res.attachment.name).toBe('image-1.png')
    expect(res.attachment.bytes).toBe(PNG_BYTES.byteLength)
    expect(res.attachment.data).toBe(Buffer.from(PNG_BYTES).toString('base64'))
    expect(res.attachment.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('uses and sanitizes a provided name, keeping its extension', () => {
    const res = createPendingAttachment(PNG_BYTES, { name: '  dir/shot\u0007.png ', index: 2 })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.attachment.name).toBe('shot.png')

    const weird = createPendingAttachment(PNG_BYTES, { name: '///', index: 3 })
    expect(weird.ok).toBe(true)
    if (weird.ok) expect(weird.attachment.name).toBe('image-3.png')
  })

  it('rejects non-image bytes and empty payloads', () => {
    const text = createPendingAttachment(new TextEncoder().encode('hello'), { index: 1 })
    expect(text).toMatchObject({ ok: false })
    if (!text.ok) expect(text.error).toContain('PNG, JPEG, GIF, or WebP')

    const empty = createPendingAttachment(new Uint8Array(), { index: 1 })
    expect(empty).toMatchObject({ ok: false })
  })

  it('rejects images over the per-image byte limit', () => {
    const big = new Uint8Array(PROMPT_IMAGE_MAX_BYTES + 1)
    big.set(PNG_BYTES.subarray(0, 8))
    const res = createPendingAttachment(big, { index: 1 })
    expect(res).toMatchObject({ ok: false })
    if (!res.ok) expect(res.error).toContain(formatByteSize(PROMPT_IMAGE_MAX_BYTES))
  })

  it('derives the same sha256 for identical bytes', () => {
    const a = createPendingAttachment(PNG_BYTES, { index: 1 })
    const b = createPendingAttachment(new Uint8Array(PNG_BYTES), { name: 'other.png', index: 2 })
    expect(a.ok && b.ok && a.attachment.sha256 === b.attachment.sha256).toBe(true)
  })
})

describe('addPendingAttachment', () => {
  it('appends a new attachment', () => {
    const first = pending('a.png')
    const next = pending('b.png')
    const res = addPendingAttachment([first], next)
    expect(res).toEqual({ ok: true, next: [first, next] })
    // pure: the input array is untouched
    expect([first].length).toBe(1)
  })

  it('rejects duplicates by sha256', () => {
    const a = pending('a.png')
    const res = addPendingAttachment([a], { ...pending('copy.png'), sha256: a.sha256 })
    expect(res).toMatchObject({ ok: false })
    if (!res.ok) expect(res.error).toContain('already attached')
  })

  it('enforces the count limit', () => {
    const list = Array.from({ length: PROMPT_IMAGE_MAX_COUNT }, (_, i) => pending(`i${i}.png`))
    const res = addPendingAttachment(list, pending('one-too-many.png'))
    expect(res).toMatchObject({ ok: false })
    if (!res.ok) expect(res.error).toContain(`at most ${PROMPT_IMAGE_MAX_COUNT}`)
  })

  it('enforces the total byte limit', () => {
    const each = Math.ceil(PROMPT_IMAGE_MAX_TOTAL_BYTES / 3) + 1
    const list = [pending('a.png', each), pending('b.png', each)]
    const res = addPendingAttachment(list, pending('c.png', each))
    expect(res).toMatchObject({ ok: false })
    if (!res.ok) expect(res.error).toContain('limit')
  })
})

describe('pendingAttachmentsForIpc', () => {
  it('sends only mediaType, data, and name', () => {
    const wire = pendingAttachmentsForIpc([pending('shot.png')])
    const expected: PromptImageAttachment[] = [
      { mediaType: 'image/png', data: 'AAAA', name: 'shot.png' },
    ]
    expect(wire).toEqual(expected)
    expect(Object.keys(wire[0]).sort()).toEqual(['data', 'mediaType', 'name'])
    expect(pendingAttachmentsForIpc([])).toEqual([])
  })
})

describe('formatPendingAttachmentBar', () => {
  it('returns nothing for an empty list', () => {
    expect(formatPendingAttachmentBar([], 80)).toEqual([])
  })

  it('renders a header with name and size chips plus a hint', () => {
    const lines = formatPendingAttachmentBar([pending('shot.png', 1536)], 80)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe('Attached (1): shot.png (2 KB)')
    expect(lines[1]).toContain('Ctrl+V')
    expect(lines[1]).toContain('Backspace')
  })

  it('wraps chips that overflow the width', () => {
    const list = [pending('first-screenshot.png', 2048), pending('second-screenshot.png', 4096)]
    const lines = formatPendingAttachmentBar(list, 40)
    expect(lines.length).toBeGreaterThan(2)
    expect(lines[0]).toBe('Attached (2): first-screenshot.png (2 KB)')
    expect(lines[1]).toBe('  second-screenshot.png (4 KB)')
    expect(lines[lines.length - 1].length).toBeLessThanOrEqual(40)
  })

  it('drops the add-more hint when the count limit is reached', () => {
    const list = Array.from({ length: PROMPT_IMAGE_MAX_COUNT }, (_, i) => pending(`i${i}.png`))
    const lines = formatPendingAttachmentBar(list, 200)
    expect(lines[lines.length - 1]).toContain('removes the last image')
    expect(lines[lines.length - 1]).not.toContain('Ctrl+V')
  })
})

describe('parseImageFilePathFromPaste', () => {
  it('recognizes absolute image paths, quotes, and file:// URLs', () => {
    expect(parseImageFilePathFromPaste('/tmp/shot.png')).toBe('/tmp/shot.png')
    expect(parseImageFilePathFromPaste('  "/tmp/my shot.jpeg"  ')).toBe('/tmp/my shot.jpeg')
    expect(parseImageFilePathFromPaste("'/tmp/a.GIF'")).toBe('/tmp/a.GIF')
    expect(parseImageFilePathFromPaste('file:///tmp/a%20b.webp')).toBe('/tmp/a b.webp')
    expect(parseImageFilePathFromPaste('file:///tmp/x.png')).toBe('/tmp/x.png')
  })

  it('expands ~ to the home directory', () => {
    expect(parseImageFilePathFromPaste('~/Desktop/shot.png')).toBe(
      path.join(os.homedir(), 'Desktop/shot.png'),
    )
  })

  it('ignores regular text, relative paths, and non-image paths', () => {
    expect(parseImageFilePathFromPaste('hello world')).toBeNull()
    expect(parseImageFilePathFromPaste('shot.png')).toBeNull()
    expect(parseImageFilePathFromPaste('/tmp/notes.txt')).toBeNull()
    expect(parseImageFilePathFromPaste('/tmp/shot.png\n/tmp/other.png')).toBeNull()
    expect(parseImageFilePathFromPaste('')).toBeNull()
    expect(parseImageFilePathFromPaste(`/${'a'.repeat(5000)}.png`)).toBeNull()
  })
})
