import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ClassifierRequest,
  ClassifierRequestSchema,
  ClassifierVerdict,
  HeuristicRiskScorer,
  LlamaServerScorer,
  RiskScorer,
} from './scorer.js'

const MAX_IN_FLIGHT_DEFAULT = 8
const MAX_LINE_BYTES = 32 * 1024
const INFER_TIMEOUT_MS = 1_800

export type CommandScorer = (
  req: ClassifierRequest,
) => Promise<Pick<ClassifierVerdict, 'risk' | 'reason'> & Partial<ClassifierVerdict>> | (Pick<ClassifierVerdict, 'risk' | 'reason'> & Partial<ClassifierVerdict>)

export interface ClassifierDaemonOptions {
  socketPath?: string
  maxInFlight?: number
  inferTimeoutMs?: number
  riskScorer?: RiskScorer
  scorer?: CommandScorer
  skipWarmup?: boolean
}

export interface ClassifierDaemonHandle {
  socketPath: string
  server: net.Server
  close: () => Promise<void>
}

function reply(socket: net.Socket, payload: Record<string, unknown>) {
  if (!socket.destroyed) socket.end(`${JSON.stringify(payload)}\n`)
}

function wrapCommandScorer(fn: CommandScorer): RiskScorer {
  return {
    modelId: 'custom-scorer',
    async warmup() {},
    async health() {
      return true
    },
    async score(req) {
      const res = await fn(req)
      return {
        risk: res.risk,
        category: res.category ?? (res.risk === 'high' ? 'uncertain' : 'safe_workspace_op'),
        confidence: res.confidence ?? 0.95,
        reason: res.reason,
      }
    },
  }
}

export async function startClassifierDaemon(
  opts: ClassifierDaemonOptions = {},
): Promise<ClassifierDaemonHandle> {
  const socketPath =
    opts.socketPath ??
    process.env.KREEYA_CLASSIFIER_SOCK ??
    path.join(os.homedir(), '.kreeya', 'run', 'classifier.sock')
  const maxInFlight = opts.maxInFlight ?? MAX_IN_FLIGHT_DEFAULT
  const inferTimeoutMs = opts.inferTimeoutMs ?? INFER_TIMEOUT_MS

  const scorer: RiskScorer =
    opts.riskScorer ??
    (opts.scorer ? wrapCommandScorer(opts.scorer) : new HeuristicRiskScorer())

  if (!opts.skipWarmup) {
    await scorer.warmup()
  }

  await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 })
  await fs.rm(socketPath, { force: true })

  let inFlight = 0

  const server = net.createServer((socket) => {
    let buf = ''
    let handled = false

    socket.on('data', async (chunk) => {
      if (handled) return
      buf += chunk.toString('utf8')

      if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
        handled = true
        reply(socket, {
          risk: 'high',
          category: 'uncertain',
          confidence: 1,
          reason: 'payload too large',
        })
        return
      }

      const nl = buf.indexOf('\n')
      if (nl === -1) return
      handled = true

      const line = buf.slice(0, nl)
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        reply(socket, {
          risk: 'high',
          category: 'uncertain',
          confidence: 1,
          reason: 'invalid JSON',
        })
        return
      }

      if (typeof msg === 'object' && msg !== null && (msg as { op?: string }).op === 'health') {
        const ok = await scorer.health()
        reply(socket, { ok, modelId: scorer.modelId, inFlight })
        return
      }

      const parsed = ClassifierRequestSchema.safeParse(msg)
      if (!parsed.success) {
        reply(socket, {
          risk: 'high',
          category: 'uncertain',
          confidence: 1,
          reason: 'schema validation failed',
        })
        return
      }

      if (inFlight >= maxInFlight) {
        reply(socket, {
          risk: 'high',
          category: 'uncertain',
          confidence: 1,
          reason: 'classifier queue saturated',
        })
        return
      }

      inFlight += 1
      const started = performance.now()
      try {
        const verdict = await scorer.score(parsed.data, AbortSignal.timeout(inferTimeoutMs))
        reply(socket, {
          ...verdict,
          modelId: scorer.modelId,
          latencyMs: Math.round(performance.now() - started),
        })
      } catch (err) {
        reply(socket, {
          risk: 'high',
          category: 'uncertain',
          confidence: 1,
          reason: `classifier error (fail-closed): ${(err as Error).message}`,
          modelId: scorer.modelId,
          latencyMs: Math.round(performance.now() - started),
        })
      } finally {
        inFlight -= 1
      }
    })

    socket.on('error', () => socket.destroy())
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, async () => {
      try {
        await fs.chmod(socketPath, 0o600)
        resolve()
      } catch (err) {
        reject(err)
      }
    })
  })

  return {
    socketPath,
    server,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
      await fs.rm(socketPath, { force: true }).catch(() => {})
    },
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inferenceUrl = process.env.KREEYA_CLASSIFIER_URL
  const modelId = process.env.KREEYA_CLASSIFIER_MODEL ?? 'local-guard'
  const apiKey = process.env.KREEYA_CLASSIFIER_API_KEY
  const riskScorer: RiskScorer = inferenceUrl
    ? new LlamaServerScorer(modelId, inferenceUrl, apiKey)
    : new HeuristicRiskScorer()

  startClassifierDaemon({ riskScorer }).catch((err) => {
    console.error('kreeya-classifier failed to start:', err)
    process.exit(1)
  })
}
