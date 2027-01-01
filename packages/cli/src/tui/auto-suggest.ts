import { BUILTIN_MODEL_CATALOG } from '@kreeya/llm'
import { ApprovedSkillPin, findSlashCommand, PendingSkillSummary, SLASH_COMMANDS } from '@kreeya/protocol'
import { HistoryEntry } from './history-navigator'
import { displayWidth, padEndToWidth, wrapTextToWidth } from './layout'
import { BUILTIN_THEMES } from './theme'

export interface SuggestionItem {
  value: string
  label: string
  description: string
  kind: 'command' | 'arg' | 'history' | 'file'
}

export interface AutoSuggestContext {
  pendingSkills: PendingSkillSummary[]
  activeSkills?: ApprovedSkillPin[]
  themes?: string[]
  models?: string[]
  workspaceFiles?: string[]
  history: HistoryEntry[]
}

/** Auto-suggest entries, derived from the shared SLASH_COMMANDS catalog. */
const SUGGESTED_COMMANDS: Array<{ cmd: string; description: string }> = SLASH_COMMANDS.filter(
  (c) => !c.hidden,
).map((c) => ({
  cmd: `/${c.name}`,
  description: c.args ? `${c.description} (/${c.name} ${c.args})` : c.description,
}))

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
      this.items = this.computeSlashSuggestions(
        input,
        themes,
        models,
        ctx.pendingSkills,
        ctx.activeSkills ?? [],
      )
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
    activeSkills: ApprovedSkillPin[],
  ): SuggestionItem[] {
    const spaceIdx = input.indexOf(' ')
    if (spaceIdx === -1) {
      const q = input.toLowerCase()
      return SUGGESTED_COMMANDS.filter((c) => c.cmd.startsWith(q) || c.cmd.includes(q.slice(1))).map(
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

    if (cmd === '/unapprove') {
      return activeSkills
        .filter((s) => s.id.toLowerCase().startsWith(argPrefix))
        .map((s) => ({
          value: `/unapprove ${s.id}`,
          label: `/unapprove ${s.id}`,
          description: `${s.source} — ${s.description ?? 'approved skill'}`,
          kind: 'arg',
        }))
    }

    // Fixed-choice arguments (/thinking, /classifier, /tokens, /timestamps, /skills, ...)
    // come straight from the catalog's argChoices, so new commands need no code here.
    const spec = findSlashCommand(cmd)
    if (spec?.argChoices) {
      return spec.argChoices
        .filter((choice) => choice.startsWith(argPrefix))
        .map((choice) => ({
          value: `/${spec.name} ${choice}`,
          label: `/${spec.name} ${choice}`,
          description: spec.description,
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

  formatPopup(maxVisible = 10, maxWidth?: number): string {
    if (!this.isOpen) return ''
    const total = this.items.length
    const limit = Math.max(1, maxVisible)
    let start = 0
    if (total > limit) {
      start = Math.max(0, Math.min(this.selectedIdx - Math.floor(limit / 2), total - limit))
    }
    const end = Math.min(total, start + limit)
    const wrap = (line: string): string[] =>
      maxWidth && maxWidth > 0
        ? wrapTextToWidth(line, maxWidth, { continuationPrefix: '  ' })
        : [line]
    const lines = this.items.slice(start, end).flatMap((item, offset) => {
      const idx = start + offset
      const marker = idx === this.selectedIdx ? '▸' : ' '
      const label = displayWidth(item.label) <= 24 ? padEndToWidth(item.label, 24) : item.label
      return wrap(`${marker} ${label} ${item.description}`)
    })
    if (total > limit) {
      lines.push(
        ...wrap(`  … ${start + 1}–${end} of ${total}  (↑↓ scroll · Tab accept · Esc dismiss)`),
      )
    }
    return lines.join('\n')
  }
}
