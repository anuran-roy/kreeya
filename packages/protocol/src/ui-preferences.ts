import { UiPreferences } from './types'

/** Keys of UiPreferences whose value is a plain on/off boolean. */
export type UiToggleKey = {
  [K in keyof UiPreferences]: UiPreferences[K] extends boolean ? K : never
}[keyof UiPreferences]

/**
 * One on/off UI preference. This is the single declaration the settings dialog, slash
 * commands, help text and auto-suggest are all derived from, so a new toggle is one entry
 * here (plus its field in UiPreferencesSchema, which `uiToggle()` type-checks against).
 */
export interface UiToggleSpec {
  key: UiToggleKey
  /** Label shown in Settings → Appearance. */
  label: string
  /** Slash command name without the leading `/` (e.g. `timestamps`), if it has one. */
  slash?: string
  /** One-line description used by /help and auto-suggest. */
  description: string
  /** Noun used in confirmations, e.g. "Timestamps" → "Timestamps enabled." */
  noun: string
}

/** Every toggleable UI preference, in Settings → Appearance display order. */
export const UI_TOGGLES: readonly UiToggleSpec[] = [
  {
    key: 'showTokenCounter',
    label: 'Token Counter (below prompt)',
    slash: 'tokens',
    description: 'Toggle below-prompt token counter',
    noun: 'Token counter',
  },
  {
    key: 'compactMode',
    label: 'Compact Mode',
    description: 'Compact transcript layout',
    noun: 'Compact mode',
  },
  {
    key: 'showThinking',
    label: 'Show Thinking Blocks',
    description: 'Show thinking blocks, full diffs and tool results (Ctrl+O)',
    noun: 'Show thinking',
  },
  {
    key: 'showTimestamps',
    label: 'Show Timestamps',
    slash: 'timestamps',
    description: 'Toggle [HH:MM:SS] stamps on transcript entries',
    noun: 'Timestamps',
  },
]

export function findUiToggle(key: string): UiToggleSpec | undefined {
  return UI_TOGGLES.find((t) => t.key === key)
}

export function findUiToggleBySlash(name: string): UiToggleSpec | undefined {
  const bare = name.startsWith('/') ? name.slice(1) : name
  return UI_TOGGLES.find((t) => t.slash === bare)
}

/** Accepted arguments for a toggle slash command. */
export const UI_TOGGLE_ARGS = ['on', 'off', 'toggle'] as const

/**
 * Resolves `/x [on|off|toggle]` against the current value. Returns `null` for an unknown
 * argument so callers can print usage instead of guessing.
 */
export function resolveUiToggleArg(current: boolean, rawArg: string): boolean | null {
  const arg = rawArg.trim().toLowerCase()
  if (!arg || arg === 'toggle') return !current
  if (arg === 'on') return true
  if (arg === 'off') return false
  return null
}

/** The config patch that sets one UI toggle. */
export function uiTogglePatch(key: UiToggleKey, next: boolean): Record<string, unknown> {
  return { preferences: { ui: { [key]: next } } }
}
