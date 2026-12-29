import { BUILTIN_MODEL_CATALOG } from '@kreeya/llm'
import { PendingSkillSummary } from '@kreeya/protocol'
import { HistoryEntry } from './history-navigator'
import { BUILTIN_THEMES } from './theme'

export interface SuggestionItem {
  value: string
  label: string
  description: string
  kind: 'command' | 'arg' | 'history' | 'file'
}

export interface AutoSuggestContext {
  pendingSkills: PendingSkillSummary[]
  themes?: string[]
  models?: string[]
  workspaceFiles?: string[]
  history: HistoryEntry[]
}

const SLASH_COMMANDS: Array<{ cmd: string; description: string }> = [
  { cmd: '/edit', description: 'Compose a long multi-line prompt in $VISUAL/$EDITOR' },
  { cmd: '/settings', description: 'Open interactive settings dialog (Ctrl+,)' },
  { cmd: '/theme', description: 'Switch TUI theme live (/theme <name>)' },
  { cmd: '/tokens', description: 'Toggle below-prompt token counter (/tokens on|off|toggle)' },
  { cmd: '/timestamps', description: 'Toggle [HH:MM:SS] stamps on transcript entries' },
  { cmd: '/models', description: 'Open searchable model picker dialog (Ctrl+M)' },
  { cmd: '/model', description: 'Open model picker or set model (/model <provider/id>)' },
  { cmd: '/thinking', description: 'Set thinking level (off|low|medium|high)' },
  { cmd: '/classifier', description: 'View or set safety classifier mode (shadow|enforce|off)' },
  { cmd: '/skills', description: 'List active and pending skills (/skills refresh)' },
  { cmd: '/approve', description: 'Approve a pending skill with SHA-256 verification' },
  { cmd: '/status', description: 'Show session, config generation, breaker, and usage' },
  { cmd: '/sessions', description: 'Open dialog of recent sessions in ~/.kreeya' },
  { cmd: '/agents', description: 'Inspect running/completed subagents (read-only view, Esc back · x interrupts)' },
  { cmd: '/new', description: 'Start a new session in the current repository' },
  { cmd: '/resume', description: 'Resume a saved session (/resume <session-id>)' },
  { cmd: '/export', description: 'Export session transcript to Markdown (/export [path])' },
  { cmd: '/diff', description: 'Show uncommitted worktree diff' },
  { cmd: '/apply', description: 'Apply worktree changes back to the main repository' },
  { cmd: '/undo', description: 'Restore previous turn checkpoint' },
  { cmd: '/compact', description: 'Summarize session conversation context' },
  { cmd: '/cost', description: 'Show token and USD usage totals' },
  { cmd: '/trust', description: 'Trust current repository in trusted-repos.json' },
  { cmd: '/cycle', description: 'Run opt-in coder/reviewer workflow (/cycle <verify> -- <task>)' },
  { cmd: '/reload', description: 'Reload ~/.kreeya/config.json via ControlBus' },
  { cmd: '/redraw', description: 'Clear and fully redraw the terminal window (Ctrl+L)' },
  { cmd: '/help', description: 'Show available commands' },
  { cmd: '/quit', description: 'Exit kreeya TUI' },
]

function isSensitive(text: string): boolean {
  const t = text.trim()
  return t.startsWith('/login ') || /sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}/.test(t)
}

export class AutoSuggestEngine {
  private items: SuggestionItem[] = []
  private selectedIdx = 0
  private dismissed = false

  get suggestions(): readonly SuggestionItem[] {
    return this.dismissed ? [] : this.items
  }

  get selectedIndex(): number {
    return this.selectedIdx
  }

  get isOpen(): boolean {
    return !this.dismissed && this.items.length > 0
  }

  dismiss() {
    this.dismissed = true
  }

  reset() {
    this.items = []
    this.selectedIdx = 0
    this.dismissed = false
  }

  moveSelection(delta: 1 | -1) {
    if (this.items.length === 0) return
    this.selectedIdx = (this.selectedIdx + delta + this.items.length) % this.items.length
  }

  acceptSelected(): string | null {
    if (!this.isOpen) return null
    const picked = this.items[this.selectedIdx]
    if (!picked) return null
    this.reset()
    return picked.value
  }

  update(rawInput: string, ctx: AutoSuggestContext): readonly SuggestionItem[] {
    this.dismissed = false
    const input = rawInput.trimStart()
    if (!input) {
      this.items = []
      this.selectedIdx = 0
      return this.items
    }

    const themes = ctx.themes ?? Object.keys(BUILTIN_THEMES)
    const models = ctx.models ?? BUILTIN_MODEL_CATALOG.map((m) => m.id)

    // Detect active @file mention token at the end of the prompt (e.g. "Explain @src/app")
    const atMatch = /(^|\s)@([^\s]*)$/.exec(rawInput)
    if (atMatch) {
      const prefixBeforeAt = rawInput.slice(0, atMatch.index + atMatch[1].length)
      const fileQuery = atMatch[2].toLowerCase()
      const files = ctx.workspaceFiles ?? []
      this.items = this.computeFileSuggestions(prefixBeforeAt, fileQuery, files)
    } else if (input.startsWith('/')) {
      this.items = this.computeSlashSuggestions(input, themes, models, ctx.pendingSkills)
    } else if (input.length >= 2) {
      this.items = this.computeHistorySuggestions(input, ctx.history).slice(0, 8)
    } else {
      this.items = []
    }

    if (this.selectedIdx >= this.items.length) {
      this.selectedIdx = 0
    }
    return this.items
  }

