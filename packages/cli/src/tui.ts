import fs from 'node:fs/promises'
import path from 'node:path'
import {
  BoxRenderable,
  createCliRenderer,
  createHostClipboard,
  DiffRenderable,
  fg,
  InputRenderable,
  InputRenderableEvents,
  MarkdownRenderable,
  Renderable,
  ScrollBoxRenderable,
  StyledText,
  SyntaxStyle,
  TextRenderable,
  type HostClipboardService,
} from '@opentui/core'
import {
  ApprovedSkillPin,
  DaemonPushEvent,
  findUiToggle,
  formatByteSize,
  formatUserMessageDisplay,
  isNoEchoSlashCommand,
  PROMPT_IMAGE_MAX_BYTES,
  PendingSkillSummary,
  SessionState,
  TranscriptEntry,
  UiPreferences,
  UiPreferencesSchema,
  uiTogglePatch,
  UiToggleSpec,
} from '@kreeya/protocol'
import { dispatchCliInput } from './commands'
import { KreeyaIpcClient } from './ipc-client'
import { ApiKeyModalController } from './tui/api-key-modal'
import { AgentsModalController, SubagentInspectController } from './tui/agents-modal'
import { AutoSuggestEngine } from './tui/auto-suggest'
import { copyToClipboard, readClipboardForPrompt } from './tui/clipboard'
import {
  addPendingAttachment,
  createPendingAttachment,
  formatPendingAttachmentBar,
  parseImageFilePathFromPaste,
  pendingAttachmentsForIpc,
  type PendingAttachment,
} from './tui/attachments'
import {
  createSuspendableTtyInput,
  detachStdin,
  discardBufferedStdin,
  editInExternalEditor,
  ExternalEditorResult,
  resolveEditorCommand,
} from './tui/external-editor'
import {
  formatSkillBackupNotice,
  formatUncommittedCopyWarningsNotice,
} from './tui/skill-backups'
import { HistoryEntry, PromptHistoryNavigator } from './tui/history-navigator'
import {
  ApprovalModalData,
  computeBtwPanelWidth,
  DEFAULT_CLASSIFIER_MODE,
  formatResponsiveFooterBar,
  formatResponsiveTopBar,
  formatUsdCost,
  isBelowMinSize,
  renderApprovalModalContent,
  renderTooSmallScreen,
  renderWelcomeEmptyState,
  resolveFrontmostLayer,
  UiKeyEvent,
  UiLayer,
} from './tui/layout'
import {
  createStreamingMarkdownRenderable,
  createDiffRenderable,
  createMarkdownSyntaxStyle,
  isUnifiedDiff,
} from './tui/markdown-diff'
import { ModelPickerController } from './tui/model-picker-modal'
import { QuestionModalController, QuestionSubmission } from './tui/question-modal'
import { SessionsModalController } from './tui/sessions-modal'
import {
  cycleMaxToolCalls,
  SettingsModalController,
  SettingsModalViewData,
} from './tui/settings-modal'
import { KreeyaTheme, resolveEffectiveTheme } from './tui/theme'
import {
  RenderedEntryHandle,
  TextSpan,
  TranscriptBlock,
  TranscriptRenderer,
  TranscriptTone,
  TranscriptView,
} from './tui/transcript-view'
import {
  ApprovalInputGuard,
  isStaleApprovalError,
  isStaleQuestionError,
  KREEYA_TERMINAL_TITLE,
  MAX_PROMPT_INPUT_LENGTH,
  matchTabShortcut,
  restoreTerminalTitle,
  sanitizePromptPaste,
  saveTerminalTitle,
  TuiTabData,
  TuiTabSnapshot,
  TuiTabsController,
  TuiTabTextEntry,
  TuiTabThinkingEntry,
} from './tui/tui-tabs'

export interface TokenUsageSummary {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  reasoningTokens: number
  costUsd: number
}

export interface TuiAppState {
  session: SessionState
  activeSkills: ApprovedSkillPin[]
  pendingSkills: PendingSkillSummary[]
  transcript: TuiTabSnapshot[]
}

interface QuestionSpec {
  questionId: string
  question: string
  options: string[]
  multiSelect: boolean
}

/**
 * Per-tab runtime state. Everything that belongs to one session lives here so a turn that
 * finishes (or streams) in a background tab can never leak into the tab currently on screen.
 */
interface TuiTabRuntime extends TuiTabData {
  activeSkills: ApprovedSkillPin[]
  pendingSkills: PendingSkillSummary[]
  workspaceFiles: string[]
  history: HistoryEntry[]
  historyNav: PromptHistoryNavigator
  usage: TokenUsageSummary
  busy: boolean
  queue: Array<{ text: string; attachments: PendingAttachment[] }>
  approvals: ApprovalModalData[]
  questions: QuestionSpec[]
  questionControllers: Map<string, QuestionModalController>
  metadataReady: Promise<void> | null
  conn: { detach: () => void } | null
  /** Bumped whenever the tab's session is replaced (/new, /resume) or the tab is closed. */
  epoch: number
  turnStartedAt: number
  loaderPhase: 'thinking' | 'reasoning' | 'streaming'
  stream: {
    kind: 'thinking' | 'text' | null
    turn: number | null
    entry: TuiTabTextEntry | TuiTabThinkingEntry | null
    textStreamed: boolean
  }
}

const zeroUsage = (): TokenUsageSummary => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
})

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatHeaderSummary(
  state: SessionState,
  activeCount: number,
  pendingCount: number,
  opts?: {
    netBlocked?: boolean
    nonoInstalled?: boolean
    nonoVersion?: string
    memoryCap?: 'cgroup' | 'rss-watchdog' | 'unsupported'
    trusted?: boolean
    classifierMode?: string
  },
): string {
  const sandboxBadge =
    opts?.nonoInstalled === false
      ? 'nono:MISSING'
      : `nono:${opts?.nonoVersion ? `v${opts.nonoVersion}:` : ''}${
          opts?.netBlocked === false ? 'allow-domains' : 'block-net'
        }`
  const parts = [
    'kreeya',
    `session:${state.sessionId}`,
    sandboxBadge,
    ...(opts?.memoryCap === 'rss-watchdog'
      ? ['mem:watchdog']
      : opts?.memoryCap === 'unsupported'
        ? ['mem:unsupported']
        : []),
    opts?.trusted ? 'trusted' : 'untrusted',
    `cls:${opts?.classifierMode ?? DEFAULT_CLASSIFIER_MODE}`,
  ]
  if (pendingCount > 0) {
    parts.push(`${pendingCount} skill${pendingCount === 1 ? '' : 's'} pending`)
  } else if (activeCount > 0) {
    parts.push(`${activeCount} skill${activeCount === 1 ? '' : 's'}`)
  }
  return parts.join('  ·  ')
}

export function formatFooterBar(params: {
  model: string
  showTokenCounter: boolean
  usage: TokenUsageSummary
}): string {
  const left: string[] = [`model: ${params.model}`]
  if (params.showTokenCounter) {
    const inStr = formatCompactTokens(params.usage.inputTokens)
    const outStr = formatCompactTokens(params.usage.outputTokens)
    left.push(`tokens: ${inStr} in / ${outStr} out (${formatUsdCost(params.usage.costUsd)})`)
  }
  return `${left.join('  ·  ')}  │  Tab suggest · Ctrl+, settings · Ctrl+L redraw`
}

export function formatSidebarContent(app: TuiAppState): string {
  const lines: string[] = [
    'TRUST BOUNDARY',
    '  sandbox: nono (--block-net)',
    `  mode:    ${app.session.mode}`,
    `  depth:   ${app.session.depth}`,
    '',
    'CIRCUIT BREAKER',
    `  consec:  ${app.session.breaker.consecutiveBlocks}`,
    `  session: ${app.session.breaker.sessionBlocks}`,
  ]
  return lines.join('\n')
}

export interface LaunchTuiOptions {
  client: KreeyaIpcClient
  session: SessionState
  cliThemeOverride?: string
  initialTranscript?: TranscriptEntry[]
  tamperedSkills?: string[]
  onSessionChange?: (sessionId: string) => void
  onExit?: (sessionId: string) => void
}

