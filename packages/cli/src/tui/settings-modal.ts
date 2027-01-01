import { classifyConfigDiff, mergeMonotonic } from '@kreeya/config'
import {
  ApprovedSkillPin,
  KreeyaConfig,
  KreeyaConfigSchema,
  PendingSkillSummary,
  SessionState,
  UI_TOGGLES,
  UiPreferences,
} from '@kreeya/protocol'
import { displayWidth, padEndToWidth, wrapTextToWidth, wrapTokensToWidth } from './layout'
import { BUILTIN_THEMES } from './theme'

export type SettingsTab = 'appearance' | 'models' | 'security' | 'skills' | 'session'

export const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'appearance', label: '1:Appearance' },
  { id: 'models', label: '2:Models' },
  { id: 'security', label: '3:Security' },
  { id: 'skills', label: '4:Skills' },
  { id: 'session', label: '5:Session' },
]

export interface PatchPreview {
  valid: boolean
  error?: string
  signalLevel?: 'none' | 'info' | 'drain' | 'critical'
  warningMessage?: string
}

export interface SettingsRow {
  id: string
  label: string
  value: string
  hint?: string
}

function deepMergePlain(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    const prev = out[k]
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      prev &&
      typeof prev === 'object' &&
      !Array.isArray(prev)
    ) {
      out[k] = deepMergePlain(prev as Record<string, unknown>, v as Record<string, unknown>)
    } else {
      out[k] = v
    }
  }
  return out
}

export function previewSettingsPatch(
  currentConfig: KreeyaConfig,
  scope: 'global' | 'repo',
  patch: Record<string, unknown>,
  isTrustedRepo: boolean,
): PatchPreview {
  try {
    const merged =
      scope === 'global'
        ? KreeyaConfigSchema.parse(
            deepMergePlain(currentConfig as unknown as Record<string, unknown>, patch),
          )
        : mergeMonotonic(currentConfig, patch, isTrustedRepo)
    const diff = classifyConfigDiff(currentConfig, merged)
    let warningMessage: string | undefined
    if (diff.level === 'critical') {
      warningMessage = 'This change will preempt active shell commands'
    } else if (diff.level === 'drain') {
      warningMessage = 'Active turns will drain before reload'
    }
    return {
      valid: true,
      signalLevel: diff.level,
      warningMessage,
    }
  } catch (err) {
    return {
      valid: false,
      error: (err as Error).message,
    }
  }
}

export interface SettingsModalViewData {
  session: SessionState
  ui: UiPreferences
  model: string
  thinkingLevel: 'off' | 'low' | 'medium' | 'high'
  maxToolCalls?: number
  classifierMode: 'off' | 'shadow' | 'enforce'
  netBlocked: boolean
  nonoInstalled?: boolean
  nonoVersion?: string
  activeSkills: ApprovedSkillPin[]
  pendingSkills: PendingSkillSummary[]
  statusMessage?: string
}

export const MAX_TOOL_CALL_PRESETS = [10, 25, 50, 100, 200, -1] as const

export function cycleMaxToolCalls(current: number, delta: 1 | -1 = 1): number {
  const idx = MAX_TOOL_CALL_PRESETS.indexOf(current as (typeof MAX_TOOL_CALL_PRESETS)[number])
  if (idx === -1) {
    return delta > 0 ? 50 : -1
  }
  return MAX_TOOL_CALL_PRESETS[(idx + delta + MAX_TOOL_CALL_PRESETS.length) % MAX_TOOL_CALL_PRESETS.length]
}

export class SettingsModalController {
  activeTab: SettingsTab = 'appearance'
  scope: 'global' | 'repo' = 'global'
  selectedIndex = 0
  scrollOffset = 0
  readonly availableThemes = Object.keys(BUILTIN_THEMES)
  previewTheme: string
  readonly originalTheme: string

  constructor(currentTheme: string) {
    this.originalTheme = currentTheme
    this.previewTheme = currentTheme
  }

  selectTab(tab: SettingsTab) {
    this.activeTab = tab
    this.selectedIndex = 0
    this.scrollOffset = 0
  }

  nextTab(delta: 1 | -1 = 1) {
    const idx = SETTINGS_TABS.findIndex((t) => t.id === this.activeTab)
    const next = (idx + delta + SETTINGS_TABS.length) % SETTINGS_TABS.length
    this.selectTab(SETTINGS_TABS[next].id)
  }

