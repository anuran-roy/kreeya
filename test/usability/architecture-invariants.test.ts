import { describe, expect, it } from 'vitest'
import { AutoSuggestEngine, HELP_TEXT, SettingsModalController } from '@kreeya/cli'
import {
  DaemonPushEventSchema,
  findSlashCommand,
  isControlOnlySlashCommand,
  SLASH_COMMANDS,
  UI_TOGGLES,
  UiPreferencesSchema,
} from '@kreeya/protocol'

describe('Architecture invariants: UI toggles, slash catalog, and IPC push schema', () => {
  it('derives Settings Appearance rows, slash commands, /help and auto-suggest from UI_TOGGLES & SLASH_COMMANDS', () => {
    const prefs = UiPreferencesSchema.parse({})
    const modal = new SettingsModalController('kreeya-dark')
    const rows = modal.getRows({
      session: {
        sessionId: 'sess-1',
        parentSessionId: null,
        rootSessionId: 'sess-1',
        depth: 0,
        mode: 'root',
        repoRoot: '/tmp/repo',
        worktreePath: '/tmp/repo',
        scratchPath: '/tmp/scratch',
        configGeneration: 1,
        configHash: 'h',
        turnCount: 0,
        breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
        approvedSkills: [],
        status: 'idle',
        updatedAt: new Date().toISOString(),
      },
      ui: prefs,
      model: 'openrouter/test',
      thinkingLevel: 'off',
      classifierMode: 'enforce',
      netBlocked: true,
      activeSkills: [],
      pendingSkills: [],
    })

    for (const toggle of UI_TOGGLES) {
      expect(rows.some((r) => r.id === toggle.key)).toBe(true)
      if (toggle.slash) {
        expect(findSlashCommand(`/${toggle.slash}`)).toBeDefined()
        expect(HELP_TEXT).toContain(`/${toggle.slash}`)
        expect(isControlOnlySlashCommand(`/${toggle.slash} off`)).toBe(true)
      }
    }

    const suggest = new AutoSuggestEngine()
    for (const cmd of SLASH_COMMANDS) {
      if (cmd.hidden) continue
      expect(HELP_TEXT).toContain(`/${cmd.name}`)
      const matches = suggest.update(`/${cmd.name}`, { pendingSkills: [], history: [] })
      expect(matches.some((m) => m.value === `/${cmd.name}`)).toBe(true)
    }

    // /push was previously missing from auto-suggest; catalog guarantees it stays present
    expect(suggest.update('/pu', { pendingSkills: [], history: [] }).map((m) => m.value)).toContain('/push')
    expect(suggest.update('/timestamps ', { pendingSkills: [], history: [] }).map((m) => m.value)).toEqual([
      '/timestamps on',
      '/timestamps off',
      '/timestamps toggle',
    ])
  })

  it('validates DaemonPushEvent frames at the IPC seam via DaemonPushEventSchema', () => {
    const uiCfg = DaemonPushEventSchema.parse({
      event: 'ui_config_updated',
      generation: 3,
      ui: { showTimestamps: false },
    })
    expect(uiCfg.event).toBe('ui_config_updated')
    if (uiCfg.event === 'ui_config_updated') {
      expect(uiCfg.ui.showTimestamps).toBe(false)
      expect(uiCfg.ui.showThinking).toBe(true)
    }

    const toolCall = DaemonPushEventSchema.parse({
      event: 'tool_call',
      sessionId: 's1',
      turn: 1,
      tool: 'read_file',
      target: 'src/app.ts',
      ts: '2026-01-02T09:05:07.000Z',
    })
    expect(toolCall.event).toBe('tool_call')

    expect(() =>
      DaemonPushEventSchema.parse({
        event: 'ui_config_updated',
        generation: 3,
        ui: { showTimestamps: 'yes' },
      }),
    ).toThrow()
  })
})
