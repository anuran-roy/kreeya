import { spawn, type ChildProcess } from 'node:child_process'
import readline from 'node:readline'
import {
  BrowseAuthorizeNavigation,
  BrowseBackend,
  BrowseBackendUnavailableError,
  BrowseNavigationKind,
  BrowseOpenOptions,
  BrowsePage,
  BrowsePageError,
  BrowseScreenshot,
  BrowseScreenshotOptions,
} from './types'

/**
 * Nodriver (`pip install nodriver`, Python 3.10+) backend for `browse()`.
 *
 * - **Architecture:** `nodriver` is a Python-only async direct-CDP Chrome controller
 *   (no official Node.js package exists). This backend spawns a local Python 3 worker
 *   over stdio newline-delimited JSON-RPC.
 * - **Egress & security contract:** Before any navigation, the Python worker:
 *     1. Injects a new-document script disabling `navigator.serviceWorker` so a page
 *        cannot register a service worker that serves requests outside CDP interception.
 *     2. Enables `cdp.fetch.enable(patterns=[RequestPattern(url_pattern="*")])` and
 *        pauses every request (documents, redirects, sub-resources, and WS upgrades).
 *     3. Asks the Node host over stdio (`type: "authorize"`) which calls
 *        `opts.authorizeNavigation(url, kind)`. Any denial or exception fails closed with
 *        `cdp.fetch.fail_request(..., ErrorReason.BLOCKED_BY_CLIENT)`.
 * - **Install:** `python3 -m pip install nodriver` (requires Python 3.10+ and Chrome/Chromium).
 */

export interface NodriverWorkerTransport {
  /** Send a JSON-RPC message to the worker. */
  send(msg: Record<string, unknown>): void
  /** Register a listener for incoming JSON-RPC messages from the worker. */
  onMessage(handler: (msg: Record<string, unknown>) => void): void
  /** Register a listener for worker exit. */
  onExit(handler: (code: number | null, stderr: string) => void): void
  /** Terminate the worker. */
  kill(): void
}

export type NodriverWorkerSpawner = (opts: {
  pythonPath: string
  headless: boolean
  browserArgs: string[]
}) => NodriverWorkerTransport

