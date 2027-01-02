import { spawn } from 'node:child_process'
import type { HostClipboardService } from '@opentui/core'
import {
  formatByteSize,
  IMAGE_MEDIA_TYPES,
  imageMediaTypeFromString,
  PROMPT_IMAGE_MAX_BYTES,
} from '@kreeya/protocol'

export interface ClipboardCopyResult {
  copied: boolean
  method: 'osc52+native' | 'osc52' | 'native' | 'none'
}

function trySpawnClipboard(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] })
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        resolve(ok)
      }
      child.on('error', () => done(false))
      child.on('close', (code) => done(code === 0))
      child.stdin.on('error', () => done(false))
      child.stdin.end(text, 'utf8')
    } catch {
      resolve(false)
    }
  })
}

async function copyNativeOsClipboard(text: string): Promise<boolean> {
  if (process.platform === 'darwin') {
    return trySpawnClipboard('pbcopy', [], text)
  }
  if (process.platform === 'linux') {
    if (process.env.WAYLAND_DISPLAY) {
      if (await trySpawnClipboard('wl-copy', [], text)) return true
    }
    if (await trySpawnClipboard('xclip', ['-selection', 'clipboard'], text)) return true
    if (await trySpawnClipboard('xsel', ['--clipboard', '--input'], text)) return true
  }
  return false
}

/**
 * Copies text to the clipboard using both OSC 52 (for modern terminals & SSH)
 * and the native OS clipboard utility (pbcopy / wl-copy / xclip / xsel).
 */
export async function copyToClipboard(
  text: string,
  osc52Writer?: (value: string) => boolean,
): Promise<ClipboardCopyResult> {
  if (!text) return { copied: false, method: 'none' }

  let oscOk = false
  try {
    oscOk = Boolean(osc52Writer?.(text))
  } catch {
    oscOk = false
  }

  const nativeOk = await copyNativeOsClipboard(text)

  if (oscOk && nativeOk) return { copied: true, method: 'osc52+native' }
  if (oscOk) return { copied: true, method: 'osc52' }
  if (nativeOk) return { copied: true, method: 'native' }
  return { copied: false, method: 'none' }
}

// ---------------------------------------------------------------------------
// Clipboard read (for pasting images into the prompt box)
// ---------------------------------------------------------------------------

/** What the system clipboard currently holds, as far as Kreeya cares for prompt pasting. */
export type ClipboardPromptContent =
  | { kind: 'image'; bytes: Uint8Array }
  | { kind: 'text'; text: string }
  | { kind: 'empty' }
  | { kind: 'too-large'; detail?: string }
  | { kind: 'unsupported'; detail?: string }

/** Runs a command and captures stdout as bytes; `null` on error, non-zero exit, or timeout. */
function runCapture(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<Buffer | null> {
  const timeoutMs = opts.timeoutMs ?? 3000
  const maxBytes = opts.maxBytes ?? PROMPT_IMAGE_MAX_BYTES * 2
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (value: Buffer | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    try {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
      const chunks: Buffer[] = []
      let size = 0
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        done(null)
      }, timeoutMs)
      child.on('error', () => done(null))
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          child.kill('SIGKILL')
          done(null)
          return
        }
        chunks.push(chunk)
      })
      child.on('close', (code) => done(code === 0 ? Buffer.concat(chunks) : null))
    } catch {
      resolve(null)
    }
  })
}

/**
 * Best-effort OS clipboard reader used when OpenTUI's native host clipboard is unavailable
 * (e.g. the native module failed to load). Wayland/X11 can hand over images (`wl-paste`,
 * `xclip`); macOS falls back to text via `pbpaste` because its image clipboard requires
 * OS-specific scripting that the host clipboard already implements.
 */
async function readClipboardViaOsTools(): Promise<ClipboardPromptContent | null> {
  if (process.platform === 'darwin') {
    const text = await runCapture('pbpaste', [])
    if (text && text.byteLength > 0) return { kind: 'text', text: text.toString('utf8') }
    return null
  }
  if (process.platform !== 'linux') return null

  const readLinuxTool = async (
    listCmd: string,
    listArgs: string[],
    typeArgs: (type: string) => string[],
    textArgs: string[],
  ): Promise<ClipboardPromptContent | null> => {
    const listing = await runCapture(listCmd, listArgs)
    if (!listing) return null
    const types = listing
      .toString('utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const imageType = IMAGE_MEDIA_TYPES.find((t) => types.includes(t))
    if (imageType) {
      const bytes = await runCapture(listCmd, typeArgs(imageType))
      if (bytes && bytes.byteLength > 0) {
        if (bytes.byteLength > PROMPT_IMAGE_MAX_BYTES) {
          return { kind: 'too-large', detail: formatByteSize(bytes.byteLength) }
        }
        return { kind: 'image', bytes: new Uint8Array(bytes) }
      }
    }
    if (types.some((t) => t.startsWith('text/'))) {
      const text = await runCapture(listCmd, textArgs)
      if (text && text.byteLength > 0) return { kind: 'text', text: text.toString('utf8') }
      return { kind: 'empty' }
    }
    return { kind: 'empty' }
  }

  if (process.env.WAYLAND_DISPLAY) {
    const wayland = await readLinuxTool(
      'wl-paste',
      ['--list-types'],
      (type) => ['--no-newline', '--type', type],
      ['--no-newline'],
    )
    if (wayland) return wayland
  }
  return readLinuxTool(
    'xclip',
    ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
    (type) => ['-selection', 'clipboard', '-t', type, '-o'],
    ['-selection', 'clipboard', '-o'],
  )
}

/**
 * Reads whatever is on the system clipboard for a Ctrl/Cmd+V paste in the prompt box.
 * Prefers images over text (like most chat apps: a copied screenshot pastes as an image).
 * Uses OpenTUI's host clipboard first (works on macOS, Wayland and X11), then falls back to
 * the OS clipboard utilities.
 */
export async function readClipboardForPrompt(
  host: HostClipboardService | null,
  fallbackReader: () => Promise<ClipboardPromptContent | null> = readClipboardViaOsTools,
): Promise<ClipboardPromptContent> {
  let hostFailure: string | undefined
  if (host) {
    const preferredTypes: [string, ...string[]] = [...IMAGE_MEDIA_TYPES, 'text/plain']
    try {
      const res = await host.read({ preferredTypes, selection: 'clipboard' })
      if (res.status === 'read') {
        const rep = res.representation
        const media = imageMediaTypeFromString(rep.mimeType)
        if (media) {
          if (rep.bytes.byteLength > PROMPT_IMAGE_MAX_BYTES) {
            return { kind: 'too-large', detail: formatByteSize(rep.bytes.byteLength) }
          }
          return { kind: 'image', bytes: rep.bytes }
        }
        if (rep.mimeType.toLowerCase().startsWith('image/')) {
          return { kind: 'unsupported', detail: rep.mimeType }
        }
        return { kind: 'text', text: new TextDecoder().decode(rep.bytes) }
      }
      if (res.status === 'empty' || res.status === 'cancelled') return { kind: 'empty' }
      if (res.status === 'limit-exceeded') {
        return { kind: 'too-large', detail: 'clipboard data exceeded the read limit' }
      }
      hostFailure = res.status === 'failed' ? res.error.message : res.status
    } catch (err) {
      hostFailure = (err as Error).message
    }
  }

  const fallback = await fallbackReader()
  if (fallback) return fallback
  return {
    kind: 'unsupported',
    ...(hostFailure ? { detail: hostFailure } : {}),
  }
}
