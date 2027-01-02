import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ApprovedSkillPin,
  BtwAnswerResponse,
  BtwHistoryResponse,
  DaemonPushEvent,
  DaemonPushEventSchema,
  IpcRequest,
  IpcResponseSchema,
  PendingSkillSummary,
  PromptImageAttachment,
  ReviewCycleIpcResult,
  SavedSessionSummary,
  SessionState,
  SessionTurnResponse,
  SubagentSummary,
  TranscriptEntry,
} from '@kreeya/protocol'
import { HistoryEntry } from './tui/history-navigator'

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
        if (timer) clearTimeout(timer)
        socket.destroy()
        if (err) reject(err)
        else resolve(data as T)
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              done(new Error(`IPC request "${payload.op}" timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          : null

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
            const err = new Error(parsed.error) as Error & { code?: string }
            if (parsed.code) err.code = parsed.code
            done(err)
            return
          }
          done(null, parsed.data as T)
        } catch (err) {
          done(err as Error)
        }
      })

      socket.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
          done(
            new Error(
              `kreeya daemon is not reachable at ${this.socketPath} (${err.code}). ` +
                'The daemon that owned this session exited or its socket was removed. ' +
                'Restart kreeya (or run `kreeyad`) and resume with `kreeya --resume <session-id>`.',
            ),
          )
          return
        }
        done(err)
      })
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

  createSession(
    repoRoot: string,
    sessionId?: string,
    branch?: string,
    opts?: { ephemeralTrust?: boolean; autoApproveInSandbox?: boolean },
  ): Promise<SessionState> {
    return this.request<SessionState>({
      op: 'create_session',
      repoRoot,
      sessionId,
      branch,
      ephemeralTrust: opts?.ephemeralTrust,
      autoApproveInSandbox: opts?.autoApproveInSandbox,
    })
  }

  listSessions(): Promise<SessionState[]> {
    return this.request<SessionState[]>({ op: 'list_sessions' })
  }

  listSavedSessions(opts: { repoRoot?: string; limit?: number } = {}): Promise<{
    sessionsDir: string
    sessions: SavedSessionSummary[]
  }> {
    return this.request({
      op: 'list_saved_sessions',
      repoRoot: opts.repoRoot,
      limit: opts.limit ?? 50,
    })
  }

  getSession(sessionId: string): Promise<SessionState> {
    return this.request<SessionState>({ op: 'get_session', sessionId })
  }

  resumeSession(
    sessionId: string,
    repoRoot?: string,
  ): Promise<{
    state: SessionState
    transcript: TranscriptEntry[]
    tamperedSkills: string[]
  }> {
    return this.request({ op: 'resume_session', sessionId, repoRoot })
  }

  askBtw(
    sessionId: string,
    question: string,
    history: Array<{ role: 'user' | 'assistant'; text: string }> = [],
  ): Promise<BtwAnswerResponse> {
    return this.request({ op: 'btw_ask', sessionId, question, history }, 0)
  }

  btwHistory(sessionId: string): Promise<BtwHistoryResponse> {
    return this.request({ op: 'btw_history', sessionId })
  }

  sendPrompt(
    sessionId: string,
    prompt: string,
    timeoutMs = 0,
    options?: { attachments?: PromptImageAttachment[] },
  ): Promise<SessionTurnResponse> {
    return this.request<SessionTurnResponse>(
      {
        op: 'send_prompt',
        sessionId,
        prompt,
        ...(options?.attachments && options.attachments.length > 0
          ? { attachments: options.attachments }
          : {}),
      },
      timeoutMs,
    )
  }

  interruptTurn(
    sessionId: string,
    reason = 'user interrupted',
  ): Promise<{ sessionId: string; interrupted: boolean }> {
    return this.request({ op: 'interrupt_turn', sessionId, reason }, 5000)
  }

  listSubagents(sessionId: string): Promise<{ subagents: SubagentSummary[] }> {
    return this.request({ op: 'list_subagents', sessionId })
  }

  getSubagent(
    sessionId: string,
    subagentId: string,
  ): Promise<{ summary: SubagentSummary; output: string; thinking: string }> {
    return this.request({ op: 'get_subagent', sessionId, subagentId })
  }

  interruptSubagent(
    sessionId: string,
    subagentId: string,
    reason = 'user interrupted subagent',
  ): Promise<{ subagentId: string; interrupted: boolean }> {
    return this.request({ op: 'interrupt_subagent', sessionId, subagentId, reason }, 5000)
  }

  cleanupSubagent(
    sessionId: string,
    subagentId: string,
    force = false,
  ): Promise<{ subagentId: string; cleaned: boolean; warning?: string }> {
    return this.request({ op: 'cleanup_subagent', sessionId, subagentId, force }, 10_000)
  }

  runShell(
    sessionId: string,
    command: string,
    intentSummary = 'user shell command',
    approvedByUser = false,
    timeoutMs = 0,
  ): Promise<unknown> {
    return this.request(
      { op: 'run_shell', sessionId, command, intentSummary, approvedByUser },
      timeoutMs,
    )
  }

  listSkills(
    sessionId: string,
    refresh = false,
  ): Promise<{ active: ApprovedSkillPin[]; pending: PendingSkillSummary[] }> {
    return this.request({ op: 'list_skills', sessionId, refresh })
  }

  listFiles(sessionId: string, pattern = '**/*'): Promise<{ files: string[] }> {
    return this.request({ op: 'list_files', sessionId, pattern })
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

  runCycle(
    params: {
      sessionId: string
      task: string
      verifyCommand: string
      acceptanceCriteria?: string[]
      maxRounds?: number
      coderModel?: string
      reviewerModel?: string
    },
    timeoutMs = 0,
  ): Promise<ReviewCycleIpcResult> {
    return this.request<ReviewCycleIpcResult>(
      {
        op: 'run_cycle',
        sessionId: params.sessionId,
        task: params.task,
        verifyCommand: params.verifyCommand,
        acceptanceCriteria: params.acceptanceCriteria ?? [],
        maxRounds: params.maxRounds,
        coderModel: params.coderModel,
        reviewerModel: params.reviewerModel,
      },
      timeoutMs,
    )
  }

  reloadConfig(): Promise<unknown> {
    return this.request({ op: 'reload_config' })
  }

  configPatch(
    scope: 'nearest' | 'global' | 'repo',
    patch: Record<string, unknown>,
    repoRoot?: string,
  ): Promise<{ ok: boolean; writtenPath?: string }> {
    return this.request({ op: 'config_patch', scope, patch, repoRoot })
  }

  authStatus(): Promise<{ configuredProviders: string[] }> {
    return this.request({ op: 'auth_status' })
  }

  setAuth(provider: string, token: string): Promise<{ provider: string; configuredProviders: string[] }> {
    return this.request({ op: 'auth_set', provider, token })
  }

  listModels(
    provider?:
      | 'openrouter'
      | 'openai'
      | 'anthropic'
      | 'google-studio'
      | 'google-vertex'
      | 'bedrock'
      | 'openai-compatible'
      | 'azure-openai'
      | 'mistral'
      | 'groq'
      | 'deepseek'
      | 'xai'
      | 'ollama'
      | 'lm-studio'
      | 'vllm',
    refresh = false,
  ): Promise<{
    providers: Array<{ id: string; label: string }>
    catalogs: Array<{
      provider: string
      source: 'live' | 'builtin'
      models: Array<{
        id: string
        provider: string
        contextWindow: number
        supportsThinking?: boolean
        supportsImages?: boolean
      }>
      error?: string
    }>
  }> {
    return this.request({ op: 'list_models', provider, refresh })
  }

  slash(
    sessionId: string,
    raw: string,
  ): Promise<{
    kind: string
    output?: string
    openModal?: string
    showOutputWithModal?: boolean
  }> {
    return this.request({ op: 'slash', sessionId, raw })
  }

  respondApproval(
    approvalId: string,
    decision: 'allow-once' | 'allow-session' | 'deny-once',
  ): Promise<{ approvalId: string; decision: string }> {
    return this.request({ op: 'approval_respond', approvalId, decision })
  }

  respondQuestion(params: {
    questionId: string
    selectedOptions: string[]
    customText?: string
    cancelled?: boolean
  }): Promise<{
    questionId: string
    selectedOptions: string[]
    customText?: string
    cancelled: boolean
  }> {
    return this.request({
      op: 'question_respond',
      questionId: params.questionId,
      selectedOptions: params.selectedOptions,
      customText: params.customText,
      cancelled: params.cancelled ?? false,
    })
  }

  listHistory(opts: { sessionId?: string; repoRoot?: string; limit?: number } = {}): Promise<HistoryEntry[]> {
    return this.request({
      op: 'history_list',
      sessionId: opts.sessionId,
      repoRoot: opts.repoRoot,
      limit: opts.limit ?? 100,
    })
  }

  searchHistory(query: string, limit = 20): Promise<HistoryEntry[]> {
    return this.request({ op: 'history_search', query, limit })
  }

  /**
   * Opens a persistent UDS connection attached to `sessionId` to receive
   * live DaemonPushEvent frames (ui_state_sync, ui_config_updated, approval_request, etc.).
   */
  attach(
    sessionId: string,
    onPush: (ev: DaemonPushEvent) => void,
  ): Promise<{ initialSync: DaemonPushEvent; detach: () => void }> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath)
      let buf = ''
      let resolved = false

      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ op: 'attach', sessionId })}\n`)
      })

      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>
            if (!resolved && 'ok' in parsed) {
              resolved = true
              if (!parsed.ok) {
                socket.destroy()
                reject(new Error(String(parsed.error ?? 'attach failed')))
                return
              }
              resolve({
                initialSync: DaemonPushEventSchema.parse(parsed.data),
                detach: () => socket.destroy(),
              })
            } else if ('event' in parsed) {
              onPush(DaemonPushEventSchema.parse(parsed))
            }
          } catch {
            // Ignore malformed push frames
          }
          nl = buf.indexOf('\n')
        }
      })

      socket.on('error', (err) => {
        if (!resolved) reject(err)
      })
    })
  }

  closeSession(sessionId: string): Promise<{ closed: string }> {
    return this.request({ op: 'close_session', sessionId })
  }

  shutdown(): Promise<{ shuttingDown: boolean }> {
    return this.request({ op: 'shutdown' })
  }
}