  private computeSlashSuggestions(
    input: string,
    themes: string[],
    models: string[],
    pendingSkills: PendingSkillSummary[],
  ): SuggestionItem[] {
    const spaceIdx = input.indexOf(' ')
    if (spaceIdx === -1) {
      const q = input.toLowerCase()
      return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q) || c.cmd.includes(q.slice(1))).map(
        (c) => ({
          value: c.cmd,
          label: c.cmd,
          description: c.description,
          kind: 'command',
        }),
      )
    }

    const cmd = input.slice(0, spaceIdx).toLowerCase()
    const argPrefix = input.slice(spaceIdx + 1).trim().toLowerCase()

    if (cmd === '/model') {
      return models
        .filter((m) => m.toLowerCase().includes(argPrefix))
        .map((m) => ({
          value: `/model ${m}`,
          label: `/model ${m}`,
          description: `Select model (writes to nearest config.json)`,
          kind: 'arg',
        }))
    }

    if (cmd === '/theme') {
      return themes
        .filter((t) => t.toLowerCase().startsWith(argPrefix))
        .map((t) => ({
          value: `/theme ${t}`,
          label: `/theme ${t}`,
          description: `Switch theme to ${t}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/approve') {
      return pendingSkills
        .filter((s) => s.id.toLowerCase().startsWith(argPrefix))
        .map((s) => ({
          value: `/approve ${s.id}`,
          label: `/approve ${s.id}`,
          description: `${s.source} — ${s.description}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/thinking') {
      return (['off', 'low', 'medium', 'high'] as const)
        .filter((l) => l.startsWith(argPrefix))
        .map((l) => ({
          value: `/thinking ${l}`,
          label: `/thinking ${l}`,
          description: `Set thinking level to ${l}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/classifier') {
      return (['status', 'shadow', 'enforce', 'off'] as const)
        .filter((m) => m.startsWith(argPrefix))
        .map((m) => ({
          value: `/classifier ${m}`,
          label: `/classifier ${m}`,
          description: `Classifier mode: ${m}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/tokens') {
      return (['on', 'off', 'toggle'] as const)
        .filter((m) => m.startsWith(argPrefix))
        .map((m) => ({
          value: `/tokens ${m}`,
          label: `/tokens ${m}`,
          description: `Turn token counter ${m}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/timestamps') {
      return (['on', 'off', 'toggle'] as const)
        .filter((m) => m.startsWith(argPrefix))
        .map((m) => ({
          value: `/timestamps ${m}`,
          label: `/timestamps ${m}`,
          description: `Turn transcript timestamps ${m}`,
          kind: 'arg',
        }))
    }

    if (cmd === '/skills') {
      return ['refresh']
        .filter((m) => m.startsWith(argPrefix))
        .map((m) => ({
          value: `/skills ${m}`,
          label: `/skills ${m}`,
          description: 'Rescan skill directories at turn boundary',
          kind: 'arg',
        }))
    }

    return []
  }

  private computeFileSuggestions(
    prefixBeforeAt: string,
    query: string,
    files: string[],
  ): SuggestionItem[] {
    const scored: Array<{ file: string; score: number }> = []
    for (const file of files) {
      const lower = file.toLowerCase()
      const base = lower.split('/').pop() ?? lower
      if (!query) {
        scored.push({ file, score: 0 })
      } else if (base.startsWith(query)) {
        scored.push({ file, score: 3 })
      } else if (lower.startsWith(query)) {
        scored.push({ file, score: 2 })
      } else if (lower.includes(query)) {
        scored.push({ file, score: 1 })
      }
    }
    scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    return scored.slice(0, 40).map(({ file }) => ({
      value: `${prefixBeforeAt}@${file} `,
      label: `@${file}`,
      description: 'workspace file',
      kind: 'file',
    }))
  }

  private computeHistorySuggestions(input: string, history: HistoryEntry[]): SuggestionItem[] {
    const q = input.toLowerCase()
    const seen = new Set<string>()
    const out: SuggestionItem[] = []
    for (let i = history.length - 1; i >= 0; i--) {
      const prompt = history[i].prompt
      if (isSensitive(prompt) || prompt === input) continue
      if (!prompt.toLowerCase().startsWith(q)) continue
      if (seen.has(prompt)) continue
      seen.add(prompt)
      out.push({
        value: prompt,
        label: prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt,
        description: 'history',
        kind: 'history',
      })
    }
    return out
  }

  formatPopup(maxVisible = 10): string {
    if (!this.isOpen) return ''
    const total = this.items.length
    const limit = Math.max(1, maxVisible)
    let start = 0
    if (total > limit) {
      start = Math.max(0, Math.min(this.selectedIdx - Math.floor(limit / 2), total - limit))
    }
    const end = Math.min(total, start + limit)
    const lines = this.items.slice(start, end).map((item, offset) => {
      const idx = start + offset
      const marker = idx === this.selectedIdx ? '▸' : ' '
      return `${marker} ${item.label.padEnd(24)} ${item.description}`
    })
    if (total > limit) {
      lines.push(`  … ${start + 1}–${end} of ${total}  (↑↓ scroll · Tab accept · Esc dismiss)`)
    }
    return lines.join('\n')
  }
}
