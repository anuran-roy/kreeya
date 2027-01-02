import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  formatByteSize,
  IMAGE_MEDIA_TYPE_EXTENSIONS,
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGE_MAX_COUNT,
  PROMPT_IMAGE_MAX_TOTAL_BYTES,
  sniffImageMediaType,
  type ImageMediaType,
  type PromptImageAttachment,
} from '@kreeya/protocol'

/**
 * An image the user pasted/attached to the prompt box but has not sent yet. Stays client-side
 * (base64 in memory) until the prompt is submitted, then travels on `send_prompt`.
 */
export interface PendingAttachment extends PromptImageAttachment {
  mediaType: ImageMediaType
  data: string
  name: string
  /** Decoded byte length of `data`. */
  bytes: number
  /** sha256 of the decoded bytes, used to reject duplicate pastes. */
  sha256: string
}

export type PendingAttachmentResult =
  | { ok: true; attachment: PendingAttachment }
  | { ok: false; error: string }

/**
 * Builds a pending attachment from raw pasted image bytes: sniffs the real format from magic
 * bytes (clipboard MIME labels are often missing or wrong), enforces the per-image size limit,
 * and derives a display name.
 */
export function createPendingAttachment(
  bytes: Uint8Array,
  opts: { name?: string; index: number },
): PendingAttachmentResult {
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'The pasted image is empty.' }
  }
  const mediaType = sniffImageMediaType(bytes)
  if (!mediaType) {
    return {
      ok: false,
      error: 'Unsupported clipboard format. Paste a PNG, JPEG, GIF, or WebP image.',
    }
  }
  if (bytes.byteLength > PROMPT_IMAGE_MAX_BYTES) {
    return {
      ok: false,
      error: `Image is too large (${formatByteSize(bytes.byteLength)}). The limit is ${formatByteSize(PROMPT_IMAGE_MAX_BYTES)} per image.`,
    }
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const ext = IMAGE_MEDIA_TYPE_EXTENSIONS[mediaType]
  const baseName = (opts.name ?? '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  const name = baseName && baseName.length <= 200 ? baseName : `image-${opts.index}.${ext}`
  return {
    ok: true,
    attachment: {
      mediaType,
      data: Buffer.from(bytes).toString('base64'),
      name,
      bytes: bytes.byteLength,
      sha256,
    },
  }
}

export type AddPendingAttachmentResult =
  | { ok: true; next: PendingAttachment[] }
  | { ok: false; error: string }

/**
 * Appends an attachment to the pending list, enforcing count, total-size, and duplicate limits.
 * Pure: returns the next list or a user-facing error.
 */
export function addPendingAttachment(
  list: readonly PendingAttachment[],
  attachment: PendingAttachment,
): AddPendingAttachmentResult {
  if (list.some((a) => a.sha256 === attachment.sha256)) {
    return { ok: false, error: `That image is already attached (${attachment.name}).` }
  }
  if (list.length >= PROMPT_IMAGE_MAX_COUNT) {
    return {
      ok: false,
      error: `You can attach at most ${PROMPT_IMAGE_MAX_COUNT} images per message.`,
    }
  }
  const total = list.reduce((sum, a) => sum + a.bytes, 0) + attachment.bytes
  if (total > PROMPT_IMAGE_MAX_TOTAL_BYTES) {
    return {
      ok: false,
      error: `Attachments would total ${formatByteSize(total)}; the limit is ${formatByteSize(PROMPT_IMAGE_MAX_TOTAL_BYTES)} per message.`,
    }
  }
  return { ok: true, next: [...list, attachment] }
}

/** Wire payload (`PromptImageAttachment[]`) for `send_prompt`. */
export function pendingAttachmentsForIpc(
  list: readonly PendingAttachment[],
): PromptImageAttachment[] {
  return list.map((a) => ({ mediaType: a.mediaType, data: a.data, name: a.name }))
}

/**
 * Renders the attachment bar shown above the prompt input: one header line with the attached
 * images (wrapped when `maxWidth` is exceeded) plus a one-line hint. Returns `[]` for no
 * attachments so the caller can hide the bar and collapse the input box.
 */
export function formatPendingAttachmentBar(
  list: readonly PendingAttachment[],
  maxWidth: number,
): string[] {
  if (list.length === 0) return []
  const width = Math.max(16, Math.floor(maxWidth))
  const lines: string[] = []
  let line = `Attached (${list.length}):`
  let hasChip = false
  for (const a of list) {
    const chip = `${a.name} (${formatByteSize(a.bytes)})`
    const sep = hasChip ? ', ' : ' '
    if (hasChip && line.length + sep.length + chip.length > width) {
      lines.push(line)
      line = `  ${chip}`
      hasChip = true
      continue
    }
    line += sep + chip
    hasChip = true
  }
  lines.push(line)
  const hint =
    list.length >= PROMPT_IMAGE_MAX_COUNT
      ? 'Backspace on an empty prompt removes the last image'
      : 'Ctrl+V pastes an image · Backspace on an empty prompt removes the last'
  lines.push(hint.length > width ? `${hint.slice(0, Math.max(0, width - 1))}…` : hint)
  return lines
}

/**
 * Recognizes a pasted image file path (dragged file, copied file in Finder/Nautilus, or a
 * `file://` URL). Multi-line text and non-image extensions return `null`.
 */
export function parseImageFilePathFromPaste(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > 4096) return null
  let candidate = trimmed
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = decodeURIComponent(new URL(candidate).pathname)
    } catch {
      return null
    }
  }
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1)
  }
  if (!/\.(png|jpe?g|gif|webp)$/i.test(candidate)) return null
  if (candidate.startsWith('~/') || candidate === '~') {
    return path.join(os.homedir(), candidate.slice(1))
  }
  return path.isAbsolute(candidate) ? candidate : null
}
