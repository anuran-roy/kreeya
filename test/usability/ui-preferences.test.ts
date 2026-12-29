import { describe, expect, it } from 'vitest'
import { mergeMonotonic } from '@kreeya/config'
import { KreeyaConfigSchema, UiPreferencesSchema } from '@kreeya/protocol'

describe('UI preference repo overlays', () => {
  it('carries every UiPreferences field through a trusted repo overlay', () => {
    const parent = KreeyaConfigSchema.parse({})
    // Flip every boolean preference so a dropped key would show up as the default value.
    const flipped: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parent.preferences.ui)) {
      if (typeof value === 'boolean') flipped[key] = !value
    }
    expect(Object.keys(flipped)).toContain('showTimestamps')

    const merged = mergeMonotonic(parent, { preferences: { ui: flipped } }, true)
    for (const [key, value] of Object.entries(flipped)) {
      expect(merged.preferences.ui[key as keyof typeof merged.preferences.ui], key).toBe(value)
    }
  })

  it('inherits omitted UI fields from the parent instead of resetting them to defaults', () => {
    const parent = KreeyaConfigSchema.parse({ preferences: { ui: { showThinking: false } } })
    const merged = mergeMonotonic(parent, { preferences: { ui: { showTimestamps: false } } }, true)
    expect(merged.preferences.ui.showTimestamps).toBe(false)
    expect(merged.preferences.ui.showThinking).toBe(false)
  })

  it('still validates overlay values', () => {
    const parent = KreeyaConfigSchema.parse({})
    expect(() => mergeMonotonic(parent, { preferences: { ui: { theme: '' } } }, true)).toThrow()
    expect(() =>
      mergeMonotonic(parent, { preferences: { ui: { showTimestamps: 'yes' } } }, true),
    ).toThrow()
  })

  it('defaults showTimestamps on', () => {
    expect(UiPreferencesSchema.parse({}).showTimestamps).toBe(true)
  })
})