export async function launchKreeyaTui(opts: LaunchTuiOptions): Promise<void> {
  // Branch the first session's worktree was based on (`--branch`, preserved across resume).
  // New tabs and /new reuse it so every session in this window starts from the same branch.
  // Captured once: switching or resuming other sessions later does not change it.
  const launchBaseBranch = opts.session.baseBranch?.trim() || undefined
  const createSiblingSession = (repoRoot: string) =>
    opts.client.createSession(repoRoot, undefined, launchBaseBranch)
  const onBranchNote = launchBaseBranch ? ` on branch "${launchBaseBranch}"` : ''
  const initialSkills = await opts.client.listSkills(opts.session.sessionId, true).catch(() => ({
    active: opts.session.approvedSkills,
    pending: [] as PendingSkillSummary[],
  }))
  const initialHistory: HistoryEntry[] = await opts.client
    .listHistory({ sessionId: opts.session.sessionId, repoRoot: opts.session.repoRoot })
    .catch(() => [])
  const initialWorkspaceFiles: string[] = (
    await opts.client.listFiles(opts.session.sessionId).catch(() => ({ files: [] }))
  ).files
  const autoSuggest = new AutoSuggestEngine()

  let activeUiPrefs = UiPreferencesSchema.parse({})
  let activeModel = 'default'
  let activeThinking: 'off' | 'low' | 'medium' | 'high' = 'off'
  let activeMaxToolCalls = 200
  let activeClassifierMode: 'off' | 'shadow' | 'enforce' = DEFAULT_CLASSIFIER_MODE
  let activeNetBlocked = false
  let activeNonoInstalled: boolean | undefined = undefined
  let activeNonoVersion: string | undefined = undefined
  let activeMemoryCap: 'cgroup' | 'rss-watchdog' | 'unsupported' | undefined = undefined
  let activeTrusted = false

  let activeTheme: KreeyaTheme = await resolveEffectiveTheme({
    ui: activeUiPrefs,
    cliThemeOverride: opts.cliThemeOverride,
  })

  const createTabRuntime = (
    session: SessionState,
    init?: Partial<
      Pick<TuiTabRuntime, 'activeSkills' | 'pendingSkills' | 'workspaceFiles' | 'history'>
    >,
  ): Omit<TuiTabRuntime, 'id'> => {
    const history = [...(init?.history ?? [])]
    const initiallyBusy = session.status === 'running'
    return {
      session,
      transcript: [],
      draft: '',
      activeSkills: init?.activeSkills ?? session.approvedSkills,
      pendingSkills: init?.pendingSkills ?? [],
      workspaceFiles: init?.workspaceFiles ?? [],
      history,
      historyNav: new PromptHistoryNavigator(history),
      usage: zeroUsage(),
      busy: initiallyBusy,
      queue: [],
      approvals: [],
      questions: [],
      questionControllers: new Map(),
      metadataReady: null,
      conn: null,
      epoch: 0,
      turnStartedAt: initiallyBusy ? Date.now() : 0,
      loaderPhase: 'thinking',
      stream: { kind: null, turn: null, entry: null, textStreamed: false },
    }
  }

  const tabs = new TuiTabsController<TuiTabRuntime>({
    id: 'tab-1',
    ...createTabRuntime(opts.session, {
      activeSkills: initialSkills.active,
      pendingSkills: initialSkills.pending,
      workspaceFiles: initialWorkspaceFiles,
      history: initialHistory,
    }),
  })

  // `appState` is a live view of the active tab so existing code always targets the
  // session on screen. Async work that can outlive a tab switch must capture the tab
  // object itself instead of reading through `appState` after an await.
  const appState: TuiAppState = {
    get session() {
      return tabs.active.session
    },
    set session(next: SessionState) {
      tabs.active.session = next
    },
    get activeSkills() {
      return tabs.active.activeSkills
    },
    set activeSkills(next: ApprovedSkillPin[]) {
      tabs.active.activeSkills = next
    },
    get pendingSkills() {
      return tabs.active.pendingSkills
    },
    set pendingSkills(next: PendingSkillSummary[]) {
      tabs.active.pendingSkills = next
    },
    get transcript() {
      return tabs.active.transcript
    },
    set transcript(next: TuiTabSnapshot[]) {
      tabs.active.transcript = next
    },
  }
  const isBusy = () => tabs.active.busy
  const currentApproval = (): ApprovalModalData | null => tabs.active.approvals[0] ?? null
  const approvalGuard = new ApprovalInputGuard()

  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  // Remember the user's terminal title so it can be restored when kreeya exits.
  saveTerminalTitle()
  // Use an independent closable /dev/tty input proxy so Bun's process.stdin poller never
  // runs and cannot steal pasted bytes while an external $EDITOR owns the terminal.
  const ttyInput = createSuspendableTtyInput()
  const renderer = await createCliRenderer({
    ...(ttyInput ? { stdin: ttyInput as unknown as NodeJS.ReadStream } : {}),
    exitOnCtrlC: false,
    selectionBg: activeTheme.colors.accent,
    selectionFg: activeTheme.colors.bg,
    onDestroy: () => {
      ttyInput?.stop()
      opts.onExit?.(appState.session.sessionId)
      resolveExit?.()
    },
  })

  // Route the title through the renderer so it is serialized with frame output.
  const applyTerminalTitle = () => {
    try {
      renderer.setTerminalTitle(KREEYA_TERMINAL_TITLE)
    } catch {
      // Ignore terminals/renderers that cannot set a title.
    }
  }
  applyTerminalTitle()

  let activeSyntaxStyle: SyntaxStyle = createMarkdownSyntaxStyle(renderer.nativeScene, activeTheme)

  let termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
  let termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
  let copiedToast = ''
  let configuredProviders: string[] = (await opts.client.authStatus().catch(() => ({ configuredProviders: [] })))
    .configuredProviders

  // Clean full-width vertical layout (no permanent right sidebar clutter)
  const rootContainer = new BoxRenderable(renderer, {
    id: 'kreeya-root',
    width: '100%',
    height: '100%',
    flexDirection: 'column',
    backgroundColor: activeTheme.colors.bg,
  })

  // Main workspace + optional `/btw` side panel share the content row.
  const contentRow = new BoxRenderable(renderer, {
    id: 'kreeya-content-row',
    width: '100%',
    flexGrow: 1,
    flexDirection: 'row',
  })
  const mainColumn = new BoxRenderable(renderer, {
    id: 'kreeya-main-column',
    flexGrow: 1,
    height: '100%',
    flexDirection: 'column',
  })

  // 1-line compact top status strip
  const topBar = new BoxRenderable(renderer, {
    id: 'kreeya-top-bar',
    height: 1,
    width: '100%',
    backgroundColor: activeTheme.colors.surface,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const headerText = new TextRenderable(renderer, {
    id: 'kreeya-header-text',
    content: formatHeaderSummary(
      appState.session,
      appState.activeSkills.length,
      appState.pendingSkills.length,
      { netBlocked: activeNetBlocked, trusted: activeTrusted, classifierMode: activeClassifierMode },
    ),
    fg: activeTheme.colors.accent,
  })
  topBar.add(headerText)

  // 1-line session tab strip (only visible when more than one tab is open)
  const tabBar = new BoxRenderable(renderer, {
    id: 'kreeya-tab-bar',
    height: 1,
    width: '100%',
    backgroundColor: activeTheme.colors.bg,
    paddingLeft: 1,
    paddingRight: 1,
    visible: false,
  })
  const tabBarText = new TextRenderable(renderer, {
    id: 'kreeya-tab-bar-text',
    content: '',
    fg: activeTheme.colors.textMuted,
  })
  tabBar.add(tabBarText)

  // Full-width scrollable transcript with native sticky-bottom auto-follow
  const transcriptBox = new ScrollBoxRenderable(renderer, {
    id: 'kreeya-transcript',
    flexGrow: 1,
    width: '100%',
    scrollY: true,
    scrollX: false,
    stickyScroll: true,
    stickyStart: 'bottom',
    paddingLeft: 1,
    paddingRight: 1,
    paddingTop: 1,
  })

  // Inline animated thinking/streaming loader bar (hidden when idle)
  const loaderBar = new BoxRenderable(renderer, {
    id: 'kreeya-loader-bar',
    height: 1,
    width: '100%',
    paddingLeft: 1,
    paddingRight: 1,
    visible: false,
  })
  const loaderText = new TextRenderable(renderer, {
    id: 'kreeya-loader-text',
    content: '',
    fg: activeTheme.colors.accent,
  })
  loaderBar.add(loaderText)

  // Inline auto-suggest popup (hidden until suggestions are active)
  const suggestBox = new BoxRenderable(renderer, {
    id: 'kreeya-suggest-box',
    width: '100%',
    flexShrink: 0,
    maxHeight: 16,
    border: true,
    borderStyle: 'single',
    borderColor: activeTheme.colors.border,
    backgroundColor: activeTheme.colors.surface,
    paddingLeft: 1,
    paddingRight: 1,
    visible: false,
  })
  const suggestText = new TextRenderable(renderer, {
    id: 'kreeya-suggest-text',
    content: '',
    fg: activeTheme.colors.textMuted,
  })
  suggestBox.add(suggestText)

  // Clean prompt box
  const inputBox = new BoxRenderable(renderer, {
    id: 'kreeya-input-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    paddingLeft: 1,
    paddingRight: 1,
  })
  // Image attachment chips + hint, shown inside the prompt box only while images are pending.
  const attachmentBar = new TextRenderable(renderer, {
    id: 'kreeya-attachment-bar',
    content: '',
    fg: activeTheme.colors.accent,
    visible: false,
  })
  const promptInput = new InputRenderable(renderer, {
    id: 'kreeya-prompt-input',
    width: '100%',
    maxLength: MAX_PROMPT_INPUT_LENGTH,
    placeholder: 'Ask kreeya, @file, !cmd, or / commands... paste images with Ctrl+V',
    onPaste: (event) => {
      event.preventDefault()
      if (externalEditorOpen) return
      const decoded = Buffer.from(event.bytes).toString('utf8')
      // A dragged/copied image file (Finder, Nautilus, Explorer) arrives as its path.
      const imagePath = parseImageFilePathFromPaste(decoded)
      if (imagePath) {
        void attachImageFile(imagePath)
        return
      }
      insertPastedPromptText(decoded)
    },
  })
  inputBox.add(attachmentBar)
  inputBox.add(promptInput)

  // ---- Prompt image attachments -------------------------------------------
  // Pending images live on the tab (so switching tabs keeps each prompt's attachments) and
  // travel to the daemon only when the prompt is sent.
  let hostClipboard: HostClipboardService | null = null
  try {
    hostClipboard = createHostClipboard({
      timeoutMs: 2000,
      maxReadBytes: PROMPT_IMAGE_MAX_BYTES + 64 * 1024,
    })
  } catch {
    // Native host clipboard unavailable: readClipboardForPrompt falls back to OS tools.
    hostClipboard = null
  }
  let pasteInFlight = false

  const activeAttachments = (): PendingAttachment[] => tabs.active.pendingAttachments ?? []

  const syncAttachmentBar = () => {
    const pending = activeAttachments()
    if (pending.length === 0) {
      attachmentBar.content = ''
      attachmentBar.visible = false
      if (inputBox.height !== 3) inputBox.height = 3
      return
    }
    const lines = formatPendingAttachmentBar(pending, Math.max(24, termWidth - 6))
    attachmentBar.content = lines.join('\n')
    attachmentBar.visible = true
    // Border (2) + chips/hint lines + the single-line input.
    inputBox.height = 3 + lines.length
  }

  const setActiveAttachments = (next: PendingAttachment[]) => {
    tabs.active.pendingAttachments = next
    syncAttachmentBar()
    renderer.requestRender()
  }

  /** Detaches `tab`'s pending images (when its prompt is being sent) and returns them. */
  const takeAttachments = (tab: TuiTabRuntime): PendingAttachment[] => {
    const pending = tab.pendingAttachments ?? []
    if (pending.length === 0) return []
    tab.pendingAttachments = []
    if (tab === tabs.active) {
      syncAttachmentBar()
      renderer.requestRender()
    }
    return pending
  }

  /**
   * Validates raw image bytes and adds them to the active prompt's attachments.
   * Returns true when the image was attached; user-facing problems go to the transcript.
   */
  const attachImageBytes = (bytes: Uint8Array, name?: string): boolean => {
    const pending = activeAttachments()
    const created = createPendingAttachment(bytes, {
      ...(name ? { name } : {}),
      index: pending.length + 1,
    })
    if (!created.ok) {
      appendTranscript('error', created.error)
      return false
    }
    const added = addPendingAttachment(pending, created.attachment)
    if (!added.ok) {
      appendTranscript('system', added.error)
      return false
    }
    setActiveAttachments(added.next)
    return true
  }

  const attachImageFile = async (filePath: string) => {
    try {
      const stat = await fs.stat(filePath)
      if (!stat.isFile()) {
        appendTranscript('system', `Not a file: ${filePath}`)
        return
      }
      if (stat.size > PROMPT_IMAGE_MAX_BYTES) {
        appendTranscript(
          'error',
          `Image is too large (${formatByteSize(stat.size)}). The limit is ${formatByteSize(PROMPT_IMAGE_MAX_BYTES)} per image.`,
        )
        return
      }
      const bytes = await fs.readFile(filePath)
      attachImageBytes(new Uint8Array(bytes), path.basename(filePath))
    } catch (err) {
      appendTranscript('error', `Could not attach ${filePath}: ${(err as Error).message}`)
    }
  }

  /** Inserts pasted text into the prompt (with the existing sanitize/limit notices). */
  const insertPastedPromptText = (decoded: string) => {
    const selectedLen = promptInput.getSelectedText?.().length ?? 0
    const res = sanitizePromptPaste(
      decoded,
      Math.max(0, promptInput.value.length - selectedLen),
      MAX_PROMPT_INPUT_LENGTH,
    )
    if (res.text) promptInput.insertText(res.text)
    if (res.truncated) {
      appendTranscript(
        'system',
        `Pasted text exceeded the ${MAX_PROMPT_INPUT_LENGTH.toLocaleString()}-character prompt limit (${res.droppedChars.toLocaleString()} chars dropped). Use /edit for very large prompts.`,
      )
    } else if (res.lineCount > 1) {
      appendTranscript(
        'system',
        `Pasted ${res.lineCount} lines into the single-line prompt (newlines joined with spaces). Use /edit to preserve multi-line formatting.`,
      )
    }
  }

  /**
   * Ctrl/Cmd+V in the prompt: reads the clipboard and attaches an image when one is present
   * (falling back to inserting clipboard text). OpenTUI paste bytes can't carry screenshots,
   * so this is the path that makes image paste work.
   */
  const pasteFromClipboard = async () => {
    if (pasteInFlight) return
    pasteInFlight = true
    try {
      const content = await readClipboardForPrompt(hostClipboard)
      if (shuttingDown) return
      if (content.kind === 'image') {
        attachImageBytes(content.bytes)
        return
      }
      if (content.kind === 'text') {
        const imagePath = parseImageFilePathFromPaste(content.text)
        if (imagePath) {
          await attachImageFile(imagePath)
          return
        }
        insertPastedPromptText(content.text)
        return
      }
      if (content.kind === 'too-large') {
        appendTranscript(
          'error',
          `Clipboard image is too large${content.detail ? ` (${content.detail})` : ''}. The limit is ${formatByteSize(PROMPT_IMAGE_MAX_BYTES)} per image.`,
        )
        return
      }
      if (content.kind === 'empty') {
        appendTranscript('system', 'Clipboard is empty — nothing to paste.')
        return
      }
      appendTranscript(
        'system',
        'Could not read an image from the clipboard. Copy a PNG/JPEG/GIF/WebP image (e.g. a screenshot) and press Ctrl+V again. For text, use your terminal paste shortcut (Cmd+V / Ctrl+Shift+V).',
      )
    } finally {
      pasteInFlight = false
    }
  }

  // 1-line below-prompt bar: active model + toggleable token counter + compact hints
  const footerBar = new BoxRenderable(renderer, {
    id: 'kreeya-footer-bar',
    height: 1,
    width: '100%',
    backgroundColor: activeTheme.colors.surface,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const footerText = new TextRenderable(renderer, {
    id: 'kreeya-footer-text',
    content: formatFooterBar({
      model: activeModel,
      showTokenCounter: activeUiPrefs.showTokenCounter,
      usage: tabs.active.usage,
    }),
    fg: activeTheme.colors.textMuted,
  })
  footerBar.add(footerText)

  // Right-side `/btw` side-question panel (hidden until /btw opens it)
  const btwPanelBox = new BoxRenderable(renderer, {
    id: 'kreeya-btw-panel',
    width: computeBtwPanelWidth(termWidth),
    height: '100%',
    flexShrink: 0,
    flexDirection: 'column',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.border,
    backgroundColor: activeTheme.colors.surface,
    title: 'btw (Esc close · Ctrl+B focus)',
    visible: false,
  })
  const btwScrollBox = new ScrollBoxRenderable(renderer, {
    id: 'kreeya-btw-scroll',
    flexGrow: 1,
    width: '100%',
    scrollY: true,
    scrollX: false,
    stickyScroll: true,
    stickyStart: 'bottom',
    paddingLeft: 1,
    paddingRight: 1,
    paddingTop: 1,
  })
  const btwTranscriptMarkdown = createStreamingMarkdownRenderable({
    renderer,
    id: 'kreeya-btw-transcript',
    content: '',
    streaming: false,
    theme: activeTheme,
    syntaxStyle: activeSyntaxStyle,
  })
  btwTranscriptMarkdown.fg = activeTheme.colors.text
  btwScrollBox.add(btwTranscriptMarkdown)
  const btwInputBox = new BoxRenderable(renderer, {
    id: 'kreeya-btw-input-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    backgroundColor: activeTheme.colors.surface,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const btwInput = new InputRenderable(renderer, {
    id: 'kreeya-btw-input',
    width: '100%',
    maxLength: MAX_PROMPT_INPUT_LENGTH,
    placeholder: 'Ask a side question about this chat...',
  })
  btwInputBox.add(btwInput)
  btwPanelBox.add(btwScrollBox)
  btwPanelBox.add(btwInputBox)

  // Centered interactive Settings Dialog overlay (hidden by default)
  const settingsModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-settings-modal',
    position: 'absolute',
    zIndex: 100,
    top: '8%',
    left: '8%',
    width: '84%',
    height: '82%',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.accent,
    backgroundColor: activeTheme.colors.surface,
    title: 'Kreeya Settings (Esc to close)',
    padding: 1,
    visible: false,
  })
  const settingsModalText = new TextRenderable(renderer, {
    id: 'kreeya-settings-modal-text',
    content: '',
    fg: activeTheme.colors.text,
  })
  settingsModalBox.add(settingsModalText)

  // Nested OpenCode-style searchable Model Picker dialog (zIndex 120 — nests over Settings)
  const modelPickerBox = new BoxRenderable(renderer, {
    id: 'kreeya-model-picker-modal',
    position: 'absolute',
    zIndex: 120,
    top: '10%',
    left: '10%',
    width: '80%',
    height: '78%',
    flexDirection: 'column',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.accent,
    backgroundColor: activeTheme.colors.surface,
    title: 'Select Model (type to search · Esc back)',
    padding: 1,
    gap: 1,
    visible: false,
  })
  const modelSearchBox = new BoxRenderable(renderer, {
    id: 'kreeya-model-search-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const modelSearchInput = new InputRenderable(renderer, {
    id: 'kreeya-model-search-input',
    width: '100%',
    placeholder: 'Search models or providers (e.g. sonnet, gemini, openrouter)...',
  })
  modelSearchBox.add(modelSearchInput)
  const modelPickerText = new TextRenderable(renderer, {
    id: 'kreeya-model-picker-text',
    content: '',
    fg: activeTheme.colors.text,
  })
  modelPickerBox.add(modelSearchBox)
  modelPickerBox.add(modelPickerText)

  // Centered Searchable Sessions Dialog (zIndex 120)
  const sessionsModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-sessions-modal',
    position: 'absolute',
    zIndex: 120,
    top: '10%',
    left: '8%',
    width: '84%',
    height: '78%',
    flexDirection: 'column',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.accent,
    backgroundColor: activeTheme.colors.surface,
    title: 'Recent Sessions (Enter resume · Ctrl+N new · Esc close)',
    padding: 1,
    gap: 1,
    visible: false,
  })
  const sessionsSearchBox = new BoxRenderable(renderer, {
    id: 'kreeya-sessions-search-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const sessionsSearchInput = new InputRenderable(renderer, {
    id: 'kreeya-sessions-search-input',
    width: '100%',
    placeholder: 'Filter sessions by ID, status, repo, or prompt...',
  })
  sessionsSearchBox.add(sessionsSearchInput)
  const sessionsModalText = new TextRenderable(renderer, {
    id: 'kreeya-sessions-modal-text',
    content: '',
    fg: activeTheme.colors.text,
  })
  sessionsModalBox.add(sessionsSearchBox)
  sessionsModalBox.add(sessionsModalText)

  // Centered Subagents Dialog (/agents, zIndex 120)
  const agentsModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-agents-modal',
    position: 'absolute',
    zIndex: 120,
    top: '12%',
    left: '8%',
    width: '84%',
    height: '74%',
    flexDirection: 'column',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.accent,
    backgroundColor: activeTheme.colors.surface,
    title: 'Subagents (Enter inspect · Esc close)',
    padding: 1,
    visible: false,
  })
  const agentsModalText = new TextRenderable(renderer, {
    id: 'kreeya-agents-modal-text',
    content: '',
    fg: activeTheme.colors.text,
  })
  agentsModalBox.add(agentsModalText)

  // Full-area Read-Only Subagent Progress View (replaces transcript + hides prompt box)
  const subagentInspectBox = new BoxRenderable(renderer, {
    id: 'kreeya-subagent-inspect',
    flexGrow: 1,
    width: '100%',
    flexDirection: 'column',
    visible: false,
  })
  const subagentInspectHeaderBox = new BoxRenderable(renderer, {
    id: 'kreeya-subagent-inspect-header-box',
    height: 1,
    width: '100%',
    backgroundColor: activeTheme.colors.surface,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const subagentInspectHeaderText = new TextRenderable(renderer, {
    id: 'kreeya-subagent-inspect-header-text',
    content: '',
    fg: activeTheme.colors.warning,
  })
  subagentInspectHeaderBox.add(subagentInspectHeaderText)

  const subagentInspectScroll = new ScrollBoxRenderable(renderer, {
    id: 'kreeya-subagent-inspect-scroll',
    flexGrow: 1,
    width: '100%',
    scrollY: true,
    scrollX: false,
    stickyScroll: true,
    stickyStart: 'bottom',
    paddingLeft: 1,
    paddingRight: 1,
    paddingTop: 1,
  })
  const subagentThinkingNode = new TextRenderable(renderer, {
    id: 'kreeya-subagent-thinking',
    width: '100%',
    flexShrink: 0,
    content: '',
    fg: activeTheme.colors.thinkingText,
    visible: false,
  })
  const subagentOutputNode = createStreamingMarkdownRenderable({
    renderer,
    id: 'kreeya-subagent-output',
    content: '',
    streaming: false,
    theme: activeTheme,
    syntaxStyle: activeSyntaxStyle,
  })
  subagentInspectScroll.add(subagentThinkingNode)
  subagentInspectScroll.add(subagentOutputNode)
  subagentInspectBox.add(subagentInspectHeaderBox)
  subagentInspectBox.add(subagentInspectScroll)

  // Nested API Key Dialog (zIndex 130 — opens over Model Picker when provider has no key)
  const apiKeyModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-apikey-modal',
    position: 'absolute',
    zIndex: 130,
    top: '20%',
    left: '14%',
    width: '72%',
    height: 16,
    flexDirection: 'column',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.warning,
    backgroundColor: activeTheme.colors.surface,
    title: 'API Key Required (host-only ~/.kreeya/auth.json)',
    padding: 1,
    gap: 1,
    visible: false,
  })
  const apiKeyHeaderText = new TextRenderable(renderer, {
    id: 'kreeya-apikey-header',
    content: '',
    fg: activeTheme.colors.text,
  })
  const apiKeyInputBox = new BoxRenderable(renderer, {
    id: 'kreeya-apikey-input-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    paddingLeft: 1,
    paddingRight: 1,
  })
  const apiKeyInput = new InputRenderable(renderer, {
    id: 'kreeya-apikey-input',
    width: '100%',
    placeholder: 'Paste API key and press Enter...',
  })
  apiKeyInputBox.add(apiKeyInput)
  const apiKeyFooterText = new TextRenderable(renderer, {
    id: 'kreeya-apikey-footer',
    content: '',
    fg: activeTheme.colors.textMuted,
  })
  apiKeyModalBox.add(apiKeyHeaderText)
  apiKeyModalBox.add(apiKeyInputBox)
  apiKeyModalBox.add(apiKeyFooterText)

  // Focused Approval Modal overlay (zIndex 110 — above Settings Dialog)
  const approvalModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-approval-modal',
    position: 'absolute',
    zIndex: 110,
    top: '25%',
    left: '12%',
    width: '76%',
    height: 13,
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.warning,
    backgroundColor: activeTheme.colors.surface,
    title: '! Action Approval Required',
    padding: 1,
    visible: false,
  })
  const approvalModalText = new TextRenderable(renderer, {
    id: 'kreeya-approval-modal-text',
    content: '',
    fg: activeTheme.colors.text,
  })
  approvalModalBox.add(approvalModalText)

  // AI Question Dialog with numbered options + automatic "Other…" textbox (zIndex 115)
  const questionModalBox = new BoxRenderable(renderer, {
    id: 'kreeya-question-modal',
    position: 'absolute',
    zIndex: 115,
    top: '18%',
    left: '12%',
    width: '76%',
    height: 18,
    flexDirection: 'column',
    border: true,
    borderStyle: 'double',
    borderColor: activeTheme.colors.accent,
    backgroundColor: activeTheme.colors.surface,
    title: 'Question from Assistant',
    padding: 1,
    gap: 1,
    visible: false,
  })
  const questionHeaderText = new TextRenderable(renderer, {
    id: 'kreeya-question-header',
    content: '',
    fg: activeTheme.colors.text,
  })
  const questionOtherBox = new BoxRenderable(renderer, {
    id: 'kreeya-question-other-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    title: 'Other…',
    paddingLeft: 1,
    paddingRight: 1,
    visible: false,
  })
  const questionOtherInput = new InputRenderable(renderer, {
    id: 'kreeya-question-other-input',
    width: '100%',
    placeholder: 'Type your custom answer and press Enter...',
  })
  questionOtherBox.add(questionOtherInput)
  const questionFooterText = new TextRenderable(renderer, {
    id: 'kreeya-question-footer',
    content: '',
    fg: activeTheme.colors.textMuted,
  })
  questionModalBox.add(questionHeaderText)
  questionModalBox.add(questionOtherBox)
  questionModalBox.add(questionFooterText)

  // Polite minimum-size resize gate overlay (zIndex 200)
  const tooSmallOverlay = new BoxRenderable(renderer, {
    id: 'kreeya-too-small',
    position: 'absolute',
    zIndex: 200,
    top: 0,
    left: 0,
    width: '100%',
    height: '100%',
    backgroundColor: activeTheme.colors.bg,
    visible: isBelowMinSize(termWidth, termHeight),
  })
  const tooSmallText = new TextRenderable(renderer, {
    id: 'kreeya-too-small-text',
    content: renderTooSmallScreen(termWidth, termHeight),
    fg: activeTheme.colors.warning,
  })
  tooSmallOverlay.add(tooSmallText)

  // Designed empty/welcome state shown until the first turn
  const welcomeEntry = new TextRenderable(renderer, {
    id: 'kreeya-welcome-state',
    content: renderWelcomeEmptyState({
      sessionId: appState.session.sessionId,
      model: activeModel,
      worktreePath: appState.session.worktreePath,
      pendingSkillsCount: appState.pendingSkills.length,
    }),
    fg: activeTheme.colors.textMuted,
  })
  transcriptBox.add(welcomeEntry)

  mainColumn.add(topBar)
  mainColumn.add(tabBar)
  mainColumn.add(transcriptBox)
  mainColumn.add(subagentInspectBox)
  mainColumn.add(loaderBar)
  mainColumn.add(suggestBox)
  mainColumn.add(inputBox)
  mainColumn.add(footerBar)
  contentRow.add(mainColumn)
  contentRow.add(btwPanelBox)
  rootContainer.add(contentRow)
  rootContainer.add(settingsModalBox)
  rootContainer.add(modelPickerBox)
  rootContainer.add(sessionsModalBox)
  rootContainer.add(agentsModalBox)
  rootContainer.add(apiKeyModalBox)
  rootContainer.add(approvalModalBox)
  rootContainer.add(questionModalBox)
  rootContainer.add(tooSmallOverlay)
  renderer.root.add(rootContainer)

  let settingsCtrl: SettingsModalController | null = null
  let modelPickerCtrl: ModelPickerController | null = null
  let sessionsCtrl: SessionsModalController | null = null
  let agentsCtrl: AgentsModalController | null = null
  let subagentInspectCtrl: SubagentInspectController | null = null
  let apiKeyCtrl: ApiKeyModalController | null = null
  let questionCtrl: QuestionModalController | null = null
  let modalStatusMsg = ''
  const skillApprovalsInFlight = new Set<string>()

  const getModalViewData = (): SettingsModalViewData => ({
    session: appState.session,
    ui: activeUiPrefs,
    model: activeModel,
    thinkingLevel: activeThinking,
    maxToolCalls: activeMaxToolCalls,
    classifierMode: activeClassifierMode,
    netBlocked: activeNetBlocked,
    nonoInstalled: activeNonoInstalled,
    nonoVersion: activeNonoVersion,
    activeSkills: appState.activeSkills,
    pendingSkills: appState.pendingSkills,
    statusMessage: modalStatusMsg || undefined,
  })

  const settingsModalMetrics = () => ({
    innerWidth: Math.max(40, Math.floor(termWidth * 0.84) - 6),
    innerHeight: Math.max(8, Math.floor(termHeight * 0.82) - 4),
  })

  const refreshChrome = () => {
    const tooSmall = isBelowMinSize(termWidth, termHeight)
    tooSmallOverlay.visible = tooSmall
    if (tooSmall) {
      tooSmallText.content = renderTooSmallScreen(termWidth, termHeight)
      return
    }

    attachmentBar.width = Math.max(24, termWidth - 6)
    syncAttachmentBar()
    btwPanelBox.width = computeBtwPanelWidth(termWidth)
    btwPanelBox.borderColor = btwFocused ? activeTheme.colors.accent : activeTheme.colors.border
    btwInputBox.borderColor = btwFocused
      ? activeTheme.colors.borderFocused
      : activeTheme.colors.border

    headerText.content = formatResponsiveTopBar({
      sessionId: appState.session.sessionId,
      status: appState.session.status,
      netBlocked: activeNetBlocked,
      nonoInstalled: activeNonoInstalled,
      nonoVersion: activeNonoVersion,
      memoryCap: activeMemoryCap,
      trusted: activeTrusted,
      classifierMode: activeClassifierMode,
      activeSkillsCount: appState.activeSkills.length,
      pendingSkillsCount: appState.pendingSkills.length,
      busy: isBusy(),
      width: termWidth,
    })
    tabBar.visible = tabs.count > 1
    if (tabBar.visible) {
      const indicesWhere = (pred: (tab: TuiTabRuntime) => boolean) =>
        tabs
          .list()
          .map((tab, idx) => (pred(tab) ? idx : -1))
          .filter((idx) => idx >= 0)
      tabBarText.content = tabs.renderBar({
        width: termWidth,
        activeIndex: tabs.activeIdx,
        busyIndices: indicesWhere((tab) => tab.busy),
        attentionIndices: indicesWhere(
          (tab) => tab.approvals.length > 0 || tab.questions.length > 0,
        ),
      })
    }
    if (copiedToast) {
      footerText.content = copiedToast
    } else if (subagentInspectCtrl && subagentInspectBox.visible) {
      footerText.content = subagentInspectCtrl.renderFooter(termWidth)
    } else {
      footerText.content = formatResponsiveFooterBar({
        model: activeModel,
        showTokenCounter: activeUiPrefs.showTokenCounter,
        usage: tabs.active.usage,
        busy: isBusy(),
        width: termWidth,
      })
    }
    if (subagentInspectCtrl && subagentInspectBox.visible) {
      subagentInspectHeaderText.content = subagentInspectCtrl.renderHeader(termWidth)
    }
    if (agentsCtrl && agentsModalBox.visible) {
      const innerWidth = Math.max(48, Math.floor(termWidth * 0.84) - 4)
      const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.74) - 8)
      const maxVisibleRows = agentsCtrl.effectiveMaxVisibleRows(innerWidth, baseMaxVisibleRows)
      agentsModalText.content = agentsCtrl.renderContent(innerWidth, maxVisibleRows)
    }
    if (settingsCtrl && settingsModalBox.visible) {
      const { innerWidth, innerHeight } = settingsModalMetrics()
      const data = getModalViewData()
      const maxVisibleRows = settingsCtrl.effectiveMaxVisibleRows(data, innerWidth, innerHeight)
      settingsModalText.content = settingsCtrl.renderContent(data, innerWidth, maxVisibleRows)
    }
    if (modelPickerCtrl && modelPickerBox.visible) {
      const innerWidth = Math.max(44, Math.floor(termWidth * 0.8) - 6)
      const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
      const maxVisibleRows = modelPickerCtrl.effectiveMaxVisibleRows(
        innerWidth,
        baseMaxVisibleRows,
      )
      modelPickerText.content = modelPickerCtrl.renderBody({
        activeModel,
        configuredProviders,
        innerWidth,
        maxVisibleRows,
      })
    }
    if (sessionsCtrl && sessionsModalBox.visible) {
      const innerWidth = Math.max(48, Math.floor(termWidth * 0.84) - 4)
      const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
      const maxVisibleRows = sessionsCtrl.effectiveMaxVisibleRows(innerWidth, baseMaxVisibleRows)
      sessionsModalText.content = sessionsCtrl.renderContent(innerWidth, maxVisibleRows)
    }
    if (apiKeyCtrl && apiKeyModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.72) - 6)
      const header = apiKeyCtrl.renderHeader(innerWidth)
      const footer = apiKeyCtrl.renderFooter(innerWidth)
      apiKeyHeaderText.content = header
      apiKeyFooterText.content = footer
      const desiredHeight = header.split('\n').length + footer.split('\n').length + 9
      apiKeyModalBox.height = Math.min(
        Math.max(12, desiredHeight),
        Math.max(12, Math.floor(termHeight * 0.8)),
      )
    }
    const approval = currentApproval()
    // Start the stray-keystroke grace period whenever a different approval becomes visible.
    approvalGuard.markShown(approval?.approvalId ?? null)
    if (approval) {
      approvalModalBox.visible = true
      const innerWidth = Math.max(36, Math.floor(termWidth * 0.76) - 6)
      const content = renderApprovalModalContent(approval, innerWidth)
      approvalModalText.content = content
      const desiredHeight = content.split('\n').length + 4
      approvalModalBox.height = Math.min(
        Math.max(10, desiredHeight),
        Math.max(10, Math.floor(termHeight * 0.8)),
      )
    } else {
      approvalModalBox.visible = false
    }
    if (questionCtrl && questionModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.76) - 6)
      const header = questionCtrl.renderHeader(innerWidth)
      const footer = questionCtrl.renderFooter(innerWidth)
      questionHeaderText.content = header
      questionOtherBox.visible = questionCtrl.otherInputActive
      questionFooterText.content = footer
      const otherHeight = questionCtrl.otherInputActive ? 3 : 0
      const gaps = questionCtrl.otherInputActive ? 2 : 1
      const desiredHeight =
        header.split('\n').length + footer.split('\n').length + otherHeight + gaps + 4
      questionModalBox.height = Math.min(
        Math.max(12, desiredHeight),
        Math.max(12, Math.floor(termHeight * 0.8)),
      )
    }
    renderer.requestRender()
  }

  const getSuggestMaxVisible = () => Math.max(6, Math.min(12, Math.floor(termHeight * 0.4) - 2))

  const renderSuggestPopup = () => {
    const maxVisible = getSuggestMaxVisible()
    const popup = autoSuggest.formatPopup(maxVisible, Math.max(20, termWidth - 4))
    const lineCount = popup ? popup.split('\n').length : 0
    suggestBox.height = Math.max(3, Math.min(16, lineCount + 2))
    suggestText.content = popup
    suggestBox.visible =
      autoSuggest.isOpen &&
      !settingsModalBox.visible &&
      !agentsModalBox.visible &&
      !subagentInspectBox.visible &&
      !(btwPanelBox.visible && btwFocused)
    renderer.requestRender()
  }

  const refreshSuggestions = () => {
    autoSuggest.update(promptInput.value, {
      pendingSkills: appState.pendingSkills,
      activeSkills: appState.activeSkills,
      workspaceFiles: tabs.active.workspaceFiles,
      history: tabs.active.history,
    })
    renderSuggestPopup()
  }

  const applyTheme = (theme: KreeyaTheme) => {
    activeTheme = theme
    renderer.setSelectionColors(theme.colors.accent, theme.colors.bg)
    activeSyntaxStyle = createMarkdownSyntaxStyle(renderer.nativeScene, theme)
    transcriptView.redraw()
    rootContainer.backgroundColor = theme.colors.bg
    topBar.backgroundColor = theme.colors.surface
    headerText.fg = theme.colors.accent
    tabBar.backgroundColor = theme.colors.bg
    tabBarText.fg = theme.colors.textMuted
    loaderText.fg = theme.colors.accent
    suggestBox.borderColor = theme.colors.border
    suggestBox.backgroundColor = theme.colors.surface
    suggestText.fg = theme.colors.textMuted
    inputBox.borderColor = theme.colors.borderFocused
    attachmentBar.fg = theme.colors.accent
    attachmentBar.width = Math.max(24, termWidth - 6)
    syncAttachmentBar()
    footerBar.backgroundColor = theme.colors.surface
    footerText.fg = theme.colors.textMuted
    settingsModalBox.borderColor = theme.colors.accent
    settingsModalBox.backgroundColor = theme.colors.surface
    settingsModalText.fg = theme.colors.text
    modelPickerBox.borderColor = theme.colors.accent
    modelPickerBox.backgroundColor = theme.colors.surface
    modelSearchBox.borderColor = theme.colors.borderFocused
    modelPickerText.fg = theme.colors.text
    sessionsModalBox.borderColor = theme.colors.accent
    sessionsModalBox.backgroundColor = theme.colors.surface
    sessionsSearchBox.borderColor = theme.colors.borderFocused
    sessionsModalText.fg = theme.colors.text
    agentsModalBox.borderColor = theme.colors.accent
    agentsModalBox.backgroundColor = theme.colors.surface
    agentsModalText.fg = theme.colors.text
    subagentInspectHeaderBox.backgroundColor = theme.colors.surface
    subagentInspectHeaderText.fg = theme.colors.warning
    subagentThinkingNode.fg = theme.colors.thinkingText
    subagentOutputNode.syntaxStyle = activeSyntaxStyle
    btwPanelBox.borderColor = btwFocused ? theme.colors.accent : theme.colors.border
    btwPanelBox.backgroundColor = theme.colors.surface
    btwTranscriptMarkdown.syntaxStyle = activeSyntaxStyle
    btwTranscriptMarkdown.fg = theme.colors.text
    btwInputBox.borderColor = btwFocused ? theme.colors.borderFocused : theme.colors.border
    btwInputBox.backgroundColor = theme.colors.surface
    apiKeyModalBox.borderColor = theme.colors.warning
    apiKeyModalBox.backgroundColor = theme.colors.surface
    apiKeyInputBox.borderColor = theme.colors.borderFocused
    apiKeyHeaderText.fg = theme.colors.text
    apiKeyFooterText.fg = theme.colors.textMuted
    approvalModalBox.borderColor = theme.colors.warning
    approvalModalBox.backgroundColor = theme.colors.surface
    approvalModalText.fg = theme.colors.text
    questionModalBox.borderColor = theme.colors.accent
    questionModalBox.backgroundColor = theme.colors.surface
    questionHeaderText.fg = theme.colors.text
    questionOtherBox.borderColor = theme.colors.borderFocused
    questionFooterText.fg = theme.colors.textMuted
    tooSmallOverlay.backgroundColor = theme.colors.bg
    tooSmallText.fg = theme.colors.warning
    welcomeEntry.fg = theme.colors.textMuted
  }

  const loadLiveModelsIntoPicker = async (
    targetProvider?: Parameters<ModelPickerController['replaceProviderModels']>[0],
  ) => {
    if (!modelPickerCtrl) return
    modelPickerCtrl.statusMessage = 'Fetching live /models...'
    refreshChrome()
    try {
      const res = await opts.client.listModels(targetProvider, true)
      if (!modelPickerCtrl) return
      let liveCount = 0
      let totalCount = 0
      for (const cat of res.catalogs) {
        if (cat.models.length > 0) {
          modelPickerCtrl.replaceProviderModels(
            cat.provider as Parameters<ModelPickerController['replaceProviderModels']>[0],
            cat.models,
            cat.source,
          )
          totalCount += cat.models.length
          if (cat.source === 'live') liveCount += cat.models.length
        }
      }
      modelPickerCtrl.statusMessage =
        liveCount > 0
          ? `Loaded ${liveCount} live models (${totalCount} total)`
          : `${totalCount} models (set API keys for live /models)`
    } catch (err) {
      if (modelPickerCtrl) {
        modelPickerCtrl.statusMessage = `Live fetch failed: ${(err as Error).message}`
      }
    }
    refreshChrome()
    renderer.requestRender()
  }

  let modelPickerOpenedAt = 0
  let apiKeyOpenedAt = 0
  let sessionsOpenedAt = 0
  let pendingPromptAfterModelSetup: { tab: TuiTabRuntime; text: string } | null = null

  const openModelPickerModal = (fromSettings: boolean) => {
    modelPickerOpenedAt = Date.now()
    modelPickerCtrl = new ModelPickerController({
      activeModel,
      openedFromSettings: fromSettings,
      configuredProviders,
    })
    modelSearchInput.value = ''
    suggestBox.visible = false
    modelPickerBox.visible = true
    promptInput.blur()
    blurBtwForModal()
    setImmediate(() => {
      if (modelPickerBox.visible && !apiKeyModalBox.visible) {
        modelSearchInput.focus()
        renderer.requestRender()
      }
    })
    refreshChrome()
    renderer.requestRender()
    // Refresh configured providers and fetch live /models catalogs in the background
    void opts.client
      .authStatus()
      .then((status) => {
        configuredProviders = status.configuredProviders
        modelPickerCtrl?.setConfiguredProviders(configuredProviders)
        refreshChrome()
        renderer.requestRender()
      })
      .catch(() => {})
    void loadLiveModelsIntoPicker(undefined)
  }

  const closeModelPickerModal = (opts?: { completed?: boolean }) => {
    const returnToSettings = Boolean(modelPickerCtrl?.openedFromSettings && settingsModalBox.visible)
    modelPickerCtrl = null
    modelPickerBox.visible = false
    modelSearchInput.blur()
    if (!opts?.completed && pendingPromptAfterModelSetup && activeModel === 'default' && !apiKeyModalBox.visible) {
      // User cancelled setup before choosing a model: restore their typed prompt so it is never lost.
      const restored = pendingPromptAfterModelSetup.text
      pendingPromptAfterModelSetup = null
      promptInput.value = restored
      tabs.setDraft(restored)
    }
    if (!returnToSettings) {
      promptInput.focus()
    }
    refreshChrome()
    renderer.requestRender()
  }

  const runPendingPromptAfterModelSetup = () => {
    const pending = pendingPromptAfterModelSetup
    if (!pending || activeModel === 'default') return
    pendingPromptAfterModelSetup = null
    if (!tabs.has(pending.tab)) return
    const attachments = takeAttachments(pending.tab)
    if (pending.tab.busy) {
      pending.tab.queue.push({ text: pending.text, attachments })
      renderLoaderFrame()
      refreshChrome()
      return
    }
    void executePrompt(pending.tab, pending.text, attachments)
  }

  const hideQuestionModal = () => {
    if (questionCtrl && questionCtrl.otherInputActive) {
      questionCtrl.otherText = questionOtherInput.value
    }
    questionCtrl = null
    questionOtherInput.value = ''
    questionOtherInput.blur()
    questionOtherBox.visible = false
    questionModalBox.visible = false
  }

  const openQuestionModal = (tab: TuiTabRuntime, spec: QuestionSpec) => {
    let ctrl = tab.questionControllers.get(spec.questionId)
    if (!ctrl) {
      ctrl = new QuestionModalController(spec)
      tab.questionControllers.set(spec.questionId, ctrl)
    }
    questionCtrl = ctrl
    questionOtherInput.value = ctrl.otherText
    questionOtherBox.visible = ctrl.otherInputActive
    questionModalBox.visible = true
    suggestBox.visible = false
    promptInput.blur()
    blurBtwForModal()
    if (ctrl.otherInputActive) {
      setImmediate(() => {
        if (questionModalBox.visible && questionCtrl?.otherInputActive) {
          questionOtherInput.focus()
          renderer.requestRender()
        }
      })
    }
    refreshChrome()
    renderer.requestRender()
  }

  /** Shows the active tab's oldest unanswered question, if any (approvals take priority). */
  const showNextQuestionForActiveTab = () => {
    const tab = tabs.active
    const next = tab.questions[0]
    if (next && !currentApproval()) {
      if (questionCtrl?.questionId !== next.questionId) openQuestionModal(tab, next)
    } else if (questionModalBox.visible) {
      hideQuestionModal()
      focusPromptDeferred()
    }
  }

  const finishQuestionModal = async (submission: QuestionSubmission) => {
    const tab = tabs.active
    const epoch = tab.epoch
    const removed = tab.questions.find((q) => q.questionId === submission.questionId)
    tab.questions = tab.questions.filter((q) => q.questionId !== submission.questionId)
    hideQuestionModal()
    focusPromptDeferred()
    try {
      await opts.client.respondQuestion(submission)
    } catch (err) {
      if (tabs.has(tab) && tab.epoch === epoch && removed) {
        if (isStaleQuestionError(err)) {
          tab.questionControllers.delete(submission.questionId)
          appendToTab(tab, {
            role: 'system',
            text: `Question ${submission.questionId} already expired or was resolved.`,
          })
        } else {
          if (!tab.questions.some((q) => q.questionId === removed.questionId)) {
            tab.questions.unshift(removed)
          }
          appendToTab(tab, {
            role: 'error',
            text: `Failed to send question reply (retry in dialog): ${(err as Error).message}`,
          })
        }
        if (tab === tabs.active) syncModalsToActiveTab()
        refreshChrome()
        renderer.requestRender()
      }
      return
    }
    tab.questionControllers.delete(submission.questionId)
    const summary = submission.cancelled
      ? 'Question cancelled.'
      : submission.customText
        ? `Answered: ${submission.customText}`
        : `Selected: ${submission.selectedOptions.join(', ')}`
    appendToTab(tab, { role: 'system', text: summary })
    if (tab === tabs.active) showNextQuestionForActiveTab()
    refreshChrome()
    renderer.requestRender()
  }

  const openApiKeyModal = (params: {
    provider: ApiKeyModalController['provider']
    pendingModelId: string
    configScope: 'nearest' | 'repo' | 'global'
  }) => {
    apiKeyOpenedAt = Date.now()
    apiKeyCtrl = new ApiKeyModalController(params)
    apiKeyInput.value = ''
    apiKeyModalBox.visible = true
    modelSearchInput.blur()
    promptInput.blur()
    blurBtwForModal()
    setImmediate(() => {
      if (apiKeyModalBox.visible) {
        apiKeyInput.focus()
        renderer.requestRender()
      }
    })
    refreshChrome()
    renderer.requestRender()
  }

  const closeApiKeyModal = () => {
    apiKeyCtrl = null
    apiKeyInput.value = ''
    apiKeyModalBox.visible = false
    apiKeyInput.blur()
    if (modelPickerBox.visible) {
      modelSearchInput.focus()
    } else if (!settingsModalBox.visible) {
      promptInput.focus()
    }
    refreshChrome()
    renderer.requestRender()
  }

  const persistSelectedModel = async (
    modelId: string,
    scope: 'nearest' | 'repo' | 'global',
  ) => {
    const res = await opts.client.configPatch(
      scope,
      { preferences: { model: modelId } },
      appState.session.repoRoot,
    )
    activeModel = modelId
    if (settingsCtrl) {
      modalStatusMsg = `Saved "${modelId}" to ${res.writtenPath ?? `${scope} config.json`}`
    } else {
      appendTranscript(
        'system',
        `Model switched to "${modelId}" (saved to ${res.writtenPath ?? `${scope} config.json`}).`,
      )
    }
  }

  const submitApiKeyModal = async () => {
    if (!apiKeyCtrl) return
    const checked = apiKeyCtrl.validateKey(apiKeyInput.value)
    if (!checked.ok) {
      refreshChrome()
      renderer.requestRender()
      return
    }
    const { provider, pendingModelId, configScope } = apiKeyCtrl
    const authRes = await opts.client.setAuth(provider, checked.token)
    configuredProviders = authRes.configuredProviders
    await persistSelectedModel(pendingModelId, configScope)
    closeApiKeyModal()
    if (modelPickerBox.visible) {
      closeModelPickerModal({ completed: true })
    }
    runPendingPromptAfterModelSetup()
  }

  const commitModelPickerSelection = async () => {
    if (!modelPickerCtrl) return
    const entry = modelPickerCtrl.getSelectedEntry()
    if (!entry) return
    const scope = modelPickerCtrl.configScope

    // Refresh auth status from daemon; if provider key is missing, prompt explicitly
    const status = await opts.client.authStatus().catch(() => ({ configuredProviders }))
    configuredProviders = status.configuredProviders
    if (!configuredProviders.includes(entry.provider)) {
      openApiKeyModal({
        provider: entry.provider,
        pendingModelId: entry.id,
        configScope: scope,
      })
      return
    }

    await persistSelectedModel(entry.id, scope)
    closeModelPickerModal({ completed: true })
    runPendingPromptAfterModelSetup()
  }

  const openSettingsModal = () => {
    settingsCtrl = new SettingsModalController(activeUiPrefs.theme)
    modalStatusMsg = ''
    suggestBox.visible = false
    settingsModalBox.visible = true
    promptInput.blur()
    blurBtwForModal()
    refreshChrome()
    renderer.requestRender()
  }

  /**
   * Re-applies display options that affect already-rendered content after a UI preference
   * changes (from Settings, a slash command, another client or a config reload).
   */
  const applyUiPreferenceChange = (_prev: UiPreferences, next: UiPreferences) => {
    transcriptView.setOptions({
      showTimestamps: next.showTimestamps,
      showThinking: next.showThinking,
    })
  }

  /**
   * Sets one UI toggle (Settings → Appearance). Persists to the effective config scope
   * (`nearest` so trusted repo overlays are updated too), checks the patch result before
   * updating local UI state, and refreshes what's on screen.
   */
  const setUiToggle = async (toggle: UiToggleSpec, next: boolean) => {
    try {
      const res = (await opts.client.configPatch(
        'nearest',
        uiTogglePatch(toggle.key, next),
        appState.session.repoRoot,
      )) as { ok?: boolean; signal?: { reason?: string } } | null
      if (res && res.ok === false) {
        modalStatusMsg = `Rejected: ${res.signal?.reason ?? `could not update ${toggle.noun.toLowerCase()}`}`
        refreshChrome()
        return
      }
      const prev = activeUiPrefs
      activeUiPrefs = { ...activeUiPrefs, [toggle.key]: next }
      modalStatusMsg = `${toggle.noun} ${next ? 'ON' : 'OFF'}`
      applyUiPreferenceChange(prev, activeUiPrefs)
    } catch (err) {
      modalStatusMsg = `Error: ${(err as Error).message}`
      refreshChrome()
    }
  }

  const closeSettingsModal = async (revertTheme = true) => {
    if (revertTheme && settingsCtrl) {
      const reverted = settingsCtrl.revertThemePreview()
      const theme = await resolveEffectiveTheme({
        ui: { ...activeUiPrefs, theme: reverted },
        cliThemeOverride: opts.cliThemeOverride,
      })
      applyTheme(theme)
    }
    settingsCtrl = null
    settingsModalBox.visible = false
    promptInput.focus()
    refreshChrome()
    renderer.requestRender()
  }

  const redrawTerminal = async () => {
    renderer.clearSelection()
    await renderer.suspend()
    await renderer.resume()
    applyTerminalTitle()
    termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
    termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
    renderer.resize(termWidth, termHeight)
    applyTheme(activeTheme)
    refreshChrome()
    renderer.requestRender()
  }

  // Debounced SIGWINCH / resize handling (~50ms)
  let resizeTimer: NodeJS.Timeout | null = null
  const onStdoutResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
      termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
      refreshChrome()
      renderer.requestRender()
    }, 50)
  }
  process.stdout.on('resize', onStdoutResize)

  let shuttingDown = false
  let entrySeq = 0

  const toneColor = (tone: TranscriptTone): string => {
    switch (tone) {
      case 'stamp':
        return activeTheme.colors.textMuted
      case 'user':
        return activeTheme.colors.userPrompt
      case 'assistant':
        return activeTheme.colors.assistantText
      case 'system':
        return activeTheme.colors.accent
      case 'error':
        return activeTheme.colors.danger
      case 'thinking':
        return activeTheme.colors.thinkingText
      case 'tool':
        return activeTheme.colors.toolHeader
      case 'toolMuted':
        return activeTheme.colors.textMuted
    }
  }

  const spansContent = (spans: TextSpan[]): StyledText =>
    new StyledText(spans.map((s) => fg(toneColor(s.tone))(s.text)))

  const buildNodeForBlock = (block: TranscriptBlock): Renderable => {
    const id = `transcript-node-${++entrySeq}`
    switch (block.kind) {
      case 'line':
        return new TextRenderable(renderer, {
          id,
          width: '100%',
          flexShrink: 0,
          content: spansContent(block.spans),
          fg: block.spans[0] ? toneColor(block.spans[0].tone) : activeTheme.colors.text,
        })
      case 'text':
        return new TextRenderable(renderer, {
          id,
          width: '100%',
          flexShrink: 0,
          content: `${block.text}\n`,
          fg: toneColor(block.tone),
        })
      case 'markdown':
        return !block.streaming && isUnifiedDiff(block.text)
          ? createDiffRenderable(renderer, id, block.text, activeTheme, activeSyntaxStyle)
          : createStreamingMarkdownRenderable({
              renderer,
              id,
              content: block.text,
              streaming: block.streaming,
              theme: activeTheme,
              syntaxStyle: activeSyntaxStyle,
            })
      case 'diff':
        return createDiffRenderable(renderer, id, block.diff, activeTheme, activeSyntaxStyle)
    }
  }

  const openTuiTranscriptRenderer: TranscriptRenderer = {
    draw(blocks: TranscriptBlock[]): RenderedEntryHandle {
      if (welcomeEntry.visible && blocks.length > 0) {
        welcomeEntry.visible = false
      }
      let currentBlocks = blocks
      let nodes: Renderable[] = currentBlocks.map((b) => {
        const n = buildNodeForBlock(b)
        transcriptBox.add(n)
        return n
      })

      const rebuild = (nextBlocks: TranscriptBlock[]) => {
        for (const n of nodes) transcriptBox.remove(n)
        currentBlocks = nextBlocks
        nodes = currentBlocks.map((b) => {
          const n = buildNodeForBlock(b)
          transcriptBox.add(n)
          return n
        })
        if (welcomeEntry.visible && nodes.length > 0) {
          welcomeEntry.visible = false
        }
      }

      return {
        update(nextBlocks: TranscriptBlock[]) {
          // Fast path for live streaming: update the MarkdownRenderable / TextRenderable in
          // place when the block structure matches so scrolling/selection stays smooth.
          if (
            nextBlocks.length === currentBlocks.length &&
            nextBlocks.every((b, i) => b.kind === currentBlocks[i].kind)
          ) {
            let canPatchInPlace = true
            for (let i = 0; i < nextBlocks.length; i++) {
              const prev = currentBlocks[i]
              const next = nextBlocks[i]
              const node = nodes[i]
              if (prev.kind === 'markdown' && next.kind === 'markdown' && node instanceof MarkdownRenderable) {
                if (!next.streaming && isUnifiedDiff(next.text)) {
                  canPatchInPlace = false
                  break
                }
                node.syntaxStyle = activeSyntaxStyle
                node.streaming = next.streaming
                node.content = next.text
              } else if (prev.kind === 'text' && next.kind === 'text' && node instanceof TextRenderable) {
                node.content = `${next.text}\n`
                node.fg = toneColor(next.tone)
              } else if (prev.kind === 'line' && next.kind === 'line' && node instanceof TextRenderable) {
                node.content = spansContent(next.spans)
              } else if (prev.kind === 'diff' && next.kind === 'diff') {
                if (prev.diff !== next.diff || prev.mode !== next.mode) {
                  canPatchInPlace = false
                  break
                }
                if (node instanceof DiffRenderable) {
                  node.syntaxStyle = activeSyntaxStyle
                }
              } else {
                canPatchInPlace = false
                break
              }
            }
            if (canPatchInPlace) {
              currentBlocks = nextBlocks
              return
            }
          }
          rebuild(nextBlocks)
        },
        remove() {
          for (const n of nodes) transcriptBox.remove(n)
          nodes = []
          currentBlocks = []
        },
      }
    },
    requestRender() {
      renderer.requestRender()
    },
  }

  const transcriptView = new TranscriptView(openTuiTranscriptRenderer, {
    showThinking: activeUiPrefs.showThinking,
    showTimestamps: activeUiPrefs.showTimestamps,
  })

  type NewTranscriptEntry =
    | { role: 'user'; text: string; ts?: string }
    | { role: 'assistant'; text: string; ts?: string }
    | { role: 'thinking'; text: string; ts?: string }
    | { role: 'system'; text: string; ts?: string }
    | { role: 'error'; text: string; ts?: string }
    | { role: 'tool_call'; tool: string; target?: string; ts?: string }
    | { role: 'tool_result'; tool: string; target?: string; output: string; isError: boolean; ts?: string }
    | { role: 'diff'; tool: 'edit_file' | 'write_file'; filePath: string; addedLines: number; removedLines: number; diff: string; ts?: string }

  const withTs = (entry: NewTranscriptEntry): TranscriptEntry =>
    ({ ...entry, ts: entry.ts ?? new Date().toISOString() }) as TranscriptEntry

  /**
   * Persists `entry` to `tab` and renders it only if that tab is the one on screen.
   */
  const appendToTab = (tab: TuiTabRuntime, rawEntry: NewTranscriptEntry): void => {
    if (!tabs.has(tab)) return
    const entry = withTs(rawEntry)
    tab.transcript.push(entry)
    if (tab === tabs.active) {
      transcriptView.append(entry)
    }
  }

  /** Appends to the tab on screen. Only use for output caused by the current interaction. */
  const appendTranscript = (
    role: 'system' | 'user' | 'assistant' | 'error',
    text: string,
    ts?: string,
  ): void => {
    appendToTab(tabs.active, { role, text, ts })
  }

  /** Closes any open stream block for `tab`, flushing the final markdown if it is on screen. */
  const finalizeStream = (tab: TuiTabRuntime) => {
    if (tab === tabs.active) {
      transcriptView.endStream()
    }
    tab.stream.kind = null
    tab.stream.turn = null
    tab.stream.entry = null
  }

  const renderWelcome = () => {
    welcomeEntry.content = renderWelcomeEmptyState({
      sessionId: appState.session.sessionId,
      model: activeModel,
      worktreePath: appState.session.worktreePath,
      pendingSkillsCount: appState.pendingSkills.length,
    })
  }

  /** Removes every rendered node. Tab transcripts and queues are left untouched. */
  const clearRenderedTranscript = () => {
    transcriptView.clear()
    renderWelcome()
    welcomeEntry.visible = true
    renderer.requestRender()
  }

  /** Rebuilds the on-screen transcript from the active tab's saved entries. */
  const renderActiveTabTranscript = () => {
    const tab = tabs.active
    transcriptView.setOptions({
      showThinking: activeUiPrefs.showThinking,
      showTimestamps: activeUiPrefs.showTimestamps,
    })
    transcriptView.replace(tab.transcript)
    if (tab.stream.entry && tab.stream.turn !== null && tab.transcript.at(-1) === tab.stream.entry) {
      transcriptView.resumeStream(tab.stream.turn)
    }
    renderWelcome()
    welcomeEntry.visible = tab.transcript.length === 0
    renderer.requestRender()
  }

  const applyUiStateSync = (
    tab: TuiTabRuntime,
    ev: Extract<DaemonPushEvent, { event: 'ui_state_sync' }>,
  ) => {
    if (ev.usage) {
      tab.usage = ev.usage
    }
    // Reconcile pending modals against the daemon's authoritative snapshot so reconnects
    // or missed push events never leave stale approval/question dialogs open.
    const pendingApprovalIds = new Set(ev.pendingApprovals.map((a) => a.approvalId))
    const pendingQuestionIds = new Set(ev.pendingQuestions.map((q) => q.questionId))
    let modalsChanged = false
    if (tab.approvals.some((a) => !pendingApprovalIds.has(a.approvalId))) {
      tab.approvals = tab.approvals.filter((a) => pendingApprovalIds.has(a.approvalId))
      modalsChanged = true
    }
    for (const a of ev.pendingApprovals) {
      if (!tab.approvals.some((p) => p.approvalId === a.approvalId)) {
        tab.approvals.push({
          approvalId: a.approvalId,
          tool: a.tool,
          command: a.command,
          reason: a.reason,
        })
        modalsChanged = true
      }
    }
    if (tab.questions.some((q) => !pendingQuestionIds.has(q.questionId))) {
      for (const q of tab.questions) {
        if (!pendingQuestionIds.has(q.questionId)) tab.questionControllers.delete(q.questionId)
      }
      tab.questions = tab.questions.filter((q) => pendingQuestionIds.has(q.questionId))
      modalsChanged = true
    }
    for (const q of ev.pendingQuestions) {
      if (!tab.questions.some((p) => p.questionId === q.questionId)) {
        tab.questions.push(q)
        modalsChanged = true
      }
    }
    // Preferences/security are daemon-global; only the tab on screen drives the chrome so a
    // background session's sync can't flip theme/model mid-interaction.
    if (tab !== tabs.active) {
      refreshChrome()
      return
    }
    const prefs = ev.preferences
    activeModel = prefs.model
    activeThinking = prefs.thinkingLevel
    activeMaxToolCalls = prefs.maxToolCalls
    const prev = activeUiPrefs
    activeUiPrefs = prefs.ui
    applyUiPreferenceChange(prev, activeUiPrefs)
    void resolveEffectiveTheme({
      ui: activeUiPrefs,
      cliThemeOverride: opts.cliThemeOverride,
    }).then((theme) => {
      applyTheme(theme)
      refreshChrome()
    })
    activeNetBlocked = ev.securitySummary.netBlocked
    activeNonoInstalled = ev.securitySummary.nonoInstalled
    activeNonoVersion = ev.securitySummary.nonoVersion
    activeMemoryCap = ev.securitySummary.memoryCap
    if (typeof ev.securitySummary.trusted === 'boolean') {
      activeTrusted = ev.securitySummary.trusted
    }
    if (
      ev.securitySummary.classifierMode === 'off' ||
      ev.securitySummary.classifierMode === 'shadow' ||
      ev.securitySummary.classifierMode === 'enforce'
    ) {
      activeClassifierMode = ev.securitySummary.classifierMode
    }
    if (modalsChanged) syncModalsToActiveTab()
    else refreshChrome()
  }

  if (opts.initialTranscript && opts.initialTranscript.length > 0) {
    appendTranscript(
      'system',
      `Resumed session ${opts.session.sessionId} (${opts.initialTranscript.length} prior entries).`,
    )
    for (const entry of opts.initialTranscript) {
      appendToTab(tabs.active, entry)
    }
  }
  if (opts.tamperedSkills && opts.tamperedSkills.length > 0) {
    appendTranscript(
      'error',
      `Revoked tampered skills on resume: ${opts.tamperedSkills.join(', ')} (re-inspect via /skills).`,
    )
  }
  const initialSkillBackupNotice = formatSkillBackupNotice(opts.session.skillDirBackups)
  if (initialSkillBackupNotice) appendTranscript('error', initialSkillBackupNotice)
  const initialCopyWarningsNotice = formatUncommittedCopyWarningsNotice(
    opts.session.uncommittedCopyWarnings,
  )
  if (initialCopyWarningsNotice) appendTranscript('error', initialCopyWarningsNotice)

  const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const reducedMotion = process.env.REDUCED_MOTION === '1' || process.env.NO_COLOR === '1'
  let loaderTimer: NodeJS.Timeout | null = null
  let loaderFrame = 0

  const renderLoaderFrame = () => {
    const tab = tabs.active
    const elapsedSec = ((Date.now() - tab.turnStartedAt) / 1000).toFixed(1)
    const icon = reducedMotion ? '⋯' : SPINNER_FRAMES[loaderFrame % SPINNER_FRAMES.length]
    const label =
      tab.loaderPhase === 'streaming'
        ? 'Kreeya is streaming'
        : tab.loaderPhase === 'reasoning'
          ? 'Kreeya is reasoning'
          : 'Kreeya is thinking'
    const queueNote = tab.queue.length > 0 ? `  ·  ${tab.queue.length} queued` : ''
    loaderText.content = `${icon} ${label}… (${elapsedSec}s)${queueNote}  ·  Esc interrupt · Ctrl+O thinking:${activeUiPrefs.showThinking ? 'on' : 'off'}`
    renderer.requestRender()
  }

  const startLoader = () => {
    loaderFrame = 0
    loaderBar.visible = !subagentInspectBox.visible
    renderLoaderFrame()
    if (loaderTimer) clearInterval(loaderTimer)
    loaderTimer = setInterval(() => {
      loaderFrame += 1
      renderLoaderFrame()
    }, reducedMotion ? 500 : 100)
  }

  const stopLoader = () => {
    if (loaderTimer) {
      clearInterval(loaderTimer)
      loaderTimer = null
    }
    loaderBar.visible = false
    loaderText.content = ''
    renderer.requestRender()
  }

  /** The loader reflects whether the tab on screen is busy. */
  const syncLoaderToActiveTab = () => {
    if (tabs.active.busy) {
      if (!loaderTimer) startLoader()
      else renderLoaderFrame()
    } else if (loaderTimer || loaderBar.visible) {
      stopLoader()
    }
  }

  /** Shows the modal the active tab needs: approvals first, then questions. */
  const syncModalsToActiveTab = () => {
    if (currentApproval()) {
      if (questionModalBox.visible) hideQuestionModal()
      suggestBox.visible = false
      promptInput.blur()
      blurBtwForModal()
    } else {
      showNextQuestionForActiveTab()
      if (!questionModalBox.visible) focusPromptDeferred()
    }
    refreshChrome()
  }

  const handleDaemonPush = (tab: TuiTabRuntime, ev: DaemonPushEvent) => {
    if (!tabs.has(tab)) return
    const onScreen = tab === tabs.active
    const stream = tab.stream

    if (ev.event === 'ui_state_sync') {
      applyUiStateSync(tab, ev)
    } else if (ev.event === 'stream_delta' && ev.kind === 'thinking') {
      tab.loaderPhase = 'reasoning'
      if (stream.kind !== 'thinking' || stream.turn !== ev.turn || !stream.entry) {
        // Finalize any open text block before starting a new interleaved thinking block
        finalizeStream(tab)
        const entry: TuiTabThinkingEntry = { role: 'thinking', text: ev.text, ts: ev.ts }
        stream.kind = 'thinking'
        stream.turn = ev.turn
        stream.entry = entry
        tab.transcript.push(entry)
      } else {
        stream.entry.text += ev.text
      }
      if (onScreen) {
        transcriptView.streamDelta({ kind: 'thinking', turn: ev.turn, text: ev.text, ts: ev.ts })
      }
    } else if (ev.event === 'stream_delta' && ev.kind === 'text') {
      tab.loaderPhase = 'streaming'
      stream.textStreamed = true
      if (stream.kind !== 'text' || stream.turn !== ev.turn || !stream.entry) {
        // Close the current thinking block so subsequent thinking starts a new interleaved block below
        finalizeStream(tab)
        const entry: TuiTabTextEntry = { role: 'assistant', text: ev.text, ts: ev.ts }
        stream.kind = 'text'
        stream.turn = ev.turn
        stream.entry = entry
        tab.transcript.push(entry)
      } else {
        stream.entry.text += ev.text
      }
      if (onScreen) {
        transcriptView.streamDelta({ kind: 'text', turn: ev.turn, text: ev.text, ts: ev.ts })
      }
    } else if (ev.event === 'tool_call') {
      finalizeStream(tab)
      appendToTab(tab, {
        role: 'tool_call',
        tool: ev.tool,
        target: ev.target,
        ts: ev.ts,
      })
    } else if (ev.event === 'tool_diff') {
      // Finalize any open streaming/thinking block so the diff interleaves chronologically
      finalizeStream(tab)
      appendToTab(tab, {
        role: 'diff',
        tool: ev.tool,
        filePath: ev.filePath,
        addedLines: ev.addedLines,
        removedLines: ev.removedLines,
        diff: ev.diff,
        ts: ev.ts,
      })
    } else if (ev.event === 'tool_result') {
      // Skip non-error edit_file/write_file because tool_diff already renders the colored diff
      if (!ev.isError && (ev.tool === 'edit_file' || ev.tool === 'write_file')) {
        return
      }
      finalizeStream(tab)
      appendToTab(tab, {
        role: 'tool_result',
        tool: ev.tool,
        target: ev.target,
        output: ev.output,
        isError: ev.isError,
        ts: ev.ts,
      })
    } else if (ev.event === 'ui_config_updated') {
      const prev = activeUiPrefs
      activeUiPrefs = ev.ui
      // Toggled via a slash command, another client, or a config reload: refresh what's on screen.
      applyUiPreferenceChange(prev, activeUiPrefs)
      void resolveEffectiveTheme({
        ui: activeUiPrefs,
        cliThemeOverride: opts.cliThemeOverride,
      }).then((theme) => {
        applyTheme(theme)
        refreshChrome()
      })
    } else if (ev.event === 'approval_request') {
      if (!tab.approvals.some((a) => a.approvalId === ev.approvalId)) {
        tab.approvals.push({
          approvalId: ev.approvalId,
          tool: ev.tool,
          command: ev.command,
          reason: ev.reason,
        })
      }
      if (onScreen) syncModalsToActiveTab()
      else refreshChrome()
      renderer.requestRender()
    } else if (ev.event === 'approval_resolved') {
      if (tab.approvals.some((a) => a.approvalId === ev.approvalId)) {
        tab.approvals = tab.approvals.filter((a) => a.approvalId !== ev.approvalId)
        if (ev.denialReason === 'timeout') {
          appendToTab(tab, {
            role: 'system',
            text: `Approval ${ev.approvalId} timed out (denied).`,
          })
        } else if (ev.denialReason === 'aborted') {
          appendToTab(tab, {
            role: 'system',
            text: `Approval ${ev.approvalId} aborted.`,
          })
        }
        if (onScreen) syncModalsToActiveTab()
        else refreshChrome()
        renderer.requestRender()
      }
    } else if (ev.event === 'question_request') {
      if (!tab.questions.some((q) => q.questionId === ev.questionId)) {
        tab.questions.push({
          questionId: ev.questionId,
          question: ev.question,
          options: ev.options,
          multiSelect: ev.multiSelect,
        })
      }
      if (onScreen) syncModalsToActiveTab()
      else refreshChrome()
    } else if (ev.event === 'question_resolved') {
      if (tab.questions.some((q) => q.questionId === ev.questionId)) {
        tab.questions = tab.questions.filter((q) => q.questionId !== ev.questionId)
        tab.questionControllers.delete(ev.questionId)
        if (ev.cancelReason === 'timeout') {
          appendToTab(tab, {
            role: 'system',
            text: `Question ${ev.questionId} timed out.`,
          })
        } else if (ev.cancelReason === 'aborted') {
          appendToTab(tab, {
            role: 'system',
            text: `Question ${ev.questionId} aborted.`,
          })
        }
        if (onScreen) syncModalsToActiveTab()
        else refreshChrome()
        renderer.requestRender()
      }
    } else if (ev.event === 'subagent_update') {
      // The agents list and inspect view always belong to the tab on screen.
      if (!onScreen) return
      if (agentsCtrl && agentsModalBox.visible) {
        agentsCtrl.upsertSubagent(ev.subagent)
        refreshChrome()
      }
      if (subagentInspectCtrl && subagentInspectCtrl.summary.sessionId === ev.subagent.sessionId) {
        subagentInspectCtrl.applyUpdate(ev.subagent)
        if (ev.subagent.status !== 'running') {
          subagentOutputNode.streaming = false
          subagentOutputNode.content =
            subagentInspectCtrl.output || '(subagent finished with no text output)'
        }
        refreshChrome()
      }
    } else if (ev.event === 'subagent_delta') {
      if (!onScreen) return
      if (subagentInspectCtrl && subagentInspectCtrl.summary.sessionId === ev.subagentId) {
        subagentInspectCtrl.appendDelta(ev.kind, ev.text)
        if (ev.kind === 'thinking') {
          subagentThinkingNode.content = `┄ thinking ┄\n${subagentInspectCtrl.thinking}\n`
          subagentThinkingNode.visible =
            activeUiPrefs.showThinking || subagentInspectCtrl.output.length === 0
        } else {
          subagentThinkingNode.visible =
            activeUiPrefs.showThinking && subagentInspectCtrl.thinking.length > 0
          subagentOutputNode.streaming = subagentInspectCtrl.summary.status === 'running'
          subagentOutputNode.content = subagentInspectCtrl.output
        }
        refreshChrome()
      }
    } else if (ev.event === 'control_alert') {
      appendToTab(tab, { role: 'error', text: `[${ev.level}] ${ev.reason}` })
    }
  }

  /**
   * Keeps one live attachment per tab so background sessions keep receiving stream deltas,
   * approvals and questions. Stale attaches (tab closed or session replaced meanwhile) are
   * dropped instead of overwriting the newer connection.
   */
  const attachTab = async (tab: TuiTabRuntime) => {
    tab.conn?.detach()
    tab.conn = null
    const epoch = tab.epoch
    const sessionId = tab.session.sessionId
    let conn: Awaited<ReturnType<typeof opts.client.attach>> | null = null
    let lastErr: unknown = null
    // Buffer push events that arrive in the same socket chunk (or before the attach promise
    // microtask resumes) so `conn.initialSync` is always applied before newer push deltas.
    let initialSyncApplied = false
    const bufferedPushes: DaemonPushEvent[] = []
    const backoffMs = [0, 250, 600]
    for (let attempt = 0; attempt < backoffMs.length; attempt++) {
      if (backoffMs[attempt] > 0) {
        await new Promise((r) => setTimeout(r, backoffMs[attempt]))
      }
      if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) return
      bufferedPushes.length = 0
      try {
        conn = await opts.client.attach(sessionId, (ev) => {
          if (tab.epoch !== epoch) return
          if (!initialSyncApplied) {
            bufferedPushes.push(ev)
            return
          }
          handleDaemonPush(tab, ev)
        })
        lastErr = null
        break
      } catch (err) {
        lastErr = err
      }
    }
    if (!conn) {
      if (tabs.has(tab) && tab.epoch === epoch && !shuttingDown) {
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error')
        appendToTab(tab, {
          role: 'error',
          text: `Failed to attach to session ${sessionId}: ${msg}. Live stream, approval, and question pushes are unavailable until reconnected.`,
        })
      }
      return
    }
    if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) {
      conn.detach()
      return
    }
    tab.conn = conn
    if (conn.initialSync.event === 'ui_state_sync') {
      applyUiStateSync(tab, conn.initialSync)
    }
    initialSyncApplied = true
    for (const ev of bufferedPushes) {
      if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) break
      handleDaemonPush(tab, ev)
    }
    bufferedPushes.length = 0
    if (tab === tabs.active) {
      syncModalsToActiveTab()
      if (tab.busy) startLoader()
    } else {
      refreshChrome()
    }
  }

  /**
   * Loads skills, workspace files, and per-session history for `tab`'s session
   * (results land on that tab only).
   *
   * `scanSkills` must only be true at a human turn boundary (a session the user just opened
   * or resumed). Skill discovery is never run on tab switches or once a turn is in progress.
   */
  const loadTabMetadata = async (tab: TuiTabRuntime, scanSkills: boolean) => {
    const session = tab.session
    const epoch = tab.epoch
    const run = async () => {
      const [skills, files, hist] = await Promise.all([
        opts.client.listSkills(session.sessionId, scanSkills && !tab.busy).catch(() => null),
        opts.client.listFiles(session.sessionId).catch(() => null),
        opts.client
          .listHistory({ sessionId: session.sessionId, repoRoot: session.repoRoot })
          .catch(() => null),
      ])
      if (!tabs.has(tab) || tab.epoch !== epoch) return
      // Never update skill state mid-turn if a prompt started while the scan was in flight.
      if (skills && !(scanSkills && tab.busy)) {
        tab.activeSkills = skills.active
        tab.pendingSkills = skills.pending
      }
      if (files) {
        tab.workspaceFiles = files.files
      }
      if (hist) {
        const seen = new Set(hist.map((e) => e.id))
        const localOnly = tab.history.filter((e) => !seen.has(e.id))
        tab.history = [...hist, ...localOnly]
        tab.historyNav = new PromptHistoryNavigator(tab.history)
      }
      if (tab === tabs.active) {
        if (welcomeEntry.visible) renderWelcome()
        refreshChrome()
      }
    }
    const promise = run()
    if (scanSkills) {
      tab.metadataReady = promise
      promise.finally(() => {
        if (tab.metadataReady === promise) tab.metadataReady = null
      })
    }
    await promise
  }

  /** Replaces `targetTab`'s session (used by /new and /resume within a tab). */
  const switchToSession = async (
    nextState: SessionState,
    transcript?: TranscriptEntry[],
    tamperedSkills?: string[],
    bannerText?: string,
    targetTab: TuiTabRuntime = tabs.active,
  ) => {
    const tab = targetTab
    if (!tabs.has(tab)) return
    // If another open tab already owns this session, switch to it instead of attaching twice.
    const existingIdx = tabs
      .list()
      .findIndex((t) => t !== tab && t.session.sessionId === nextState.sessionId)
    if (existingIdx !== -1) {
      saveActiveDraft()
      tabs.setActiveIndex(existingIdx)
      showActiveTab()
      appendToTab(tabs.active, {
        role: 'system',
        text: `Switched to existing tab ${existingIdx + 1} · ${nextState.sessionId}.`,
      })
      return
    }
    if (tab.busy) {
      throw new Error(
        'This tab is still running a turn. Interrupt it (Esc) or open a new tab (Ctrl+T).',
      )
    }
    tab.conn?.detach()
    tab.conn = null
    tab.epoch += 1
    tab.session = nextState
    tab.busy = nextState.status === 'running'
    tab.turnStartedAt = tab.busy ? Date.now() : 0
    tab.queue = []
    tab.pendingAttachments = []
    tab.approvals = []
    tab.questions = []
    tab.questionControllers.clear()
    tab.history = []
    tab.historyNav = new PromptHistoryNavigator([])
    tab.usage = zeroUsage()
    tab.stream = { kind: null, turn: null, entry: null, textStreamed: false }
    const isOnScreen = tab === tabs.active
    if (isOnScreen) {
      opts.onSessionChange?.(nextState.sessionId)
      if (btwPanelBox.visible) closeBtwPanel({ focusPrompt: false })
      clearRenderedTranscript()
    }
    tab.transcript = []
    if (bannerText) {
      appendToTab(tab, { role: 'system', text: bannerText })
    }
    for (const entry of transcript ?? []) {
      appendToTab(tab, entry)
    }
    if (tamperedSkills && tamperedSkills.length > 0) {
      appendToTab(tab, {
        role: 'error',
        text: `Revoked tampered skills on resume: ${tamperedSkills.join(', ')} (re-inspect via /skills).`,
      })
    }
    const skillBackupNotice = formatSkillBackupNotice(nextState.skillDirBackups)
    if (skillBackupNotice) appendToTab(tab, { role: 'error', text: skillBackupNotice })
    const copyWarningsNotice = formatUncommittedCopyWarningsNotice(
      nextState.uncommittedCopyWarnings,
    )
    if (copyWarningsNotice) appendToTab(tab, { role: 'error', text: copyWarningsNotice })
    if (isOnScreen) {
      syncLoaderToActiveTab()
      syncModalsToActiveTab()
    }
    refreshChrome()
    // /new or /resume is a human turn boundary for the new session: scanning is allowed.
    await Promise.all([loadTabMetadata(tab, true), attachTab(tab)])
    renderer.requestRender()
  }

  const startNewSession = async (targetTab: TuiTabRuntime = tabs.active) => {
    const tab = targetTab
    const epoch = tab.epoch
    const repoRoot = tab.session.repoRoot
    const created = await createSiblingSession(repoRoot)
    if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) return
    await switchToSession(
      created,
      undefined,
      undefined,
      `Started new session ${created.sessionId}${onBranchNote}.`,
      tab,
    )
  }

  // ── /btw side-question panel ────────────────────────────────────────────────
  interface BtwExchange {
    question: string
    answer: string
    error?: boolean
  }
  let btwOpen = false
  let btwFocused = false
  let btwBusy = false
  let btwPendingQuestion: string | null = null
  let btwExchanges: BtwExchange[] = []
  let btwEpoch = 0

  const renderBtwPanel = () => {
    const parts: string[] = []
    if (btwExchanges.length === 0 && !btwPendingQuestion) {
      parts.push('Ask a side question about the main chat.')
      parts.push('')
      parts.push('Answers use only this conversation as context.')
    }
    for (const ex of btwExchanges) {
      parts.push(`**❯ ${ex.question}**`)
      parts.push('')
      parts.push(ex.error ? `✗ ${ex.answer}` : ex.answer)
      parts.push('')
    }
    if (btwPendingQuestion) {
      parts.push(`**❯ ${btwPendingQuestion}**`)
      parts.push('')
      parts.push('_⋯ thinking…_')
    }
    btwTranscriptMarkdown.content = parts.join('\n').trimEnd()
    btwPanelBox.title = btwBusy
      ? 'btw · thinking… (Esc close · Ctrl+B focus)'
      : 'btw (Esc close · Ctrl+B focus)'
    renderer.requestRender()
  }

  const closeBtwPanel = (opts2?: { focusPrompt?: boolean }) => {
    btwEpoch += 1
    btwOpen = false
    btwFocused = false
    btwBusy = false
    btwPendingQuestion = null
    btwExchanges = []
    btwPanelBox.visible = false
    btwInput.value = ''
    btwInput.blur()
    renderBtwPanel()
    if (opts2?.focusPrompt !== false) promptInput.focus()
    refreshChrome()
    renderer.requestRender()
  }

  const blurBtwForModal = () => {
    if (!btwFocused) return
    btwFocused = false
    btwInput.blur()
  }

  const toggleBtwFocus = () => {
    if (!btwOpen) return
    if (btwFocused) {
      btwFocused = false
      btwInput.blur()
      promptInput.focus()
    } else {
      btwFocused = true
      promptInput.blur()
      btwInput.focus()
    }
    refreshChrome()
    renderer.requestRender()
  }

  const askBtwQuestion = async (question: string) => {
    const trimmed = question.trim()
    if (!trimmed || btwBusy) return
    const tab = tabs.active
    const epoch = tab.epoch
    const sessionId = tab.session.sessionId
    const requestEpoch = ++btwEpoch
    const history = btwExchanges.flatMap((ex) =>
      ex.error
        ? []
        : [
            { role: 'user' as const, text: ex.question },
            { role: 'assistant' as const, text: ex.answer },
          ],
    )
    btwBusy = true
    btwPendingQuestion = trimmed
    renderBtwPanel()
    refreshChrome()
    try {
      const res = await opts.client.askBtw(sessionId, trimmed, history)
      if (requestEpoch !== btwEpoch || !btwOpen || !tabs.has(tab) || tab.epoch !== epoch) return
      btwExchanges.push({ question: trimmed, answer: res.answer })
    } catch (err) {
      if (requestEpoch !== btwEpoch || !btwOpen || !tabs.has(tab) || tab.epoch !== epoch) return
      btwExchanges.push({ question: trimmed, answer: (err as Error).message, error: true })
    } finally {
      if (requestEpoch === btwEpoch && btwOpen) {
        btwBusy = false
        btwPendingQuestion = null
        renderBtwPanel()
        refreshChrome()
      }
    }
  }

  const openBtwPanel = async (question: string) => {
    if (!btwOpen) {
      btwOpen = true
      btwExchanges = []
      btwPendingQuestion = null
      btwBusy = false
      btwPanelBox.visible = true
      const tab = tabs.active
      const sessionId = tab.session.sessionId
      const epoch = tab.epoch
      try {
        const res = await opts.client.btwHistory(sessionId)
        if (
          btwOpen &&
          tabs.has(tab) &&
          tab.epoch === epoch &&
          btwExchanges.length === 0 &&
          !btwBusy
        ) {
          btwExchanges = res.exchanges.map((ex) => ({ question: ex.question, answer: ex.answer }))
        }
      } catch {
        // History is best-effort; the panel still works if it cannot be loaded.
      }
    }
    btwFocused = true
    promptInput.blur()
    btwInput.focus()
    renderBtwPanel()
    refreshChrome()
    renderer.requestRender()
    if (question) {
      if (btwBusy) {
        // Keep the draft so it can be sent once the in-flight answer lands.
        btwInput.value = question
      } else {
        await askBtwQuestion(question)
      }
    }
  }

  btwInput.on(InputRenderableEvents.ENTER, (submitted: string) => {
    if (!btwOpen || !isFrontmostLayer('btwPanel')) return
    const question = (submitted ?? btwInput.value).trim()
    if (!question || btwBusy) return
    btwInput.value = ''
    void askBtwQuestion(question)
  })

  /** Closes the per-session subagent views; they always belong to the tab being left. */
  const closeSessionScopedViews = () => {
    if (agentsModalBox.visible) {
      agentsModalBox.visible = false
      agentsCtrl = null
    }
    if (subagentInspectBox.visible) {
      subagentInspectCtrl = null
      subagentInspectBox.visible = false
      transcriptBox.visible = true
      inputBox.visible = true
    }
    if (btwPanelBox.visible) closeBtwPanel({ focusPrompt: false })
  }

  /**
   * Shows the active tab: rebuilds the transcript from its saved entries synchronously (so
   * there is no window where another tab's content is visible), restores its draft, loader
   * and modals, then refreshes metadata in the background.
   */
  const showActiveTab = (opts2?: { scanSkills?: boolean }) => {
    const tab = tabs.active
    opts.onSessionChange?.(tab.session.sessionId)
    closeSessionScopedViews()
    renderActiveTabTranscript()
    promptInput.value = tab.draft
    syncAttachmentBar()
    autoSuggest.reset()
    suggestBox.visible = false
    syncLoaderToActiveTab()
    syncModalsToActiveTab()
    refreshChrome()
    void loadTabMetadata(tab, opts2?.scanSkills ?? false)
  }

  const saveActiveDraft = () => {
    tabs.active.draft = promptInput.value
  }

  let openingTab = false
  const openNewTab = async () => {
    if (openingTab) return
    // Each tab is a root session with its own worktree + scratch dir; bound host disk usage.
    if (!tabs.canAdd) {
      appendTranscript(
        'system',
        `Tab limit reached (${tabs.maxTabs}). Close a tab (Alt+W) before opening another.`,
      )
      return
    }
    openingTab = true
    try {
      const created = await createSiblingSession(appState.session.repoRoot)
      if (shuttingDown) return
      saveActiveDraft()
      const tab = tabs.add(createTabRuntime(created))
      // A freshly created session is a human turn boundary: an initial skill scan is allowed.
      showActiveTab({ scanSkills: true })
      appendToTab(tab, {
        role: 'system',
        text: `Opened tab ${tabs.indexOf(tab.id) + 1} · ${created.sessionId}${onBranchNote}.`,
      })
      await attachTab(tab)
    } finally {
      openingTab = false
    }
  }

  const switchTab = async (index: number) => {
    if (index < 0 || index >= tabs.count || index === tabs.activeIdx) return
    saveActiveDraft()
    tabs.setActiveIndex(index)
    showActiveTab()
  }

  const cycleTab = async (delta: 1 | -1) => {
    if (tabs.count <= 1) return
    saveActiveDraft()
    tabs.cycle(delta)
    showActiveTab()
  }

  const closeActiveTab = async () => {
    if (tabs.count <= 1) {
      appendTranscript('system', 'Cannot close the last tab.')
      return
    }
    const closing = tabs.active
    const closed = tabs.close()
    if (!closed) return
    closing.epoch += 1
    closing.conn?.detach()
    closing.conn = null
    closing.queue = []
    const wasBusy = closing.busy
    const pendingApprovals = [...closing.approvals]
    const pendingQuestions = [...closing.questions]
    closing.approvals = []
    closing.questions = []
    closing.questionControllers.clear()
    showActiveTab()
    appendToTab(closed.active, {
      role: 'system',
      text: `Closed tab · ${closing.session.sessionId} (resume with /sessions).`,
    })

    const retryOnce = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
      } catch {
        await fn()
      }
    }
    const cleanupFailures: string[] = []
    if (wasBusy) {
      // Don't leave an orphaned turn running (and spending tokens) with no visible tab.
      try {
        await retryOnce(() => opts.client.interruptTurn(closing.session.sessionId, 'tab closed'))
      } catch (err) {
        cleanupFailures.push(`interrupt turn: ${(err as Error).message}`)
      }
    }
    // Fail closed: nothing that was waiting on this tab may proceed without the user.
    for (const approval of pendingApprovals) {
      try {
        await retryOnce(() => opts.client.respondApproval(approval.approvalId, 'deny-once'))
      } catch (err) {
        if (!isStaleApprovalError(err)) {
          cleanupFailures.push(`deny approval ${approval.approvalId}: ${(err as Error).message}`)
        }
      }
    }
    for (const question of pendingQuestions) {
      try {
        await retryOnce(() =>
          opts.client.respondQuestion({
            questionId: question.questionId,
            selectedOptions: [],
            cancelled: true,
          }),
        )
      } catch (err) {
        if (!isStaleQuestionError(err)) {
          cleanupFailures.push(`cancel question ${question.questionId}: ${(err as Error).message}`)
        }
      }
    }
    if (cleanupFailures.length > 0 && !shuttingDown) {
      appendToTab(tabs.active, {
        role: 'error',
        text: `Cleanup warning for closed session ${closing.session.sessionId} (${cleanupFailures.join('; ')}). Reopen via /sessions or \`kreeya --resume ${closing.session.sessionId}\` to interrupt/resolve.`,
      })
    }
  }

  const focusPromptDeferred = () => {
    setImmediate(() => {
      if (shuttingDown) return
      const front = resolveFrontmostLayer(getUiLayers())
      if (!front || front.id === 'mainWorkspace' || front.id === 'suggest') {
        promptInput.focus()
        renderer.requestRender()
      }
    })
  }

  const closeAgentsModal = () => {
    agentsModalBox.visible = false
    agentsCtrl = null
    focusPromptDeferred()
    refreshChrome()
    renderer.requestRender()
  }

  const openAgentsModal = async (targetTab: TuiTabRuntime = tabs.active) => {
    const tab = targetTab
    const epoch = tab.epoch
    const sessionId = tab.session.sessionId
    const listed = await opts.client
      .listSubagents(sessionId)
      .catch(() => ({ subagents: [] }))
    if (shuttingDown || tabs.active !== tab || tab.epoch !== epoch) return
    agentsCtrl = new AgentsModalController(listed.subagents)
    agentsModalBox.visible = true
    suggestBox.visible = false
    promptInput.blur()
    blurBtwForModal()
    refreshChrome()
    renderer.requestRender()
  }

  const openSubagentInspectView = async (subagentId: string) => {
    const tab = tabs.active
    const epoch = tab.epoch
    try {
      const detail = await opts.client.getSubagent(tab.session.sessionId, subagentId)
      if (shuttingDown || tabs.active !== tab || tab.epoch !== epoch) return
      agentsModalBox.visible = false
      agentsCtrl = null
      subagentInspectCtrl = new SubagentInspectController(detail)
      transcriptBox.visible = false
      loaderBar.visible = false
      suggestBox.visible = false
      inputBox.visible = false
      promptInput.blur()
      blurBtwForModal()
      subagentInspectBox.visible = true

      subagentThinkingNode.content = detail.thinking
        ? `┄ thinking ┄\n${detail.thinking}\n`
        : ''
      subagentThinkingNode.visible =
        detail.thinking.length > 0 &&
        (activeUiPrefs.showThinking || detail.output.length === 0)
      subagentOutputNode.streaming = detail.summary.status === 'running'
      subagentOutputNode.content =
        detail.output ||
        (detail.summary.status === 'running'
          ? '_Waiting for subagent output…_'
          : '(no text output)')

      refreshChrome()
      renderer.requestRender()
    } catch (err) {
      if (agentsCtrl) {
        agentsCtrl.statusMessage = `Failed to load subagent: ${(err as Error).message}`
        refreshChrome()
      }
    }
  }

  const closeSubagentInspectView = () => {
    subagentInspectCtrl = null
    subagentInspectBox.visible = false
    transcriptBox.visible = true
    loaderBar.visible = isBusy()
    inputBox.visible = true
    promptInput.focus()
    refreshChrome()
    renderer.requestRender()
  }

  const closeSessionsModal = () => {
    sessionsModalBox.visible = false
    sessionsCtrl = null
    sessionsSearchInput.blur()
    focusPromptDeferred()
    refreshChrome()
    renderer.requestRender()
  }

  const openSessionsModal = async (targetTab: TuiTabRuntime = tabs.active) => {
    const tab = targetTab
    const epoch = tab.epoch
    const sessionId = tab.session.sessionId
    const repoRoot = tab.session.repoRoot
    sessionsOpenedAt = Date.now()
    const listed = await opts.client
      .listSavedSessions({ repoRoot, limit: 50 })
      .catch(() => ({ sessionsDir: '~/.kreeya/sessions', sessions: [] }))
    if (shuttingDown || tabs.active !== tab || tab.epoch !== epoch) return
    sessionsCtrl = new SessionsModalController({
      sessions: listed.sessions,
      currentSessionId: sessionId,
      sessionsDir: listed.sessionsDir,
    })
    sessionsSearchInput.value = ''
    sessionsModalBox.visible = true
    suggestBox.visible = false
    promptInput.blur()
    blurBtwForModal()
    setImmediate(() => {
      if (sessionsModalBox.visible) {
        sessionsSearchInput.focus()
        renderer.requestRender()
      }
    })
    refreshChrome()
    renderer.requestRender()
  }

  const commitSessionPickerSelection = async () => {
    if (!sessionsCtrl) return
    const tab = tabs.active
    const epoch = tab.epoch
    const selected = sessionsCtrl.getSelectedEntry()
    if (!selected) {
      sessionsCtrl.statusMessage = 'No matching session selected.'
      refreshChrome()
      return
    }
    if (selected.sessionId === tab.session.sessionId) {
      closeSessionsModal()
      appendToTab(tab, { role: 'system', text: `Already in session ${selected.sessionId}.` })
      return
    }
    // If another open tab already owns this session, switch directly to it.
    const existingIdx = tabs
      .list()
      .findIndex((t) => t !== tab && t.session.sessionId === selected.sessionId)
    if (existingIdx !== -1) {
      closeSessionsModal()
      saveActiveDraft()
      tabs.setActiveIndex(existingIdx)
      showActiveTab()
      appendToTab(tabs.active, {
        role: 'system',
        text: `Switched to existing tab ${existingIdx + 1} · ${selected.sessionId}.`,
      })
      return
    }
    try {
      const resumed = await opts.client.resumeSession(selected.sessionId, tab.session.repoRoot)
      if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) return
      closeSessionsModal()
      await switchToSession(
        resumed.state,
        resumed.transcript,
        resumed.tamperedSkills,
        `Resumed session ${resumed.state.sessionId} (${resumed.transcript.length} prior messages).`,
        tab,
      )
    } catch (err) {
      if (sessionsCtrl) {
        sessionsCtrl.statusMessage = `Resume failed: ${(err as Error).message}`
        refreshChrome()
      }
    }
  }

  // The first tab's session was opened by the user at launch (already scanned above).
  await attachTab(tabs.active)

  let copiedToastTimer: NodeJS.Timeout | null = null
  let lastCopiedSelection = ''

  const showCopiedToast = (charCount: number) => {
    copiedToast = `✓ Copied ${charCount} char${charCount === 1 ? '' : 's'} to clipboard`
    if (copiedToastTimer) clearTimeout(copiedToastTimer)
    copiedToastTimer = setTimeout(() => {
      copiedToast = ''
      copiedToastTimer = null
      refreshChrome()
    }, 2000)
    refreshChrome()
  }

  const copyCurrentSelection = async (clearAfter = false): Promise<boolean> => {
    const sel = renderer.getSelection()
    if (!sel || sel.isDragging) return false
    const selectedText = sel.getSelectedText()
    if (!selectedText) return false
    const res = await copyToClipboard(selectedText, (t) => renderer.copyToClipboardOSC52(t))
    if (res.copied) {
      lastCopiedSelection = selectedText
      showCopiedToast(selectedText.length)
      if (clearAfter) {
        renderer.clearSelection()
        renderer.requestRender()
      }
      return true
    }
    return false
  }

  renderer.on('selection', (selection) => {
    if (!selection || selection.isDragging) return
    const selectedText = selection.getSelectedText()
    if (!selectedText || selectedText === lastCopiedSelection) return
    void copyToClipboard(selectedText, (t) => renderer.copyToClipboardOSC52(t)).then((res) => {
      if (res.copied) {
        lastCopiedSelection = selectedText
        showCopiedToast(selectedText.length)
      }
    })
  })

  const shutdownTui = () => {
    if (shuttingDown) return
    shuttingDown = true
    ttyInput?.stop()
    stopLoader()
    if (copiedToastTimer) clearTimeout(copiedToastTimer)
    process.stdout.off('resize', onStdoutResize)
    if (resizeTimer) clearTimeout(resizeTimer)
    for (const tab of tabs.list()) {
      tab.conn?.detach()
      tab.conn = null
      tab.queue = []
    }
    renderer.destroy()
  }

  promptInput.on(InputRenderableEvents.INPUT, () => {
    refreshSuggestions()
  })

  modelSearchInput.on(InputRenderableEvents.INPUT, () => {
    if (!modelPickerCtrl || !modelPickerBox.visible) return
    modelPickerCtrl.setQuery(modelSearchInput.value)
    refreshChrome()
  })

  modelSearchInput.on(InputRenderableEvents.ENTER, () => {
    if (!isFrontmostLayer('modelPicker')) return
    if (Date.now() - modelPickerOpenedAt < 60) return
    void commitModelPickerSelection()
  })

  sessionsSearchInput.on(InputRenderableEvents.INPUT, () => {
    if (!sessionsCtrl || !sessionsModalBox.visible) return
    sessionsCtrl.setQuery(sessionsSearchInput.value)
    refreshChrome()
  })

  sessionsSearchInput.on(InputRenderableEvents.ENTER, () => {
    if (!isFrontmostLayer('sessions')) return
    if (Date.now() - sessionsOpenedAt < 60) return
    void commitSessionPickerSelection()
  })

  apiKeyInput.on(InputRenderableEvents.ENTER, () => {
    if (!isFrontmostLayer('apiKey')) return
    if (Date.now() - apiKeyOpenedAt < 60) return
    void submitApiKeyModal()
  })

  questionOtherInput.on(InputRenderableEvents.ENTER, () => {
    if (!isFrontmostLayer('question') || !questionCtrl?.otherInputActive) return
    const res = questionCtrl.submitOtherText(questionOtherInput.value)
    if (res.action === 'submit') {
      void finishQuestionModal(res.submission)
    } else {
      refreshChrome()
      renderer.requestRender()
    }
  })

  const getUiLayers = (): UiLayer[] => [
    {
      id: 'mainWorkspace',
      zIndex: 0,
      visible: true,
      onKey: async (key) => {
        if (key.ctrl && key.name === 'm') {
          openModelPickerModal(false)
          return
        }
        if (key.ctrl && key.name === 'b' && btwOpen) {
          toggleBtwFocus()
          return
        }
        if (key.ctrl && key.name === 'l') {
          await redrawTerminal()
          return
        }
        if (key.ctrl && (key.name === ',' || key.sequence === ',')) {
          openSettingsModal()
          return
        }
        if (key.ctrl && key.name === 'o') {
          const nextShowThinking = !activeUiPrefs.showThinking
          activeUiPrefs = { ...activeUiPrefs, showThinking: nextShowThinking }
          transcriptView.setOptions({ showThinking: nextShowThinking })
          if (isBusy()) {
            renderLoaderFrame()
          } else {
            appendTranscript(
              'system',
              `Thinking, diffs & tool results: ${nextShowThinking ? 'ON' : 'OFF'} (Ctrl+O)`,
            )
          }
          void opts.client
            .configPatch(
              'global',
              uiTogglePatch('showThinking', nextShowThinking),
              appState.session.repoRoot,
            )
            .catch(() => {})
          renderer.requestRender()
          return
        }
        if (key.name === 'escape' && btwOpen) {
          closeBtwPanel()
          return
        }
        if (key.name === 'escape' && isBusy()) {
          // Capture the session now: the interrupt must target the tab the user pressed Esc in.
          const sessionId = appState.session.sessionId
          appendTranscript('system', 'Interrupting active turn…')
          void opts.client.interruptTurn(sessionId, 'user pressed Esc').catch(() => {})
          return
        }
        if (key.name === 'escape' && activeAttachments().length > 0) {
          setActiveAttachments([])
          return
        }
        // Backspace in an empty prompt removes the most recently attached image.
        if (
          key.name === 'backspace' &&
          promptInput.value.length === 0 &&
          activeAttachments().length > 0
        ) {
          key.preventDefault?.()
          const pending = activeAttachments()
          setActiveAttachments(pending.slice(0, -1))
          return
        }
        const pageStep = Math.max(4, Math.floor((termHeight - 8) / 2))
        if (key.name === 'pageup' || (key.ctrl && key.name === 'u')) {
          transcriptBox.scrollBy(-pageStep)
          renderer.requestRender()
          return
        }
        if (key.name === 'pagedown' || (key.ctrl && key.name === 'd')) {
          transcriptBox.scrollBy(pageStep)
          renderer.requestRender()
          return
        }
        if (key.name === 'up') {
          const prev = tabs.active.historyNav.previous(promptInput.value, 0)
          if (prev !== null) promptInput.value = prev
        } else if (key.name === 'down') {
          const next = tabs.active.historyNav.next(promptInput.value, promptInput.value.length)
          if (next !== null) promptInput.value = next
        }
      },
    },
    {
      id: 'suggest',
      zIndex: suggestBox.zIndex || 10,
      visible: autoSuggest.isOpen && suggestBox.visible,
      onKey: (key) => {
        if (key.name === 'tab') {
          const accepted = autoSuggest.acceptSelected()
          if (accepted !== null) {
            promptInput.value = accepted
            suggestBox.visible = false
            renderer.requestRender()
          }
          return
        }
        if (key.name === 'up') {
          autoSuggest.moveSelection(-1)
          renderSuggestPopup()
          return
        }
        if (key.name === 'down') {
          autoSuggest.moveSelection(1)
          renderSuggestPopup()
          return
        }
        if (key.name === 'escape') {
          autoSuggest.dismiss()
          suggestBox.visible = false
          renderer.requestRender()
        }
      },
    },
    {
      id: 'btwPanel',
      zIndex: 15,
      visible: btwPanelBox.visible && btwFocused,
      onKey: async (key) => {
        if (key.name === 'escape') {
          closeBtwPanel()
          return
        }
        if (key.ctrl && key.name === 'b') {
          toggleBtwFocus()
          return
        }
        if (key.ctrl && key.name === 'l') {
          await redrawTerminal()
          return
        }
        const step = Math.max(4, Math.floor((termHeight - 6) / 2))
        if (key.name === 'pageup' || (key.ctrl && key.name === 'u')) {
          btwScrollBox.scrollBy(-step)
          renderer.requestRender()
          return
        }
        if (key.name === 'pagedown' || (key.ctrl && key.name === 'd')) {
          btwScrollBox.scrollBy(step)
          renderer.requestRender()
          return
        }
      },
    },
    {
      id: 'subagentInspect',
      zIndex: subagentInspectBox.zIndex || 20,
      visible: subagentInspectBox.visible && Boolean(subagentInspectCtrl),
      onKey: (key) => {
        if (!subagentInspectCtrl) return
        const step = Math.max(4, Math.floor((termHeight - 6) / 2))
        if (key.name === 'escape' || key.name === 'backspace') {
          // Non-destructive: return to the parent view; the subagent keeps running.
          // closeSubagentInspectView() refocuses the prompt synchronously; stop this same
          // keypress (e.g. Backspace) from also editing the restored prompt draft.
          ;(key as { preventDefault?: () => void }).preventDefault?.()
          closeSubagentInspectView()
          return
        }
        if (key.name === 'x' && !key.ctrl) {
          if (subagentInspectCtrl.requestInterrupt()) {
            refreshChrome()
            void opts.client
              .interruptSubagent(
                appState.session.sessionId,
                subagentInspectCtrl.summary.sessionId,
                'user pressed x in subagent view',
              )
              .catch(() => {})
          }
          return
        }
        if (key.name === 'pageup' || (key.ctrl && key.name === 'u')) {
          subagentInspectScroll.scrollBy(-step)
          renderer.requestRender()
          return
        }
        if (key.name === 'pagedown' || (key.ctrl && key.name === 'd')) {
          subagentInspectScroll.scrollBy(step)
          renderer.requestRender()
          return
        }
        if (key.name === 'up') {
          subagentInspectScroll.scrollBy(-1)
          renderer.requestRender()
          return
        }
        if (key.name === 'down') {
          subagentInspectScroll.scrollBy(1)
          renderer.requestRender()
        }
      },
    },
    {
      id: 'settings',
      zIndex: settingsModalBox.zIndex,
      visible: settingsModalBox.visible && Boolean(settingsCtrl),
      onKey: async (key) => {
        if (!settingsCtrl) return
        if (key.name === 'escape' || (key.ctrl && (key.name === ',' || key.sequence === ','))) {
          await closeSettingsModal(true)
          return
        }
        if (key.ctrl && key.name === 'm') {
          openModelPickerModal(true)
          return
        }
        const data = getModalViewData()
        const { innerWidth, innerHeight } = settingsModalMetrics()
        const maxVisibleRows = settingsCtrl.effectiveMaxVisibleRows(data, innerWidth, innerHeight)
        const rows = settingsCtrl.getRows(data)
        settingsCtrl.ensureSelectionVisible(rows.length, maxVisibleRows)
        if (key.name === 'tab') {
          settingsCtrl.nextTab(1)
          refreshChrome()
          return
        }
        if (key.sequence && ['1', '2', '3', '4', '5'].includes(key.sequence)) {
          const tabs = ['appearance', 'models', 'security', 'skills', 'session'] as const
          settingsCtrl.selectTab(tabs[Number(key.sequence) - 1])
          refreshChrome()
          return
        }
        if (key.name === 'up') {
          settingsCtrl.moveSelection(-1, rows.length, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          settingsCtrl.moveSelection(1, rows.length, maxVisibleRows)
          refreshChrome()
          return
        }
        const selectedRow = settingsCtrl.getSelectedRow(data, maxVisibleRows)
        if (!selectedRow) return

        if (selectedRow.id === 'theme' && (key.name === 'left' || key.name === 'right')) {
          const nextTheme = settingsCtrl.cycleThemePreview(key.name === 'right' ? 1 : -1)
          const theme = await resolveEffectiveTheme({
            ui: { ...activeUiPrefs, theme: nextTheme },
            cliThemeOverride: opts.cliThemeOverride,
          })
          applyTheme(theme)
          modalStatusMsg = `Previewing "${nextTheme}" — press Enter to save`
          refreshChrome()
          return
        }

        const selectedToggle = findUiToggle(selectedRow.id)
        if (selectedToggle && (key.name === 'left' || key.name === 'right')) {
          // ←/→ explicitly sets OFF/ON (→ = ON) so every toggle reads like a switch.
          const next = key.name === 'right'
          if (next !== activeUiPrefs[selectedToggle.key]) await setUiToggle(selectedToggle, next)
          refreshChrome()
          return
        }

        if (selectedRow.id === 'maxToolCalls' && (key.name === 'left' || key.name === 'right')) {
          const next = cycleMaxToolCalls(activeMaxToolCalls, key.name === 'right' ? 1 : -1)
          await opts.client.configPatch(
            'global',
            { preferences: { maxToolCalls: next } },
            appState.session.repoRoot,
          )
          activeMaxToolCalls = next
          modalStatusMsg =
            next === -1 ? 'Max tool calls set to unlimited (-1)' : `Max tool calls set to ${next}`
          refreshChrome()
          return
        }

        if (key.name === 'return' || key.name === 'enter' || key.name === 'space') {
          if (selectedRow.id === 'openModelPicker') {
            openModelPickerModal(true)
            return
          } else if (selectedRow.id === 'theme') {
            await opts.client.configPatch(
              'global',
              { preferences: { ui: { theme: settingsCtrl.previewTheme } } },
              appState.session.repoRoot,
            )
            activeUiPrefs = { ...activeUiPrefs, theme: settingsCtrl.previewTheme }
            modalStatusMsg = `Saved theme "${settingsCtrl.previewTheme}"`
          } else if (selectedToggle) {
            await setUiToggle(selectedToggle, !activeUiPrefs[selectedToggle.key])
          } else if (selectedRow.id === 'thinkingLevel') {
            const levels = ['off', 'low', 'medium', 'high'] as const
            const next = levels[(levels.indexOf(activeThinking) + 1) % levels.length]
            await opts.client.configPatch(
              'global',
              { preferences: { thinkingLevel: next } },
              appState.session.repoRoot,
            )
            activeThinking = next
            modalStatusMsg = `Thinking level set to "${next}"`
          } else if (selectedRow.id === 'maxToolCalls') {
            const next = cycleMaxToolCalls(activeMaxToolCalls, 1)
            await opts.client.configPatch(
              'global',
              { preferences: { maxToolCalls: next } },
              appState.session.repoRoot,
            )
            activeMaxToolCalls = next
            modalStatusMsg =
              next === -1 ? 'Max tool calls set to unlimited (-1)' : `Max tool calls set to ${next}`
          } else if (selectedRow.id === 'classifierMode') {
            const modes = ['off', 'shadow', 'enforce'] as const
            const next = modes[(modes.indexOf(activeClassifierMode) + 1) % modes.length]
            await opts.client.configPatch(
              'global',
              { rootServices: { classifierMode: next } },
              appState.session.repoRoot,
            )
            activeClassifierMode = next
            modalStatusMsg = `Classifier mode set to "${next}"`
          } else if (selectedRow.id.startsWith('approve:')) {
            const skillId = selectedRow.id.slice('approve:'.length)
            // Ignore repeat Enter presses while this skill's approval round-trip is in flight.
            if (skillApprovalsInFlight.has(skillId)) return
            // Bind to the tab the approval was made in. `appState` follows whichever tab is on
            // screen, so reading it after the awaits below could target a different session.
            const tab = tabs.active
            const sessionId = tab.session.sessionId
            const epoch = tab.epoch
            const stillOwned = () => tabs.has(tab) && tab.epoch === epoch
            // Keep the Settings dialog open: the approval dialog (higher zIndex) stacks on top of
            // it, and once answered the user lands back on the Skills tab to approve the next one.
            skillApprovalsInFlight.add(skillId)
            modalStatusMsg = `Requesting approval for "${skillId}"…`
            refreshChrome()
            void opts.client
              .slash(sessionId, `/approve ${skillId}`)
              .then(async (res) => {
                if (!stillOwned()) return
                if (res.output) appendToTab(tab, { role: 'system', text: res.output })
                const [nextState, nextSkills] = await Promise.all([
                  opts.client.getSession(sessionId),
                  opts.client.listSkills(sessionId, false),
                ])
                if (!stillOwned()) return
                tab.session = nextState
                tab.activeSkills = nextState.approvedSkills
                tab.pendingSkills = nextSkills.pending
                if (settingsCtrl && settingsModalBox.visible) {
                  const approved = nextState.approvedSkills.some((s) => s.id === skillId)
                  modalStatusMsg = approved
                    ? `Approved skill "${skillId}"`
                    : `Skill "${skillId}" was not approved`
                }
              })
              .catch((err) => {
                if (!stillOwned()) return
                appendToTab(tab, {
                  role: 'error',
                  text: `Approve error: ${(err as Error).message}`,
                })
                if (settingsCtrl && settingsModalBox.visible) {
                  modalStatusMsg = `Approve error: ${(err as Error).message}`
                }
              })
              .finally(() => {
                skillApprovalsInFlight.delete(skillId)
                refreshChrome()
                renderer.requestRender()
              })
            return
          }
          refreshChrome()
        }
      },
    },
    {
      id: 'approval',
      zIndex: approvalModalBox.zIndex,
      visible: approvalModalBox.visible && Boolean(currentApproval()),
      onKey: async (key) => {
        // Approvals are per tab: only the approval of the tab on screen can be answered here.
        const tab = tabs.active
        const current = tab.approvals[0]
        if (!current) return
        const lower = (key.sequence ?? key.name ?? '').toLowerCase()
        let decision: 'allow-once' | 'allow-session' | 'deny-once' | null = null
        if (lower === 'y') decision = 'allow-once'
        else if (lower === 's') decision = 'allow-session'
        else if (lower === 'n' || key.name === 'escape') decision = 'deny-once'

        // Swallow y/s/n typed for the prompt in the moment the dialog appeared.
        if (decision && !approvalGuard.accepts(key.name === 'escape' ? 'escape' : 'letter')) {
          return
        }
        if (decision) {
          const epoch = tab.epoch
          tab.approvals = tab.approvals.filter((a) => a.approvalId !== current.approvalId)
          if (tab === tabs.active) syncModalsToActiveTab()
          try {
            await opts.client.respondApproval(current.approvalId, decision)
          } catch (err) {
            if (tabs.has(tab) && tab.epoch === epoch) {
              if (isStaleApprovalError(err)) {
                // Approval already timed out or was resolved on the daemon — keep the modal closed.
                appendToTab(tab, {
                  role: 'system',
                  text: `Approval ${current.approvalId} already expired or was resolved.`,
                })
              } else {
                if (!tab.approvals.some((a) => a.approvalId === current.approvalId)) {
                  tab.approvals.unshift(current)
                }
                appendToTab(tab, {
                  role: 'error',
                  text: `Failed to send approval ${current.approvalId} (retry in dialog): ${(err as Error).message}`,
                })
              }
              if (tab === tabs.active) syncModalsToActiveTab()
              refreshChrome()
              renderer.requestRender()
            }
            return
          }
          appendToTab(tab, { role: 'system', text: `Approval ${current.approvalId}: ${decision}` })
          refreshChrome()
          renderer.requestRender()
        }
      },
    },
    {
      id: 'question',
      zIndex: questionModalBox.zIndex,
      visible: questionModalBox.visible && Boolean(questionCtrl),
      onKey: async (key) => {
        if (!questionCtrl) return
        if (questionCtrl.otherInputActive) {
          if (key.name === 'escape') {
            questionCtrl.otherInputActive = false
            questionOtherInput.blur()
            refreshChrome()
            renderer.requestRender()
          }
          return
        }
        if (key.name === 'escape') {
          await finishQuestionModal(questionCtrl.cancel())
          return
        }
        if (key.name === 'up') {
          questionCtrl.moveSelection(-1)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          questionCtrl.moveSelection(1)
          refreshChrome()
          return
        }
        if (key.sequence && /^[1-9]$/.test(key.sequence)) {
          if (questionCtrl.selectByNumber(Number(key.sequence))) {
            refreshChrome()
          }
          return
        }
        if (key.name === 'space' && questionCtrl.multiSelect) {
          const { focusOtherInput } = questionCtrl.toggleCurrentMultiSelect()
          refreshChrome()
          if (focusOtherInput) {
            questionOtherInput.focus()
          }
          renderer.requestRender()
          return
        }
        if (key.name === 'return' || key.name === 'enter') {
          const res = questionCtrl.confirmSelection()
          if (res.action === 'focus_other_input') {
            refreshChrome()
            questionOtherInput.focus()
            renderer.requestRender()
          } else if (res.action === 'submit') {
            await finishQuestionModal(res.submission)
          } else {
            refreshChrome()
          }
        }
      },
    },
    {
      id: 'modelPicker',
      zIndex: modelPickerBox.zIndex,
      visible: modelPickerBox.visible && Boolean(modelPickerCtrl),
      onKey: async (key) => {
        if (!modelPickerCtrl) return
        const innerWidth = Math.max(44, Math.floor(termWidth * 0.8) - 6)
        const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
        const maxVisibleRows = modelPickerCtrl.effectiveMaxVisibleRows(
          innerWidth,
          baseMaxVisibleRows,
        )
        if (key.name === 'escape') {
          closeModelPickerModal()
          return
        }
        if (key.name === 'up') {
          modelPickerCtrl.moveSelection(-1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          modelPickerCtrl.moveSelection(1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'tab') {
          modelPickerCtrl.cycleProviderFilter(key.shift ? -1 : 1)
          refreshChrome()
          return
        }
        if (key.ctrl && key.name === 't') {
          modelPickerCtrl.cycleConfigScope(1)
          refreshChrome()
          return
        }
        if (key.ctrl && key.name === 'r') {
          const targetProvider =
            modelPickerCtrl.providerFilter === 'all' ? undefined : modelPickerCtrl.providerFilter
          await loadLiveModelsIntoPicker(targetProvider)
        }
      },
    },
    {
      id: 'sessions',
      zIndex: sessionsModalBox.zIndex,
      visible: sessionsModalBox.visible && Boolean(sessionsCtrl),
      onKey: async (key) => {
        if (!sessionsCtrl) return
        const innerWidth = Math.max(48, Math.floor(termWidth * 0.84) - 4)
        const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
        const maxVisibleRows = sessionsCtrl.effectiveMaxVisibleRows(innerWidth, baseMaxVisibleRows)
        if (key.name === 'escape') {
          closeSessionsModal()
          return
        }
        if (key.name === 'up') {
          sessionsCtrl.moveSelection(-1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          sessionsCtrl.moveSelection(1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.ctrl && key.name === 'n') {
          const originatingTab = tabs.active
          closeSessionsModal()
          await startNewSession(originatingTab).catch((err) => {
            appendToTab(originatingTab, { role: 'error', text: (err as Error).message })
          })
        }
      },
    },
    {
      id: 'agents',
      zIndex: agentsModalBox.zIndex,
      visible: agentsModalBox.visible && Boolean(agentsCtrl),
      onKey: async (key) => {
        if (!agentsCtrl) return
        const innerWidth = Math.max(48, Math.floor(termWidth * 0.84) - 4)
        const baseMaxVisibleRows = Math.max(5, Math.floor(termHeight * 0.74) - 8)
        const maxVisibleRows = agentsCtrl.effectiveMaxVisibleRows(innerWidth, baseMaxVisibleRows)
        if (key.name === 'escape') {
          closeAgentsModal()
          return
        }
        if (key.name === 'up') {
          agentsCtrl.moveSelection(-1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          agentsCtrl.moveSelection(1, maxVisibleRows)
          refreshChrome()
          return
        }
        if (key.name === 'return' || key.name === 'enter') {
          const selected = agentsCtrl.getSelected()
          if (selected) {
            await openSubagentInspectView(selected.sessionId)
          }
          return
        }
        if ((key.sequence ?? key.name)?.toLowerCase() === 'd') {
          const selected = agentsCtrl.getSelected()
          if (selected) {
            try {
              const res = await opts.client.cleanupSubagent(
                appState.session.sessionId,
                selected.sessionId,
              )
              agentsCtrl.statusMessage = res.warning
                ? res.warning
                : res.cleaned
                  ? `Cleaned up worktree for ${selected.sessionId}.`
                  : `Worktree for ${selected.sessionId} already cleaned.`
            } catch (err) {
              agentsCtrl.statusMessage = (err as Error).message
            }
            refreshChrome()
          }
        }
      },
    },
    {
      id: 'apiKey',
      zIndex: apiKeyModalBox.zIndex,
      visible: apiKeyModalBox.visible && Boolean(apiKeyCtrl),
      onKey: (key) => {
        if (key.name === 'escape') {
          closeApiKeyModal()
        }
      },
    },
    {
      id: 'tooSmall',
      zIndex: tooSmallOverlay.zIndex,
      visible: tooSmallOverlay.visible,
      onKey: () => {
        // Frontmost resize gate absorbs all non-Ctrl+C keys
      },
    },
  ]

  const isFrontmostLayer = (id: string): boolean => resolveFrontmostLayer(getUiLayers())?.id === id

  // Global (non per-tab) overlays that should swallow tab shortcuts while open. Approval and
  // question dialogs are per tab, so switching away from a tab that waits on the user is fine.
  const tabShortcutsBlocked = (): boolean => {
    const front = resolveFrontmostLayer(getUiLayers())
    if (!front) return false
    if (front.id === 'approval' || front.id === 'question') {
      return Boolean(questionCtrl?.otherInputActive)
    }
    return front.id !== 'mainWorkspace' && front.id !== 'suggest' && front.id !== 'btwPanel'
  }

  type TuiKeyPress = UiKeyEvent & {
    meta?: boolean
    option?: boolean
    super?: boolean
    preventDefault?: () => void
  }

  // /edit lifecycle flags (declared before the keypress handler, which consults them).
  let externalEditorOpen = false
  let externalEditorResuming = false

  renderer.keyInput.on('keypress', async (key: TuiKeyPress) => {
    // Ctrl+C copies active text selection if present; otherwise exits cleanly
    if (key.ctrl && key.name === 'c') {
      // While /edit hands the terminal to $EDITOR, Ctrl+C belongs to the editor; never exit
      // Kreeya (and lose the draft) because of a stray keypress that slipped through.
      if (externalEditorOpen || externalEditorResuming) return
      if (renderer.hasSelection) {
        const copied = await copyCurrentSelection(true)
        if (copied) return
      }
      shutdownTui()
      return
    }

    // Ctrl+V / Cmd+V with the prompt in front (main workspace or its suggestion popup):
    // paste clipboard images (or clipboard text). This must run before the focused input
    // sees the key so it doesn't insert a literal "v".
    if ((key.ctrl || key.super) && !key.shift && key.name === 'v') {
      if (externalEditorOpen || externalEditorResuming) return
      const front = resolveFrontmostLayer(getUiLayers())
      if (front && (front.id === 'mainWorkspace' || front.id === 'suggest')) {
        key.preventDefault?.()
        void pasteFromClipboard()
        return
      }
    }

    const action = matchTabShortcut(key)
    if (action && !tabShortcutsBlocked()) {
      // This global listener runs before the focused input; keep the input from also acting.
      key.preventDefault?.()
      const run =
        action.kind === 'new'
          ? openNewTab()
          : action.kind === 'close'
            ? closeActiveTab()
            : action.kind === 'cycle'
              ? cycleTab(action.delta)
              : switchTab(action.index)
      await run.catch((err) => appendTranscript('error', (err as Error).message))
      return
    }

    // ALL keys are strictly routed ONLY to the frontmost visible component (largest z-index)
    const frontmost = resolveFrontmostLayer(getUiLayers())
    if (frontmost) {
      await frontmost.onKey(key)
    }
  })

  const executePrompt = async (
    tab: TuiTabRuntime,
    text: string,
    attachments: PendingAttachment[] = [],
  ) => {
    if (!tabs.has(tab)) return
    const epoch = tab.epoch
    if (tab.metadataReady) {
      await tab.metadataReady.catch(() => {})
      if (!tabs.has(tab) || tab.epoch !== epoch || shuttingDown) return
    }
    const sessionId = tab.session.sessionId
    if (!isNoEchoSlashCommand(text)) {
      appendToTab(tab, { role: 'user', text: formatUserMessageDisplay(text, attachments) })
    }
    tab.busy = true
    tab.turnStartedAt = Date.now()
    tab.loaderPhase = 'thinking'
    tab.stream = { kind: null, turn: null, entry: null, textStreamed: false }
    if (tab === tabs.active) startLoader()
    refreshChrome()
    // True while the result still belongs to this tab's current session.
    const stillOwned = () => tabs.has(tab) && tab.epoch === epoch
    let res: Awaited<ReturnType<typeof dispatchCliInput>> | null = null
    try {
      res = await dispatchCliInput(
        opts.client,
        sessionId,
        text,
        tab.pendingSkills,
        pendingAttachmentsForIpc(attachments),
      )
      if (!stillOwned()) return
      if (res.state) tab.session = res.state
      if (res.activeSkills) tab.activeSkills = res.activeSkills
      if (res.pendingSkills) tab.pendingSkills = res.pendingSkills
      const onScreen = tab === tabs.active
      if (res.shouldRedraw) {
        if (onScreen) await redrawTerminal()
      } else if (res.startNewSession) {
        // Must run after the busy flag is cleared; handled below.
      } else if (res.openModal) {
        // Interactive dialogs only make sense on the tab the user is looking at.
        if (onScreen) {
          if (res.showOutputWithModal && res.output) {
            appendToTab(tab, { role: 'assistant', text: res.output })
          }
          if (res.openModal === 'settings') openSettingsModal()
          else if (res.openModal === 'models') openModelPickerModal(false)
          else if (res.openModal === 'sessions') await openSessionsModal(tab)
          else if (res.openModal === 'agents') await openAgentsModal(tab)
        }
      } else if (res.output) {
        // Avoid duplicating assistant text if it was already rendered live via stream_delta
        if (!tab.stream.textStreamed) {
          appendToTab(tab, { role: 'assistant', text: res.output })
        }
      }
    } catch (err) {
      if (stillOwned()) {
        const errCode = (err as Error & { code?: string })?.code
        // If the active model rejected the image(s), keep the pending attachments so the user
        // can switch to a vision-capable model (Ctrl+M) without having to re-paste them.
        if (
          errCode === 'UNSUPPORTED_MODEL' &&
          attachments.length > 0 &&
          (tab.pendingAttachments?.length ?? 0) === 0
        ) {
          tab.pendingAttachments = [...attachments]
          if (tab === tabs.active) syncAttachmentBar()
        }
        appendToTab(tab, { role: 'error', text: (err as Error).message })
      }
    } finally {
      if (stillOwned()) {
        // Finalize streaming Markdown block so trailing syntax/fences/tables flush cleanly
        finalizeStream(tab)
        tab.stream.textStreamed = false
        tab.busy = false
      }
      if (tab === tabs.active) syncLoaderToActiveTab()
      refreshChrome()
    }

    if (res?.shouldExit) {
      shutdownTui()
      return
    }
    if (shuttingDown || !stillOwned()) return
    if (res?.startNewSession) {
      tab.queue = []
      await startNewSession(tab).catch((err) =>
        appendToTab(tab, { role: 'error', text: (err as Error).message }),
      )
      return
    }
    const next = tab.queue.shift()
    if (next !== undefined) void executePrompt(tab, next.text, next.attachments)
  }

  // /edit: hand the terminal to $VISUAL/$EDITOR for a long, multi-line prompt, then submit it.
  const openExternalEditor = async (initialText: string) => {
    if (externalEditorOpen || externalEditorResuming || shuttingDown) return
    // Guard before awaiting suspend() so another Enter cannot start a concurrent editor
    // lifecycle or submit text while the terminal is being released.
    externalEditorOpen = true
    let result: ExternalEditorResult
    renderer.clearSelection()
    try {
      await renderer.suspend()
    } catch (err) {
      externalEditorOpen = false
      appendTranscript('error', `Could not release the terminal for the editor: ${(err as Error).message}`)
      return
    }
    // Close our /dev/tty fd (or detach process.stdin as fallback) so Kreeya has zero open
    // readers on the TTY while $EDITOR owns the terminal.
    ttyInput?.stop()
    const reattachStdin = ttyInput ? () => {} : detachStdin(process.stdin)
    try {
      result = await editInExternalEditor({ initialText })
    } catch (err) {
      result = { status: 'failed', editor: resolveEditorCommand(), message: (err as Error).message }
    } finally {
      if (!ttyInput) discardBufferedStdin(process.stdin)
      // Clear any stale draft and re-enable Enter before resuming input so keystrokes typed
      // while renderer.resume() is completing are neither erased nor ignored.
      promptInput.value = ''
      externalEditorOpen = false
      externalEditorResuming = true
      let resumeErr: unknown = null
      try {
        if (!shuttingDown) {
          await renderer.resume()
        }
      } catch (err) {
        resumeErr = err
      } finally {
        if (!shuttingDown) {
          ttyInput?.start()
          reattachStdin()
        }
        externalEditorResuming = false
      }
      if (!shuttingDown) {
        if (resumeErr) {
          appendTranscript('error', `Could not resume terminal after editor: ${(resumeErr as Error).message}`)
        }
        applyTerminalTitle()
        termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
        termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
        renderer.resize(termWidth, termHeight)
        applyTheme(activeTheme)
        promptInput.focus()
        refreshChrome()
        renderer.requestRender()
      }
    }
    if (shuttingDown) return
    if (result.status === 'failed') {
      appendTranscript('error', `${result.message}\nSet $VISUAL or $EDITOR (e.g. export EDITOR="code --wait").`)
      return
    }
    if (result.status === 'empty') {
      appendTranscript('system', 'Editor closed with an empty prompt; nothing sent.')
      return
    }
    await submitPrompt(result.text)
  }

  promptInput.on(InputRenderableEvents.ENTER, async (submitted: string) => {
    // Keystrokes meant for the external editor must never be submitted as prompts.
    if (externalEditorOpen) return
    const front = resolveFrontmostLayer(getUiLayers())
    if (front && front.id !== 'mainWorkspace' && front.id !== 'suggest') return
    const text = (submitted ?? promptInput.value).trim()
    // An image-only prompt (just a pasted screenshot) is still a prompt.
    if (!text && activeAttachments().length === 0) return
    promptInput.value = ''
    tabs.setDraft('')
    autoSuggest.reset()
    suggestBox.visible = false

    const editMatch = /^\/edit(?:\s+([\s\S]*))?$/.exec(text)
    if (editMatch) {
      await openExternalEditor(editMatch[1] ?? '')
      return
    }

    await submitPrompt(text)
  })

  async function submitPrompt(text: string) {
    const btwMatch = /^\/btw(?:\s+([\s\S]*))?$/.exec(text)
    if (btwMatch) {
      await openBtwPanel(btwMatch[1]?.trim() ?? '')
      return
    }

    if (
      text &&
      !text.startsWith('/login ') &&
      !/sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}/.test(text)
    ) {
      const activeTab = tabs.active
      const entry: HistoryEntry = {
        id: `local_${Date.now()}`,
        prompt: text,
        sessionId: activeTab.session.sessionId,
        repoRoot: activeTab.session.repoRoot,
        ts: new Date().toISOString(),
      }
      activeTab.historyNav.push(entry)
      activeTab.history.push(entry)
    }

    if (text === '/redraw') {
      await redrawTerminal()
      return
    }
    if (text === '/agents') {
      await openAgentsModal()
      return
    }
    if (text === '/quit' || text === '/exit') {
      shutdownTui()
      return
    }
    // First-run UX: if no model is selected yet and user types a chat prompt, hold the prompt
    // across the Model Picker / API Key modals and run it automatically once setup completes
    // (or restore it into the input buffer if the user cancels with Esc).
    if (activeModel === 'default' && !text.startsWith('/') && !text.startsWith('!')) {
      pendingPromptAfterModelSetup = { tab: tabs.active, text }
      appendTranscript(
        'system',
        'Select a provider & model first (opening /models)... Your prompt will run automatically once configured.',
      )
      openModelPickerModal(false)
      return
    }

    const tab = tabs.active
    // Pending images ride along with the prompt that is being sent/queued; slash commands
    // leave them attached so the composition isn't lost.
    const attachments = text.startsWith('/') ? [] : takeAttachments(tab)
    if (tab.busy) {
      tab.queue.push({ text, attachments })
      const label = formatUserMessageDisplay(text, attachments).replace(/\s+/g, ' ').trim()
      const preview = label.length > 64 ? `${label.slice(0, 61)}…` : label
      appendToTab(tab, { role: 'system', text: `Queued (#${tab.queue.length}): ${preview}` })
      renderLoaderFrame()
      refreshChrome()
      return
    }

    await executePrompt(tab, text, attachments)
  }

  promptInput.focus()
  refreshChrome()
  renderer.requestRender()
  await exitPromise
  // OpenTUI closes its native session asynchronously after destroy(); pop the saved title
  // only once the alternate screen has been torn down so the sequence can't interleave.
  await new Promise((resolve) => setTimeout(resolve, 30))
  restoreTerminalTitle()
}
