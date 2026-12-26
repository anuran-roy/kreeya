import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export interface ClassifierRequest {
  command: string
  cwd: string
  intentSummary: string
  preflightGrants?: string[]
}

export interface ClassifierVerdict {
  risk: 'low' | 'high'
  reason: string
}

export type CommandScorer = (req: ClassifierRequest) => Promise<ClassifierVerdict> | ClassifierVerdict

const HIGH_RISK_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bcurl\b.*\|\s*(sh|bash|zsh)\b/i, reason: 'piped remote script execution' },
  { re: /\bwget\b.*\|\s*(sh|bash|zsh)\b/i, reason: 'piped remote script execution' },
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b.*\s\/($|\s)/, reason: 'destructive root recursive delete' },
  { re: /\bchmod\s+777\b/, reason: 'world-writable permission escalation' },
  { re: /\bnc\b|\bnetcat\b|\/dev\/tcp\//, reason: 'raw network exfiltration or reverse shell' },
  { re: /\bsudo\b|\bsu\s+-/, reason: 'privilege escalation attempt' },
  { re: /\.ssh\/|\.aws\/|\.gnupg\/|\.kreeya\//, reason: 'sensitive host path access' },
]

export async function defaultScoreCommand(req: ClassifierRequest): Promise<ClassifierVerdict> {
  // Strictly stateless: no per-session counters stored here
  for (const rule of HIGH_RISK_PATTERNS) {
    if (rule.re.test(req.command)) {
      return { risk: 'high', reason: rule.reason }
    }
  }
  return { risk: 'low', reason: 'routine workspace verification' }
}

export interface ClassifierDaemonOptions {
  socketPath?: string
  maxInFlight?: number
  scorer?: CommandScorer
}

export interface ClassifierDaemonHandle {
  socketPath: string
  server: net.Server
  close: () => Promise<void>
}

export async function startClassifierDaemon(
  opts: ClassifierDaemonOptions = {},
): Promise<ClassifierDaemonHandle> {
  const socketPath =
    opts.socketPath ??
    process.env.KREEYA_CLASSIFIER_SOCK ??
    path.join(os.homedir(), '.kreeya', 'run', 'classifier.sock')
  const maxInFlight = opts.maxInFlight ?? 8
  const scorer = opts.scorer ?? defaultScoreCommand

  await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 })
  await fs.rm(socketPath, { force: true })

  let inFlight = 0

  const server = net.createServer((socket) => {
    let buf = ''
    socket.on('data', async (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl === -1) return

      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)

      if (inFlight >= maxInFlight) {
        socket.end(`${JSON.stringify({ risk: 'high', reason: 'classifier queue saturated' })}\n`)
        return
      }

      inFlight += 1
      try {
        const req = JSON.parse(line) as ClassifierRequest
        if (!req || typeof req.command !== 'string') {
          socket.end(`${JSON.stringify({ risk: 'high', reason: 'malformed classifier payload' })}\n`)
          return
        }
        const verdict = await scorer(req)
        socket.end(`${JSON.stringify(verdict)}\n`)
      } catch {
        socket.end(`${JSON.stringify({ risk: 'high', reason: 'malformed classifier payload' })}\n`)
      } finally {
        inFlight -= 1
      }
    })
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
