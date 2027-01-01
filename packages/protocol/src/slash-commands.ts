import { UI_TOGGLE_ARGS, UI_TOGGLES } from './ui-preferences'

/**
 * Where a slash command runs:
 * - `daemon`: handled by kreeyad's host-only CommandRegistry over the `slash` IPC op.
 * - `client`: handled entirely by the CLI/TUI (needs the terminal or local UI state).
 */
export type SlashRunsIn = 'daemon' | 'client'

export interface SlashCommandSpec {
  /** Name without the leading `/`. */
  name: string
  /** Argument synopsis shown in /help, e.g. `[on|off|toggle]`. */
  args?: string
  description: string
  runsIn: SlashRunsIn
  /**
   * True when the command only changes UI/host state and never runs a model turn. These are
   * excluded from /export and are not echoed as a user turn in the transcript.
   */
  controlOnly: boolean
  /** The TUI does not echo the typed line as a user turn (dialogs, redraw, UI toggles, export). */
  noEcho?: boolean
  /** Fixed argument values offered by auto-suggest. */
  argChoices?: readonly string[]
  /** Hidden from /help and auto-suggest (aliases). */
  hidden?: boolean
}

const toggleCommands: SlashCommandSpec[] = UI_TOGGLES.filter((t) => t.slash).map((t) => ({
  name: t.slash as string,
  args: `[${UI_TOGGLE_ARGS.join('|')}]`,
  description: t.description,
  runsIn: 'daemon',
  controlOnly: true,
  noEcho: true,
  argChoices: UI_TOGGLE_ARGS,
}))

/**
 * The one list of slash commands. Daemon registration, CLI dispatch, /help, auto-suggest,
 * transcript echo rules and /export filtering are all derived from it.
 */
