import {
  BoxRenderable,
  createCliRenderer,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
} from '@opentui/core'
import {
  ApprovedSkillPin,
  DaemonPushEvent,
  PendingSkillSummary,
  SessionState,
  UiPreferencesSchema,
} from '@kreeya/protocol'
import { dispatchCliInput } from './commands.js'
import { KreeyaIpcClient } from './ipc-client.js'
import { AutoSuggestEngine } from './tui/auto-suggest.js'
import { HistoryEntry, PromptHistoryNavigator } from './tui/history-navigator.js'
import {
  ApprovalModalData,
  formatResponsiveFooterBar,
  formatResponsiveTopBar,
  isBelowMinSize,
  renderApprovalModalContent,
  renderTooSmallScreen,
  renderWelcomeEmptyState,
} from './tui/layout.js'
import { SettingsModalController, SettingsModalViewData } from './tui/settings-modal.js'
import { KreeyaTheme, resolveEffectiveTheme } from './tui/theme.js'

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
    left.push(`tokens: ${inStr} in / ${outStr} out ($${params.usage.costUsd.toFixed(2)})`)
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
}

export async function launchKreeyaTui(opts: LaunchTuiOptions): Promise<void> {
  const initialSkills = await opts.client.listSkills(opts.session.sessionId, true).catch(() => ({
    active: opts.session.approvedSkills,
    pending: [] as PendingSkillSummary[],
  }))
  const initialHistory: HistoryEntry[] = await opts.client
    .listHistory({ sessionId: opts.session.sessionId, repoRoot: opts.session.repoRoot })
    .catch(() => [])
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

  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
  })

  let termWidth = process.stdout.columns ?? renderer.terminalWidth ?? 100
  let termHeight = process.stdout.rows ?? renderer.terminalHeight ?? 30
  let busy = false
  let pendingApproval: ApprovalModalData | null = null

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

  // Full-width scrollable transcript
  const transcriptBox = new ScrollBoxRenderable(renderer, {
    id: 'kreeya-transcript',
    flexGrow: 1,
    width: '100%',
    paddingLeft: 1,
    paddingRight: 1,
    paddingTop: 1,
  })

  // Inline auto-suggest popup (hidden until suggestions are active)
  const suggestBox = new BoxRenderable(renderer, {
    id: 'kreeya-suggest-box',
    width: '100%',
    maxHeight: 8,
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
    placeholder: 'Ask kreeya, run !cmd, or type / for commands...',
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
  rootContainer.add(transcriptBox)
  rootContainer.add(suggestBox)
  rootContainer.add(inputBox)
  rootContainer.add(footerBar)
  rootContainer.add(settingsModalBox)
  rootContainer.add(approvalModalBox)
  rootContainer.add(tooSmallOverlay)
  renderer.root.add(rootContainer)

  let settingsCtrl: SettingsModalController | null = null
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
    if (settingsCtrl && settingsModalBox.visible) {
      const innerWidth = Math.max(40, Math.floor(termWidth * 0.84) - 6)
      settingsModalText.content = settingsCtrl.renderContent(getModalViewData(), innerWidth)
    }
    if (pendingApproval) {
      approvalModalBox.visible = true
      const innerWidth = Math.max(36, Math.floor(termWidth * 0.76) - 6)
      approvalModalText.content = renderApprovalModalContent(pendingApproval, innerWidth)
    } else {
      approvalModalBox.visible = false
    }
  }

  const refreshSuggestions = () => {
    autoSuggest.update(promptInput.value, {
      pendingSkills: appState.pendingSkills,
      history: initialHistory,
    })
    suggestBox.visible = autoSuggest.isOpen && !settingsModalBox.visible
    suggestText.content = autoSuggest.formatPopup()
  }

  const applyTheme = (theme: KreeyaTheme) => {
    activeTheme = theme
    rootContainer.backgroundColor = theme.colors.bg
    topBar.backgroundColor = theme.colors.surface
    headerText.fg = theme.colors.accent
    suggestBox.borderColor = theme.colors.border
    suggestBox.backgroundColor = theme.colors.surface
    suggestText.fg = theme.colors.textMuted
    inputBox.borderColor = theme.colors.borderFocused
    footerBar.backgroundColor = theme.colors.surface
    footerText.fg = theme.colors.textMuted
    settingsModalBox.borderColor = theme.colors.accent
    settingsModalBox.backgroundColor = theme.colors.surface
    settingsModalText.fg = theme.colors.text
    approvalModalBox.borderColor = theme.colors.warning
    approvalModalBox.backgroundColor = theme.colors.surface
    approvalModalText.fg = theme.colors.text
    tooSmallOverlay.backgroundColor = theme.colors.bg
    tooSmallText.fg = theme.colors.warning
    welcomeEntry.fg = theme.colors.textMuted
  }

  const openSettingsModal = () => {
    settingsCtrl = new SettingsModalController(activeUiPrefs.theme, activeModel)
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

  let entrySeq = 0
  const appendTranscript = (role: 'system' | 'user' | 'assistant' | 'error', text: string) => {
    if (welcomeEntry.visible) {
      welcomeEntry.visible = false
    }
    appState.transcript.push({ role, text })
    const colorMap = {
      system: activeTheme.colors.accent,
      user: activeTheme.colors.userPrompt,
      assistant: activeTheme.colors.assistantText,
      error: activeTheme.colors.danger,
    } as const
    const prefixMap = {
      system: '● ',
      user: '❯ ',
      assistant: '',
      error: '✗ ',
    } as const
    const item = new TextRenderable(renderer, {
      id: `transcript-entry-${++entrySeq}`,
      content: `${prefixMap[role]}${text}\n`,
      fg: colorMap[role],
    })
    transcriptBox.add(item)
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

  const attached = await opts.client
    .attach(opts.session.sessionId, (ev: DaemonPushEvent) => {
      if (ev.event === 'ui_state_sync') {
        applyUiStateSync(ev)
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
      } else if (ev.event === 'control_alert') {
        appendTranscript('error', `[${ev.level}] ${ev.reason}`)
      }
    })
    .catch(() => null)

  if (attached?.initialSync.event === 'ui_state_sync') {
    applyUiStateSync(attached.initialSync)
    if (attached.initialSync.pendingApprovals.length > 0) {
      const first = attached.initialSync.pendingApprovals[0]
      pendingApproval = {
        approvalId: first.approvalId,
        tool: first.tool,
        command: first.command,
        reason: first.reason,
      }
      refreshChrome()
    }
  }

  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  promptInput.on(InputRenderableEvents.INPUT, () => {
    refreshSuggestions()
  })

  renderer.keyInput.on(
    'keypress',
    async (key: { name?: string; ctrl?: boolean; sequence?: string }) => {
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

        if (selectedRow.id === 'provider' && (key.name === 'left' || key.name === 'right')) {
          const p = settingsCtrl.cycleProvider(key.name === 'right' ? 1 : -1)
          modalStatusMsg = `Provider: ${p} (${settingsCtrl.getModelsForSelectedProvider().length} models)`
          refreshChrome()
          return
        }

        if (selectedRow.id === 'modelPicker' && (key.name === 'left' || key.name === 'right')) {
          const m = settingsCtrl.cycleModel(key.name === 'right' ? 1 : -1)
          modalStatusMsg = `Selected "${m}" — press Enter to write to ${settingsCtrl.modelConfigScope} config.json`
          refreshChrome()
          return
        }

        if (selectedRow.id === 'modelConfigScope' && (key.name === 'left' || key.name === 'right')) {
          const sc = settingsCtrl.cycleModelConfigScope(key.name === 'right' ? 1 : -1)
          modalStatusMsg = `Target config scope: ${sc}`
          refreshChrome()
          return
        }

        if (key.name === 'return' || key.name === 'enter' || key.name === 'space') {
          if (selectedRow.id === 'theme') {
            await opts.client.configPatch(
              'global',
              { preferences: { ui: { theme: settingsCtrl.previewTheme } } },
              appState.session.repoRoot,
            )
            activeUiPrefs = { ...activeUiPrefs, theme: settingsCtrl.previewTheme }
            modalStatusMsg = `Saved theme "${settingsCtrl.previewTheme}"`
          } else if (selectedRow.id === 'modelPicker') {
            const picked = settingsCtrl.getSelectedModel()
            const res = await opts.client.configPatch(
              settingsCtrl.modelConfigScope,
              { preferences: { model: picked } },
              appState.session.repoRoot,
            )
            activeModel = picked
            modalStatusMsg = `Saved "${picked}" to ${res.writtenPath ?? `${settingsCtrl.modelConfigScope} config.json`}`
          } else if (selectedRow.id === 'loadModels') {
            modalStatusMsg = `Loading models for ${settingsCtrl.selectedProvider}...`
            refreshChrome()
            const res = await opts.client.listModels(settingsCtrl.selectedProvider, true)
            const cat = res.catalogs[0]
            if (cat && cat.models.length > 0) {
              settingsCtrl.setProviderModels(
                settingsCtrl.selectedProvider,
                cat.models.map((m) => m.id),
              )
              modalStatusMsg = cat.error
                ? cat.error
                : `Loaded ${cat.models.length} ${cat.source} models for ${settingsCtrl.selectedProvider}`
            }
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
          suggestText.content = autoSuggest.formatPopup()
          return
        }
        if (key.name === 'down') {
          autoSuggest.moveSelection(1)
          suggestText.content = autoSuggest.formatPopup()
          return
        }
        if (key.name === 'escape') {
          autoSuggest.dismiss()
          suggestBox.visible = false
          return
        }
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

  promptInput.on(InputRenderableEvents.ENTER, async (submitted: string) => {
    const text = (submitted ?? promptInput.value).trim()
    if (!text || busy) return
    promptInput.value = ''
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

    appendTranscript('user', text)
    busy = true
    refreshChrome()
    try {
      const res = await dispatchCliInput(
        opts.client,
        appState.session.sessionId,
        text,
        appState.pendingSkills,
      )
      if (res.state) appState.session = res.state
      if (res.activeSkills) appState.activeSkills = res.activeSkills
      if (res.pendingSkills) appState.pendingSkills = res.pendingSkills
      if (res.shouldRedraw) {
        await redrawTerminal()
      } else if (res.openModal === 'settings') {
        openSettingsModal()
      } else if (res.output) {
        appendTranscript('assistant', res.output)
      }
      if (res.shouldExit) {
        process.stdout.off('resize', onStdoutResize)
        if (resizeTimer) clearTimeout(resizeTimer)
        attached?.detach()
        renderer.destroy()
        resolveExit?.()
      }
    } catch (err) {
      appendTranscript('error', (err as Error).message)
    } finally {
      busy = false
      refreshChrome()
    }
  })

  promptInput.focus()
  await exitPromise
}
