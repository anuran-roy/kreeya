import { classifyConfigDiff, mergeMonotonic } from '@kreeya/config'
import {
  ApprovedSkillPin,
  KreeyaConfig,
  KreeyaConfigSchema,
  PendingSkillSummary,
  SessionState,
  UiPreferences,
} from '@kreeya/protocol'
import { padEndToWidth, truncateToWidth } from './layout'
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
  }

  nextTab(delta: 1 | -1 = 1) {
    const idx = SETTINGS_TABS.findIndex((t) => t.id === this.activeTab)
    const next = (idx + delta + SETTINGS_TABS.length) % SETTINGS_TABS.length
    this.selectTab(SETTINGS_TABS[next].id)
  }

  moveSelection(delta: 1 | -1, rowCount: number) {
    if (rowCount <= 0) return
    this.selectedIndex = (this.selectedIndex + delta + rowCount) % rowCount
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
          {
            id: 'showTokenCounter',
            label: 'Token Counter (below prompt)',
            value: data.ui.showTokenCounter ? 'ON' : 'OFF',
            hint: 'Space/Enter toggle',
          },
          {
            id: 'compactMode',
            label: 'Compact Mode',
            value: data.ui.compactMode ? 'ON' : 'OFF',
            hint: 'Space/Enter toggle',
          },
          {
            id: 'showThinking',
            label: 'Show Thinking Blocks',
            value: data.ui.showThinking ? 'ON' : 'OFF',
            hint: 'Space/Enter toggle',
          },
          {
            id: 'showTimestamps',
            label: 'Show Timestamps',
            value: data.ui.showTimestamps ? 'ON' : 'OFF',
            hint: 'Space/Enter toggle · ←/→ off/on',
          },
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

  renderContent(data: SettingsModalViewData, innerWidth = 72): string {
    const safeWidth = Math.max(40, innerWidth)
    const tabBar = truncateToWidth(
      SETTINGS_TABS.map((t) => (t.id === this.activeTab ? `[${t.label}]` : ` ${t.label} `)).join(
        '  ',
      ),
      safeWidth,
    )

    const rows = this.getRows(data)
    if (this.selectedIndex >= rows.length) this.selectedIndex = 0

    const labelCol = Math.min(28, Math.floor(safeWidth * 0.42))
    const rowLines = rows.map((row, idx) => {
      const marker = idx === this.selectedIndex ? '▸' : ' '
      const hint = row.hint ? `  (${row.hint})` : ''
      const line = `${marker} ${padEndToWidth(row.label, labelCol)} ${row.value}${hint}`
      return truncateToWidth(line, safeWidth)
    })

    const rule = '─'.repeat(Math.min(safeWidth, 100))
    const lines = [
      tabBar,
      rule,
      '',
      ...rowLines,
      '',
      data.statusMessage ? truncateToWidth(`✓ ${data.statusMessage}`, safeWidth) : '',
      truncateToWidth(
        'Keys: 1-5 / Tab switch · ↑/↓ select · ←/→ or Enter change · Esc close',
        safeWidth,
      ),
    ].filter((l, i, arr) => !(l === '' && arr[i - 1] === ''))

    return lines.join('\n')
  }
}