export interface NodriverBackendOptions {
  /** Path to Python 3 executable (default: `process.env.KREEYA_PYTHON ?? 'python3'`). */
  pythonPath?: string
  headless?: boolean
  args?: string[]
  defaultTimeoutMs?: number
  /** Test seam: inject a mock transport instead of spawning a real python3 process. */
  spawnWorker?: NodriverWorkerSpawner
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Self-contained Python 3 async worker speaking newline-delimited JSON-RPC on stdin/stdout.
 *
 * Protocol:
 *   Host -> Worker:
 *     { id, op: "open", url, timeoutMs }
 *     { id, op: "title" }
 *     { id, op: "text" }
 *     { id, op: "click", selector }
 *     { id, op: "type", selector, text }
 *     { id, op: "screenshot", fullPage }
 *     { id, op: "close" }
 *     { type: "authorize_result", reqId, allow: true|false }
 *   Worker -> Host:
 *     { type: "ready" }
 *     { type: "unavailable", message }
 *     { type: "authorize", reqId, url, kind: "document"|"subresource" }
 *     { id, ok: true, result }
 *     { id, ok: false, error }
 */
const NODRIVER_WORKER_SCRIPT = String.raw`
import asyncio
import base64
import json
import sys

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

try:
    import nodriver as uc
    from nodriver import cdp
except Exception as exc:
    emit({"type": "unavailable", "message": f"Python module 'nodriver' is not available ({exc}). Install it with: python3 -m pip install nodriver"})
    sys.exit(2)

HEADLESS = sys.argv[1] == "1" if len(sys.argv) > 1 else True
BROWSER_ARGS = json.loads(sys.argv[2]) if len(sys.argv) > 2 else []

async def main():
    browser = None
    tab = None
    pending_auth = {}
    auth_seq = 0

    async def authorize(url: str, kind: str) -> bool:
        nonlocal auth_seq
        auth_seq += 1
        req_id = f"auth-{auth_seq}"
        fut = asyncio.get_running_loop().create_future()
        pending_auth[req_id] = fut
        emit({"type": "authorize", "reqId": req_id, "url": url, "kind": kind})
        try:
            return bool(await asyncio.wait_for(fut, timeout=15.0))
        except Exception:
            return False
        finally:
            pending_auth.pop(req_id, None)

    async def on_request_paused(event):
        nonlocal tab
        req_url = getattr(event.request, "url", "") if getattr(event, "request", None) else ""
        res_type = str(getattr(event, "resource_type", "") or "").lower()
        kind = "document" if res_type == "document" else "subresource"
        allowed = False
        try:
            allowed = await authorize(req_url, kind)
        except Exception:
            allowed = False
        if tab is None:
            return
        try:
            if allowed:
                await tab.send(cdp.fetch.continue_request(request_id=event.request_id))
            else:
                await tab.send(
                    cdp.fetch.fail_request(
                        request_id=event.request_id,
                        error_reason=cdp.network.ErrorReason.BLOCKED_BY_CLIENT,
                    )
                )
        except Exception:
            pass

    async def ensure_tab():
        nonlocal browser, tab
        if browser is None:
            browser = await uc.start(headless=HEADLESS, browser_args=BROWSER_ARGS)
        if tab is None:
            tab = browser.main_tab
            # Block service worker registration so no out-of-band fetch can bypass CDP Fetch.
            await tab.send(
                cdp.page.add_script_to_evaluate_on_new_document(
                    source="try { Object.defineProperty(navigator, 'serviceWorker', { get: () => undefined }); } catch (_) {}"
                )
            )
            tab.add_handler(cdp.fetch.RequestPaused, on_request_paused)
            await tab.send(
                cdp.fetch.enable(
                    patterns=[cdp.fetch.RequestPattern(url_pattern="*")]
                )
            )
        return tab

    async def handle_command(msg):
        nonlocal browser, tab
        cmd_id = msg.get("id")
        op = msg.get("op")
        try:
            if op == "open":
                t = await ensure_tab()
                url = msg["url"]
                await t.get(url)
                current_url = str(await t.evaluate("window.location.href") or url)
                emit({"id": cmd_id, "ok": True, "result": {"url": current_url}})
            elif op == "title":
                if tab is None:
                    emit({"id": cmd_id, "ok": True, "result": ""})
                else:
                    val = await tab.evaluate("document.title || ''")
                    emit({"id": cmd_id, "ok": True, "result": str(val or "")})
            elif op == "text":
                if tab is None:
                    emit({"id": cmd_id, "ok": True, "result": ""})
                else:
                    val = await tab.evaluate("document.body ? document.body.innerText : ''")
                    emit({"id": cmd_id, "ok": True, "result": str(val or "")})
            elif op == "click":
                if tab is None:
                    raise RuntimeError("No page is open")
                el = await tab.select(msg["selector"])
                if el is None:
                    raise RuntimeError(f"Element not found: {msg['selector']}")
                await el.click()
                current_url = str(await tab.evaluate("window.location.href") or "")
                emit({"id": cmd_id, "ok": True, "result": {"url": current_url}})
            elif op == "type":
                if tab is None:
                    raise RuntimeError("No page is open")
                el = await tab.select(msg["selector"])
                if el is None:
                    raise RuntimeError(f"Element not found: {msg['selector']}")
                await el.clear_input()
                await el.send_keys(msg["text"])
                emit({"id": cmd_id, "ok": True, "result": {}})
            elif op == "screenshot":
                if tab is None:
                    raise RuntimeError("No page is open")
                data_b64 = await tab.send(cdp.page.capture_screenshot(format_="png"))
                raw = base64.b64decode(data_b64)
                emit({"id": cmd_id, "ok": True, "result": {"dataBase64": data_b64, "bytes": len(raw)}})
            elif op == "close":
                if browser is not None:
                    browser.stop()
                    browser = None
                    tab = None
                emit({"id": cmd_id, "ok": True, "result": {}})
            else:
                emit({"id": cmd_id, "ok": False, "error": f"Unknown op: {op}"})
        except Exception as exc:
            emit({"id": cmd_id, "ok": False, "error": str(exc)})

    emit({"type": "ready"})

    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    while True:
        line = await reader.readline()
        if not line:
            break
        try:
            msg = json.loads(line.decode("utf-8").strip())
        except Exception:
            continue
        if msg.get("type") == "authorize_result":
            fut = pending_auth.get(msg.get("reqId"))
            if fut is not None and not fut.done():
                fut.set_result(bool(msg.get("allow")))
        elif "op" in msg:
            asyncio.create_task(handle_command(msg))

    if browser is not None:
        browser.stop()

uc.loop().run_until_complete(main())
`

function defaultSpawnNodriverWorker(opts: {
  pythonPath: string
  headless: boolean
  browserArgs: string[]
}): NodriverWorkerTransport {
  const child: ChildProcess = spawn(
    opts.pythonPath,
    ['-u', '-c', NODRIVER_WORKER_SCRIPT, opts.headless ? '1' : '0', JSON.stringify(opts.browserArgs)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )

  const messageHandlers: Array<(msg: Record<string, unknown>) => void> = []
  const exitHandlers: Array<(code: number | null, stderr: string) => void> = []
  let stderrBuf = ''
  let exited = false

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8')
    if (stderrBuf.length > 8_192) stderrBuf = stderrBuf.slice(-8_192)
  })

  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        for (const h of messageHandlers) h(parsed)
      } catch {
        // Ignore stray non-JSON stdout lines from Chromium/nodriver.
      }
    })
  }

  const emitExit = (code: number | null, extraErr?: string) => {
    if (exited) return
    exited = true
    const detail = extraErr ? `${stderrBuf}\n${extraErr}`.trim() : stderrBuf.trim()
    for (const h of exitHandlers) h(code, detail)
  }

  child.on('error', (err) => {
    emitExit(-1, err.message)
  })
  child.on('exit', (code) => {
    emitExit(code)
  })

  return {
    send(msg) {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(msg)}\n`)
      }
    },
    onMessage(handler) {
      messageHandlers.push(handler)
    },
    onExit(handler) {
      exitHandlers.push(handler)
    },
    kill() {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already exited.
      }
    },
  }
}

export class NodriverBackend implements BrowseBackend {
  readonly id = 'nodriver' as const
  private readonly opts: NodriverBackendOptions
  private worker: NodriverWorkerTransport | null = null
  private readyPromise: Promise<void> | null = null
  private activeAuthorize: BrowseAuthorizeNavigation | null = null
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >()

  constructor(opts: NodriverBackendOptions = {}) {
    this.opts = opts
  }

  private ensureWorker(): Promise<void> {
    if (this.worker && this.readyPromise) return this.readyPromise

    const pythonPath = this.opts.pythonPath ?? process.env.KREEYA_PYTHON ?? 'python3'
    const spawner = this.opts.spawnWorker ?? defaultSpawnNodriverWorker
    const transport = spawner({
      pythonPath,
      headless: this.opts.headless ?? true,
      browserArgs: this.opts.args ?? ['--disable-dev-shm-usage', '--no-first-run'],
    })
    this.worker = transport

    let settled = false
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const failAll = (err: Error) => {
        if (!settled) {
          settled = true
          reject(err)
        }
        for (const [, entry] of this.pending) entry.reject(err)
        this.pending.clear()
        this.worker = null
        this.readyPromise = null
      }

      transport.onMessage((msg) => {
        if (msg.type === 'ready') {
          if (!settled) {
            settled = true
            resolve()
          }
          return
        }
        if (msg.type === 'unavailable') {
          const detail = typeof msg.message === 'string' ? msg.message : 'nodriver is unavailable'
          failAll(new BrowseBackendUnavailableError('nodriver', detail))
          return
        }
        if (msg.type === 'authorize') {
          const reqId = String(msg.reqId ?? '')
          const reqUrl = String(msg.url ?? '')
          const kind: BrowseNavigationKind =
            msg.kind === 'document' ? 'document' : 'subresource'
          void this.handleAuthorize(transport, reqId, reqUrl, kind)
          return
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (!entry) return
          this.pending.delete(msg.id)
          if (msg.ok) {
            entry.resolve(msg.result)
          } else {
            entry.reject(new BrowsePageError(String(msg.error ?? 'nodriver command failed')))
          }
        }
      })

      transport.onExit((code, stderr) => {
        const isMissingPython =
          /ENOENT|not found/i.test(stderr) || code === 127
        const err =
          isMissingPython || code === 2
            ? new BrowseBackendUnavailableError(
                'nodriver',
                `nodriver backend unavailable (exit ${String(code)}): ${stderr || 'install Python 3.10+ and run `python3 -m pip install nodriver`'}.`,
              )
            : new BrowsePageError(
                `nodriver worker exited unexpectedly (code ${String(code)}): ${stderr}`,
              )
        failAll(err)
      })
    })

    return this.readyPromise
  }

  private async handleAuthorize(
    transport: NodriverWorkerTransport,
    reqId: string,
    url: string,
    kind: BrowseNavigationKind,
  ): Promise<void> {
    let allow = false
    try {
      if (this.activeAuthorize) {
        const decision = await this.activeAuthorize(url, kind)
        allow = decision.allow === true
      }
    } catch {
      // Fail closed: an authorize callback that throws must never let the request through.
      allow = false
    }
    transport.send({ type: 'authorize_result', reqId, allow })
  }

  private async rpc(op: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    await this.ensureWorker()
    const worker = this.worker
    if (!worker) {
      throw new BrowseBackendUnavailableError('nodriver', 'nodriver worker is not running')
    }
    const id = this.nextId++
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowsePageError(`nodriver ${op} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })

      worker.send({ id, op, ...params })
    })
  }

  async open(url: string, opts: BrowseOpenOptions): Promise<BrowsePage> {
    const timeoutMs = opts.timeoutMs ?? this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    if (opts.signal?.aborted) {
      throw new BrowsePageError(`browse aborted before opening ${url}`)
    }
    this.activeAuthorize = opts.authorizeNavigation

    const onAbort = () => {
      void this.close().catch(() => {})
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const res = (await this.rpc('open', { url, timeoutMs }, timeoutMs)) as { url?: string }
      const finalUrl = typeof res?.url === 'string' && res.url ? res.url : url
      return new NodriverPage(this, finalUrl, timeoutMs)
    } catch (err) {
      if (err instanceof BrowseBackendUnavailableError || err instanceof BrowsePageError) {
        throw err
      }
      const detail = err instanceof Error ? err.message : String(err)
      throw new BrowsePageError(`Failed to open ${url}: ${detail}`)
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** @internal */
  async invokePageRpc(op: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.rpc(op, params, timeoutMs)
  }

  async close(): Promise<void> {
    this.activeAuthorize = null
    const worker = this.worker
    if (!worker) return
    try {
      await this.rpc('close', {}, 3_000).catch(() => {})
    } finally {
      worker.kill()
      this.worker = null
      this.readyPromise = null
      for (const [, entry] of this.pending) {
        entry.reject(new BrowsePageError('nodriver backend closed'))
      }
      this.pending.clear()
    }
  }
}

class NodriverPage implements BrowsePage {
  private currentUrl: string
  private closed = false

  constructor(
    private readonly backend: NodriverBackend,
    initialUrl: string,
    private readonly timeoutMs: number,
  ) {
    this.currentUrl = initialUrl
  }

  get url(): string {
    return this.currentUrl
  }

  async title(): Promise<string> {
    const val = await this.backend.invokePageRpc('title', {}, this.timeoutMs).catch(() => '')
    return typeof val === 'string' ? val : ''
  }

  async text(): Promise<string> {
    const val = await this.backend.invokePageRpc('text', {}, this.timeoutMs).catch(() => '')
    return typeof val === 'string' ? val : ''
  }

  async click(selector: string): Promise<void> {
    if (!selector.trim()) throw new BrowsePageError('click requires a non-empty selector')
    const res = (await this.backend.invokePageRpc('click', { selector }, this.timeoutMs)) as {
      url?: string
    }
    if (typeof res?.url === 'string' && res.url) {
      this.currentUrl = res.url
    }
  }

  async type(selector: string, text: string): Promise<void> {
    if (!selector.trim()) throw new BrowsePageError('type requires a non-empty selector')
    await this.backend.invokePageRpc('type', { selector, text }, this.timeoutMs)
  }

  async screenshot(opts?: BrowseScreenshotOptions): Promise<BrowseScreenshot> {
    const res = (await this.backend.invokePageRpc(
      'screenshot',
      { fullPage: opts?.fullPage === true },
      this.timeoutMs,
    )) as { dataBase64?: string; bytes?: number }
    const dataBase64 = typeof res?.dataBase64 === 'string' ? res.dataBase64 : ''
    const bytes = typeof res?.bytes === 'number' ? res.bytes : Buffer.from(dataBase64, 'base64').byteLength
    return {
      mimeType: 'image/png',
      dataBase64,
      bytes,
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.backend.close().catch(() => {})
  }
}
