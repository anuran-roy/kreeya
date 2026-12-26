import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { ConfigReloadResult, ConfigService } from '@kreeya/config'
import { ControlBus } from '@kreeya/control-bus'
import { IpcRequestSchema, IpcResponse } from '@kreeya/protocol'
import { NonoCliSandbox } from '@kreeya/sandbox-nono'
import { rehydrateAllSessions } from '@kreeya/session-store'
import { ReviewCycleRunners, ReviewWorkflowService } from '@kreeya/workflow-review'
import { ManagedSession, TurnHandler } from './session.js'

export interface KreeyaDaemonOptions {
  kreeyaHome?: string
  socketPath?: string
  repoRoot?: string
  enableReviewWorkflow?: boolean
  reviewRunners?: Partial<ReviewCycleRunners>
  turnHandler?: TurnHandler
  watchConfig?: boolean
  nonoBin?: string
}

export class KreeyaDaemon {
  readonly rootCtx: Context
  readonly config: ConfigService
  readonly controlBus: ControlBus
  readonly sandbox: NonoCliSandbox
  readonly kreeyaHome: string
  readonly socketPath: string

  private readonly sessions = new Map<string, ManagedSession>()
  private readonly turnHandler?: TurnHandler
  private server: net.Server | null = null

  constructor(private readonly opts: KreeyaDaemonOptions = {}) {
    this.kreeyaHome = opts.kreeyaHome ?? process.env.KREEYA_HOME ?? path.join(os.homedir(), '.kreeya')
    this.socketPath = opts.socketPath ?? path.join(this.kreeyaHome, 'run', 'kreeyad.sock')
    this.turnHandler = opts.turnHandler

    this.rootCtx = new Context()
    this.controlBus = new ControlBus(this.rootCtx)
    this.sandbox = new NonoCliSandbox(this.rootCtx, { nonoBin: opts.nonoBin })
    this.config = new ConfigService(this.rootCtx, {
      kreeyaHome: this.kreeyaHome,
      repoRoot: opts.repoRoot,
      onReload: (res) => this.handleConfigReload(res),
    })

    if (opts.enableReviewWorkflow !== false) {
      new ReviewWorkflowService(this.rootCtx, opts.reviewRunners)
    }
  }

