import { z } from 'zod'

/**
 * Image attachments for user prompts (paste / screenshot into the prompt box).
 *
 * The wire format carries base64-encoded image bytes inline on `send_prompt` (`PromptImageAttachment`).
 * Once accepted, the daemon stores the bytes under the session directory and `events.jsonl` only
 * records a small content-addressed reference (`UserMessageImageRef`), so history stays cheap to
 * read and the same image can be replayed to the provider on later turns.
 */

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number]

export const PROMPT_IMAGE_MAX_COUNT = 4
export const PROMPT_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const PROMPT_IMAGE_MAX_TOTAL_BYTES = 12 * 1024 * 1024
/** Longest valid base64 payload for one image at the per-image byte limit. */
export const MAX_IMAGE_BASE64_LENGTH = 4 * Math.ceil(PROMPT_IMAGE_MAX_BYTES / 3)

export const IMAGE_MEDIA_TYPE_EXTENSIONS: Record<ImageMediaType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export const IMAGE_MEDIA_TYPE_LABELS: Record<ImageMediaType, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
}

export const PromptImageAttachmentSchema = z.object({
  mediaType: z.enum(IMAGE_MEDIA_TYPES),
  /** Base64-encoded image bytes (no data: URL prefix). */
  data: z.string().min(1),
  /** Optional display name (e.g. pasted file name). */
  name: z.string().min(1).max(200).optional(),
})

export type PromptImageAttachment = z.infer<typeof PromptImageAttachmentSchema>

export const UserMessageImageRefSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mediaType: z.enum(IMAGE_MEDIA_TYPES),
  bytes: z.number().int().positive(),
  name: z.string().min(1).max(200).optional(),
})

export type UserMessageImageRef = z.infer<typeof UserMessageImageRefSchema>

export function isImageMediaType(value: string): value is ImageMediaType {
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

/** Normalizes a MIME label (e.g. from a clipboard or filename) to a supported image media type. */
export function imageMediaTypeFromString(value: string): ImageMediaType | null {
  const normalized = value.trim().toLowerCase()
  const alias = normalized === 'image/jpg' ? 'image/jpeg' : normalized
  return isImageMediaType(alias) ? alias : null
}

/** Detects the image format from its magic bytes; `null` when it is not a supported image. */
export function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5])
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return null
}

/** Strict base64 check (standard alphabet, padded to a 4-char multiple). */
export function isValidBase64Data(data: string): boolean {
  if (data.length === 0 || data.length % 4 !== 0) return false
  return /^[A-Za-z0-9+/]+={0,2}$/.test(data)
}

/** Decoded byte length of a well-formed base64 string without decoding it. */
export function base64DecodedByteLength(data: string): number {
  let padding = 0
  if (data.endsWith('==')) padding = 2
  else if (data.endsWith('=')) padding = 1
  return (data.length / 4) * 3 - padding
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i
  return table
})()

/**
 * Decodes standard base64 into bytes. Only call on strings that passed `isValidBase64Data`.
 * `maxBytes` stops early when only a prefix (e.g. for magic-byte sniffing) is needed.
 */
export function decodeBase64Data(data: string, maxBytes = Number.POSITIVE_INFINITY): Uint8Array {
  const out = new Uint8Array(Math.min(base64DecodedByteLength(data), maxBytes))
  let written = 0
  let buffer = 0
  let bits = 0
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i)
    if (code === 61 /* '=' */ || code >= 128) break
    const value = B64_LOOKUP[code]
    if (value < 0) break
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      if (written < out.length) out[written++] = (buffer >> bits) & 0xff
      else break
      if (written >= maxBytes) break
    }
  }
  return written === out.length ? out : out.slice(0, written)
}

export function encodeBase64Data(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64_ALPHABET[b0 >> 2]
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '='
  }
  return out
}

/** Minimal shape of an attachment needed for display (a pending attachment or a stored ref). */
export interface AttachmentDisplayInfo {
  name?: string
  mediaType?: string
  bytes?: number
  sha256?: string
}

/** Inline marker for one attachment, e.g. `[image: screenshot.png, 1.2 MB]`. */
export function formatAttachmentMarker(info: AttachmentDisplayInfo): string {
  const label =
    info.name ??
    (info.mediaType ? (IMAGE_MEDIA_TYPE_LABELS[imageMediaTypeFromString(info.mediaType) ?? 'image/png']) : 'image')
  const size = typeof info.bytes === 'number' && info.bytes > 0 ? ', ' + formatByteSize(info.bytes) : ''
  return `[image: ${label}${size}]`
}