  moveSelection(delta: 1 | -1, rowCount: number, maxVisibleRows = 10) {
    if (rowCount <= 0) return
    this.selectedIndex = (this.selectedIndex + delta + rowCount) % rowCount
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex
    } else if (this.selectedIndex >= this.scrollOffset + maxVisibleRows) {
      this.scrollOffset = this.selectedIndex - maxVisibleRows + 1
    }
  }

  ensureSelectionVisible(rowCount: number, maxVisibleRows = 10) {
    if (rowCount <= 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
      return
    }
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, rowCount - 1))
    if (this.scrollOffset > this.selectedIndex) {
      this.scrollOffset = this.selectedIndex
    } else if (this.selectedIndex >= this.scrollOffset + maxVisibleRows) {
      this.scrollOffset = this.selectedIndex - maxVisibleRows + 1
    }
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, rowCount - 1))
  }

  getSelectedRow(data: SettingsModalViewData, maxVisibleRows = 10): SettingsRow | null {
    const rows = this.getRows(data)
    this.ensureSelectionVisible(rows.length, maxVisibleRows)
    return rows[this.selectedIndex] ?? null
  }

  cycleThemePreview(direction: 1 | -1): string {
    const idx = Math.max(0, this.availableThemes.indexOf(this.previewTheme))
    const next = (idx + direction + this.availableThemes.length) % this.availableThemes.length
    this.previewTheme = this.availableThemes[next]
    return this.previewTheme
  }

  revertThemePreview(): string {
    this.previewTheme = this.originalTheme
    return this.previewTheme
  }

  formatLockBadge(field: string, isTrustedRepo: boolean): string {
    if (this.scope === 'global') return ''
    if (!isTrustedRepo && (field.startsWith('preferences.ui') || field.startsWith('rootServices'))) {
      return '[untrusted repo ignored]'
    }
    if (field.startsWith('security.')) {
      return '[locked by global]'
    }
    return ''
  }

  getRows(data: SettingsModalViewData): SettingsRow[] {
    switch (this.activeTab) {
      case 'appearance':
        return [
          {
            id: 'theme',
            label: 'Theme',
            value: this.previewTheme,
            hint: '←/→ preview · Enter save',
          },
          // One row per UI toggle, derived from UI_TOGGLES. Every toggle behaves the same:
          // Space/Enter flips it, ←/→ sets OFF/ON.
          ...UI_TOGGLES.map((t) => ({
            id: t.key,
            label: t.label,
            value: data.ui[t.key] ? 'ON' : 'OFF',
            hint: 'Space/Enter toggle · ←/→ off/on',
          })),
        ]
      case 'models':
        return [
          {
            id: 'openModelPicker',
            label: 'Model',
            value: `▸ ${data.model}`,
            hint: 'Enter to open /models picker',
          },
          {
            id: 'thinkingLevel',
            label: 'Thinking Level',
            value: data.thinkingLevel,
            hint: '←/→ or Enter cycle',
          },
          {
            id: 'maxToolCalls',
            label: 'Max Tool Calls',
            value:
              (data.maxToolCalls ?? 200) === -1
                ? 'unlimited (-1)'
                : String(data.maxToolCalls ?? 200),
            hint: '←/→ or Enter cycle (-1 = no limit)',
          },
        ]
      case 'security':
        return [
          {
            id: 'classifierMode',
            label: 'Safety Classifier Mode',
            value: data.classifierMode,
            hint: '←/→ or Enter cycle (off/shadow/enforce)',
          },
          {
            id: 'sandbox',
            label: 'Sandbox Confinement',
            value:
              data.nonoInstalled === false
                ? 'nono (NOT INSTALLED)'
                : `nono ${data.nonoVersion ? `v${data.nonoVersion} ` : ''}(${data.netBlocked ? '--block-net' : 'allowDomains'})`,
          },
          {
            id: 'breaker',
            label: 'Circuit Breaker',
            value: `consecutive=${data.session.breaker.consecutiveBlocks} / session=${data.session.breaker.sessionBlocks}`,
          },
        ]
      case 'skills': {
        const rows: SettingsRow[] = []
        for (const p of data.pendingSkills) {
          rows.push({
            id: `approve:${p.id}`,
            label: `[pending] ${p.id}`,
            value: `${p.source} (${p.sha256.slice(0, 8)})`,
            hint: 'Enter to approve',
          })
        }
        for (const a of data.activeSkills) {
          rows.push({
            id: `active:${a.id}`,
            label: `[active]  ${a.id}`,
            value: `${a.source} (${a.sha256.slice(0, 8)})`,
          })
        }
        if (rows.length === 0) {
          rows.push({ id: 'none', label: 'No skills discovered', value: 'run /skills refresh' })
        }
        return rows
      }
      case 'session':
        return [
          { id: 'sessionId', label: 'Session ID', value: data.session.sessionId },
          { id: 'mode', label: 'Session Mode', value: `${data.session.mode} (depth=${data.session.depth})` },
          { id: 'worktree', label: 'Worktree', value: data.session.worktreePath },
          { id: 'gen', label: 'Config Generation', value: String(data.session.configGeneration) },
          { id: 'keys', label: 'Keybindings', value: 'Ctrl+, settings · Ctrl+L redraw · Tab suggest' },
        ]
    }
  }

  private renderRowLines(row: SettingsRow, idx: number, safeWidth: number): string[] {
    const labelCol = Math.min(28, Math.floor(safeWidth * 0.42))
    const marker = idx === this.selectedIndex ? '▸' : ' '
    const hint = row.hint ? `  (${row.hint})` : ''
    // Never truncate the label: pad short labels for alignment, let long ones wrap.
    const labelText =
      displayWidth(row.label) <= labelCol ? padEndToWidth(row.label, labelCol) : row.label
    const line = `${marker} ${labelText} ${row.value}${hint}`
    return wrapTextToWidth(line, safeWidth, { continuationPrefix: '  ' })
  }

  private renderChrome(data: SettingsModalViewData, safeWidth: number, rowCount: number) {
    const tabLines = wrapTokensToWidth(
      SETTINGS_TABS.map((t) => (t.id === this.activeTab ? `[${t.label}]` : ` ${t.label} `)),
      safeWidth,
    )
    const rule = '─'.repeat(Math.min(safeWidth, 100))
    const selected = rowCount > 0 ? Math.max(0, Math.min(this.selectedIndex, rowCount - 1)) : 0
    const positionLines =
      this.activeTab === 'skills' && rowCount > 0
        ? wrapTextToWidth(`Skills ${selected + 1}/${rowCount}`, safeWidth, {
            continuationPrefix: '  ',
          })
        : []
    const statusLines = data.statusMessage
      ? wrapTextToWidth(`✓ ${data.statusMessage}`, safeWidth, { continuationPrefix: '  ' })
      : ['']
    const footerLines = wrapTextToWidth(
      'Keys: 1-5 / Tab switch · ↑/↓ select · ←/→ or Enter change · Esc close',
      safeWidth,
      { continuationPrefix: '  ' },
    )
    return { tabLines, rule, positionLines, statusLines, footerLines }
  }

  /** Rows that fit in the modal after accounting for wrapped chrome and row lines. */
  private computeVisibleWindow(
    data: SettingsModalViewData,
    innerWidth: number,
    innerHeight: number,
  ): { start: number; count: number; lineBudget: number } {
    const safeWidth = Math.max(40, innerWidth)
    const rows = this.getRows(data)
    if (rows.length === 0) return { start: 0, count: 1, lineBudget: 1 }
    const chrome = this.renderChrome(data, safeWidth, rows.length)
    const beforeRows = [...chrome.tabLines, chrome.rule, '', ...chrome.positionLines, '']
    const afterRows = ['', ...chrome.statusLines, ...chrome.footerLines]
    const fixedLines =
      [...beforeRows, 'ROW', ...afterRows].filter(
        (l, i, arr) => !(l === '' && arr[i - 1] === ''),
      ).length - 1
    const lineBudget = Math.max(1, innerHeight - fixedLines)

    let start = Math.max(0, Math.min(this.scrollOffset, rows.length - 1))
    let count = 0
    for (let pass = 0; pass < 3; pass++) {
      let used = 0
      count = 0
      for (let i = start; i < rows.length; i++) {
        const rowLines = this.renderRowLines(rows[i], i, safeWidth)
        if (used + rowLines.length > lineBudget) {
          // If even the first row exceeds the budget, include it (capped in renderContent)
          // so the selected row stays visible without pushing out status/hints.
          if (count === 0) count = 1
          break
        }
        used += rowLines.length
        count++
      }
      if (this.selectedIndex < start) {
        start = this.selectedIndex
        continue
      }
      if (this.selectedIndex >= start + count) {
        start = Math.max(0, this.selectedIndex - count + 1)
        continue
      }
      break
    }
    this.scrollOffset = start
    return { start, count: Math.max(1, count), lineBudget }
  }

  effectiveMaxVisibleRows(
    data: SettingsModalViewData,
    innerWidth: number,
    innerHeight: number,
  ): number {
    return this.computeVisibleWindow(data, innerWidth, innerHeight).count
  }

  renderContent(
    data: SettingsModalViewData,
    innerWidth = 72,
    maxVisibleRows = 10,
    maxRowLines?: number,
  ): string {
    const safeWidth = Math.max(40, innerWidth)
    const rows = this.getRows(data)
    this.ensureSelectionVisible(rows.length, maxVisibleRows)
    const chrome = this.renderChrome(data, safeWidth, rows.length)

    const start = Math.max(0, Math.min(this.scrollOffset, Math.max(0, rows.length - 1)))
    const end = Math.min(rows.length, start + maxVisibleRows)
    let rowLines = rows
      .slice(start, end)
      .flatMap((row, i) => this.renderRowLines(row, start + i, safeWidth))
    if (typeof maxRowLines === 'number' && maxRowLines > 0 && rowLines.length > maxRowLines) {
      rowLines = rowLines.slice(0, maxRowLines)
    }

    const lines = [
      ...chrome.tabLines,
      chrome.rule,
      '',
      ...chrome.positionLines,
      '',
      ...rowLines,
      '',
      ...chrome.statusLines,
      ...chrome.footerLines,
    ].filter((l, i, arr) => !(l === '' && arr[i - 1] === ''))

    return lines.join('\n')
  }
}