export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: 'edit', args: '[text]', description: 'Compose a multi-line prompt in $VISUAL/$EDITOR, sent on save & quit', runsIn: 'client', controlOnly: false },
  { name: 'trust', description: 'Trust the current repo (enables edits, commits, shell, repo config)', runsIn: 'daemon', controlOnly: false },
  { name: 'classifier', args: '[status|off|shadow|enforce]', description: 'View or switch shell classifier mode', runsIn: 'daemon', controlOnly: true, argChoices: ['status', 'shadow', 'enforce', 'off'] },
  { name: 'login', args: '<provider> <api-key>', description: 'Store an API key in ~/.kreeya/auth.json (mode 0600)', runsIn: 'daemon', controlOnly: true },
  { name: 'logout', args: '<provider>', description: 'Remove a stored API key from ~/.kreeya/auth.json', runsIn: 'daemon', controlOnly: true },
  { name: 'settings', description: 'Open interactive settings dialog (Ctrl+,)', runsIn: 'daemon', controlOnly: true, noEcho: true },
  { name: 'models', description: 'Open interactive model picker dialog (Ctrl+M)', runsIn: 'client', controlOnly: true, noEcho: true },
  { name: 'model', args: '[provider/id]', description: 'Open model picker or set model', runsIn: 'daemon', controlOnly: true, noEcho: true },
  { name: 'thinking', args: '[off|low|medium|high]', description: 'Set reasoning / thinking level', runsIn: 'daemon', controlOnly: true, argChoices: ['off', 'low', 'medium', 'high'] },
  { name: 'theme', args: '[name|list]', description: 'Switch TUI theme live', runsIn: 'daemon', controlOnly: true, noEcho: true },
  ...toggleCommands,
  { name: 'status', description: 'Show session, config generation, and breaker status', runsIn: 'client', controlOnly: true },
  { name: 'cost', description: 'Show session token usage and estimated USD cost', runsIn: 'daemon', controlOnly: true },
  { name: 'diff', description: 'Show git diff of worktree changes since HEAD', runsIn: 'daemon', controlOnly: true },
  { name: 'undo', args: '[turns]', description: 'Revert worktree to a prior turn checkpoint', runsIn: 'daemon', controlOnly: false },
  { name: 'compact', args: '[focus]', description: 'Summarize and compact conversation history', runsIn: 'daemon', controlOnly: false },
  { name: 'apply', description: 'Apply worktree changes back to the main repository', runsIn: 'daemon', controlOnly: false },
  { name: 'commit', args: '[message]', description: 'Commit worktree changes to the session branch', runsIn: 'daemon', controlOnly: false },
  { name: 'push', args: '[--to <branch>]', description: 'Push session commits; without --to, asks which branch (--branch base first)', runsIn: 'daemon', controlOnly: false },
  { name: 'sessions', args: '[prune [--dry-run]]', description: 'Open recent sessions dialog, or prune empty sessions', runsIn: 'client', controlOnly: true, noEcho: true },
  { name: 'agents', description: 'Inspect or interrupt subagents (Esc back · x interrupts)', runsIn: 'client', controlOnly: true, noEcho: true },
  { name: 'fleet', args: '<task> | models | compare | diff <member> | merge <member> | cleanup [<member>]', description: 'Run a task across multiple Kreeya models in sandboxed worktrees', runsIn: 'daemon', controlOnly: false },
  { name: 'btw', args: '[question]', description: 'Ask a side question in a right-side panel using only the main chat as context', runsIn: 'client', controlOnly: true, noEcho: true },
  { name: 'new', description: 'Start a brand-new session in the current repo', runsIn: 'client', controlOnly: true },
  { name: 'resume', args: '<session-id>', description: 'Resume a saved session by ID', runsIn: 'daemon', controlOnly: true },
  { name: 'export', args: '[path]', description: 'Export session transcript to a Markdown file', runsIn: 'daemon', controlOnly: true, noEcho: true },
  { name: 'skills', args: '[refresh]', description: 'List active and pending skills (turn-boundary scan)', runsIn: 'client', controlOnly: true, argChoices: ['refresh'] },
  { name: 'approve', args: '<skill-id>', description: 'Approve a pending skill with SHA-256 pin verification', runsIn: 'client', controlOnly: false },
  { name: 'unapprove', args: '<skill-id>', description: 'Revoke a skill approval and remove its saved host approval', runsIn: 'client', controlOnly: true },
  { name: 'cycle', args: '<verify> -- <task>', description: 'Run the opt-in coder/reviewer workflow cycle', runsIn: 'client', controlOnly: false },
  { name: 'reload', description: 'Reload ~/.kreeya/config.json via ControlBus', runsIn: 'client', controlOnly: true },
  { name: 'redraw', description: 'Clear and redraw the entire terminal window (Ctrl+L)', runsIn: 'client', controlOnly: true, noEcho: true },
  { name: 'help', description: 'Show this help message', runsIn: 'client', controlOnly: true },
  { name: 'quit', description: 'Exit kreeya TUI', runsIn: 'client', controlOnly: true },
  { name: 'exit', description: 'Exit kreeya TUI', runsIn: 'client', controlOnly: true, hidden: true },
]

/** First whitespace-delimited token of a `/command ...` line, lowercased without `/`. */
export function slashCommandName(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  return trimmed.slice(1).split(/\s+/, 1)[0].toLowerCase()
}

export function findSlashCommand(text: string): SlashCommandSpec | undefined {
  const name = slashCommandName(text) ?? text.toLowerCase()
  return SLASH_COMMANDS.find((c) => c.name === name)
}

/** True for UI/host-only commands that never run a model turn (excluded from /export). */
export function isControlOnlySlashCommand(text: string): boolean {
  return findSlashCommand(text)?.controlOnly ?? false
}

/** True when the TUI should not echo the line as a user turn (dialogs, UI toggles). */
export function isNoEchoSlashCommand(text: string): boolean {
  return findSlashCommand(text)?.noEcho ?? false
}

/** `/name args` synopsis, e.g. `/timestamps [on|off|toggle]`. */
export function slashSynopsis(cmd: SlashCommandSpec): string {
  return cmd.args ? `/${cmd.name} ${cmd.args}` : `/${cmd.name}`
}

/** Renders the command section of /help from the catalog. */
export function formatSlashHelp(): string {
  const visible = SLASH_COMMANDS.filter((c) => !c.hidden)
  const width = Math.max(...visible.map((c) => slashSynopsis(c).length)) + 2
  return visible.map((c) => `  ${slashSynopsis(c).padEnd(width)} ${c.description}`).join('\n')
}
