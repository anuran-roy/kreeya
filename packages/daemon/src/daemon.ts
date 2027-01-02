import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import {
  ClassifierDaemonHandle,
  HeuristicRiskScorer,
  LlamaServerScorer,
  startClassifierDaemon,
} from '@kreeya/classifier-daemon'
import { ConfigReloadResult, ConfigService } from '@kreeya/config'
import { ControlBus } from '@kreeya/control-bus'
import {
  AnthropicMessagesAdapter,
  AzureOpenAiAdapter,
  BedrockConverseAdapter,
  BUILTIN_MODEL_CATALOG,
  fetchProviderModels,
  GoogleGenAiAdapter,
  LlmService,
  OpenAICompatibleAdapter,
  SUPPORTED_PROVIDERS,
  SupportedProviderId,
} from '@kreeya/llm'
import {
  DaemonPushEvent,
  formatPromptForHistory,
  formatSlashHelp,
  IpcRequestSchema,
  IpcResponse,
  formatTranscriptMarkdown,
  isControlOnlySlashCommand,
  resolveUiToggleArg,
  SavedSessionSummary,
  SessionStateSchema,
  TranscriptEntry,
  transcriptFromEvents,
  UI_TOGGLE_ARGS,
  UI_TOGGLES,
  uiTogglePatch,
  validatePromptImageAttachments,
} from '@kreeya/protocol'
import { NonoCliSandbox } from '@kreeya/sandbox-nono'
import { rehydrateAllSessions, SessionStore } from '@kreeya/session-store'
import { ReviewCycleRunners, ReviewWorkflowService } from '@kreeya/workflow-review'
import { applyWorktreeChanges, runHardenedGit, runHardenedWorktreeGit } from '@kreeya/workspace'
import {
  btwExchangesFromEvents,
  ManagedSession,
  resolveOrSynthesizeModelSpec,
  TurnHandler,
} from './session'
import { ApprovalBrokerService } from './usability/approval-broker'
import { AuthStoreService } from './usability/auth-store'
import { CommandRegistryService, SlashCommandResult } from './usability/command-registry'
import { HistoryStoreService } from './usability/history-store'
import { realRepoPath, revokeHostSkillApproval } from './usability/skill-approvals'
import {
  CheckpointManager,
  CompactionManager,
  SessionCheckpointService,
  SessionCompactionService,
  UsageLedgerService,
} from './usability/power-features'
import { LoadedPluginsHandle, loadConfiguredPlugins } from './usability/plugin-loader'
import { QuestionBrokerService } from './usability/question-broker'
import {
  EmptySessionAutoPrunePlugin,
  SessionAutoNamingPlugin,
} from './usability/session-lifecycle-plugins'
import {
  buildPushTargetChoices,
  executeHardenedPush,
  formatPushPreview,
  preparePushPreview,
  shortSha,
  validatePushTargetBranch,
} from './usability/git-push'
import {
  FLEET_USAGE,
  formatFleetComparison,
  formatFleetModels,
  parseFleetStartArgs,
} from './usability/fleet'

/** Re-exported from @kreeya/protocol: derived from the shared SLASH_COMMANDS catalog. */
export { isControlOnlySlashCommand }

export interface PruneEmptySessionsResult {
  pruned: Array<{ sessionId: string; repoRoot: string }>
  skipped: number
  dryRun: boolean
}

/**
 * Removes saved sessions with 0 turns and 0 recorded events along with their scratch worktrees,
 * pruning stale git worktree metadata on any repos that still exist.
 */
export async function pruneEmptySessionsOnDisk(opts: {
  kreeyaHome?: string
  dryRun?: boolean
  excludeSessionIds?: Iterable<string>
} = {}): Promise<PruneEmptySessionsResult> {
  const kreeyaHome =
    opts.kreeyaHome ?? process.env.KREEYA_HOME ?? path.join(os.homedir(), '.kreeya')
  const dryRun = opts.dryRun === true
  const excluded = new Set(opts.excludeSessionIds ?? [])
  const sessionsDir = path.join(kreeyaHome, 'sessions')
  const pruned: Array<{ sessionId: string; repoRoot: string }> = []
  let skipped = 0
  const reposToPrune = new Set<string>()

  const persisted = await rehydrateAllSessions(sessionsDir).catch(() => [])
  for (const { state, events } of persisted) {
    if (excluded.has(state.sessionId) || state.status === 'running') {
      skipped += 1
      continue
    }
    if ((state.turnCount ?? 0) !== 0 || events.length > 0) {
      skipped += 1
      continue
    }

    pruned.push({ sessionId: state.sessionId, repoRoot: state.repoRoot })
    if (!dryRun) {
      const repoExists = await fs
        .stat(state.repoRoot)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (repoExists) {
        reposToPrune.add(state.repoRoot)
        await runHardenedGit(state.repoRoot, [
          'worktree',
          'remove',
          '--force',
          state.worktreePath,
        ]).catch(() => {})
        if (state.branch && state.branch.startsWith('kreeya/')) {
          await runHardenedGit(state.repoRoot, ['branch', '-D', state.branch]).catch(() => {})
        }
      }
      await fs
        .rm(path.join(kreeyaHome, 'scratch', state.sessionId), { recursive: true, force: true })
        .catch(() => {})
      await fs
        .rm(path.join(sessionsDir, state.sessionId), { recursive: true, force: true })
        .catch(() => {})
    }
  }

  if (!dryRun) {
    for (const repoRoot of reposToPrune) {
      await runHardenedGit(repoRoot, ['worktree', 'prune']).catch(() => {})
    }
  }

  return { pruned, skipped, dryRun }
}

export interface KreeyaDaemonOptions {
  kreeyaHome?: string
  socketPath?: string
  repoRoot?: string
  enableReviewWorkflow?: boolean
  reviewRunners?: Partial<ReviewCycleRunners>
  turnHandler?: TurnHandler
  watchConfig?: boolean
  nonoBin?: string
  autoStartClassifier?: boolean
}

export class KreeyaDaemon {
  readonly rootCtx: Context
  readonly config: ConfigService
  readonly controlBus: ControlBus
  readonly sandbox: NonoCliSandbox
  readonly authStore: AuthStoreService
  readonly historyStore: HistoryStoreService
  readonly approvalBroker: ApprovalBrokerService
  readonly questionBroker: QuestionBrokerService
  readonly usageLedger: UsageLedgerService
  readonly commands: CommandRegistryService
  readonly llm: LlmService
  readonly kreeyaHome: string
  readonly socketPath: string