/** Prompt text with attachment markers prepended, used for transcripts and resume views. */
export function formatUserMessageDisplay(
  text: string,
  attachments?: readonly AttachmentDisplayInfo[],
): string {
  const markers = attachments?.length ? attachments.map(formatAttachmentMarker).join(' ') : ''
  if (!markers) return text
  return text ? `${markers}\n${text}` : markers
}

/** One-line summary of a prompt for prompt-history stores when the prompt may be image-only. */
export function formatPromptForHistory(prompt: string, imageCount = 0): string {
  if (prompt.trim().length > 0 || imageCount === 0) return prompt
  return imageCount === 1 ? '[image attached]' : `[${imageCount} images attached]`
}

export interface ValidatedPromptImage {
  mediaType: ImageMediaType
  /** Decoded image bytes. */
  bytes: Uint8Array
  /** The original base64 payload. */
  base64: string
  name?: string
}

export type PromptImageValidationResult =
  | { ok: true; images: ValidatedPromptImage[] }
  | { ok: false; code: 'INVALID_ATTACHMENT' | 'IMAGE_LIMIT'; error: string }

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Validates prompt image attachments (count, base64 shape, size limits, and that the declared
 * media type matches the actual magic bytes). Shared by the TUI (instant feedback) and the
 * daemon (authoritative check for every `send_prompt`).
 */
export function validatePromptImageAttachments(
  attachments: readonly PromptImageAttachment[],
): PromptImageValidationResult {
  if (attachments.length > PROMPT_IMAGE_MAX_COUNT) {
    return {
      ok: false,
      code: 'IMAGE_LIMIT',
      error: `Too many images: attach at most ${PROMPT_IMAGE_MAX_COUNT} per message.`,
    }
  }
  const images: ValidatedPromptImage[] = []
  let totalBytes = 0
  for (let i = 0; i < attachments.length; i++) {
    const attachment = attachments[i]
    const label = attachment.name ? `"${attachment.name}"` : `#${i + 1}`
    // Cheap length guard before the base64/alphabet checks so an oversized payload is
    // rejected without scanning it.
    if (
      typeof attachment.data !== 'string' ||
      attachment.data.length > MAX_IMAGE_BASE64_LENGTH
    ) {
      return {
        ok: false,
        code: 'IMAGE_LIMIT',
        error: `Image ${label} is too large. The limit is ${formatByteSize(PROMPT_IMAGE_MAX_BYTES)} per image.`,
      }
    }
    if (!isValidBase64Data(attachment.data)) {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENT',
        error: `Image ${label} is not valid base64 data.`,
      }
    }
    const byteLength = base64DecodedByteLength(attachment.data)
    if (byteLength <= 0) {
      return { ok: false, code: 'INVALID_ATTACHMENT', error: `Image ${label} is empty.` }
    }
    if (byteLength > PROMPT_IMAGE_MAX_BYTES) {
      return {
        ok: false,
        code: 'IMAGE_LIMIT',
        error: `Image ${label} is too large (${formatByteSize(byteLength)}). The limit is ${formatByteSize(PROMPT_IMAGE_MAX_BYTES)} per image.`,
      }
    }
    totalBytes += byteLength
    if (totalBytes > PROMPT_IMAGE_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        code: 'IMAGE_LIMIT',
        error: `Image attachments exceed the ${formatByteSize(PROMPT_IMAGE_MAX_TOTAL_BYTES)} total limit per message.`,
      }
    }
    const head = decodeBase64Data(attachment.data, 16)
    const sniffed = sniffImageMediaType(head)
    if (!sniffed) {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENT',
        error: `Image ${label} is not a supported image (PNG, JPEG, GIF, or WebP).`,
      }
    }
    if (sniffed !== attachment.mediaType) {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENT',
        error: `Image ${label} is labelled ${attachment.mediaType} but its contents are ${sniffed}.`,
      }
    }
    images.push({
      mediaType: attachment.mediaType,
      bytes: decodeBase64Data(attachment.data),
      base64: attachment.data,
      ...(attachment.name ? { name: attachment.name } : {}),
    })
  }
  return { ok: true, images }
}
