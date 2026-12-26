import {
  BoxRenderable,
  createCliRenderer,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
} from '@opentui/core'
import { ApprovedSkillPin, DaemonPushEvent, PendingSkillSummary, SessionState, UiPreferencesSchema } from '@kreeya/protocol'
import { dispatchCliInput, HELP_TEXT } from './commands.js'
import { KreeyaIpcClient } from './ipc-client.js'
import { PromptHistoryNavigator } from './tui/history-navigator.js'
import { KreeyaTheme, resolveEffectiveTheme } from './tui/theme.js'

export interface TuiAppState {
  session: SessionState
  activeSkills: ApprovedSkillPin[]
  pendingSkills: PendingSkillSummary[]
  transcript: Array<{ role: 'system' | 'user' | 'assistant' | 'error'; text: string }>
}

export function formatHeaderSummary(state: SessionState, activeCount: number, pendingCount: number): string {
  return [
    `kreeya`,
    `session:${state.sessionId}`,
    `gen:${state.configGeneration}`,
    `turns:${state.turnCount}`,
    `breaker:${state.breaker.consecutiveBlocks}/${state.breaker.sessionBlocks}`,
    `skills:${activeCount} active / ${pendingCount} pending`,
    `status:${state.status}`,
  ].join('  |  ')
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
    '',
    'ACTIVE SKILLS',
  ]
  if (app.activeSkills.length === 0) {
    lines.push('  (none)')
  } else {
    for (const s of app.activeSkills) {
      lines.push(`  * ${s.id} [${s.sha256.slice(0, 8)}]`)
    }
  }

  lines.push('', 'PENDING APPROVAL')
  if (app.pendingSkills.length === 0) {
    lines.push('  (none)')
  } else {
    for (const s of app.pendingSkills) {
      lines.push(`  ? ${s.id} (${s.source})`)
      lines.push(`    /approve ${s.id}`)
    }
  }

  lines.push('', 'SHORTCUTS', '  /status  /skills  /cycle', '  /reload  /help    /quit')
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
  const initialHistory = await opts.client
    .listHistory({ sessionId: opts.session.sessionId, repoRoot: opts.session.repoRoot })
    .catch(() => [])
  const historyNav = new PromptHistoryNavigator(initialHistory)

  let activeUiPrefs = UiPreferencesSchema.parse({})
  let activeTheme: KreeyaTheme = await resolveEffectiveTheme({
    ui: activeUiPrefs,
    cliThemeOverride: opts.cliThemeOverride,
  })

  const appState: TuiAppState = {
    session: opts.session,
    activeSkills: initialSkills.active,
    pendingSkills: initialSkills.pending,
    transcript: [
      {
        role: 'system',
        text: `Connected to kreeyad (${opts.client.socketPath}).\nWorktree: ${opts.session.worktreePath}\n\n${HELP_TEXT}`,
      },
    ],
  }

  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
  })

  const rootContainer = new BoxRenderable(renderer, {
    id: 'kreeya-root',
    width: '100%',
    height: '100%',
    flexDirection: 'column',
    backgroundColor: activeTheme.colors.bg,
  })

  // Header status bar
  const headerBox = new BoxRenderable(renderer, {
    id: 'kreeya-header',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.border,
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
    ),
    fg: activeTheme.colors.accent,
  })
  headerBox.add(headerText)

  // Main body: transcript (left) + sidebar (right)
  const mainRow = new BoxRenderable(renderer, {
    id: 'kreeya-main-row',
    flexDirection: 'row',
    flexGrow: 1,
    width: '100%',
    gap: 1,
  })

  const transcriptBox = new ScrollBoxRenderable(renderer, {
    id: 'kreeya-transcript',
    flexGrow: 1,
    border: true,
    borderStyle: 'single',
    borderColor: activeTheme.colors.border,
    title: 'Transcript',
    padding: 1,
  })

  const sidebarBox = new BoxRenderable(renderer, {
    id: 'kreeya-sidebar',
    width: 34,
    border: true,
    borderStyle: 'single',
    borderColor: activeTheme.colors.border,
    title: 'Harness State',
    padding: 1,
  })
  const sidebarText = new TextRenderable(renderer, {
    id: 'kreeya-sidebar-text',
    content: formatSidebarContent(appState),
    fg: activeTheme.colors.textMuted,
  })
  sidebarBox.add(sidebarText)

  mainRow.add(transcriptBox)
  mainRow.add(sidebarBox)

  // Prompt input bar
  const inputBox = new BoxRenderable(renderer, {
    id: 'kreeya-input-box',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: activeTheme.colors.borderFocused,
    title: 'Prompt (Enter to send · ↑/↓ history · /settings · /theme · Ctrl+C or /quit)',
    paddingLeft: 1,
    paddingRight: 1,
  })

  const applyTheme = (theme: KreeyaTheme) => {
    activeTheme = theme
    rootContainer.backgroundColor = theme.colors.bg
    headerBox.borderColor = theme.colors.border
    headerBox.backgroundColor = theme.colors.surface
    headerText.fg = theme.colors.accent
    transcriptBox.borderColor = theme.colors.border
    sidebarBox.borderColor = theme.colors.border
    sidebarText.fg = theme.colors.textMuted
    inputBox.borderColor = theme.colors.borderFocused
  }

  const promptInput = new InputRenderable(renderer, {
    id: 'kreeya-prompt-input',
    width: '100%',
    placeholder: 'Ask kreeya, run !cmd, or type /help...',
  })
  inputBox.add(promptInput)

  rootContainer.add(headerBox)
  rootContainer.add(mainRow)
  rootContainer.add(inputBox)
  renderer.root.add(rootContainer)

  let entrySeq = 0
  const appendTranscript = (role: 'system' | 'user' | 'assistant' | 'error', text: string) => {
    appState.transcript.push({ role, text })
    const colorMap = {
      system: activeTheme.colors.accent,
      user: activeTheme.colors.userPrompt,
      assistant: activeTheme.colors.assistantText,
      error: activeTheme.colors.danger,
    } as const
    const prefixMap = {
      system: '[system] ',
      user: '> ',
      assistant: '',
      error: '[error] ',
    } as const
    const item = new TextRenderable(renderer, {
      id: `transcript-entry-${++entrySeq}`,
      content: `${prefixMap[role]}${text}\n`,
      fg: colorMap[role],
    })
    transcriptBox.add(item)
  }

  const refreshChrome = () => {
    headerText.content = formatHeaderSummary(
      appState.session,
      appState.activeSkills.length,
      appState.pendingSkills.length,
    )
    sidebarText.content = formatSidebarContent(appState)
  }

  const initialBanner = appState.transcript.splice(0)
  for (const initial of initialBanner) {
    appendTranscript(initial.role, initial.text)
  }

  const attached = await opts.client
    .attach(opts.session.sessionId, (ev: DaemonPushEvent) => {
      if (ev.event === 'ui_config_updated') {
        activeUiPrefs = UiPreferencesSchema.parse(ev.ui)
        void resolveEffectiveTheme({
          ui: activeUiPrefs,
          cliThemeOverride: opts.cliThemeOverride,
        }).then((theme) => applyTheme(theme))
      } else if (ev.event === 'approval_request') {
        appendTranscript(
          'system',
          `[approval:${ev.approvalId}] ${ev.tool}: ${ev.command} (${ev.reason})`,
        )
      } else if (ev.event === 'control_alert') {
        appendTranscript('error', `[${ev.level}] ${ev.reason}`)
      }
    })
    .catch(() => null)

  let busy = false
  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  renderer.keyInput.on('keypress', (key: { name?: string }) => {
    if (key.name === 'up') {
      const prev = historyNav.previous(promptInput.value, 0)
      if (prev !== null) promptInput.value = prev
    } else if (key.name === 'down') {
      const next = historyNav.next(promptInput.value, promptInput.value.length)
      if (next !== null) promptInput.value = next
    }
  })

  promptInput.on(InputRenderableEvents.ENTER, async (submitted: string) => {
    const text = (submitted ?? promptInput.value).trim()
    if (!text || busy) return
    promptInput.value = ''
    if (!text.startsWith('/login ') && !/sk-[a-zA-Z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}/.test(text)) {
      historyNav.push({
        id: `local_${Date.now()}`,
        prompt: text,
        sessionId: appState.session.sessionId,
        repoRoot: appState.session.repoRoot,
        ts: new Date().toISOString(),
      })
    }
    appendTranscript('user', text)
    busy = true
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
      if (res.output) appendTranscript('assistant', res.output)
      refreshChrome()
      if (res.shouldExit) {
        attached?.detach()
        renderer.destroy()
        resolveExit?.()
      }
    } catch (err) {
      appendTranscript('error', (err as Error).message)
    } finally {
      busy = false
    }
  })

  promptInput.focus()
  await exitPromise
}