  private readonly sessions = new Map<string, ManagedSession>()
  private readonly attachedClients = new Map<net.Socket, string>()
  private readonly turnHandler?: TurnHandler
  private server: net.Server | null = null
  /** dev/ino of the socket file this daemon bound, so stop() never unlinks another daemon's socket */
  private boundSocketId: { dev: number; ino: number } | null = null
  private embeddedClassifier: ClassifierDaemonHandle | null = null
  private loadedPlugins: LoadedPluginsHandle | null = null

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
    })

    this.authStore = new AuthStoreService(this.rootCtx, this.kreeyaHome)
    this.historyStore = new HistoryStoreService(this.rootCtx, this.kreeyaHome)
    this.usageLedger = new UsageLedgerService(this.rootCtx)
    this.commands = new CommandRegistryService(this.rootCtx, this.kreeyaHome)
    const hasAttachedClient = (sessionId: string) => {
      for (const sid of this.attachedClients.values()) {
        if (sid === sessionId) return true
      }
      return false
    }
    this.approvalBroker = new ApprovalBrokerService(this.rootCtx, undefined, { hasAttachedClient })
    this.questionBroker = new QuestionBrokerService(this.rootCtx, undefined, { hasAttachedClient })
    this.llm = new LlmService(this.rootCtx, (authRef) => this.authStore.resolveSecret(authRef))
    this.llm.registerAdapter(new OpenAICompatibleAdapter('openrouter', 'https://openrouter.ai/api/v1'))
    this.llm.registerAdapter(new OpenAICompatibleAdapter('openai'))
    this.llm.registerAdapter(new OpenAICompatibleAdapter('local', 'http://127.0.0.1:8787/v1'))
    this.llm.registerAdapter(new AnthropicMessagesAdapter())
    this.llm.registerAdapter(new GoogleGenAiAdapter('google-studio'))
    this.llm.registerAdapter(new GoogleGenAiAdapter('google-vertex'))
    this.llm.registerAdapter(new BedrockConverseAdapter())
    this.llm.registerAdapter(new AzureOpenAiAdapter())
    for (const spec of BUILTIN_MODEL_CATALOG) {
      this.llm.registerModel(spec)
    }

    if (opts.enableReviewWorkflow !== false) {
      new ReviewWorkflowService(this.rootCtx, opts.reviewRunners)
    }

    // Wire typed Cordis event listeners instead of manual constructor callbacks
    this.rootCtx.on('config/reloaded', (res) => {
      void this.handleConfigReload(res)
    })
    this.rootCtx.on('approval/requested', (approval) => {
      this.pushToSessionClients(approval.sessionId, {
        event: 'approval_request',
        ...approval,
      })
    })
    this.rootCtx.on('approval/resolved', (resolution) => {
      this.pushToSessionClients(resolution.sessionId, {
        event: 'approval_resolved',
        ...resolution,
      })
    })
    this.rootCtx.on('question/requested', (question) => {
      this.pushToSessionClients(question.sessionId, {
        event: 'question_request',
        ...question,
      })
    })
    this.rootCtx.on('question/resolved', (resolution) => {
      this.pushToSessionClients(resolution.sessionId, {
        event: 'question_resolved',
        ...resolution,
      })
    })
    this.rootCtx.on('subagent/updated', ({ rootSessionId, subagent }) => {
      this.pushToSessionClients(rootSessionId, {
        event: 'subagent_update',
        rootSessionId,
        subagent,
      })
    })
    this.rootCtx.on('subagent/delta', ({ rootSessionId, subagentId, kind, text }) => {
      this.pushToSessionClients(rootSessionId, {
        event: 'subagent_delta',
        rootSessionId,
        subagentId,
        kind,
        text,
      })
    })
    this.rootCtx.on('control/alert', (sig) => {
      this.pushToAllClients({
        event: 'control_alert',
        level: sig.level,
        reason: sig.reason,
      })
    })

    // Register Cordis session lifecycle plugins (auto-naming after 2 turns & auto-pruning empty sessions)
    this.rootCtx.plugin(SessionAutoNamingPlugin)
    this.rootCtx.plugin(EmptySessionAutoPrunePlugin, {
      getSession: (sid) => this.sessions.get(sid),
      listSessions: () => [...this.sessions.entries()],
      hasAttachedClients: (sid) => {
        for (const attachedSid of this.attachedClients.values()) {
          if (attachedSid === sid) return true
        }
        return false
      },
      hasPendingInteraction: (sid) =>
        this.approvalBroker.listPending(sid).length > 0 ||
        this.questionBroker.listPending(sid).length > 0,
      removeSession: (sid) => {
        this.sessions.delete(sid)
      },
    })
    this.rootCtx.on('session/renamed', ({ session }) => {
      this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
    })

    this.registerBuiltinCommands()
  }

  private writePush(socket: net.Socket, payload: DaemonPushEvent) {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(payload)}\n`)
    }
  }

  private pushToAllClients(payload: DaemonPushEvent) {
    for (const socket of this.attachedClients.keys()) {
      this.writePush(socket, payload)
    }
  }

  private pushToSessionClients(sessionId: string, payload: DaemonPushEvent) {
    for (const [socket, sid] of this.attachedClients.entries()) {
      if (sid === sessionId) {
        this.writePush(socket, payload)
      }
    }
  }

  buildUiStateSync(session: ManagedSession): DaemonPushEvent {
    const snap = this.config.getSnapshot()
    const state = session.getState()
    return {
      event: 'ui_state_sync',
      sessionId: session.sessionId,
      sessionName: state.name,
      generation: snap.generation,
      preferences: snap.config.preferences,
      securitySummary: {
        netBlocked: snap.config.security.allowDomains.length === 0,
        nonoInstalled: this.sandbox.probe.installed,
        nonoVersion: this.sandbox.probe.version,
        memoryCap: this.sandbox.probe.memoryCap,
        trusted: session.isEffectiveTrustedSync(),
        classifierMode: snap.config.rootServices.classifierMode,
        consecutiveBlocks: state.breaker.consecutiveBlocks,
        sessionBlocks: state.breaker.sessionBlocks,
        timeoutMs: snap.config.security.timeoutMs,
      },
      pendingSkillsCount: session.skills.getPendingSkills().length,
      usage: this.usageLedger.getTotals(state.rootSessionId),
      pendingApprovals: this.approvalBroker.listPending(session.sessionId),
      pendingQuestions: this.questionBroker.listPending(session.sessionId),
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

    // Load allowlisted Cordis plugins declared in rootServices.plugins
    this.loadedPlugins = await loadConfiguredPlugins(
      this.rootCtx,
      this.config.getSnapshot().config,
      { kreeyaHome: this.kreeyaHome },
    )
    if (this.loadedPlugins.rejected.length > 0) {
      for (const r of this.loadedPlugins.rejected) {
        this.rootCtx.emit('control/alert', {
          level: 'warning',
          reason: `Rejected plugin "${r.specifier}": ${r.reason}`,
        })
      }
    }

    if (this.opts.autoStartClassifier) {
      await this.ensureClassifierRunning()
    }

    // Rehydrate non-closed root sessions on daemon startup (skip stale/deleted repos gracefully)
    const persisted = await rehydrateAllSessions(path.join(this.kreeyaHome, 'sessions'))
    for (const { state } of persisted) {
      if (state.mode !== 'root' || state.status === 'closed') continue
      const worktreeExists = await fs
        .stat(state.worktreePath)
        .then((s) => s.isDirectory())
        .catch(() => false)
      const repoExists = await fs
        .stat(state.repoRoot)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (!worktreeExists || !repoExists) continue
      try {
        const session = await ManagedSession.create({
          rootCtx: this.rootCtx,
          kreeyaHome: this.kreeyaHome,
          repoRoot: state.repoRoot,
          sessionId: state.sessionId,
          initialSnapshot: this.config.getSnapshot(),
          rehydratedState: state,
          turnHandler: this.turnHandler,
        })
        this.registerSessionHelpers(session)
      } catch {
        // Skip historical sessions whose repo/worktree is no longer valid so daemon startup never fails
      }
    }

    // Never steal a socket from a live daemon: unlinking it would orphan every client attached to it
    if (await this.probeDaemonAlive(this.socketPath)) {
      throw new Error(
        `Another kreeya daemon is already listening on ${this.socketPath}. Stop it first or pass --socket <path>.`,
      )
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
          chain = chain
            .then(async () => {
              const response = await this.handleRawIpc(line, socket)
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify(response)}\n`)
              }
            })
            .catch(() => {
              // Keep socket promise chain alive on transient write errors
            })
          nl = buf.indexOf('\n')
        }
      })
      socket.on('close', () => {
        const detachedSessionId = this.attachedClients.get(socket)
        this.attachedClients.delete(socket)
        if (detachedSessionId) {
          this.rootCtx.emit('session/client-detached', { sessionId: detachedSessionId })
        }
      })
      socket.on('error', () => {
        const detachedSessionId = this.attachedClients.get(socket)
        this.attachedClients.delete(socket)
        socket.destroy()
        if (detachedSessionId) {
          this.rootCtx.emit('session/client-detached', { sessionId: detachedSessionId })
        }
      })
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.socketPath, async () => {
        try {
          await fs.chmod(this.socketPath, 0o600)
          const st = await fs.stat(this.socketPath)
          this.boundSocketId = { dev: st.dev, ino: st.ino }
          resolve()
        } catch (err) {
          reject(err)
        }
      })
    })
  }

  private registerSessionHelpers(session: ManagedSession) {
    this.sessions.set(session.sessionId, session)
    new SessionCheckpointService(
      session.sessionCtx,
      session.sessionId,
      session.workspace.paths.worktreePath,
      session.workspace.paths.worktreeGitDir,
    )
    new SessionCompactionService(session.sessionCtx, session.workspace.paths.scratchRoot)
  }

  getLoadedPlugins(): LoadedPluginsHandle | null {
    return this.loadedPlugins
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

    // Immediate UI repaint on preferences.ui changes without interrupting active turns
    if (sig.level === 'info' && sig.uiChanged) {
      this.pushToAllClients({
        event: 'ui_config_updated',
        generation: result.snapshot.generation,
        ui: result.snapshot.config.preferences.ui,
      })
    }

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

    for (const session of this.sessions.values()) {
      this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
    }
  }

  async reloadConfig(repoRoot?: string): Promise<ConfigReloadResult> {
    const res = await this.config.loadAndStage(repoRoot)
    await this.handleConfigReload(res)
    return res
  }

  async createSession(
    repoRoot: string,
    sessionId?: string,
    branch?: string,
    opts?: { ephemeralTrust?: boolean; autoApproveInSandbox?: boolean },
  ): Promise<ManagedSession> {
    const session = await ManagedSession.create({
      rootCtx: this.rootCtx,
      kreeyaHome: this.kreeyaHome,
      repoRoot,
      sessionId,
      baseBranch: branch,
      ephemeralTrust: opts?.ephemeralTrust,
      autoApproveInSandbox: opts?.autoApproveInSandbox,
      initialSnapshot: this.config.getSnapshot(),
      turnHandler: this.turnHandler,
    })
    this.registerSessionHelpers(session)
    return session
  }

  private async findNearestSessionsDir(repoRoot?: string): Promise<string> {
    if (repoRoot) {
      let cur = path.resolve(repoRoot)
      while (true) {
        const candidate = path.join(cur, '.kreeya', 'sessions')
        const exists = await fs
          .stat(candidate)
          .then((s) => s.isDirectory())
          .catch(() => false)
        if (exists) return candidate
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    }
    return path.join(this.kreeyaHome, 'sessions')
  }

  async listSavedSessions(opts: { repoRoot?: string; limit?: number } = {}): Promise<{
    sessionsDir: string
    sessions: SavedSessionSummary[]
  }> {
    const limit = opts.limit ?? 50
    const primaryDir = await this.findNearestSessionsDir(opts.repoRoot)
    const defaultDir = path.join(this.kreeyaHome, 'sessions')
    const dirsToScan = primaryDir === defaultDir ? [primaryDir] : [primaryDir, defaultDir]

    const byId = new Map<string, SavedSessionSummary>()

    for (const dir of dirsToScan) {
      const persisted = await rehydrateAllSessions(dir)
      for (const { state, events } of persisted) {
        if (state.mode !== 'root') continue
        if (byId.has(state.sessionId)) continue
        let lastPrompt = ''
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]
          if (ev.type === 'user_message' && ev.text.trim()) {
            lastPrompt = ev.text.trim()
            break
          }
        }
        byId.set(state.sessionId, {
          sessionId: state.sessionId,
          name: state.name,
          repoRoot: state.repoRoot,
          status: state.status,
          turnCount: state.turnCount,
          updatedAt: state.updatedAt,
          lastPrompt,
          activeInDaemon: this.sessions.has(state.sessionId),
        })
      }
    }

    // Ensure any active in-memory root sessions are always represented with live state
    for (const active of this.sessions.values()) {
      const st = active.getState()
      if (st.mode !== 'root') continue
      const existing = byId.get(st.sessionId)
      let lastPrompt = existing?.lastPrompt ?? ''
      if (!lastPrompt) {
        const events = await active.store.readEvents().catch(() => [])
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]
          if (ev.type === 'user_message' && ev.text.trim()) {
            lastPrompt = ev.text.trim()
            break
          }
        }
      }
      byId.set(st.sessionId, {
        sessionId: st.sessionId,
        name: st.name,
        repoRoot: st.repoRoot,
        status: st.status,
        turnCount: st.turnCount,
        updatedAt: st.updatedAt,
        lastPrompt,
        activeInDaemon: true,
      })
    }

    const sorted = [...byId.values()]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit)

    return { sessionsDir: primaryDir, sessions: sorted }
  }

  async resumeSession(sessionId: string, repoRoot?: string): Promise<{
    session: ManagedSession
    transcript: TranscriptEntry[]
    tamperedSkills: string[]
  }> {
    let session = this.sessions.get(sessionId)

    if (!session) {
      const nearestDir = await this.findNearestSessionsDir(repoRoot)
      const defaultDir = path.join(this.kreeyaHome, 'sessions')
      const candidateHomes =
        nearestDir === defaultDir
          ? [this.kreeyaHome]
          : [path.dirname(nearestDir), this.kreeyaHome]

      let raw: string | null = null
      let matchedHome = this.kreeyaHome
      for (const home of candidateHomes) {
        const statePath = path.join(home, 'sessions', sessionId, 'session.json')
        raw = await fs.readFile(statePath, 'utf8').catch(() => null)
        if (raw) {
          matchedHome = home
          break
        }
      }
      if (!raw) {
        throw new Error(`Cannot resume session "${sessionId}": no session.json found`)
      }
      const persistedState = SessionStateSchema.parse(JSON.parse(raw))
      const worktreeExists = await fs
        .stat(persistedState.worktreePath)
        .then((s) => s.isDirectory())
        .catch(() => false)

      session = await ManagedSession.create({
        rootCtx: this.rootCtx,
        kreeyaHome: matchedHome,
        repoRoot: persistedState.repoRoot,
        sessionId: persistedState.sessionId,
        initialSnapshot: this.config.getSnapshot(),
        rehydratedState: worktreeExists
          ? persistedState
          : { ...persistedState, worktreePath: undefined as unknown as string },
        turnHandler: this.turnHandler,
      })
      this.registerSessionHelpers(session)
    }

    // Re-hash every pinned skill on resume (marking drifted skills tampered)
    const scan = await session.skills.scanAtUserTurn()
    const tamperedSkills = scan.tampered.map((t) => t.pin.id)

    const transcript = transcriptFromEvents(await session.store.readEvents())

    return { session, transcript, tamperedSkills }
  }

  getSession(sessionId: string): ManagedSession | undefined {
    return this.sessions.get(sessionId)
  }

  getCheckpoints(sessionId: string): CheckpointManager | undefined {
    return this.sessions.get(sessionId)?.sessionCtx.checkpoint?.manager
  }

  getCompaction(sessionId: string): CompactionManager | undefined {
    return this.sessions.get(sessionId)?.sessionCtx.compaction?.manager
  }

  private registerBuiltinCommands(): void {
    const reg = (
      name: string,
      fn: (args: string, session: ManagedSession, argv: string[]) => Promise<SlashCommandResult>,
    ) => {
      this.commands.register(this.rootCtx, name, (argv, rawSession) =>
        fn(argv.join(' '), rawSession as ManagedSession, argv),
      )
    }

    reg('help', async () => ({ kind: 'control', output: formatSlashHelp() }))

    reg('status', async (_args, session) => {
      const s = session.getState()
      const totals = this.usageLedger.getTotals(s.rootSessionId)
      return {
        kind: 'control',
        output: [
          `Session: ${s.sessionId}${s.name ? ` — "${s.name}"` : ''} (${s.mode}, status=${s.status})`,
          `Worktree: ${s.worktreePath}`,
          `Config gen: ${s.configGeneration} | Turns: ${s.turnCount}`,
          `Breaker: consecutive=${s.breaker.consecutiveBlocks}, session=${s.breaker.sessionBlocks}`,
          `Usage: in=${totals.inputTokens} out=${totals.outputTokens} cost=$${totals.costUsd.toFixed(4)}`,
        ].join('\n'),
      }
    })

    reg('sessions', async (_args, session, argv) => {
      const sub = (argv[0] ?? '').toLowerCase()
      if (sub === 'prune') {
        const dryRun = argv.includes('--dry-run')
        const activeIds = new Set<string>([session.sessionId])
        for (const [sid, s] of this.sessions.entries()) {
          if (s.getState().status === 'running') activeIds.add(sid)
        }
        const res = await pruneEmptySessionsOnDisk({
          kreeyaHome: this.kreeyaHome,
          dryRun,
          excludeSessionIds: activeIds,
        })
        if (!dryRun) {
          for (const item of res.pruned) {
            this.sessions.delete(item.sessionId)
          }
        }
        if (res.pruned.length === 0) {
          return {
            kind: 'control',
            output: dryRun
              ? 'No empty sessions would be pruned.'
              : 'No empty sessions to prune.',
          }
        }
        const header = dryRun
          ? `Would prune ${res.pruned.length} empty session(s):`
          : `Pruned ${res.pruned.length} empty session(s):`
        return {
          kind: 'control',
          output: [
            header,
            ...res.pruned.map((p) => `  ${p.sessionId}  (${p.repoRoot})`),
          ].join('\n'),
        }
      }
      const { sessions } = await this.listSavedSessions({
        repoRoot: session.workspace.paths.repoRoot,
      })
      return {
        kind: 'control',
        openModal: 'sessions',
        output:
          sessions.length > 0
            ? sessions
                .map((s) => `${s.sessionId} (${s.status}, turns=${s.turnCount})`)
                .join('\n')
            : 'No saved sessions found.',
      }
    })

    reg('agents', async (_args, session) => {
      const subagents = session.listSubagents()
      return {
        kind: 'control',
        openModal: 'agents',
        output:
          subagents.length > 0
            ? subagents
                .map((a) => `${a.sessionId} [${a.status}] (${a.mode}${a.role ? `/${a.role}` : ''}) — ${a.task}`)
                .join('\n')
            : 'No subagents spawned in this session yet.',
      }
    })

    reg('fleet', async (args, session, argv) => {
      const trimmed = args.trim()
      if (!trimmed || trimmed === 'help') {
        return { kind: 'control', output: FLEET_USAGE }
      }
      const first = argv[0]?.toLowerCase()
      if (first === 'models' && argv.length === 1) {
        const { models, currentModel } = session.listFleetModels()
        return { kind: 'control', output: formatFleetModels(models, currentModel) }
      }
      if ((first === 'compare' || first === 'status') && argv.length === 1) {
        const members = await session.compareFleet()
        return { kind: 'control', output: formatFleetComparison(members) }
      }
      if (first === 'diff') {
        const ref = argv[1]
        if (!ref) return { kind: 'control', output: 'Usage: /fleet diff <session-id|model>' }
        return { kind: 'control', output: await session.getFleetMemberDiff(ref) }
      }
      if (first === 'merge') {
        const ref = argv[1]
        if (!ref) {
          return {
            kind: 'control',
            output: 'Usage: /fleet merge <session-id|model> [--cleanup]',
          }
        }
        const cleanup = argv.includes('--cleanup')
        return {
          kind: 'control',
          output: await session.mergeFleetMember(ref, { cleanupAfterApply: cleanup }),
        }
      }
      if (first === 'cleanup') {
        const force = argv.includes('--force')
        const ref = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined
        return {
          kind: 'control',
          output: ref
            ? await session.cleanupFleetMember(ref, force)
            : await session.cleanupAllFleet(force),
        }
      }

      const parsed = parseFleetStartArgs(args)
      if (!parsed.task) {
        return { kind: 'control', output: FLEET_USAGE }
      }
      const res = await session.startFleet({
        task: parsed.task,
        models: parsed.models,
      })
      return {
        kind: 'control',
        output: res.output,
        ...(res.started
          ? { openModal: 'agents' as const, showOutputWithModal: true }
          : {}),
      }
    })

    reg('new', async (_args, session) => {
      const created = await this.createSession(session.workspace.paths.repoRoot)
      return {
        kind: 'control',
        output: `Started new session ${created.sessionId}.`,
      }
    })

    reg('export', async (args, session) => {
      const state = session.getState()
      // Same entries the TUI shows on resume; control-only slash turns are left out.
      const entries = transcriptFromEvents(await session.store.readEvents(), {
        skipTurn: isControlOnlySlashCommand,
      })

      let targetPath: string
      const rawArg = args.trim()
      if (rawArg) {
        const expanded = rawArg.startsWith('~/')
          ? path.join(os.homedir(), rawArg.slice(2))
          : rawArg === '~'
            ? os.homedir()
            : rawArg
        targetPath = path.isAbsolute(expanded)
          ? expanded
          : path.resolve(session.workspace.paths.repoRoot, expanded)
      } else {
        targetPath = path.join(this.kreeyaHome, 'exports', `${state.sessionId}.md`)
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true })
      await fs.writeFile(
        targetPath,
        formatTranscriptMarkdown(entries, {
          sessionId: state.sessionId,
          repoRoot: state.repoRoot,
          turnCount: state.turnCount,
          exportedAt: new Date(),
        }),
        'utf8',
      )
      return {
        kind: 'control',
        output: `Exported ${entries.length} entries to ${targetPath}`,
      }
    })

    reg('resume', async (args, session) => {
      if (!args) {
        return { kind: 'control', output: 'Usage: /resume <session-id>' }
      }
      const resumed = await this.resumeSession(args)
      return {
        kind: 'control',
        output: `Resumed session ${resumed.session.sessionId} (${resumed.transcript.length} prior messages). To attach from CLI: kreeya --resume ${resumed.session.sessionId}`,
      }
    })

    reg('settings', async () => ({
      kind: 'control',
      openModal: 'settings',
      output: 'Opening settings modal...',
    }))

    reg('theme', async (args, session) => {
      if (!args || args === 'list') {
        const cur = this.config.getSnapshot().config.preferences.ui.theme
        return {
          kind: 'control',
          output: `Current theme: ${cur}\nBuilt-in themes: kreeya-dark, kreeya-light, high-contrast, nord, catppuccin-mocha, ansi-16`,
        }
      }
      const res = await this.config.applyConfigPatch(
        'global',
        { preferences: { ui: { theme: args } } },
        session.workspace.paths.repoRoot,
      )
      await this.handleConfigReload(res)
      return {
        kind: 'control',
        output: res.ok ? `Theme switched to "${args}".` : `Failed to switch theme: ${res.signal.level === 'error' ? res.signal.reason : 'unknown'}`,
      }
    })

    reg('model', async (args, session) => {
      const prev = this.config.getSnapshot().config.preferences.model
      if (!args) {
        return { kind: 'control', output: `Current model: ${prev}` }
      }
      const res = await this.config.applyConfigPatch(
        'nearest',
        { preferences: { model: args } },
        session.workspace.paths.repoRoot,
      )
      await this.handleConfigReload(res)
      if (res.ok) {
        await session.store.appendEvent({
          type: 'model_switched',
          from: prev,
          to: args,
          ts: new Date().toISOString(),
        })
      }
      return {
        kind: 'control',
        output: res.ok
          ? `Model set to "${args}" (saved to ${res.writtenPath ?? 'config.json'}, effective next turn).`
          : `Failed to set model.`,
      }
    })

    reg('thinking', async (args, session) => {
      const level = args as 'off' | 'low' | 'medium' | 'high'
      if (!['off', 'low', 'medium', 'high'].includes(level)) {
        return { kind: 'control', output: 'Usage: /thinking <off|low|medium|high>' }
      }
      const res = await this.config.applyConfigPatch(
        'global',
        { preferences: { thinkingLevel: level } },
        session.workspace.paths.repoRoot,
      )
      await this.handleConfigReload(res)
      return { kind: 'control', output: `Thinking level set to "${level}".` }
    })

    reg('login', async (args) => {
      const [provider, token] = args.split(/\s+/)
      if (!provider || !token) {
        return { kind: 'control', output: 'Usage: /login <provider> <token>' }
      }
      await this.authStore.setSecret(provider, token)
      return { kind: 'control', output: `Stored credential for "${provider}" in mode 0600 auth.json.` }
    })

    reg('logout', async (args) => {
      if (!args) return { kind: 'control', output: 'Usage: /logout <provider>' }
      await this.authStore.deleteSecret(args)
      return { kind: 'control', output: `Removed credential for "${args}".` }
    })

    reg('trust', async (_args, session) => {
      if (session.workspace.paths.isForeignBranch) {
        const sha = await session.trustForSession()
        this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
        return {
          kind: 'control',
          output: `Trusted session ${session.sessionId} for branch "${session.workspace.paths.baseBranch ?? 'detached'}" at commit ${sha.slice(0, 8)} (session-scoped only; repo path trust unchanged).`,
        }
      }
      const hash = await this.config.trustRepo(session.workspace.paths.repoRoot)
      await this.reloadConfig(session.workspace.paths.repoRoot)
      this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
      return { kind: 'control', output: `Trusted repo ${session.workspace.paths.repoRoot} (${hash.slice(0, 12)}).` }
    })

    reg('commit', async (args, session) => {
      const message = args.trim() || `kreeya checkpoint (${session.sessionId})`
      try {
        const { sha, branch } = await session.tools.gitCommit(message)
        return {
          kind: 'control',
          output: `Committed ${sha.slice(0, 8)} on branch ${branch}`,
        }
      } catch (err) {
        return {
          kind: 'control',
          output: `Commit failed: ${(err as Error).message}`,
        }
      }
    })

    reg('push', async (_args, session, argv) => {
      const sourceBranch = session.workspace.paths.sessionBranch
      if (!sourceBranch) {
        return {
          kind: 'control',
          output: 'Refused to push: session does not have a dedicated session branch.',
        }
      }
      let requestedTarget: string | undefined
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--to' && argv[i + 1]) {
          requestedTarget = argv[i + 1]
          i++
        } else if (argv[i].startsWith('--to=')) {
          requestedTarget = argv[i].slice('--to='.length)
        }
      }

      // No --to: always ask which branch to push into. The --branch base is offered first.
      if (requestedTarget === undefined) {
        const choices = buildPushTargetChoices({
          sessionBranch: sourceBranch,
          baseBranch: session.getState().baseBranch ?? session.workspace.paths.baseBranch,
        })
        const answer = await this.questionBroker.askUser({
          sessionId: session.sessionId,
          question: `Push ${sourceBranch} into which remote branch?`,
          options: choices.map((c) => c.label),
          multiSelect: false,
        })
        if (answer.cancelled) {
          const why =
            answer.cancelReason === 'no-client'
              ? '[policy:no-approval-channel] No interactive user attached to choose a target branch.'
              : answer.cancelReason === 'timeout'
                ? '[policy:approval-timeout] Target branch question timed out.'
                : 'No target branch chosen.'
          return { kind: 'control', output: `Refused to push: ${why}` }
        }
        const custom = answer.customText?.trim()
        requestedTarget =
          custom || choices.find((c) => c.label === answer.selectedOptions[0])?.branch
        if (!requestedTarget) {
          return { kind: 'control', output: 'Push cancelled: no target branch chosen.' }
        }
      }

      let targetBranch: string
      try {
        targetBranch = await validatePushTargetBranch(
          session.workspace.paths.repoRoot,
          requestedTarget,
        )
      } catch (err) {
        return { kind: 'control', output: `Refused to push: ${(err as Error).message}` }
      }

      let preview
      try {
        preview = await preparePushPreview({
          repoRoot: session.workspace.paths.repoRoot,
          worktreePath: session.workspace.paths.worktreePath,
          worktreeGitDir: session.workspace.paths.worktreeGitDir,
          baseSha: session.workspace.paths.baseSha,
          sourceBranch,
          targetBranch,
          userDirtyFiles: session.workspace.paths.userDirtyFiles,
        })
      } catch (err) {
        return {
          kind: 'control',
          output: `Refused to push: ${(err as Error).message}`,
        }
      }

      if (preview.diverged) {
        return {
          kind: 'control',
          output: preview.divergedMessage ?? 'Refused to push: remote branch has diverged.',
        }
      }

      const summary = formatPushPreview(preview)
      const approval = await this.approvalBroker.requestApproval({
        sessionId: session.sessionId,
        tool: 'git_push',
        command: `git push ${preview.remoteName} ${shortSha(preview.sourceSha)}:refs/heads/${targetBranch} (${sourceBranch} @ ${shortSha(preview.sourceSha)})`,
        reason: summary,
        skipAllowlist: true,
      })

      if (approval.decision !== 'allow-once' && approval.decision !== 'allow-session') {
        const why =
          approval.denialReason === 'no-approval-channel'
            ? '[policy:no-approval-channel] No interactive user attached to approve /push.'
            : approval.denialReason === 'timeout'
              ? '[policy:approval-timeout] Push approval timed out.'
              : 'User denied push.'
        return {
          kind: 'control',
          output: `Refused to push: ${why}\n\n${summary}`,
        }
      }

      try {
        await executeHardenedPush({
          worktreePath: session.workspace.paths.worktreePath,
          worktreeGitDir: session.workspace.paths.worktreeGitDir,
          sourceSha: preview.sourceSha,
          targetBranch,
          remoteName: preview.remoteName,
        })
        let advancedNote = ''
        const currentTip = await runHardenedWorktreeGit(
          session.workspace.paths.worktreeGitDir,
          session.workspace.paths.worktreePath,
          ['rev-parse', '--verify', '--quiet', `refs/heads/${sourceBranch}^{commit}`],
        )
          .then((r) => r.stdout.trim())
          .catch(() => '')
        if (currentTip !== preview.sourceSha) {
          advancedNote = `\nNote: ${sourceBranch} advanced after the preview; only the reviewed commit ${shortSha(preview.sourceSha)} was pushed.`
        }
        return {
          kind: 'control',
          output: `Pushed ${sourceBranch} -> ${preview.remoteName}/${targetBranch} (${preview.sanitizedRemoteUrl})${advancedNote}\n${summary}`,
        }
      } catch (err) {
        return {
          kind: 'control',
          output: `Refused to push: ${(err as Error).message}`,
        }
      }
    })

    reg('cost', async (_args, session) => {
      const totals = this.usageLedger.getTotals(session.getState().rootSessionId)
      return {
        kind: 'control',
        output: `Tokens: input=${totals.inputTokens}, output=${totals.outputTokens}, cached=${totals.cachedTokens}, reasoning=${totals.reasoningTokens} | Total: $${totals.costUsd.toFixed(4)}`,
      }
    })

    reg('diff', async (_args, session) => {
      const diff = (await session.sessionCtx.checkpoint?.diff()) ?? ''
      return { kind: 'control', output: diff || '(no uncommitted changes)' }
    })

    reg('undo', async (args, session) => {
      const n = Math.max(1, Number.parseInt(args || '1', 10) || 1)
      const restored = await session.sessionCtx.checkpoint?.undo(n)
      return {
        kind: 'control',
        output: restored ? `Restored checkpoint ${restored.ref} (${restored.sha.slice(0, 8)}).` : 'No checkpoints available.',
      }
    })

    reg('compact', async (args, session) => {
      const events = await session.store.readEvents()
      let lastCompactionIdx = -1
      let priorSummary: string | undefined
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev.type === 'compaction_created') {
          lastCompactionIdx = i
          priorSummary = ev.summary
          break
        }
      }
      const msgs = events
        .slice(lastCompactionIdx + 1)
        .filter((e): e is Extract<typeof e, { type: 'user_message' | 'assistant_message' }> =>
          e.type === 'user_message' || e.type === 'assistant_message',
        )
        .map((e) => ({ role: e.type === 'user_message' ? 'user' : 'assistant', text: e.text }))

      let summary = ''
      const modelId = this.config.getSnapshot().config.preferences.model
      const spec = resolveOrSynthesizeModelSpec(session.sessionCtx, modelId)
      if (spec && msgs.length > 0) {
        try {
          const transcriptText = [
            priorSummary ? `Previous summary:\n${priorSummary}\n` : '',
            'Recent turns:',
            ...msgs.map((m) => `${m.role}: ${m.text}`),
          ]
            .filter(Boolean)
            .join('\n')
          const focusLine = args
            ? `Pay special attention to: ${args}`
            : 'Preserve key decisions, file paths, open tasks, and constraints.'
          let llmSummary = ''
          for await (const ev of this.llm.stream({
            model: spec,
            systemPrefix:
              'You are compacting a coding session transcript into a concise, accurate memory summary for future turns. Preserve any prior summary context that is still relevant. Output plain markdown bullet points.',
            messages: [
              {
                role: 'user',
                content: `${focusLine}\n\n${transcriptText.slice(0, 60_000)}`,
              },
            ],
            tools: [],
            temperature: 0.2,
            thinkingLevel: 'off',
            signal: AbortSignal.timeout(30_000),
          })) {
            if (ev.type === 'text_delta') llmSummary += ev.text
          }
          if (llmSummary.trim()) {
            summary = llmSummary.trim()
          }
        } catch {
          // Fall back to deterministic summary below if model is unavailable or offline
        }
      }

      if (!summary) {
        summary =
          session.sessionCtx.compaction?.summarizeMessages(msgs, args || undefined, priorSummary) ?? ''
      }

      await session.store.appendEvent({
        type: 'compaction_created',
        summary,
        compactedCount: msgs.length,
        ts: new Date().toISOString(),
      })
      return { kind: 'control', output: `${summary}\n\n(Compacted ${msgs.length} messages; future turns will start from this summary.)` }
    })

    reg('apply', async (_args, session) => {
      const repoRoot = session.workspace.paths.repoRoot
      const backupRootDir = path.join(
        this.kreeyaHome,
        'apply-backups',
        session.sessionId,
        String(Date.now()),
      )
      // Keep outside scratchRoot: sandboxed commands can write there.
      const applyHostDir = path.join(this.kreeyaHome, 'sessions', session.sessionId, 'apply')
      await fs.mkdir(applyHostDir, { recursive: true, mode: 0o700 })
      const applyStatePath = path.join(applyHostDir, 'last-apply.json')
      const { appliedFiles, deletedFiles, skippedFiles, conflicts, warnings, backupDir } =
        await applyWorktreeChanges({
          sourceWorktreePath: session.workspace.paths.worktreePath,
          sourceWorktreeGitDir: session.workspace.paths.worktreeGitDir,
          baseSha: session.workspace.paths.baseSha,
          targetDir: repoRoot,
          scratchDir: applyHostDir,
          patchPrefix: 'apply',
          backupRootDir,
          applyStatePath,
        })

      if (conflicts.length > 0) {
        return {
          kind: 'control',
          output: `Refused to apply: conflicting files would be overwritten:\n${conflicts.map((c) => `  - ${c}`).join('\n')}`,
        }
      }
      if (appliedFiles.length === 0 && deletedFiles.length === 0 && skippedFiles.length > 0) {
        const warnText =
          warnings && warnings.length > 0
            ? `\n\nWarnings:\n${warnings.map((w) => `  - ${w}`).join('\n')}`
            : ''
        return {
          kind: 'control',
          output: `Already applied (${skippedFiles.length} file${skippedFiles.length === 1 ? '' : 's'} up to date in ${repoRoot}).${warnText}`,
        }
      }
      if (appliedFiles.length === 0 && deletedFiles.length === 0) {
        return { kind: 'control', output: 'No worktree changes to apply to main repository.' }
      }
      const sections: string[] = []
      if (appliedFiles.length > 0) {
        sections.push(
          `Applied ${appliedFiles.length} file${appliedFiles.length === 1 ? '' : 's'} from worktree to ${repoRoot}:\n${appliedFiles.map((f) => `  - ${f}`).join('\n')}`,
        )
      }
      if (deletedFiles.length > 0) {
        sections.push(
          `Deleted ${deletedFiles.length} file${deletedFiles.length === 1 ? '' : 's'} from ${repoRoot}:\n${deletedFiles.map((f) => `  - ${f}`).join('\n')}`,
        )
      }
      if (warnings && warnings.length > 0) {
        sections.push(`Warnings:\n${warnings.map((w) => `  - ${w}`).join('\n')}`)
      }
      if (backupDir) {
        sections.push(`Backup saved to: ${backupDir}`)
      }
      return {
        kind: 'control',
        output: sections.join('\n\n'),
      }
    })

    reg('approve', async (args, session) => {
      const skillId = args.trim()
      if (!skillId) {
        return { kind: 'control', output: 'Usage: /approve <skill-id>' }
      }
      let candidate = session.skills.getPendingSkills().find((p) => p.id === skillId)
      if (!candidate) {
        const refreshed = await session.listSkills(true)
        candidate = refreshed.pending.find((p) => p.id === skillId)
      }
      if (!candidate) {
        return {
          kind: 'control',
          output: `Skill "${skillId}" is not pending approval. Run /skills refresh.`,
        }
      }

      let info
      try {
        info = await session.skills.inspectPendingSkill(skillId)
      } catch (err) {
        return {
          kind: 'control',
          output: `Refused to approve skill "${skillId}": ${(err as Error).message}`,
        }
      }

      const otherFilesBlock =
        info.extraFiles.length > 0
          ? info.extraFiles.map((f) => `  - ${f}`).join('\n')
          : '  (none)'
      const preview = [
        `Approve skill "${info.id}" (${info.source}, sha256:${info.sha256.slice(0, 12)})`,
        `Description: ${info.description}`,
        `Other files in skill folder (${info.extraFileCount} extra file(s) withheld from model; only SKILL.md is loaded):`,
        otherFilesBlock,
        '',
        '--- SKILL.md ---',
        info.skillMd,
      ].join('\n')

      const approval = await this.approvalBroker.requestApproval({
        sessionId: session.sessionId,
        tool: 'approve_skill',
        command: `/approve ${info.id}`,
        reason: preview,
        skipAllowlist: true,
      })

      if (approval.decision !== 'allow-once' && approval.decision !== 'allow-session') {
        const why =
          approval.denialReason === 'no-approval-channel'
            ? '[policy:no-approval-channel] No interactive user attached to approve skill.'
            : approval.denialReason === 'timeout'
              ? '[policy:approval-timeout] Skill approval timed out.'
              : 'User denied skill approval.'
        return {
          kind: 'control',
          output: `Refused to approve skill "${info.id}": ${why}\n\n${preview}`,
        }
      }

      const pin = await session.enableSkill(info.id, info.sha256)
      this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
      const extraNote =
        info.extraFileCount > 0
          ? `; ${info.extraFileCount} extra file(s) withheld from model`
          : ''
      return {
        kind: 'control',
        output: `Approved skill "${pin.id}" (sha256:${pin.sha256.slice(0, 12)}, source=${pin.source}${extraNote}).`,
      }
    })

    reg('unapprove', async (args, session) => {
      const skillId = args.trim()
      if (!skillId) {
        return { kind: 'control', output: 'Usage: /unapprove <skill-id>' }
      }
      const targetRepoReal = await realRepoPath(session.workspace.paths.repoRoot)
      let revokedAny = await session.revokeSkill(skillId)
      if (!revokedAny) {
        // Also revoke any host-level grant even if this specific session did not hold a pin.
        revokedAny = await revokeHostSkillApproval(this.kreeyaHome, targetRepoReal, skillId)
      }

      // Propagate revocation to every other live session for this repository.
      for (const other of this.sessions.values()) {
        if (other.sessionId === session.sessionId) continue
        const otherRepoReal = await realRepoPath(other.workspace.paths.repoRoot)
        if (otherRepoReal !== targetRepoReal) continue
        const otherRevoked = await other.revokeSkill(skillId)
        if (otherRevoked) {
          revokedAny = true
          this.pushToSessionClients(other.sessionId, this.buildUiStateSync(other))
        }
      }

      // Propagate revocation to persisted session.json files for this repository so
      // resuming an older session never reactivates the revoked skill.
      const sessionsDir = path.join(this.kreeyaHome, 'sessions')
      const persisted = await rehydrateAllSessions(sessionsDir).catch(() => [])
      for (const { state: saved } of persisted) {
        if (this.sessions.has(saved.sessionId)) continue
        if (!saved.approvedSkills.some((p) => p.id === skillId)) continue
        const savedRepoReal = await realRepoPath(saved.repoRoot)
        if (savedRepoReal !== targetRepoReal) continue
        const store = new SessionStore(this.rootCtx, path.join(sessionsDir, saved.sessionId))
        saved.approvedSkills = saved.approvedSkills.filter((p) => p.id !== skillId)
        saved.updatedAt = new Date().toISOString()
        await store.writeStateAtomic(saved)
        await store.appendEvent({
          type: 'skill_revoked',
          id: skillId,
          reason: 'user_revoked',
          ts: saved.updatedAt,
        })
        revokedAny = true
      }

      if (!revokedAny) {
        return { kind: 'control', output: `Skill "${skillId}" is not approved.` }
      }
      this.pushToSessionClients(session.sessionId, this.buildUiStateSync(session))
      return {
        kind: 'control',
        output: `Revoked skill "${skillId}". It is pending approval again if still present.`,
      }
    })

    reg('reload', async (_args, session) => {
      const res = await this.reloadConfig(session.workspace.paths.repoRoot)
      return { kind: 'control', output: `Reloaded config (gen=${res.snapshot.generation}).` }
    })

    // One handler per UI toggle, derived from UI_TOGGLES (/tokens, /timestamps, ...).
    for (const toggle of UI_TOGGLES) {
      if (!toggle.slash) continue
      reg(toggle.slash, async (args, session) => {
        let chosenNext: boolean | null = null
        const res = await this.config.applyConfigUpdate(
          'nearest',
          (snap) => {
            const current = snap.config.preferences.ui[toggle.key]
            chosenNext = resolveUiToggleArg(current, args)
            if (chosenNext === null) return null
            return uiTogglePatch(toggle.key, chosenNext)
          },
          session.workspace.paths.repoRoot,
        )
        if (chosenNext === null || !res) {
          return { kind: 'control', output: `Usage: /${toggle.slash} [${UI_TOGGLE_ARGS.join('|')}]` }
        }
        await this.handleConfigReload(res)
        if (!res.ok) {
          const reason = res.signal.level === 'error' ? res.signal.reason : 'config update rejected'
          return { kind: 'control', output: `Failed to update ${toggle.noun.toLowerCase()}: ${reason}` }
        }
        const effective = res.snapshot.config.preferences.ui[toggle.key]
        return { kind: 'control', output: `${toggle.noun} ${effective ? 'enabled' : 'disabled'}.` }
      })
    }

    reg('classifier', async (args, session) => {
      if (!args || args === 'status') {
        const cfg = this.config.getSnapshot().config.rootServices
        return { kind: 'control', output: `Classifier mode=${cfg.classifierMode}, socket=${cfg.classifierSocket}` }
      }
      if (!['off', 'shadow', 'enforce'].includes(args)) {
        return { kind: 'control', output: 'Usage: /classifier <status|off|shadow|enforce>' }
      }
      const res = await this.config.applyConfigPatch(
        'global',
        { rootServices: { classifierMode: args } },
        session.workspace.paths.repoRoot,
      )
      await this.handleConfigReload(res)
      return { kind: 'control', output: `Classifier mode set to "${args}".` }
    })
  }

  private async handleRawIpc(line: string, socket?: net.Socket): Promise<IpcResponse> {
    try {
      const req = IpcRequestSchema.parse(JSON.parse(line))
      switch (req.op) {
        case 'ping':
          return { ok: true, data: { status: 'ok', pid: process.pid } }

        case 'create_session': {
          const session = await this.createSession(req.repoRoot, req.sessionId, req.branch, {
            ephemeralTrust: req.ephemeralTrust,
            autoApproveInSandbox: req.autoApproveInSandbox,
          })
          return { ok: true, data: session.getState() }
        }

        case 'list_sessions':
          return {
            ok: true,
            data: [...this.sessions.values()].map((s) => s.getState()),
          }

        case 'list_saved_sessions': {
          const result = await this.listSavedSessions({
            repoRoot: req.repoRoot,
            limit: req.limit,
          })
          return { ok: true, data: result }
        }

        case 'get_session': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          return { ok: true, data: s.getState() }
        }

        case 'resume_session': {
          const resumed = await this.resumeSession(req.sessionId, req.repoRoot)
          return {
            ok: true,
            data: {
              state: resumed.session.getState(),
              transcript: resumed.transcript,
              tamperedSkills: resumed.tamperedSkills,
            },
          }
        }

        case 'attach': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          if (socket) {
            this.attachedClients.set(socket, req.sessionId)
          }
          return { ok: true, data: this.buildUiStateSync(s) }
        }

        case 'send_prompt': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          // Validate image attachments and model image support before recording prompt history
          // so a rejected prompt leaves no trace.
          if (req.attachments && req.attachments.length > 0) {
            const validated = validatePromptImageAttachments(req.attachments)
            if (!validated.ok) return { ok: false, error: validated.error, code: validated.code }
            s.assertModelSupportsImages()
          }
          await this.historyStore.append({
            prompt: formatPromptForHistory(req.prompt, req.attachments?.length ?? 0),
            sessionId: s.sessionId,
            repoRoot: s.workspace.paths.repoRoot,
          })
          const nextTurn = s.getState().turnCount + 1
          const base = { sessionId: s.sessionId, turn: nextTurn }
          const res = await s.runTurn(
            req.prompt,
            {
              onStreamDelta: (kind, text, ts) =>
                this.pushToSessionClients(s.sessionId, { event: 'stream_delta', ...base, kind, text, ts }),
              onToolCall: (payload) =>
                this.pushToSessionClients(s.sessionId, { event: 'tool_call', ...base, ...payload }),
              onToolDiff: (payload) =>
                this.pushToSessionClients(s.sessionId, { event: 'tool_diff', ...base, ...payload }),
              onToolResult: (payload) =>
                this.pushToSessionClients(s.sessionId, { event: 'tool_result', ...base, ...payload }),
            },
            req.attachments,
          )
          this.pushToSessionClients(s.sessionId, this.buildUiStateSync(s))
          return { ok: true, data: res }
        }

        case 'btw_ask': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const res = await s.askBtw(req.question, req.history)
          // Side-question spend is now in the ledger; refresh the client's cost display.
          this.pushToSessionClients(s.sessionId, this.buildUiStateSync(s))
          return { ok: true, data: res }
        }

        case 'btw_history': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const events = await s.store.readEvents()
          return { ok: true, data: { exchanges: btwExchangesFromEvents(events) } }
        }

        case 'interrupt_turn': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const interrupted = await s.interrupt(req.reason ?? 'user interrupted')
          this.pushToSessionClients(s.sessionId, this.buildUiStateSync(s))
          return { ok: true, data: { sessionId: s.sessionId, interrupted } }
        }

        case 'list_subagents': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          return { ok: true, data: { subagents: s.listSubagents() } }
        }

        case 'get_subagent': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const detail = s.getSubagent(req.subagentId)
          if (!detail) {
            return { ok: false, error: `Unknown subagent: ${req.subagentId}`, code: 'NOT_FOUND' }
          }
          return { ok: true, data: detail }
        }

        case 'interrupt_subagent': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const interrupted = s.interruptSubagent(
            req.subagentId,
            req.reason ?? 'user interrupted subagent',
          )
          return { ok: true, data: { subagentId: req.subagentId, interrupted } }
        }

        case 'cleanup_subagent': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const result = await s.cleanupSubagent(req.subagentId, { force: req.force })
          return { ok: true, data: result }
        }

        case 'slash': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const res = await this.commands.execute(req.raw, s)
          if (res.kind === 'prompt_template' && res.expandedPrompt) {
            const turnRes = await s.runTurn(res.expandedPrompt)
            return { ok: true, data: { kind: 'prompt_template', output: turnRes.response, turn: turnRes } }
          }
          return { ok: true, data: res }
        }

        case 'auth_status': {
          const configured = await this.authStore.listConfiguredProviders()
          return { ok: true, data: { configuredProviders: configured } }
        }

        case 'auth_set': {
          await this.authStore.setSecret(req.provider, req.token.trim())
          const configured = await this.authStore.listConfiguredProviders()
          return { ok: true, data: { provider: req.provider, configuredProviders: configured } }
        }

        case 'list_models': {
          const providers: SupportedProviderId[] = req.provider
            ? [req.provider]
            : SUPPORTED_PROVIDERS.map((p) => p.id)

          const results = []
          for (const provider of providers) {
            if (req.refresh) {
              const apiKey = await this.authStore.resolveSecret(provider)
              const fetched = await fetchProviderModels({ provider, apiKey })
              for (const m of fetched.models) {
                this.llm.registerModel(m)
              }
              results.push(fetched)
            } else {
              const cached = this.llm.listModels().filter((m) => m.provider === provider)
              results.push({
                provider,
                source: 'builtin' as const,
                models: cached,
              })
            }
          }
          return {
            ok: true,
            data: {
              providers: SUPPORTED_PROVIDERS,
              catalogs: results,
            },
          }
        }

        case 'config_patch': {
          const res = await this.config.applyConfigPatch(req.scope, req.patch, req.repoRoot)
          await this.handleConfigReload(res)
          if (!res.ok) {
            return {
              ok: false,
              error: res.signal.level === 'error' ? res.signal.reason : 'config_patch rejected',
            }
          }
          return { ok: true, data: res }
        }

        case 'approval_respond': {
          const resolved = this.approvalBroker.respond(req.approvalId, req.decision)
          const s = this.sessions.get(resolved.sessionId)
          if (s) {
            await s.store.appendEvent({
              type: 'approval_decision',
              approvalId: resolved.approvalId,
              tool: resolved.tool,
              command: resolved.command,
              decision: req.decision,
              ts: new Date().toISOString(),
            })
            this.pushToSessionClients(s.sessionId, this.buildUiStateSync(s))
          }
          return { ok: true, data: { approvalId: resolved.approvalId, decision: req.decision } }
        }

        case 'question_respond': {
          const resolved = this.questionBroker.respond(req.questionId, {
            selectedOptions: req.selectedOptions,
            customText: req.customText,
            cancelled: req.cancelled,
          })
          const s = this.sessions.get(resolved.sessionId)
          if (s) {
            this.pushToSessionClients(s.sessionId, this.buildUiStateSync(s))
          }
          return {
            ok: true,
            data: {
              questionId: resolved.questionId,
              selectedOptions: req.selectedOptions,
              customText: req.customText,
              cancelled: req.cancelled,
            },
          }
        }

        case 'history_list': {
          const entries = await this.historyStore.list({
            sessionId: req.sessionId,
            repoRoot: req.repoRoot,
            limit: req.limit,
          })
          return { ok: true, data: entries }
        }

        case 'history_search': {
          const entries = await this.historyStore.search(req.query, req.limit)
          return { ok: true, data: entries }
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

        case 'list_files': {
          const s = this.sessions.get(req.sessionId)
          if (!s) return { ok: false, error: `Unknown session: ${req.sessionId}`, code: 'NOT_FOUND' }
          const files = await s.tools.glob(req.pattern)
          return { ok: true, data: { files } }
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
          this.approvalBroker.clearSession(req.sessionId)
          this.questionBroker.clearSession(req.sessionId)
          for (const [sock, sid] of [...this.attachedClients.entries()]) {
            if (sid === req.sessionId) this.attachedClients.delete(sock)
          }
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
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : undefined
      return { ok: false, error: (err as Error).message, ...(code ? { code } : {}) }
    }
  }

  private async probeClassifierHealth(socketPath: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      const sock = net.createConnection(socketPath)
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        resolve(ok)
      }
      const timer = setTimeout(() => done(false), 400)
      sock.on('connect', () => sock.write('{"op":"health"}\n'))
      sock.on('data', (chunk) => {
        try {
          const parsed = JSON.parse(chunk.toString('utf8').split('\n')[0] ?? '') as { ok?: boolean }
          done(Boolean(parsed.ok))
        } catch {
          done(false)
        }
      })
      sock.on('error', () => done(false))
      sock.on('end', () => done(false))
    })
  }

  private async ensureClassifierRunning(): Promise<void> {
    const cfg = this.config.getSnapshot().config.rootServices
    if (cfg.classifierMode === 'off') return

    const rawSock = cfg.classifierSocket
    const resolvedSock = rawSock.startsWith('~/')
      ? path.join(os.homedir(), rawSock.slice(2))
      : rawSock === '~'
        ? os.homedir()
        : rawSock

    // If the user already started a standalone kreeya-classifier (or custom classifier), use it
    if (await this.probeClassifierHealth(resolvedSock)) {
      return
    }

    const inferenceUrl = process.env.KREEYA_CLASSIFIER_URL ?? process.env.KREEYA_CLASSIFIER_LLAMA_URL
    const modelId = process.env.KREEYA_CLASSIFIER_MODEL ?? 'local-guard'
    const apiKey = process.env.KREEYA_CLASSIFIER_API_KEY
    const riskScorer = inferenceUrl
      ? new LlamaServerScorer(modelId, inferenceUrl, apiKey)
      : new HeuristicRiskScorer()

    this.embeddedClassifier = await startClassifierDaemon({
      socketPath: resolvedSock,
      riskScorer,
      skipWarmup: !inferenceUrl,
    })
  }

  async stop(): Promise<void> {
    for (const sock of this.attachedClients.keys()) {
      sock.destroy()
    }
    this.attachedClients.clear()
    await this.rootCtx.parallel('daemon/stopping')
    if (this.loadedPlugins) {
      await this.loadedPlugins.disposeAll().catch(() => {})
      this.loadedPlugins = null
    }
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve())
      })
      this.server = null
    }
    if (this.embeddedClassifier) {
      await this.embeddedClassifier.close().catch(() => {})
      this.embeddedClassifier = null
    }
    // Cordis LIFO disposal tears down ApprovalBroker, QuestionBroker, Sandbox, ConfigService watcher,
    // CommandRegistryService, and all mounted plugins registered via ctx.effect().
    await this.rootCtx.fiber.dispose()
    await this.removeOwnSocket()
  }

  /** Unlink the socket only if it is still the file this daemon bound (not a newer daemon's socket). */
  private async removeOwnSocket(): Promise<void> {
    const owned = this.boundSocketId
    this.boundSocketId = null
    if (!owned) return
    try {
      const st = await fs.stat(this.socketPath)
      if (st.dev === owned.dev && st.ino === owned.ino) {
        await fs.rm(this.socketPath, { force: true })
      }
    } catch {
      // Already gone
    }
  }

  private probeDaemonAlive(socketPath: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      const sock = net.createConnection(socketPath)
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        resolve(ok)
      }
      const timer = setTimeout(() => done(false), 1000)
      sock.on('connect', () => sock.write('{"op":"ping"}\n'))
      sock.on('data', () => done(true))
      sock.on('error', () => done(false))
      sock.on('end', () => done(false))
    })
  }
}
