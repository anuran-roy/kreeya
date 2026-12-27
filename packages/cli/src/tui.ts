import {
  BoxRenderable,
  createCliRenderer,
  DiffRenderable,
  InputRenderable,
  InputRenderableEvents,
  MarkdownRenderable,
  Renderable,
  ScrollBoxRenderable,
  SyntaxStyle,
  TextRenderable,
} from '@opentui/core'
import {
  ApprovedSkillPin,
  DaemonPushEvent,
  PendingSkillSummary,
  SessionState,
  UiPreferencesSchema,
} from '@kreeya/protocol'
import { dispatchCliInput } from './commands'
import { KreeyaIpcClient } from './ipc-client'
import { ApiKeyModalController } from './tui/api-key-modal'
import { AutoSuggestEngine } from './tui/auto-suggest'
import { HistoryEntry, PromptHistoryNavigator } from './tui/history-navigator'
import {
  ApprovalModalData,
  formatResponsiveFooterBar,
  formatResponsiveTopBar,
  formatUsdCost,
  isBelowMinSize,
  renderApprovalModalContent,
  renderTooSmallScreen,
  renderWelcomeEmptyState,
} from './tui/layout'
import {
  buildColoredDiffStyledText,
  buildCompactDiffPreview,
  createDiffRenderable,
  createMarkdownSyntaxStyle,
  createStreamingMarkdownRenderable,
  isUnifiedDiff,
} from './tui/markdown-diff'
import { ModelPickerController } from './tui/model-picker-modal'
import { QuestionModalController, QuestionSubmission } from './tui/question-modal'
import { SessionsModalController } from './tui/sessions-modal'
import { SettingsModalController, SettingsModalViewData } from './tui/settings-modal'
import { KreeyaTheme, resolveEffectiveTheme } from './tui/theme'
import { setTerminalTitle, TuiTabData, TuiTabSnapshot, TuiTabsController } from './tui/tui-tabs'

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
  transcript: Array<{ role: 'system' | 'user' | 'assistant' | 'error'; text: string }>
}

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatHeaderSummary(
  state: SessionState,
  activeCount: number,
  pendingCount: number,
  opts?: { netBlocked?: boolean; classifierMode?: string },
): string {
  const parts = [
    'kreeya',
    `session:${state.sessionId}`,
    opts?.netBlocked === false ? 'nono:allow-domains' : 'nono:block-net',
    `cls:${opts?.classifierMode ?? 'enforce'}`,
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
  initialTranscript?: Array<{ role: 'user' | 'assistant'; text: string }>
  tamperedSkills?: string[]
  onSessionChange?: (sessionId: string) => void
  onExit?: (sessionId: string) => void
}

export async function launchKreeyaTui(opts: LaunchTuiOptions): Promise<void> {
  const initialSkills = await opts.client.listSkills(opts.session.sessionId, true).catch(() => ({
    active: opts.session.approvedSkills,
    pending: [] as PendingSkillSummary[],
  }))
  const initialHistory: HistoryEntry[] = await opts.client
    .listHistory({ sessionId: opts.session.sessionId, repoRoot: opts.session.repoRoot })
    .catch(() => [])
  let workspaceFiles: string[] = (
    await opts.client.listFiles(opts.session.sessionId).catch(() => ({ files: [] }))
  ).files
  const historyNav = new PromptHistoryNavigator(initialHistory)
  const autoSuggest = new AutoSuggestEngine()

  let activeUiPrefs = UiPreferencesSchema.parse({})
  let activeModel = 'default'
  let activeThinking: 'off' | 'low' | 'medium' | 'high' = 'off'
  let activeClassifierMode: 'off' | 'shadow' | 'enforce' = 'enforce'
  let activeNetBlocked = true
  let activeUsage: TokenUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
  }

  let activeTheme: KreeyaTheme = await resolveEffectiveTheme({
    ui: activeUiPrefs,
    cliThemeOverride: opts.cliThemeOverride,
  })

  const appState: TuiAppState = {
    session: opts.session,
    activeSkills: initialSkills.active,
    pendingSkills: initialSkills.pending,
    transcript: [],
  }

  const tabs = new TuiTabsController({
    id: 'tab-1',
    session: opts.session,
    transcript: [],
    draft: '',
  })

  // Keep the terminal tab/window title as "kreeya" rather than the runtime ("bun").
  setTerminalTitle()

  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    onDestroy: () => {
      opts.onExit?.(appState.session.sessionId)
      resolveExit?.()
    },
  })

  let activeSyntaxStyle: SyntaxStyle = createMarkdownSyntaxStyle(renderer.nativeScene, activeTheme)

  let termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
  let termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
  let busy = false
  const busyTabs = new Set<string>()
  let pendingApproval: ApprovalModalData | null = null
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
      { netBlocked: activeNetBlocked, classifierMode: activeClassifierMode },
    ),
    fg: activeTheme.colors.accent,
  })
  topBar.add(headerText)

  // 1-line session tab strip (hidden when only one tab is open)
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
  const promptInput = new InputRenderable(renderer, {
    id: 'kreeya-prompt-input',
    width: '100%',
    placeholder: 'Ask kreeya, @file, !cmd, or / for commands...',
  })
  inputBox.add(promptInput)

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
      usage: activeUsage,
    }),
    fg: activeTheme.colors.textMuted,
  })
  footerBar.add(footerText)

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

  rootContainer.add(topBar)
  rootContainer.add(tabBar)
  rootContainer.add(transcriptBox)
  rootContainer.add(loaderBar)
  rootContainer.add(suggestBox)
  rootContainer.add(inputBox)
  rootContainer.add(footerBar)
  rootContainer.add(settingsModalBox)
  rootContainer.add(modelPickerBox)
  rootContainer.add(sessionsModalBox)
  rootContainer.add(apiKeyModalBox)
  rootContainer.add(approvalModalBox)
  rootContainer.add(questionModalBox)
  rootContainer.add(tooSmallOverlay)
  renderer.root.add(rootContainer)

  let settingsCtrl: SettingsModalController | null = null
  let modelPickerCtrl: ModelPickerController | null = null
  let sessionsCtrl: SessionsModalController | null = null
  let apiKeyCtrl: ApiKeyModalController | null = null
  let questionCtrl: QuestionModalController | null = null
  let modalStatusMsg = ''

  const getModalViewData = (): SettingsModalViewData => ({
    session: appState.session,
    ui: activeUiPrefs,
    model: activeModel,
    thinkingLevel: activeThinking,
    classifierMode: activeClassifierMode,
    netBlocked: activeNetBlocked,
    activeSkills: appState.activeSkills,
    pendingSkills: appState.pendingSkills,
    statusMessage: modalStatusMsg || undefined,
  })

  const refreshChrome = () => {
    const tooSmall = isBelowMinSize(termWidth, termHeight)
    tooSmallOverlay.visible = tooSmall
    if (tooSmall) {
      tooSmallText.content = renderTooSmallScreen(termWidth, termHeight)
      return
    }

    headerText.content = formatResponsiveTopBar({
      sessionId: appState.session.sessionId,
      status: appState.session.status,
      netBlocked: activeNetBlocked,
      classifierMode: activeClassifierMode,
      activeSkillsCount: appState.activeSkills.length,
      pendingSkillsCount: appState.pendingSkills.length,
      busy,
      width: termWidth,
    })
    footerText.content = formatResponsiveFooterBar({
      model: activeModel,
      showTokenCounter: activeUiPrefs.showTokenCounter,
      usage: activeUsage,
      busy,
      width: termWidth,
    })
    tabBar.visible = tabs.count > 1
    if (tabBar.visible) {
      const busyIndices = tabs
        .list()
        .map((tab, idx) => (busyTabs.has(tab.id) ? idx : -1))
        .filter((idx) => idx >= 0)
      tabBarText.content = tabs.renderBar({
        width: termWidth,
        activeIndex: tabs.activeIdx,
        busyIndices,
      })
    }
    if (settingsCtrl && settingsModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.84) - 6)
      settingsModalText.content = settingsCtrl.renderContent(getModalViewData(), innerWidth)
    }
    if (modelPickerCtrl && modelPickerBox.visible) {
      const innerWidth = Math.max(44, Math.floor(termWidth * 0.8) - 6)
      const maxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
      modelPickerText.content = modelPickerCtrl.renderBody({
        activeModel,
        configuredProviders,
        innerWidth,
        maxVisibleRows,
      })
    }
    if (sessionsCtrl && sessionsModalBox.visible) {
      const innerWidth = Math.max(48, Math.floor(termWidth * 0.84) - 4)
      const maxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
      sessionsModalText.content = sessionsCtrl.renderContent(innerWidth, maxVisibleRows)
    }
    if (apiKeyCtrl && apiKeyModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.72) - 6)
      apiKeyHeaderText.content = apiKeyCtrl.renderHeader(innerWidth)
      apiKeyFooterText.content = apiKeyCtrl.renderFooter(innerWidth)
    }
    if (pendingApproval) {
      approvalModalBox.visible = true
      const innerWidth = Math.max(36, Math.floor(termWidth * 0.76) - 6)
      approvalModalText.content = renderApprovalModalContent(pendingApproval, innerWidth)
    } else {
      approvalModalBox.visible = false
    }
    if (questionCtrl && questionModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.76) - 6)
      questionHeaderText.content = questionCtrl.renderHeader(innerWidth)
      questionOtherBox.visible = questionCtrl.otherInputActive
      questionFooterText.content = questionCtrl.renderFooter(innerWidth)
    }
    renderer.requestRender()
  }

  const getSuggestMaxVisible = () => Math.max(6, Math.min(12, Math.floor(termHeight * 0.4) - 2))

  const renderSuggestPopup = () => {
    const maxVisible = getSuggestMaxVisible()
    const popup = autoSuggest.formatPopup(maxVisible)
    const lineCount = popup ? popup.split('\n').length : 0
    suggestBox.height = Math.max(3, Math.min(16, lineCount + 2))
    suggestText.content = popup
    suggestBox.visible = autoSuggest.isOpen && !settingsModalBox.visible
    renderer.requestRender()
  }

  const refreshSuggestions = () => {
    autoSuggest.update(promptInput.value, {
      pendingSkills: appState.pendingSkills,
      workspaceFiles,
      history: initialHistory,
    })
    renderSuggestPopup()
  }

  const applyTheme = (theme: KreeyaTheme) => {
    activeTheme = theme
    activeSyntaxStyle = createMarkdownSyntaxStyle(renderer.nativeScene, theme)
    for (const node of transcriptNodes) {
      if (node instanceof MarkdownRenderable || node instanceof DiffRenderable) {
        node.syntaxStyle = activeSyntaxStyle
      }
    }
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
    targetProvider?: 'openrouter' | 'openai' | 'anthropic' | 'google-studio' | 'google-vertex' | 'bedrock',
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

  const openModelPickerModal = (fromSettings: boolean) => {
    modelPickerCtrl = new ModelPickerController({
      activeModel,
      openedFromSettings: fromSettings,
    })
    modelSearchInput.value = ''
    suggestBox.visible = false
    modelPickerBox.visible = true
    promptInput.blur()
    modelSearchInput.focus()
    refreshChrome()
    renderer.requestRender()
    // Automatically fetch full live /models catalogs in the background on open
    void loadLiveModelsIntoPicker(undefined)
  }

  const closeModelPickerModal = () => {
    const returnToSettings = Boolean(modelPickerCtrl?.openedFromSettings && settingsModalBox.visible)
    modelPickerCtrl = null
    modelPickerBox.visible = false
    modelSearchInput.blur()
    if (!returnToSettings) {
      promptInput.focus()
    }
    refreshChrome()
    renderer.requestRender()
  }

  const openQuestionModal = (spec: {
    questionId: string
    question: string
    options: string[]
    multiSelect: boolean
  }) => {
    questionCtrl = new QuestionModalController(spec)
    questionOtherInput.value = ''
    questionOtherBox.visible = false
    questionModalBox.visible = true
    suggestBox.visible = false
    promptInput.blur()
    refreshChrome()
    renderer.requestRender()
  }

  const finishQuestionModal = async (submission: QuestionSubmission) => {
    questionCtrl = null
    questionOtherInput.value = ''
    questionOtherInput.blur()
    questionOtherBox.visible = false
    questionModalBox.visible = false
    promptInput.focus()
    await opts.client.respondQuestion(submission).catch(() => {})
    const summary = submission.cancelled
      ? 'Question cancelled.'
      : submission.customText
        ? `Answered: ${submission.customText}`
        : `Selected: ${submission.selectedOptions.join(', ')}`
    appendTranscript('system', summary)
    refreshChrome()
    renderer.requestRender()
  }

  const openApiKeyModal = (params: {
    provider: ApiKeyModalController['provider']
    pendingModelId: string
    configScope: 'nearest' | 'repo' | 'global'
  }) => {
    apiKeyCtrl = new ApiKeyModalController(params)
    apiKeyInput.value = ''
    apiKeyModalBox.visible = true
    modelSearchInput.blur()
    promptInput.blur()
    apiKeyInput.focus()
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
      closeModelPickerModal()
    }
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
    closeModelPickerModal()
  }

  const openSettingsModal = () => {
    settingsCtrl = new SettingsModalController(activeUiPrefs.theme)
    modalStatusMsg = ''
    suggestBox.visible = false
    settingsModalBox.visible = true
    promptInput.blur()
    refreshChrome()
    renderer.requestRender()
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
    setTerminalTitle()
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
      setTerminalTitle()
      termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
      termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
      refreshChrome()
      renderer.requestRender()
    }, 50)
  }
  process.stdout.on('resize', onStdoutResize)

  let entrySeq = 0
  const transcriptNodes: Renderable[] = []
  const thinkingNodes: TextRenderable[] = []
  const diffEntries: Array<{
    header: TextRenderable
    tool: 'edit_file' | 'write_file'
    filePath: string
    addedLines: number
    removedLines: number
    previewNode: Renderable | null
    fullNode: Renderable
    truncated: boolean
  }> = []
  const queuedMessages: string[] = []
  const appendTranscript = (
    role: 'system' | 'user' | 'assistant' | 'error',
    text: string,
    optsRender?: { streaming?: boolean },
  ): Renderable => {
    if (welcomeEntry.visible) {
      welcomeEntry.visible = false
    }
    const snapshot: TuiTabSnapshot = { role, text }
    appState.transcript.push(snapshot)
    tabs.appendTranscript(snapshot)

    if (role === 'assistant') {
      const id = `transcript-entry-${++entrySeq}`
      const node: Renderable =
        !optsRender?.streaming && isUnifiedDiff(text)
          ? createDiffRenderable(renderer, id, text, activeTheme, activeSyntaxStyle)
          : createStreamingMarkdownRenderable({
              renderer,
              id,
              content: text,
              streaming: Boolean(optsRender?.streaming),
              theme: activeTheme,
              syntaxStyle: activeSyntaxStyle,
            })
      transcriptNodes.push(node)
      transcriptBox.add(node)
      renderer.requestRender()
      return node
    }

    const colorMap = {
      system: activeTheme.colors.accent,
      user: activeTheme.colors.userPrompt,
      error: activeTheme.colors.danger,
    } as const
    const prefixMap = {
      system: '● ',
      user: '❯ ',
      error: '✗ ',
    } as const
    const item = new TextRenderable(renderer, {
      id: `transcript-entry-${++entrySeq}`,
      width: '100%',
      flexShrink: 0,
      content: `${prefixMap[role]}${text}\n`,
      fg: colorMap[role],
    })
    transcriptNodes.push(item)
    transcriptBox.add(item)
    renderer.requestRender()
    return item
  }

  const clearRenderedTranscript = () => {
    for (const node of transcriptNodes.splice(0)) {
      transcriptBox.remove(node)
    }
    thinkingNodes.length = 0
    diffEntries.length = 0
    queuedMessages.length = 0
    streamingTurn = null
    streamingBuffer = ''
    streamingNode = null
    thinkingTurn = null
    thinkingBuffer = ''
    thinkingNode = null
    lastStreamKind = null
    hasStreamedTextThisTurn = false
    welcomeEntry.content = renderWelcomeEmptyState({
      sessionId: appState.session.sessionId,
      model: activeModel,
      worktreePath: appState.session.worktreePath,
      pendingSkillsCount: appState.pendingSkills.length,
    })
    welcomeEntry.visible = true
    renderer.requestRender()
  }

  const clearTranscript = () => {
    clearRenderedTranscript()
    appState.transcript = []
    tabs.clearTranscript()
  }

  const applyUiStateSync = (ev: Extract<DaemonPushEvent, { event: 'ui_state_sync' }>) => {
    const prefs = ev.preferences as Record<string, unknown>
    if (typeof prefs.model === 'string') activeModel = prefs.model
    if (
      prefs.thinkingLevel === 'off' ||
      prefs.thinkingLevel === 'low' ||
      prefs.thinkingLevel === 'medium' ||
      prefs.thinkingLevel === 'high'
    ) {
      activeThinking = prefs.thinkingLevel
    }
    if (prefs.ui && typeof prefs.ui === 'object') {
      activeUiPrefs = UiPreferencesSchema.parse(prefs.ui)
      void resolveEffectiveTheme({
        ui: activeUiPrefs,
        cliThemeOverride: opts.cliThemeOverride,
      }).then((theme) => {
        applyTheme(theme)
        refreshChrome()
      })
    }
    activeNetBlocked = ev.securitySummary.netBlocked
    if (
      ev.securitySummary.classifierMode === 'off' ||
      ev.securitySummary.classifierMode === 'shadow' ||
      ev.securitySummary.classifierMode === 'enforce'
    ) {
      activeClassifierMode = ev.securitySummary.classifierMode
    }
    if (ev.usage) {
      activeUsage = ev.usage
    }
    refreshChrome()
  }

  const initialBanner = appState.transcript.splice(0)
  for (const initial of initialBanner) {
    appendTranscript(initial.role, initial.text)
  }

  if (opts.initialTranscript && opts.initialTranscript.length > 0) {
    appendTranscript(
      'system',
      `Resumed session ${opts.session.sessionId} (${opts.initialTranscript.length} prior messages).`,
    )
    for (const msg of opts.initialTranscript) {
      appendTranscript(msg.role, msg.text)
    }
  }
  if (opts.tamperedSkills && opts.tamperedSkills.length > 0) {
    appendTranscript(
      'error',
      `Revoked tampered skills on resume: ${opts.tamperedSkills.join(', ')} (re-inspect via /skills).`,
    )
  }

  const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const reducedMotion = process.env.REDUCED_MOTION === '1' || process.env.NO_COLOR === '1'
  let loaderTimer: NodeJS.Timeout | null = null
  let loaderFrame = 0
  let loaderStartedAt = 0
  let loaderPhase: 'thinking' | 'reasoning' | 'streaming' = 'thinking'

  const renderLoaderFrame = () => {
    const elapsedSec = ((Date.now() - loaderStartedAt) / 1000).toFixed(1)
    const icon = reducedMotion ? '⋯' : SPINNER_FRAMES[loaderFrame % SPINNER_FRAMES.length]
    const label =
      loaderPhase === 'streaming'
        ? 'Kreeya is streaming'
        : loaderPhase === 'reasoning'
          ? 'Kreeya is reasoning'
          : 'Kreeya is thinking'
    const queueNote = queuedMessages.length > 0 ? `  ·  ${queuedMessages.length} queued` : ''
    loaderText.content = `${icon} ${label}… (${elapsedSec}s)${queueNote}  ·  Esc interrupt · Ctrl+O thinking:${activeUiPrefs.showThinking ? 'on' : 'off'}`
    renderer.requestRender()
  }

  const startLoader = () => {
    loaderStartedAt = Date.now()
    loaderFrame = 0
    loaderPhase = 'thinking'
    loaderBar.visible = true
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

  let streamingTurn: number | null = null
  let streamingBuffer = ''
  let streamingNode: MarkdownRenderable | null = null
  let thinkingTurn: number | null = null
  let thinkingBuffer = ''
  let thinkingNode: TextRenderable | null = null
  let lastStreamKind: 'thinking' | 'text' | null = null
  let hasStreamedTextThisTurn = false

  let attached: { detach: () => void } | null = null

  const handleDaemonPush = (ev: DaemonPushEvent) => {
    if (ev.event === 'ui_state_sync') {
      applyUiStateSync(ev)
    } else if (ev.event === 'stream_delta' && ev.kind === 'thinking') {
      loaderPhase = 'reasoning'
      if (lastStreamKind !== 'thinking' || thinkingTurn !== ev.turn || !thinkingNode) {
        // Finalize any open text block before starting a new interleaved thinking block
        if (streamingNode) {
          streamingNode.streaming = false
          streamingNode.content = streamingBuffer
          streamingNode = null
          streamingBuffer = ''
        }
        thinkingTurn = ev.turn
        thinkingBuffer = ev.text
        lastStreamKind = 'thinking'
        if (welcomeEntry.visible) welcomeEntry.visible = false
        thinkingNode = new TextRenderable(renderer, {
          id: `transcript-thinking-${++entrySeq}`,
          width: '100%',
          flexShrink: 0,
          content: `┄ thinking ┄\n${thinkingBuffer}\n`,
          fg: activeTheme.colors.thinkingText,
          visible: activeUiPrefs.showThinking,
        })
        transcriptNodes.push(thinkingNode)
        thinkingNodes.push(thinkingNode)
        transcriptBox.add(thinkingNode)
      } else {
        thinkingBuffer += ev.text
        thinkingNode.content = `┄ thinking ┄\n${thinkingBuffer}\n`
        thinkingNode.visible = activeUiPrefs.showThinking
      }
      renderer.requestRender()
    } else if (ev.event === 'stream_delta' && ev.kind === 'text') {
      loaderPhase = 'streaming'
      hasStreamedTextThisTurn = true
      if (lastStreamKind !== 'text' || streamingTurn !== ev.turn || !streamingNode) {
        // Close the current thinking block so subsequent thinking starts a new interleaved block below
        thinkingNode = null
        thinkingBuffer = ''
        streamingTurn = ev.turn
        streamingBuffer = ev.text
        lastStreamKind = 'text'
        streamingNode = appendTranscript('assistant', streamingBuffer, {
          streaming: true,
        }) as MarkdownRenderable
      } else {
        streamingBuffer += ev.text
        streamingNode.content = streamingBuffer
        renderer.requestRender()
      }
    } else if (ev.event === 'tool_diff') {
      // Finalize any open streaming/thinking block so the diff interleaves chronologically
      if (streamingNode) {
        streamingNode.streaming = false
        streamingNode.content = streamingBuffer
        streamingNode = null
        streamingBuffer = ''
      }
      thinkingNode = null
      thinkingBuffer = ''
      lastStreamKind = null
      if (welcomeEntry.visible) welcomeEntry.visible = false

      const { preview, truncated } = buildCompactDiffPreview(ev.diff, 10)
      const expanded = activeUiPrefs.showThinking || !truncated
      const hint = truncated
        ? expanded
          ? ' · Ctrl+O collapse diff'
          : ' · Ctrl+O expand full diff'
        : ''
      const header = new TextRenderable(renderer, {
        id: `transcript-diff-header-${++entrySeq}`,
        width: '100%',
        flexShrink: 0,
        content: `✎ ${ev.tool} ${ev.filePath} (+${ev.addedLines} -${ev.removedLines})${hint}`,
        fg: activeTheme.colors.accent,
      })
      const fullNode = createDiffRenderable(
        renderer,
        `transcript-diff-full-${++entrySeq}`,
        ev.diff,
        activeTheme,
        activeSyntaxStyle,
      )
      fullNode.visible = expanded

      let previewNode: Renderable | null = null
      if (truncated) {
        previewNode = new TextRenderable(renderer, {
          id: `transcript-diff-preview-${++entrySeq}`,
          width: '100%',
          flexShrink: 0,
          content: buildColoredDiffStyledText(preview, activeTheme),
          visible: !expanded,
        })
      }

      transcriptNodes.push(header)
      transcriptBox.add(header)
      if (previewNode) {
        transcriptNodes.push(previewNode)
        transcriptBox.add(previewNode)
      }
      transcriptNodes.push(fullNode)
      transcriptBox.add(fullNode)
      diffEntries.push({
        header,
        tool: ev.tool,
        filePath: ev.filePath,
        addedLines: ev.addedLines,
        removedLines: ev.removedLines,
        previewNode,
        fullNode,
        truncated,
      })
      renderer.requestRender()
    } else if (ev.event === 'ui_config_updated') {
      activeUiPrefs = UiPreferencesSchema.parse(ev.ui)
      void resolveEffectiveTheme({
        ui: activeUiPrefs,
        cliThemeOverride: opts.cliThemeOverride,
      }).then((theme) => {
        applyTheme(theme)
        refreshChrome()
      })
    } else if (ev.event === 'approval_request') {
      pendingApproval = {
        approvalId: ev.approvalId,
        tool: ev.tool,
        command: ev.command,
        reason: ev.reason,
      }
      promptInput.blur()
      refreshChrome()
      renderer.requestRender()
    } else if (ev.event === 'question_request') {
      openQuestionModal({
        questionId: ev.questionId,
        question: ev.question,
        options: ev.options,
        multiSelect: ev.multiSelect,
      })
    } else if (ev.event === 'control_alert') {
      appendTranscript('error', `[${ev.level}] ${ev.reason}`)
    }
  }

  const attachToSession = async (sessionId: string) => {
    attached?.detach()
    attached = null
    const conn = await opts.client.attach(sessionId, handleDaemonPush).catch(() => null)
    attached = conn
    if (conn?.initialSync.event === 'ui_state_sync') {
      applyUiStateSync(conn.initialSync)
      if (conn.initialSync.pendingApprovals.length > 0) {
        const first = conn.initialSync.pendingApprovals[0]
        pendingApproval = {
          approvalId: first.approvalId,
          tool: first.tool,
          command: first.command,
          reason: first.reason,
        }
        refreshChrome()
      } else if (conn.initialSync.pendingQuestions.length > 0) {
        openQuestionModal(conn.initialSync.pendingQuestions[0])
      }
    }
  }

  const switchToSession = async (
    nextState: SessionState,
    transcript?: Array<{ role: 'user' | 'assistant'; text: string }>,
    tamperedSkills?: string[],
    bannerText?: string,
  ) => {
    appState.session = nextState
    tabs.setSession(nextState)
    opts.onSessionChange?.(nextState.sessionId)
    const skills = await opts.client.listSkills(nextState.sessionId, true).catch(() => ({
      active: nextState.approvedSkills,
      pending: [] as PendingSkillSummary[],
    }))
    appState.activeSkills = skills.active
    appState.pendingSkills = skills.pending
    workspaceFiles = (
      await opts.client.listFiles(nextState.sessionId).catch(() => ({ files: [] }))
    ).files
    activeUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
    }
    clearTranscript()
    await attachToSession(nextState.sessionId)
    if (bannerText) {
      appendTranscript('system', bannerText)
    }
    if (transcript && transcript.length > 0) {
      for (const msg of transcript) {
        appendTranscript(msg.role, msg.text)
      }
    }
    if (tamperedSkills && tamperedSkills.length > 0) {
      appendTranscript(
        'error',
        `Revoked tampered skills on resume: ${tamperedSkills.join(', ')} (re-inspect via /skills).`,
      )
    }
    refreshChrome()
    renderer.requestRender()
  }

  const startNewSession = async () => {
    const created = await opts.client.createSession(appState.session.repoRoot)
    tabs.active.draft = promptInput.value
    tabs.setSession(created)
    await switchToSession(
      created,
      undefined,
      undefined,
      `Started new session ${created.sessionId}.`,
    )
  }

  const closeSessionsModal = () => {
    sessionsModalBox.visible = false
    sessionsCtrl = null
    sessionsSearchInput.blur()
    promptInput.focus()
    refreshChrome()
    renderer.requestRender()
  }

  const openSessionsModal = async () => {
    const listed = await opts.client
      .listSavedSessions({ repoRoot: appState.session.repoRoot, limit: 50 })
      .catch(() => ({ sessionsDir: '~/.kreeya/sessions', sessions: [] }))
    sessionsCtrl = new SessionsModalController({
      sessions: listed.sessions,
      currentSessionId: appState.session.sessionId,
      sessionsDir: listed.sessionsDir,
    })
    sessionsSearchInput.value = ''
    sessionsModalBox.visible = true
    suggestBox.visible = false
    promptInput.blur()
    sessionsSearchInput.focus()
    refreshChrome()
    renderer.requestRender()
  }

  const commitSessionPickerSelection = async () => {
    if (!sessionsCtrl) return
    const selected = sessionsCtrl.getSelectedEntry()
    if (!selected) {
      sessionsCtrl.statusMessage = 'No matching session selected.'
      refreshChrome()
      return
    }
    if (selected.sessionId === appState.session.sessionId) {
      closeSessionsModal()
      appendTranscript('system', `Already in session ${selected.sessionId}.`)
      return
    }
    try {
      const resumed = await opts.client.resumeSession(
        selected.sessionId,
        appState.session.repoRoot,
      )
      closeSessionsModal()
      await switchToSession(
        resumed.state,
        resumed.transcript,
        resumed.tamperedSkills,
        `Resumed session ${resumed.state.sessionId} (${resumed.transcript.length} prior messages).`,
      )
    } catch (err) {
      if (sessionsCtrl) {
        sessionsCtrl.statusMessage = `Resume failed: ${(err as Error).message}`
        refreshChrome()
      }
    }
  }

  await attachToSession(opts.session.sessionId)

  const restoreActiveTabView = async (data: TuiTabData) => {
    appState.session = data.session
    const skills = await opts.client.listSkills(data.session.sessionId, true).catch(() => ({
      active: data.session.approvedSkills,
      pending: [] as PendingSkillSummary[],
    }))
    appState.activeSkills = skills.active
    appState.pendingSkills = skills.pending
    workspaceFiles = (
      await opts.client.listFiles(data.session.sessionId).catch(() => ({ files: [] }))
    ).files

    clearRenderedTranscript()
    appState.transcript = []
    promptInput.value = data.draft
    autoSuggest.reset()
    suggestBox.visible = false

    await attachToSession(data.session.sessionId)
    for (const entry of data.transcript) {
      appendTranscript(entry.role, entry.text)
    }
    welcomeEntry.visible = appState.transcript.length === 0
    if (welcomeEntry.visible) {
      welcomeEntry.content = renderWelcomeEmptyState({
        sessionId: appState.session.sessionId,
        model: activeModel,
        worktreePath: appState.session.worktreePath,
        pendingSkillsCount: appState.pendingSkills.length,
      })
    }
    refreshChrome()
    renderer.requestRender()
  }

  const openNewTab = async () => {
    const created = await opts.client.createSession(appState.session.repoRoot)
    tabs.add(
      {
        session: created,
        transcript: [],
        draft: '',
      },
      promptInput.value,
    )
    await restoreActiveTabView(tabs.active)
    appendTranscript('system', `Opened tab ${tabs.activeIdx + 1} · ${created.sessionId}.`)
  }

  const switchTab = async (index: number) => {
    if (index < 0 || index >= tabs.count || index === tabs.activeIdx) return
    tabs.active.draft = promptInput.value
    tabs.setActiveIndex(index)
    await restoreActiveTabView(tabs.active)
  }

  const cycleTab = async (delta: 1 | -1) => {
    tabs.active.draft = promptInput.value
    tabs.cycle(delta)
    await restoreActiveTabView(tabs.active)
  }

  const closeActiveTab = async () => {
    if (tabs.count <= 1) {
      appendTranscript('system', 'Cannot close the last tab.')
      return
    }
    const closed = tabs.close()
    if (!closed) return
    busyTabs.delete(closed.removed.id)
    await restoreActiveTabView(closed.active)
    appendTranscript('system', `Closed tab · ${closed.removed.session.sessionId}.`)
  }

  let shuttingDown = false
  const shutdownTui = () => {
    if (shuttingDown) return
    shuttingDown = true
    stopLoader()
    process.stdout.off('resize', onStdoutResize)
    if (resizeTimer) clearTimeout(resizeTimer)
    attached?.detach()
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
    if (!modelPickerCtrl || !modelPickerBox.visible) return
    void commitModelPickerSelection()
  })

  sessionsSearchInput.on(InputRenderableEvents.INPUT, () => {
    if (!sessionsCtrl || !sessionsModalBox.visible) return
    sessionsCtrl.setQuery(sessionsSearchInput.value)
    refreshChrome()
  })

  sessionsSearchInput.on(InputRenderableEvents.ENTER, () => {
    if (!sessionsCtrl || !sessionsModalBox.visible) return
    void commitSessionPickerSelection()
  })

  apiKeyInput.on(InputRenderableEvents.ENTER, () => {
    if (!apiKeyCtrl || !apiKeyModalBox.visible) return
    void submitApiKeyModal()
  })

  questionOtherInput.on(InputRenderableEvents.ENTER, () => {
    if (!questionCtrl || !questionModalBox.visible || !questionCtrl.otherInputActive) return
    const res = questionCtrl.submitOtherText(questionOtherInput.value)
    if (res.action === 'submit') {
      void finishQuestionModal(res.submission)
    } else {
      refreshChrome()
      renderer.requestRender()
    }
  })

  renderer.keyInput.on(
    'keypress',
    async (key: { name?: string; ctrl?: boolean; shift?: boolean; alt?: boolean; sequence?: string }) => {
      // Ctrl+C exits cleanly after restoring the main terminal screen so the resume banner is visible
      if (key.ctrl && key.name === 'c') {
        shutdownTui()
        return
      }

      // Tab management (Ctrl+T new, Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+W close, Alt+1..9 jump)
      const anyModalOpen =
        apiKeyModalBox.visible ||
        questionModalBox.visible ||
        Boolean(pendingApproval) ||
        modelPickerBox.visible ||
        sessionsModalBox.visible ||
        settingsModalBox.visible
      if (!anyModalOpen && key.ctrl && key.name === 't') {
        await openNewTab().catch((err) => appendTranscript('error', (err as Error).message))
        return
      }
      if (!anyModalOpen && key.ctrl && key.name === 'w') {
        await closeActiveTab().catch((err) => appendTranscript('error', (err as Error).message))
        return
      }
      if (!anyModalOpen && key.ctrl && key.name === 'tab') {
        await cycleTab(key.shift ? -1 : 1).catch((err) =>
          appendTranscript('error', (err as Error).message),
        )
        return
      }
      if (!anyModalOpen && key.alt && key.sequence && /^[1-9]$/.test(key.sequence)) {
        await switchTab(Number(key.sequence) - 1).catch((err) =>
          appendTranscript('error', (err as Error).message),
        )
        return
      }

      // Nested API Key Dialog (zIndex 130)
      if (apiKeyModalBox.visible && apiKeyCtrl) {
        if (key.name === 'escape') {
          closeApiKeyModal()
        }
        return
      }

      // AI Question Dialog with "Other…" textbox (zIndex 115)
      if (questionModalBox.visible && questionCtrl) {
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
          return
        }
        return
      }

      // Approval Modal takes top keyboard priority
      if (pendingApproval) {
        const lower = (key.sequence ?? key.name ?? '').toLowerCase()
        let decision: 'allow-once' | 'allow-session' | 'deny-once' | null = null
        if (lower === 'y') decision = 'allow-once'
        else if (lower === 's') decision = 'allow-session'
        else if (lower === 'n' || key.name === 'escape') decision = 'deny-once'

        if (decision) {
          const current = pendingApproval
          pendingApproval = null
          approvalModalBox.visible = false
          promptInput.focus()
          await opts.client.respondApproval(current.approvalId, decision).catch(() => {})
          appendTranscript('system', `Approval ${current.approvalId}: ${decision}`)
          refreshChrome()
          renderer.requestRender()
        }
        return
      }

      // Nested Searchable Model Picker Modal (zIndex 120)
      if (modelPickerBox.visible && modelPickerCtrl) {
        const maxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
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
          return
        }
        return
      }

      // Searchable Sessions Dialog (zIndex 120)
      if (sessionsModalBox.visible && sessionsCtrl) {
        const maxVisibleRows = Math.max(5, Math.floor(termHeight * 0.78) - 11)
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
          closeSessionsModal()
          await startNewSession().catch((err) => {
            appendTranscript('error', (err as Error).message)
          })
          return
        }
        return
      }

      // Ctrl+M: open searchable Model Picker directly
      if (key.ctrl && key.name === 'm') {
        openModelPickerModal(settingsModalBox.visible)
        return
      }

      // Ctrl+L: full terminal redraw
      if (key.ctrl && key.name === 'l') {
        await redrawTerminal()
        return
      }
      // Ctrl+,: toggle Settings Dialog
      if (key.ctrl && (key.name === ',' || key.sequence === ',')) {
        if (settingsModalBox.visible) {
          await closeSettingsModal(true)
        } else {
          openSettingsModal()
        }
        return
      }

      // Settings Dialog keyboard navigation
      if (settingsModalBox.visible && settingsCtrl) {
        const rows = settingsCtrl.getRows(getModalViewData())
        if (key.name === 'escape') {
          await closeSettingsModal(true)
          return
        }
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
          settingsCtrl.moveSelection(-1, rows.length)
          refreshChrome()
          return
        }
        if (key.name === 'down') {
          settingsCtrl.moveSelection(1, rows.length)
          refreshChrome()
          return
        }
        const selectedRow = rows[settingsCtrl.selectedIndex]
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
          } else if (selectedRow.id === 'showTokenCounter') {
            const next = !activeUiPrefs.showTokenCounter
            await opts.client.configPatch(
              'global',
              { preferences: { ui: { showTokenCounter: next } } },
              appState.session.repoRoot,
            )
            activeUiPrefs = { ...activeUiPrefs, showTokenCounter: next }
            modalStatusMsg = `Token counter ${next ? 'ON' : 'OFF'}`
          } else if (selectedRow.id === 'compactMode') {
            const next = !activeUiPrefs.compactMode
            await opts.client.configPatch(
              'global',
              { preferences: { ui: { compactMode: next } } },
              appState.session.repoRoot,
            )
            activeUiPrefs = { ...activeUiPrefs, compactMode: next }
            modalStatusMsg = `Compact mode ${next ? 'ON' : 'OFF'}`
          } else if (selectedRow.id === 'showThinking') {
            const next = !activeUiPrefs.showThinking
            await opts.client.configPatch(
              'global',
              { preferences: { ui: { showThinking: next } } },
              appState.session.repoRoot,
            )
            activeUiPrefs = { ...activeUiPrefs, showThinking: next }
            modalStatusMsg = `Show thinking ${next ? 'ON' : 'OFF'}`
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
            const pending = appState.pendingSkills.find((s) => s.id === skillId)
            if (pending) {
              const pin = await opts.client.enableSkill(
                appState.session.sessionId,
                pending.id,
                pending.sha256,
              )
              appState.activeSkills = [...appState.activeSkills, pin]
              appState.pendingSkills = appState.pendingSkills.filter((s) => s.id !== skillId)
              modalStatusMsg = `Approved skill "${skillId}"`
            }
          }
          refreshChrome()
        }
        return
      }

      // Prompt auto-suggest & history navigation
      if (autoSuggest.isOpen) {
        if (key.name === 'tab') {
          const accepted = autoSuggest.acceptSelected()
          if (accepted !== null) {
            promptInput.value = accepted
            suggestBox.visible = false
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
          return
        }
      }

      // Ctrl+O: toggle showing thinking blocks and full diffs live (and retroactively)
      if (key.ctrl && key.name === 'o') {
        const nextShowThinking = !activeUiPrefs.showThinking
        activeUiPrefs = { ...activeUiPrefs, showThinking: nextShowThinking }
        for (const node of thinkingNodes) {
          node.visible = nextShowThinking
        }
        for (const entry of diffEntries) {
          if (!entry.truncated) continue
          entry.fullNode.visible = nextShowThinking
          if (entry.previewNode) {
            entry.previewNode.visible = !nextShowThinking
          }
          const hint = nextShowThinking ? ' · Ctrl+O collapse diff' : ' · Ctrl+O expand full diff'
          entry.header.content = `✎ ${entry.tool} ${entry.filePath} (+${entry.addedLines} -${entry.removedLines})${hint}`
        }
        if (busy) {
          renderLoaderFrame()
        } else {
          appendTranscript(
            'system',
            `Thinking & full diffs: ${nextShowThinking ? 'ON' : 'OFF'} (Ctrl+O)`,
          )
        }
        void opts.client
          .configPatch(
            'global',
            { preferences: { ui: { showThinking: nextShowThinking } } },
            appState.session.repoRoot,
          )
          .catch(() => {})
        renderer.requestRender()
        return
      }

      // Esc while busy: interrupt active turn cleanly
      if (key.name === 'escape' && busy) {
        appendTranscript('system', 'Interrupting active turn…')
        void opts.client
          .interruptTurn(appState.session.sessionId, 'user pressed Esc')
          .catch(() => {})
        return
      }

      // PageUp / PageDown / Ctrl+U / Ctrl+D scroll the transcript cleanly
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
        const prev = historyNav.previous(promptInput.value, 0)
        if (prev !== null) promptInput.value = prev
      } else if (key.name === 'down') {
        const next = historyNav.next(promptInput.value, promptInput.value.length)
        if (next !== null) promptInput.value = next
      }
    },
  )

  const executePrompt = async (text: string) => {
    const targetTab = tabs.active
    appendTranscript('user', text)
    busy = true
    busyTabs.add(targetTab.id)
    startLoader()
    refreshChrome()
    try {
      const res = await dispatchCliInput(
        opts.client,
        appState.session.sessionId,
        text,
        appState.pendingSkills,
      )
      if (res.state) {
        appState.session = res.state
        tabs.setSession(res.state)
      }
      if (res.activeSkills) appState.activeSkills = res.activeSkills
      if (res.pendingSkills) appState.pendingSkills = res.pendingSkills
      if (res.shouldRedraw) {
        await redrawTerminal()
      } else if (res.startNewSession) {
        await startNewSession()
      } else if (res.openModal === 'settings') {
        openSettingsModal()
      } else if (res.openModal === 'models') {
        openModelPickerModal(false)
      } else if (res.openModal === 'sessions') {
        await openSessionsModal()
      } else if (res.output) {
        // Avoid duplicating assistant text if it was already rendered live via stream_delta
        if (!hasStreamedTextThisTurn) {
          appendTranscript('assistant', res.output)
        }
      }
      if (streamingNode) {
        // Finalize streaming Markdown block so trailing syntax/fences/tables flush cleanly
        streamingNode.streaming = false
        streamingNode.content = streamingBuffer
        renderer.requestRender()
      }
      streamingTurn = null
      streamingBuffer = ''
      streamingNode = null
      thinkingTurn = null
      thinkingBuffer = ''
      thinkingNode = null
      lastStreamKind = null
      hasStreamedTextThisTurn = false
      if (res.shouldExit) {
        shutdownTui()
      }
    } catch (err) {
      appendTranscript('error', (err as Error).message)
    } finally {
      busy = false
      busyTabs.delete(targetTab.id)
      stopLoader()
      refreshChrome()
      if (!shuttingDown && queuedMessages.length > 0) {
        const next = queuedMessages.shift()!
        void executePrompt(next)
      }
    }
  }

  promptInput.on(InputRenderableEvents.ENTER, async (submitted: string) => {
    const text = (submitted ?? promptInput.value).trim()
    if (!text) return
    promptInput.value = ''
    tabs.setDraft('')
    autoSuggest.reset()
    suggestBox.visible = false

    if (!text.startsWith('/login ') && !/sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}/.test(text)) {
      const entry: HistoryEntry = {
        id: `local_${Date.now()}`,
        prompt: text,
        sessionId: appState.session.sessionId,
        repoRoot: appState.session.repoRoot,
        ts: new Date().toISOString(),
      }
      historyNav.push(entry)
      initialHistory.push(entry)
    }

    if (text === '/redraw') {
      await redrawTerminal()
      return
    }
    if (text === '/quit' || text === '/exit') {
      shutdownTui()
      return
    }

    if (busy) {
      queuedMessages.push(text)
      const preview = text.length > 64 ? `${text.slice(0, 61)}…` : text
      appendTranscript('system', `Queued (#${queuedMessages.length}): ${preview}`)
      renderLoaderFrame()
      return
    }

    await executePrompt(text)
  })

  promptInput.focus()
  refreshChrome()
  renderer.requestRender()
  await exitPromise
}
