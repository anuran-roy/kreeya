import { ApprovedSkillPin, PendingSkillSummary, SessionState } from '@kreeya/protocol'
import { KreeyaIpcClient } from './ipc-client'

export interface CommandExecutionResult {
  output: string
  shouldExit?: boolean
  shouldRedraw?: boolean
  openModal?: 'settings' | 'models' | 'sessions' | 'agents'
  startNewSession?: boolean
  state?: SessionState
  pendingSkills?: PendingSkillSummary[]
  activeSkills?: ApprovedSkillPin[]
}

export const HELP_TEXT = [
  'kreeya commands:',
  '  <prompt>                     Send a turn to the active session',
  '  !<command>                   Run a shell command through ExecPolicy + nono sandbox',
  '  /edit [text]                 Write a multi-line prompt in $VISUAL/$EDITOR, sent on save & quit',
  '  /trust                       Trust the current repo (enables edits, commits, shell, repo config)',
  '  /classifier [off|shadow|enforce] View or switch shell classifier mode',
  '  /login <provider> <api-key>  Store an API key in ~/.kreeya/auth.json (mode 0600)',
  '  /logout <provider>           Remove a stored API key from ~/.kreeya/auth.json',
  '  /settings                    Open interactive settings dialog (Ctrl+,)',
  '  /models                      Open interactive model picker dialog (Ctrl+M)',
  '  /model [provider/id]         View or switch active model',
  '  /thinking [off|low|medium|high] Set reasoning / thinking level',
  '  /theme [name|list]           Switch TUI theme live',
  '  /tokens [on|off|toggle]      Toggle below-prompt token counter',
  '  /timestamps [on|off|toggle]  Toggle [HH:MM:SS] stamps on transcript entries',
  '  /status                      Show session, config generation, and breaker status',
  '  /cost                        Show session token usage and estimated USD cost',
  '  /diff                        Show git diff of worktree changes since HEAD',
  '  /undo [turns]                Revert worktree to a prior turn checkpoint',
  '  /compact [focus]             Summarize and compact conversation history',
  '  /apply                       Apply worktree changes back to the main repository',
  '  /commit [message]            Commit worktree changes to the session branch',
  '  /push [--to <branch>]        Push session commits; without --to, asks which branch (--branch base first)',
  '  /sessions [prune [--dry-run]] Open recent sessions dialog, or prune empty sessions',
  '  /agents                      Open dialog to inspect or interrupt subagents',
  '  /new                         Start a brand-new session in the current repo',
  '  /resume <session-id>         Resume a saved session by ID',
  '  /export [path]               Export session transcript to a Markdown file',
  '  /skills [refresh]            List active and pending skills (turn-boundary scan)',
  '  /approve <skill-id>          Approve a pending skill with SHA-256 pin verification',
  '  /cycle <verify> -- <task>    Run the opt-in coder/reviewer workflow cycle',
  '  /reload                      Reload ~/.kreeya/config.json via ControlBus',
  '  /redraw                      Clear and redraw the entire terminal window (Ctrl+L)',
  '  /help                        Show this help message',
  '  /quit                        Exit kreeya TUI',
  '',
  'session tabs:',
  '  Ctrl+T                       Open a new tab with a fresh session',
  '  Alt+N / Alt+P                Next / previous tab (Ctrl+Tab where the terminal supports it)',
  '  Alt+1..9                     Jump to tab N',
  '  Alt+W                        Close the current tab (interrupts its running turn)',
].join('\n')

