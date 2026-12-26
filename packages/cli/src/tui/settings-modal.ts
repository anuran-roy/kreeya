import { classifyConfigDiff, mergeMonotonic } from '@kreeya/config'
import { KreeyaConfig, KreeyaConfigSchema } from '@kreeya/protocol'
import { BUILTIN_THEMES } from './theme.js'

export type SettingsTab =
  | 'appearance'
  | 'models'
  | 'security'
  | 'skills'
  | 'providers'

export const SETTINGS_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'appearance', label: '1. Appearance & TUI' },
  { id: 'models', label: '2. Models & Inference' },
  { id: 'security', label: '3. Security & Sandbox' },
  { id: 'skills', label: '4. Skills & Instructions' },
  { id: 'providers', label: '5. Providers & MCP' },
]

export interface PatchPreview {
  valid: boolean
  error?: string
  signalLevel?: 'none' | 'info' | 'drain' | 'critical'
  warningMessage?: string
}

function deepMergePlain(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    const prev = out[k]
    if (v && typeof v === 'object' && !Array.isArray(v) && prev && typeof prev === 'object' && !Array.isArray(prev)) {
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

export class SettingsModalController {
  activeTab: SettingsTab = 'appearance'
  scope: 'global' | 'repo' = 'global'
  readonly availableThemes = Object.keys(BUILTIN_THEMES)
  previewTheme: string
  readonly originalTheme: string

  constructor(currentTheme: string) {
    this.originalTheme = currentTheme
    this.previewTheme = currentTheme
  }

  selectTab(tab: SettingsTab) {
    this.activeTab = tab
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
}
