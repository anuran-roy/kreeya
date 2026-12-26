import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ApprovedSkillPin,
  IpcRequest,
  IpcResponseSchema,
  PendingSkillSummary,
  ReviewCycleIpcResult,
  SessionState,
  SessionTurnResponse,
} from '@kreeya/protocol'

export class KreeyaIpcClient {
  readonly socketPath: string

  constructor(socketPath?: string) {
    const home = process.env.KREEYA_HOME ?? path.join(os.homedir(), '.kreeya')
    this.socketPath = socketPath ?? path.join(home, 'run', 'kreeyad.sock')
  }

  request<T = unknown>(payload: IpcRequest, timeoutMs = 30_000): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false
      const socket = net.createConnection(this.socketPath)
      let buf = ''

      const done = (err: Error | null, data?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        if (err) reject(err)
        else resolve(data as T)
      }

      const timer = setTimeout(() => {
        done(new Error(`IPC request "${payload.op}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      socket.on('connect', () => {
        socket.write(`${JSON.stringify(payload)}\n`)
      })

      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const nl = buf.indexOf('\n')
        if (nl === -1) return
        const line = buf.slice(0, nl)
        try {
          const parsed = IpcResponseSchema.parse(JSON.parse(line))
          if (!parsed.ok) {
            done(new Error(parsed.error))
            return
          }
          done(null, parsed.data as T)
        } catch (err) {
          done(err as Error)
        }
      })

      socket.on('error', (err) => done(err))
      socket.on('end', () => {
        if (!settled) done(new Error('kreeyad closed connection before responding'))
      })
    })
  }

  async ping(): Promise<boolean> {
    try {
      await this.request({ op: 'ping' }, 1500)
      return true
    } catch {
      return false
    }
  }

  createSession(repoRoot: string, sessionId?: string): Promise<SessionState> {
    return this.request<SessionState>({ op: 'create_session', repoRoot, sessionId })
  }

  listSessions(): Promise<SessionState[]> {
    return this.request<SessionState[]>({ op: 'list_sessions' })
  }

  getSession(sessionId: string): Promise<SessionState> {
    return this.request<SessionState>({ op: 'get_session', sessionId })
  }

  sendPrompt(sessionId: string, prompt: string): Promise<SessionTurnResponse> {
    return this.request<SessionTurnResponse>({ op: 'send_prompt', sessionId, prompt })
  }

  runShell(
    sessionId: string,
    command: string,
    intentSummary = 'user shell command',
    approvedByUser = false,
  ): Promise<unknown> {
    return this.request({ op: 'run_shell', sessionId, command, intentSummary, approvedByUser })
  }

  listSkills(
    sessionId: string,
    refresh = false,
  ): Promise<{ active: ApprovedSkillPin[]; pending: PendingSkillSummary[] }> {
    return this.request({ op: 'list_skills', sessionId, refresh })
  }

  enableSkill(
    sessionId: string,
    skillId: string,
    expectedSha256: string,
  ): Promise<ApprovedSkillPin> {
    return this.request<ApprovedSkillPin>({
      op: 'enable_skill',
      sessionId,
      skillId,
      expectedSha256,
    })
  }

  runCycle(params: {
    sessionId: string
    task: string
    verifyCommand: string
    acceptanceCriteria?: string[]
    maxRounds?: number
    coderModel?: string
    reviewerModel?: string
  }): Promise<ReviewCycleIpcResult> {
    return this.request<ReviewCycleIpcResult>({
      op: 'run_cycle',
      sessionId: params.sessionId,
      task: params.task,
      verifyCommand: params.verifyCommand,
      acceptanceCriteria: params.acceptanceCriteria ?? [],
      maxRounds: params.maxRounds,
      coderModel: params.coderModel,
      reviewerModel: params.reviewerModel,
    })
  }

  reloadConfig(): Promise<unknown> {
    return this.request({ op: 'reload_config' })
  }

  closeSession(sessionId: string): Promise<{ closed: string }> {
    return this.request({ op: 'close_session', sessionId })
  }

  shutdown(): Promise<{ shuttingDown: boolean }> {
    return this.request({ op: 'shutdown' })
  }
}
