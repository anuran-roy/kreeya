import {
  BoxRenderable,
  createCliRenderer,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
} from '@opentui/core'
import { ApprovedSkillPin, PendingSkillSummary, SessionState } from '@kreeya/protocol'
import { dispatchCliInput, HELP_TEXT } from './commands.js'
import { KreeyaIpcClient } from './ipc-client.js'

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
}

export async function launchKreeyaTui(opts: LaunchTuiOptions): Promise<void> {
  const initialSkills = await opts.client.listSkills(opts.session.sessionId, true).catch(() => ({
    active: opts.session.approvedSkills,
    pending: [] as PendingSkillSummary[],
  }))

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
    backgroundColor: '#0f111a',
  })

  // Header status bar
  const headerBox = new BoxRenderable(renderer, {
    id: 'kreeya-header',
    height: 3,
    width: '100%',
    border: true,
    borderStyle: 'rounded',
    borderColor: '#4c566a',
    backgroundColor: '#161925',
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
    fg: '#88c0d0',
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
    borderColor: '#3b4252',
    title: 'Transcript',
    padding: 1,
  })

  const sidebarBox = new BoxRenderable(renderer, {
    id: 'kreeya-sidebar',
    width: 34,
    border: true,
    borderStyle: 'single',
    borderColor: '#3b4252',
    title: 'Harness State',
    padding: 1,
  })
  const sidebarText = new TextRenderable(renderer, {
    id: 'kreeya-sidebar-text',
    content: formatSidebarContent(appState),
    fg: '#d8dee9',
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
    borderColor: '#81a1c1',
    title: 'Prompt (Enter to send, Ctrl+C or /quit to exit)',
    paddingLeft: 1,
    paddingRight: 1,
  })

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
      system: '#81a1c1',
      user: '#a3be8c',
      assistant: '#eceff4',
      error: '#bf616a',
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

  for (const initial of appState.transcript) {
    const item = new TextRenderable(renderer, {
      id: `transcript-entry-${++entrySeq}`,
      content: `[${initial.role}] ${initial.text}\n`,
      fg: '#81a1c1',
    })
    transcriptBox.add(item)
  }

  let busy = false
  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  promptInput.on(InputRenderableEvents.ENTER, async (submitted: string) => {
    const text = (submitted ?? promptInput.value).trim()
    if (!text || busy) return
    promptInput.value = ''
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
