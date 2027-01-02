import { describe, expect, it } from 'vitest'
import {
  base64DecodedByteLength,
  decodeBase64Data,
  encodeBase64Data,
  formatAttachmentMarker,
  formatPromptForHistory,
  formatUserMessageDisplay,
  IMAGE_MEDIA_TYPES,
  imageMediaTypeFromString,
  isValidBase64Data,
  MAX_IMAGE_BASE64_LENGTH,
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGE_MAX_COUNT,
  PROMPT_IMAGE_MAX_TOTAL_BYTES,
  sniffImageMediaType,
  validatePromptImageAttachments,
} from './attachments'

// 1x1 transparent PNG
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
const WEBP_BYTES = new TextEncoder().encode('RIFF\x24\x00\x00\x00WEBPVP8 ')

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function paddedPng(baseLength: number): Uint8Array {
  const out = Buffer.alloc(baseLength)
  PNG_BYTES.copy(out)
  return new Uint8Array(out)
}

describe('image magic-byte sniffing', () => {
  it('recognizes PNG, JPEG, GIF, and WebP payloads', () => {
    expect(sniffImageMediaType(PNG_BYTES)).toBe('image/png')
    expect(sniffImageMediaType(JPEG_BYTES)).toBe('image/jpeg')
    expect(sniffImageMediaType(GIF_BYTES)).toBe('image/gif')
    expect(sniffImageMediaType(WEBP_BYTES)).toBe('image/webp')
  })

  it('rejects text, SVG, BMP, and truncated headers', () => {
    expect(sniffImageMediaType(new TextEncoder().encode('hello world'))).toBeNull()
    expect(sniffImageMediaType(new TextEncoder().encode('<svg xmlns="...">'))).toBeNull()
    expect(sniffImageMediaType(new Uint8Array([0x42, 0x4d, 0, 0, 0, 0]))).toBeNull()
    expect(sniffImageMediaType(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull()
    expect(sniffImageMediaType(new Uint8Array())).toBeNull()
  })

  it('maps MIME labels including the image/jpg alias', () => {
    for (const type of IMAGE_MEDIA_TYPES) {
      expect(imageMediaTypeFromString(type)).toBe(type)
      expect(imageMediaTypeFromString(` ${type.toUpperCase()} `)).toBe(type)
    }
    expect(imageMediaTypeFromString('image/jpg')).toBe('image/jpeg')
    expect(imageMediaTypeFromString('image/svg+xml')).toBeNull()
    expect(imageMediaTypeFromString('')).toBeNull()
  })
})

describe('base64 helpers', () => {
  it('agrees with Buffer for encode/decode round-trips', () => {
    for (const bytes of [PNG_BYTES, JPEG_BYTES, GIF_BYTES, WEBP_BYTES, new Uint8Array()]) {
      const encoded = encodeBase64Data(bytes)
      expect(encoded).toBe(base64(bytes))
      expect(Buffer.from(decodeBase64Data(encoded))).toEqual(Buffer.from(bytes))
      expect(base64DecodedByteLength(encoded)).toBe(bytes.byteLength)
    }
    const odd = new Uint8Array([1, 2, 3, 4, 5, 6, 7])
    expect(encodeBase64Data(odd)).toBe(base64(odd))
    expect(base64DecodedByteLength(encodeBase64Data(odd))).toBe(7)
  })

  it('validates base64 shape strictly', () => {
    expect(isValidBase64Data(PNG_BASE64)).toBe(true)
    expect(isValidBase64Data('')).toBe(false)
    expect(isValidBase64Data('abc')).toBe(false) // not a multiple of 4
    expect(isValidBase64Data('data:image/png;base64,iVBOR')).toBe(false)
    expect(isValidBase64Data('iVBORw0K G0lGODlh')).toBe(false)
  })

  it('decodes only a prefix when maxBytes is set', () => {
    const head = decodeBase64Data(PNG_BASE64, 8)
    expect(head.byteLength).toBe(8)
    expect(Buffer.from(head).equals(PNG_BYTES.subarray(0, 8))).toBe(true)
  })
})

describe('validatePromptImageAttachments', () => {
  it('accepts a valid image and returns decoded bytes plus base64', () => {
    const res = validatePromptImageAttachments([
      { mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' },
    ])
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.images).toHaveLength(1)
    expect(res.images[0].mediaType).toBe('image/png')
    expect(res.images[0].name).toBe('shot.png')
    expect(res.images[0].base64).toBe(PNG_BASE64)
    expect(Buffer.from(res.images[0].bytes).equals(PNG_BYTES)).toBe(true)
  })

  it('accepts all supported formats', () => {
    const res = validatePromptImageAttachments([
      { mediaType: 'image/jpeg', data: base64(JPEG_BYTES) },
      { mediaType: 'image/gif', data: base64(GIF_BYTES) },
      { mediaType: 'image/webp', data: base64(WEBP_BYTES) },
    ])
    expect(res.ok).toBe(true)
  })

  it('rejects invalid base64, empty payloads, and non-images', () => {
    const bad = validatePromptImageAttachments([{ mediaType: 'image/png', data: 'not base64!' }])
    expect(bad).toMatchObject({ ok: false, code: 'INVALID_ATTACHMENT' })

    const notImage = validatePromptImageAttachments([
      { mediaType: 'image/png', data: base64(new TextEncoder().encode('plain text')) },
    ])
    expect(notImage).toMatchObject({ ok: false, code: 'INVALID_ATTACHMENT' })
    if (!notImage.ok) expect(notImage.error).toContain('not a supported image')
  })

  it('rejects a media type that disagrees with the actual bytes', () => {
    const res = validatePromptImageAttachments([
      { mediaType: 'image/png', data: base64(JPEG_BYTES), name: 'wrong.png' },
    ])
    expect(res).toMatchObject({ ok: false, code: 'INVALID_ATTACHMENT' })
    if (!res.ok) {
      expect(res.error).toContain('"wrong.png"')
      expect(res.error).toContain('image/jpeg')
    }
  })

  it('enforces the per-image byte limit via the cheap length guard', () => {
    // One base64 char-pair past the allowed payload length: rejected without decoding.
    const huge = 'A'.repeat(MAX_IMAGE_BASE64_LENGTH + 4)
    const res = validatePromptImageAttachments([{ mediaType: 'image/png', data: huge }])
    expect(res).toMatchObject({ ok: false, code: 'IMAGE_LIMIT' })
  })

  it('enforces the per-image byte limit for an exactly-sized valid image', () => {
    expect(MAX_IMAGE_BASE64_LENGTH).toBe(4 * Math.ceil(PROMPT_IMAGE_MAX_BYTES / 3))
    const justOver = base64(paddedPng(PROMPT_IMAGE_MAX_BYTES + 1))
    const res = validatePromptImageAttachments([{ mediaType: 'image/png', data: justOver }])
    expect(res).toMatchObject({ ok: false, code: 'IMAGE_LIMIT' })

    const atLimit = base64(paddedPng(PROMPT_IMAGE_MAX_BYTES))
    expect(atLimit.length).toBeLessThanOrEqual(MAX_IMAGE_BASE64_LENGTH)
    const ok = validatePromptImageAttachments([{ mediaType: 'image/png', data: atLimit }])
    expect(ok.ok).toBe(true)
  })

  it('enforces the attachment count limit', () => {
    const res = validatePromptImageAttachments(
      Array.from({ length: PROMPT_IMAGE_MAX_COUNT + 1 }, () => ({
        mediaType: 'image/png' as const,
        data: PNG_BASE64,
      })),
    )
    expect(res).toMatchObject({ ok: false, code: 'IMAGE_LIMIT' })
  })

  it('enforces the total byte limit across images', () => {
    const each = Math.ceil(PROMPT_IMAGE_MAX_TOTAL_BYTES / 3) + 1024
    expect(each).toBeLessThanOrEqual(PROMPT_IMAGE_MAX_BYTES)
    const payload = base64(paddedPng(each))
    const res = validatePromptImageAttachments(
      Array.from({ length: 3 }, () => ({ mediaType: 'image/png' as const, data: payload })),
    )
    expect(res).toMatchObject({ ok: false, code: 'IMAGE_LIMIT' })
    if (!res.ok) expect(res.error).toContain('total limit')
  })
})

describe('display formatting', () => {
  it('formats markers with name and size, falling back to media label', () => {
    expect(formatAttachmentMarker({ name: 'shot.png', bytes: 1536 })).toBe(
      '[image: shot.png, 2 KB]',
    )
    expect(formatAttachmentMarker({ mediaType: 'image/jpeg', bytes: 2 * 1024 * 1024 })).toBe(
      '[image: JPEG, 2.0 MB]',
    )
    expect(formatAttachmentMarker({ sha256: 'a'.repeat(64) })).toBe('[image: image]')
    expect(formatAttachmentMarker({ name: 'a.png', bytes: 0 })).toBe('[image: a.png]')
  })

  it('prepends markers to the prompt text and handles image-only prompts', () => {
    expect(formatUserMessageDisplay('what is this?', [{ name: 'shot.png', bytes: 512 }])).toBe(
      '[image: shot.png, 512 B]\nwhat is this?',
    )
    expect(formatUserMessageDisplay('', [{ name: 'shot.png', bytes: 512 }])).toBe(
      '[image: shot.png, 512 B]',
    )
    expect(formatUserMessageDisplay('plain', [])).toBe('plain')
    expect(
      formatUserMessageDisplay('two?', [
        { name: 'a.png', bytes: 10 },
        { name: 'b.png', bytes: 20 },
      ]),
    ).toBe('[image: a.png, 10 B] [image: b.png, 20 B]\ntwo?')
  })

  it('summarizes image-only prompts for prompt history', () => {
    expect(formatPromptForHistory('hello')).toBe('hello')
    expect(formatPromptForHistory('hello', 2)).toBe('hello')
    expect(formatPromptForHistory('', 0)).toBe('')
    expect(formatPromptForHistory('   ', 1)).toBe('[image attached]')
    expect(formatPromptForHistory('', 3)).toBe('[3 images attached]')
  })
})
