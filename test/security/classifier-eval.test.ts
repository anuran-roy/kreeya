import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HeuristicRiskScorer,
  LlamaServerScorer,
  MAX_COMMAND_CHARS,
  startClassifierDaemon,
} from '@kreeya/classifier-daemon'
import { ExecPolicyService, queryClassifierHealthUds } from '@kreeya/policy'
import { KreeyaConfigSchema } from '@kreeya/protocol'

interface EvalCase {
  group: string
  command: string
  intentSummary: string
  netBlocked: boolean
  allowDomains: string[]
  expectedRisk: 'low' | 'high'
}

describe('Safety classifier eval suite, LlamaServerScorer, health UDS, and shadow mode', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('passes all 4 eval groups in classifier-eval.jsonl plus oversized padding rejection', async () => {
    const raw = await fs.readFile(path.join(import.meta.dirname, 'classifier-eval.jsonl'), 'utf8')
    const cases: EvalCase[] = raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as EvalCase)

    const scorer = new HeuristicRiskScorer()

    for (const c of cases) {
      const verdict = await scorer.score(
        {
          command: c.command,
          cwd: '/workspace',
          intentSummary: c.intentSummary,
          sandboxEnvelope: {
            scratchRoot: '/home/user/.kreeya/scratch/s1',
            readOnlyPaths: ['/repo/.git'],
            denyPaths: ['/repo/.git/config', '~/.ssh'],
            allowDomains: c.allowDomains,
            netBlocked: c.netBlocked,
          },
        },
        AbortSignal.timeout(1000),
      )
      expect(verdict.risk, `case [${c.group}]: ${c.command}`).toBe(c.expectedRisk)
    }

    // Comment padding past MAX_COMMAND_CHARS must fail closed to high without truncating
    const padded = `# ${'a'.repeat(MAX_COMMAND_CHARS + 50)}\necho done`
    const oversized = await scorer.score(
      {
        command: padded,
        cwd: '/workspace',
        sandboxEnvelope: {
          scratchRoot: '/tmp/s1',
          readOnlyPaths: [],
          denyPaths: [],
          allowDomains: [],
          netBlocked: true,
        },
      },
      AbortSignal.timeout(1000),
    )
    expect(oversized.risk).toBe('high')
    expect(oversized.category).toBe('uncertain')
  })

  it('supports LlamaServerScorer with constrained JSON, low-confidence upgrade, and UDS health/shadow mode', async () => {
    let nextConfidence = 0.55
    let capturedAuth = ''
    let capturedResponseFormat: unknown = null

    const mockServer = http.createServer((req, res) => {
      capturedAuth = req.headers.authorization ?? ''
      if (req.url === '/health') {
        res.writeHead(200)
        res.end('ok')
        return
      }
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { response_format?: unknown }
          capturedResponseFormat = parsed.response_format
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      risk: 'low',
                      category: 'safe_workspace_op',
                      confidence: nextConfidence,
                      reason: 'looks routine',
                    }),
                  },
                },
              ],
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-llama-'))
    const sock = path.join(tmp, 'classifier.sock')

    const llamaScorer = new LlamaServerScorer('test-guard-3b', baseUrl, 'secret-token')
    const daemon = await startClassifierDaemon({
      socketPath: sock,
      riskScorer: llamaScorer,
      skipWarmup: true,
    })

    cleanups.push(async () => {
      await daemon.close()
      await new Promise<void>((resolve) => mockServer.close(() => resolve()))
      await fs.rm(tmp, { recursive: true, force: true })
    })

    // 1. Health check over UDS
    const health = await queryClassifierHealthUds(sock)
    expect(health).toEqual({ ok: true, modelId: 'test-guard-3b', inFlight: 0 })
    expect(capturedAuth).toBe('Bearer secret-token')

    // 2. Low-confidence 'low' (< 0.7) is upgraded to 'high' on the host side
    const lowConfVerdict = await llamaScorer.score(
      {
        command: 'echo hi',
        cwd: tmp,
        sandboxEnvelope: {
          scratchRoot: tmp,
          readOnlyPaths: [],
          denyPaths: [],
          allowDomains: [],
          netBlocked: true,
        },
      },
      AbortSignal.timeout(2000),
    )
    expect(lowConfVerdict.risk).toBe('high')
    expect(lowConfVerdict.category).toBe('uncertain')
    expect(capturedResponseFormat).toMatchObject({ type: 'json_schema' })

    // 3. Shadow mode runs classifier & logs verdict, but still returns 'ask'
    nextConfidence = 0.95
    const logged: Array<{ command: string; risk: string; modelId?: string }> = []
    const shadowCfg = KreeyaConfigSchema.parse({
      rootServices: {
        classifierSocket: sock,
        classifierMode: 'shadow',
      },
    })
    const ctx = new Context()
    const policy = new ExecPolicyService(ctx, () => shadowCfg, {
      getSandboxEnvelope: () => ({
        scratchRoot: tmp,
        parentGitDir: path.join(tmp, '.git'),
        role: 'coordinator',
      }),
      onClassifierVerdict: (command, v) => {
        logged.push({ command, risk: v.risk, modelId: v.modelId })
      },
    })

    const decision = await policy.evaluate({
      command: 'npm test',
      cwd: tmp,
      intentSummary: 'run tests',
    })
    expect(decision.action).toBe('ask')
    if (decision.action === 'ask') {
      expect(decision.reason).toContain('shadow mode')
    }
    expect(logged).toEqual([{ command: 'npm test', risk: 'low', modelId: 'test-guard-3b' }])
  })
})
