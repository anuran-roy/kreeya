import { spawn } from 'node:child_process'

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