export async function dispatchCliInput(
  client: KreeyaIpcClient,
  sessionId: string,
  rawInput: string,
  cachedPending: PendingSkillSummary[] = [],
): Promise<CommandExecutionResult> {
  const input = rawInput.trim()
  if (!input) {
    return { output: '' }
  }

  if (input === '/quit' || input === '/exit') {
    return { output: 'Goodbye.', shouldExit: true }
  }

  if (input === '/redraw') {
    return { output: '', shouldRedraw: true }
  }

  if (input === '/models' || input === '/model') {
    return { output: '', openModal: 'models' }
  }

  if (input === '/sessions') {
    return { output: '', openModal: 'sessions' }
  }

  if (input === '/agents') {
    return { output: '', openModal: 'agents' }
  }

  if (input === '/new') {
    return { output: '', startNewSession: true }
  }

  if (input === '/help') {
    return { output: HELP_TEXT }
  }

  // The TUI intercepts /edit before dispatch (it needs to suspend the renderer). Anything that
  // reaches here (headless --prompt, queued input) has no terminal to hand to an editor.
  if (input === '/edit' || input.startsWith('/edit ') || input.startsWith('/edit\n')) {
    return { output: '/edit is only available in the interactive TUI.' }
  }

  if (input === '/status') {
    const state = await client.getSession(sessionId)
    const lines = [
      `Session: ${state.sessionId} (${state.mode}, status=${state.status})`,
      `Worktree: ${state.worktreePath}`,
      `Config gen: ${state.configGeneration} | Turns: ${state.turnCount}`,
      `Circuit breaker: consecutive=${state.breaker.consecutiveBlocks}, session=${state.breaker.sessionBlocks}`,
      `Approved skills: ${state.approvedSkills.map((s) => `${s.id}@${s.sha256.slice(0, 8)}`).join(', ') || 'none'}`,
    ]
    return { output: lines.join('\n'), state, activeSkills: state.approvedSkills }
  }

  if (input === '/skills' || input === '/skills refresh') {
    const refresh = input.endsWith('refresh')
    const res = await client.listSkills(sessionId, refresh)
    const activeLines =
      res.active.length > 0
        ? res.active.map((s) => {
            const extra =
              typeof s.extraFileCount === 'number' && s.extraFileCount > 0
                ? ` [${s.extraFileCount} extra file(s) withheld]`
                : ''
            return `  [active]  ${s.id} (${s.source}) sha256:${s.sha256.slice(0, 12)}${extra}`
          })
        : ['  (no active skills)']
    const pendingLines =
      res.pending.length > 0
        ? res.pending.map((s) => {
            const extra =
              typeof s.extraFileCount === 'number' && s.extraFileCount > 0
                ? ` [${s.extraFileCount} extra file(s) withheld]`
                : ''
            return `  [pending] ${s.id} (${s.source}) sha256:${s.sha256.slice(0, 12)}${extra} — ${s.description}`
          })
        : ['  (no pending skills)']
    return {
      output: ['Active skills:', ...activeLines, 'Pending approval:', ...pendingLines].join('\n'),
      activeSkills: res.active,
      pendingSkills: res.pending,
    }
  }

  if (input.startsWith('/approve ')) {
    const res = await client.slash(sessionId, input)
    const [state, skills] = await Promise.all([
      client.getSession(sessionId),
      client.listSkills(sessionId, false),
    ])
    return {
      output: res.output ?? '',
      state,
      activeSkills: state.approvedSkills,
      pendingSkills: skills.pending,
    }
  }

  if (input.startsWith('/cycle ')) {
    const rest = input.slice('/cycle '.length).trim()
    const sep = rest.indexOf(' -- ')
    if (sep === -1) {
      return { output: 'Usage: /cycle <verifyCommand> -- <task description>' }
    }
    const verifyCommand = rest.slice(0, sep).trim()
    const task = rest.slice(sep + 4).trim()
    const outcome = await client.runCycle({
      sessionId,
      verifyCommand,
      task,
    })
    return {
      output: [
        `Review cycle finished: status=${outcome.status} rounds=${outcome.rounds}`,
        `Snapshot head: ${outcome.headSha}`,
        outcome.lastVerdict ? `Verdict: ${outcome.lastVerdict.verdict} — ${outcome.lastVerdict.summary}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  }

  if (input === '/reload') {
    await client.reloadConfig()
    const state = await client.getSession(sessionId)
    return {
      output: `Config reloaded (generation=${state.configGeneration}).`,
      state,
    }
  }

  // Delegate all other host slash commands (/theme, /model, /settings, /trust, /login, /cost, /diff, /undo, /compact, etc.)
  // to kreeyad's host-only CommandRegistry over the dedicated `slash` RPC op
  if (input.startsWith('/')) {
    const res = await client.slash(sessionId, input)
    return {
      output: res.output ?? '',
      openModal:
        res.openModal === 'settings' ||
        res.openModal === 'models' ||
        res.openModal === 'sessions' ||
        res.openModal === 'agents'
          ? res.openModal
          : undefined,
    }
  }

  const turnRes = await client.sendPrompt(sessionId, input)
  return {
    output: turnRes.response,
    state: turnRes.state,
    activeSkills: turnRes.activeSkills,
    pendingSkills: turnRes.pendingSkills,
  }
}
