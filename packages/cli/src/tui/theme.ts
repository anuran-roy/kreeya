import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { UiPreferences } from '@kreeya/protocol'

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Must be #RRGGBB hex')

export const ThemeSchema = z.object({
  id: z.string(),
  name: z.string(),
  appearance: z.enum(['dark', 'light']),
  colors: z.object({
    bg: HexColorSchema,
    surface: HexColorSchema,
    border: HexColorSchema,
    borderFocused: HexColorSchema,
    text: HexColorSchema,
    textMuted: HexColorSchema,
    accent: HexColorSchema,
    userPrompt: HexColorSchema,
    assistantText: HexColorSchema,
    thinkingText: HexColorSchema,
    toolHeader: HexColorSchema,
    diffAdd: HexColorSchema,
    diffRemove: HexColorSchema,
    success: HexColorSchema,
    warning: HexColorSchema,
    danger: HexColorSchema,
    badgeBg: HexColorSchema,
    badgeText: HexColorSchema,
  }),
})

export type KreeyaTheme = z.infer<typeof ThemeSchema>

export const BUILTIN_THEMES: Record<string, KreeyaTheme> = {
  'kreeya-dark': {
    id: 'kreeya-dark',
    name: 'Kreeya Dark',
    appearance: 'dark',
    colors: {
      bg: '#0f1117',
      surface: '#161b22',
      border: '#30363d',
      borderFocused: '#58a6ff',
      text: '#e6edf3',
      textMuted: '#8b949e',
      accent: '#58a6ff',
      userPrompt: '#79c0ff',
      assistantText: '#e6edf3',
      thinkingText: '#8b949e',
      toolHeader: '#d2a8ff',
      diffAdd: '#3fb950',
      diffRemove: '#f85149',
      success: '#3fb950',
      warning: '#d29922',
      danger: '#f85149',
      badgeBg: '#1f6feb',
      badgeText: '#ffffff',
    },
  },
  'kreeya-light': {
    id: 'kreeya-light',
    name: 'Kreeya Light',
    appearance: 'light',
    colors: {
      bg: '#ffffff',
      surface: '#f6f8fa',
      border: '#d0d7de',
      borderFocused: '#0969da',
      text: '#1f2328',
      textMuted: '#656d76',
      accent: '#0969da',
      userPrompt: '#0550ae',
      assistantText: '#1f2328',
      thinkingText: '#656d76',
      toolHeader: '#8250df',
      diffAdd: '#1a7f37',
      diffRemove: '#cf222e',
      success: '#1a7f37',
      warning: '#9a6700',
      danger: '#cf222e',
      badgeBg: '#0969da',
      badgeText: '#ffffff',
    },
  },
  'high-contrast': {
    id: 'high-contrast',
    name: 'High Contrast',
    appearance: 'dark',
    colors: {
      bg: '#000000',
      surface: '#0a0a0a',
      border: '#ffffff',
      borderFocused: '#ffff00',
      text: '#ffffff',
      textMuted: '#cccccc',
      accent: '#00ffff',
      userPrompt: '#00ff00',
      assistantText: '#ffffff',
      thinkingText: '#aaaaaa',
      toolHeader: '#ff00ff',
      diffAdd: '#00ff00',
      diffRemove: '#ff3333',
      success: '#00ff00',
      warning: '#ffff00',
      danger: '#ff3333',
      badgeBg: '#00ffff',
      badgeText: '#000000',
    },
  },
  nord: {
    id: 'nord',
    name: 'Nord',
    appearance: 'dark',
    colors: {
      bg: '#2e3440',
      surface: '#3b4252',
      border: '#4c566a',
      borderFocused: '#88c0d0',
      text: '#eceff4',
      textMuted: '#d8dee9',
      accent: '#88c0d0',
      userPrompt: '#a3be8c',
      assistantText: '#eceff4',
      thinkingText: '#81a1c1',
      toolHeader: '#b48ead',
      diffAdd: '#a3be8c',
      diffRemove: '#bf616a',
      success: '#a3be8c',
      warning: '#ebcb8b',
      danger: '#bf616a',
      badgeBg: '#5e81ac',
      badgeText: '#eceff4',
    },
  },
  'catppuccin-mocha': {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    appearance: 'dark',
    colors: {
      bg: '#1e1e2e',
      surface: '#313244',
      border: '#45475a',
      borderFocused: '#89b4fa',
      text: '#cdd6f4',
      textMuted: '#a6adc8',
      accent: '#89b4fa',
      userPrompt: '#a6e3a1',
      assistantText: '#cdd6f4',
      thinkingText: '#9399b2',
      toolHeader: '#cba6f7',
      diffAdd: '#a6e3a1',
      diffRemove: '#f38ba8',
      success: '#a6e3a1',
      warning: '#f9e2af',
      danger: '#f38ba8',
      badgeBg: '#89b4fa',
      badgeText: '#1e1e2e',
    },
  },
  'ansi-16': {
    id: 'ansi-16',
    name: 'ANSI 16 Monochrome',
    appearance: 'dark',
    colors: {
      bg: '#000000',
      surface: '#000000',
      border: '#808080',
      borderFocused: '#ffffff',
      text: '#ffffff',
      textMuted: '#808080',
      accent: '#ffffff',
      userPrompt: '#ffffff',
      assistantText: '#ffffff',
      thinkingText: '#808080',
      toolHeader: '#ffffff',
      diffAdd: '#00ff00',
      diffRemove: '#ff0000',
      success: '#00ff00',
      warning: '#ffff00',
      danger: '#ff0000',
      badgeBg: '#808080',
      badgeText: '#000000',
    },
  },
}

export async function loadCustomTheme(
  name: string,
  kreeyaHome = process.env.KREEYA_HOME ?? path.join(os.homedir(), '.kreeya'),
): Promise<KreeyaTheme | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return null
  const filePath = path.join(kreeyaHome, 'themes', `${name}.json`)
  const raw = await fs.readFile(filePath, 'utf8').catch(() => null)
  if (!raw) return null
  return ThemeSchema.parse(JSON.parse(raw))
}

export async function resolveEffectiveTheme(opts: {
  ui: UiPreferences
  cliThemeOverride?: string
  kreeyaHome?: string
  env?: NodeJS.ProcessEnv
}): Promise<KreeyaTheme> {
  const env = opts.env ?? process.env
  if (env.NO_COLOR === '1' || env.TERM === 'dumb') {
    return BUILTIN_THEMES['ansi-16']
  }

  const themeName = opts.cliThemeOverride ?? opts.ui.theme
  const base =
    BUILTIN_THEMES[themeName] ??
    (await loadCustomTheme(themeName, opts.kreeyaHome).catch(() => null)) ??
    BUILTIN_THEMES['kreeya-dark']

  // Apply only safe, validated overrides (never overriding danger/warning security slots)
  return {
    ...base,
    colors: {
      ...base.colors,
      ...(opts.ui.themeOverrides.accent ? { accent: opts.ui.themeOverrides.accent } : {}),
      ...(opts.ui.themeOverrides.border ? { border: opts.ui.themeOverrides.border } : {}),
      ...(opts.ui.themeOverrides.bg ? { bg: opts.ui.themeOverrides.bg } : {}),
      ...(opts.ui.themeOverrides.text ? { text: opts.ui.themeOverrides.text } : {}),
      ...(opts.ui.themeOverrides.textMuted ? { textMuted: opts.ui.themeOverrides.textMuted } : {}),
    },
  }
}