  async start(): Promise<void> {
    await fs.mkdir(path.join(this.kreeyaHome, 'run'), { recursive: true, mode: 0o700 })
    await fs.mkdir(path.join(this.kreeyaHome, 'sessions'), { recursive: true, mode: 0o700 })
    await fs.mkdir(path.join(this.kreeyaHome, 'scratch'), { recursive: true, mode: 0o700 })

    await this.config.loadAndStage()
    if (this.opts.watchConfig) {
      this.config.startWatching()
    }

    // Rehydrate non-closed root sessions on daemon startup
    const persisted = await rehydrateAllSessions(path.join(this.kreeyaHome, 'sessions'))
    for (const { state } of persisted) {
      if (state.mode !== 'root' || state.status === 'closed') continue
      const worktreeExists = await fs
        .stat(state.worktreePath)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (!worktreeExists) continue
      const session = await ManagedSession.create({
        rootCtx: this.rootCtx,
        kreeyaHome: this.kreeyaHome,
        repoRoot: state.repoRoot,
        sessionId: state.sessionId,
        initialSnapshot: this.config.getSnapshot(),
        rehydratedState: state,
        turnHandler: this.turnHandler,
      })
      this.sessions.set(session.sessionId, session)
    }

    await fs.rm(this.socketPath, { force: true })
    this.server = net.createServer((socket) => {
      let buf = ''
      let chain = Promise.resolve()
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          chain = chain.then(async () => {
            const response = await this.handleRawIpc(line)
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(response)}\n`)
            }
          })
          nl = buf.indexOf('\n')
        }
      })
      socket.on('error', () => socket.destroy())
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.socketPath, async () => {
        try {
          await fs.chmod(this.socketPath, 0o600)
          resolve()
        } catch (err) {
          reject(err)
        }
      })
    })
  }

  async handleConfigReload(result: ConfigReloadResult): Promise<void> {
    if (!result.ok || result.signal.level === 'error') {
      await this.controlBus.broadcast({
        level: 'error',
        reason: result.signal.level === 'error' ? result.signal.reason : 'config reload failed',
      })
      return
    }

    if (result.warnings.length > 0) {
      for (const w of result.warnings) {
        await this.controlBus.broadcast({ level: 'warning', reason: w })
      }
    }

    for (const session of this.sessions.values()) {
      session.updateLatestSnapshot(result.snapshot)
    }

    const sig = result.signal
    if (sig.level === 'none') return
    if (sig.level === 'info') {
      await this.controlBus.broadcast({
        level: 'info',
        generation: result.snapshot.generation,
        reason: sig.reason,
      })
    } else if (sig.level === 'drain') {
      await this.controlBus.broadcast({
        level: 'drain',
        generation: result.snapshot.generation,
        reason: sig.reason,
        graceMs: sig.graceMs,
      })
    } else if (sig.level === 'critical') {
      await this.controlBus.broadcast({
        level: 'critical',
        generation: result.snapshot.generation,
        reason: sig.reason,
        killInFlight: sig.killInFlight,
      })
    }
  }

  async reloadConfig(repoRoot?: string): Promise<ConfigReloadResult> {
    const res = await this.config.loadAndStage(repoRoot)
    await this.handleConfigReload(res)
    return res
  }

  async createSession(repoRoot: string, sessionId?: string): Promise<ManagedSession> {
    const session = await ManagedSession.create({
      rootCtx: this.rootCtx,
      kreeyaHome: this.kreeyaHome,
      repoRoot,
      sessionId,
      initialSnapshot: this.config.getSnapshot(),
      turnHandler: this.turnHandler,
    })
    this.sessions.set(session.sessionId, session)
    return session
  }

  getSession(sessionId: string): ManagedSession | undefined {
    return this.sessions.get(sessionId)
  }

  private async handleRawIpc(line: string): Promise<IpcResponse> {
    try {
      const req = IpcRequestSchema.parse(JSON.parse(line))
      switch (req.op) {
        case 'ping':
          return { ok: true, data: { status: 'ok', pid: process.pid } }

        case 'create_session': {
          const session = await this.createSession(req.repoRoot, req.sessionId)
          return { ok: true, data: session.getState() }
        }

        case 'list_sessions':
          return {
            ok: true,
            data: [...this.sessions.values()].map((s) => s.getState()),
          }

        case 'get_session': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          return { ok: true, data: s.getState() }
        }

        case 'send_prompt': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const res = await s.runTurn(req.prompt)
          return { ok: true, data: res }
        }

        case 'run_shell': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const res = await s.runShell(req.command, req.intentSummary, req.approvedByUser)
          return { ok: true, data: res }
        }

        case 'list_skills': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const res = await s.listSkills(req.refresh)
          return { ok: true, data: res }
        }

        case 'enable_skill': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const pin = await s.enableSkill(req.skillId, req.expectedSha256)
          return { ok: true, data: pin }
        }

        case 'run_cycle': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const outcome = await s.runReviewCycle({
            task: req.task,
            acceptanceCriteria: req.acceptanceCriteria,
            verifyCommand: req.verifyCommand,
            maxRounds: req.maxRounds,
            coderModel: req.coderModel,
            reviewerModel: req.reviewerModel,
          })
          return { ok: true, data: outcome }
        }

        case 'reload_config': {
          const res = await this.reloadConfig()
          return { ok: true, data: res }
        }

        case 'close_session': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          await s.close()
          this.sessions.delete(req.sessionId)
          return { ok: true, data: { closed: req.sessionId } }
        }

        case 'shutdown': {
          setImmediate(() => {
            void this.stop()
          })
          return { ok: true, data: { shuttingDown: true } }
        }
      }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  }

  async stop(): Promise<void> {
    this.config.stopWatching()
    this.sandbox.killAllActive()
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve())
      })
      this.server = null
    }
    await fs.rm(this.socketPath, { force: true }).catch(() => {})
  }
}
