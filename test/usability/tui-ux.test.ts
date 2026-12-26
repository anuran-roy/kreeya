import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AutoSuggestEngine,
  cycleMaxToolCalls,
  dispatchCliInput,
  formatFooterBar,
  formatHeaderSummary,
  KreeyaIpcClient,
  SettingsModalController,
} from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { DaemonPushEvent, KreeyaConfigSchema, SessionState, UiPreferencesSchema } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-tuiux-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const x = 1\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('TUI UX: AutoSuggestEngine, Settings Dialog, /redraw, and Below-Prompt Model/Token Bar', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('suggests slash commands, dynamic arguments (/theme, /approve, /tokens), and safe history prefixes', () => {
    const engine = new AutoSuggestEngine()
    const ctx = {
      pendingSkills: [
        {
          id: 'my-linter',
          canonicalDir: '/repo/.agents/skills/my-linter',
          sha256: 'abcdef123456',
          source: 'repo-locked' as const,
          description: 'Runs repo linter',
        },
      ],
      history: [
        { id: '1', prompt: 'fix the build pipeline', sessionId: 's1', repoRoot: '/r', ts: '2026-01-01T00:00:00Z' },
        { id: '2', prompt: '/login openai sk-proj-secret1234567890', sessionId: 's1', repoRoot: '/r', ts: '2026-01-01T00:01:00Z' },
      ],
    }

    // Slash command matching
    const slashMatches = engine.update('/re', ctx)
    expect(slashMatches.map((m) => m.value)).toEqual(['/resume', '/reload', '/redraw'])
    engine.moveSelection(1)
    engine.moveSelection(1)
    expect(engine.acceptSelected()).toBe('/redraw')
    expect(engine.isOpen).toBe(false)

    // Dynamic /theme argument completion
    const themeMatches = engine.update('/theme n', ctx)
    expect(themeMatches.map((m) => m.value)).toEqual(['/theme nord'])

    // Dynamic /approve argument completion
    const skillMatches = engine.update('/approve my', ctx)
    expect(skillMatches.map((m) => m.value)).toEqual(['/approve my-linter'])

    // Dynamic /tokens argument completion
    const tokenMatches = engine.update('/tokens ', ctx)
    expect(tokenMatches.map((m) => m.value)).toEqual(['/tokens on', '/tokens off', '/tokens toggle'])

    // History prefix completion (never suggests sensitive /login)
    const histMatches = engine.update('fix', ctx)
    expect(histMatches.map((m) => m.value)).toEqual(['fix the build pipeline'])
    expect(engine.formatPopup()).toContain('fix the build pipeline')

    // @file workspace mention autocomplete preserves prefix before @
    const fileCtx = {
      ...ctx,
      workspaceFiles: ['README.md', 'src/index.ts', 'src/utils/format.ts'],
    }
    const fileMatches = engine.update('Explain @ind', fileCtx)
    expect(fileMatches[0]?.label).toBe('@src/index.ts')
    expect(engine.acceptSelected()).toBe('Explain @src/index.ts ')

    // Dismiss hides popup
    engine.dismiss()
    expect(engine.isOpen).toBe(false)
  })

  it('formats below-prompt bar with active model and toggleable token counter, and renders Settings Dialog tabs', () => {
    const usage = {
      inputTokens: 1250,
      outputTokens: 340,
      cachedTokens: 200,
      reasoningTokens: 0,
      costUsd: 0.012,
    }

    const withTokens = formatFooterBar({
      model: 'anthropic/sonnet',
      showTokenCounter: true,
      usage,
    })
    expect(withTokens).toContain('model: anthropic/sonnet')
    expect(withTokens).toContain('tokens: 1.3k in / 340 out ($0.01)')

    const withoutTokens = formatFooterBar({
      model: 'anthropic/sonnet',
      showTokenCounter: false,
      usage,
    })
    expect(withoutTokens).toContain('model: anthropic/sonnet')
    expect(withoutTokens).not.toContain('tokens:')

    const sampleSession: SessionState = {
      sessionId: 'sess_ui',
      parentSessionId: null,
      rootSessionId: 'sess_ui',
      depth: 0,
      mode: 'root',
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/scratch/sess_ui/worktree',
      scratchPath: '/tmp/scratch/sess_ui',
      configGeneration: 2,
      configHash: 'hash',
      turnCount: 3,
      breaker: { consecutiveBlocks: 0, sessionBlocks: 1 },
      approvedSkills: [],
      status: 'idle',
      updatedAt: new Date().toISOString(),
    }

    expect(formatHeaderSummary(sampleSession, 0, 2, { classifierMode: 'shadow' })).toContain(
      '2 skills pending',
    )

    const modal = new SettingsModalController('kreeya-dark')
    expect(cycleMaxToolCalls(200, 1)).toBe(-1)
    expect(cycleMaxToolCalls(-1, 1)).toBe(10)
    expect(KreeyaConfigSchema.parse({ preferences: { maxToolCalls: -1 } }).preferences.maxToolCalls).toBe(-1)
    expect(() => KreeyaConfigSchema.parse({ preferences: { maxToolCalls: 0 } })).toThrow()

    modal.selectTab('models')
    const modelsRendered = modal.renderContent({
      session: sampleSession,
      ui: UiPreferencesSchema.parse({ showTokenCounter: true }),
      model: 'anthropic/sonnet',
      thinkingLevel: 'medium',
      maxToolCalls: -1,
      classifierMode: 'shadow',
      netBlocked: true,
      activeSkills: [],
      pendingSkills: [],
    })
    expect(modelsRendered).toContain('Max Tool Calls')
    expect(modelsRendered).toContain('unlimited (-1)')
    modal.selectTab('appearance')

    const rendered = modal.renderContent({
      session: sampleSession,
      ui: UiPreferencesSchema.parse({ showTokenCounter: true }),
      model: 'anthropic/sonnet',
      thinkingLevel: 'medium',
      classifierMode: 'shadow',
      netBlocked: true,
      activeSkills: [],
      pendingSkills: [],
    })
    expect(rendered).toContain('Token Counter (below prompt)')
    expect(rendered).toContain('ON')

    modal.nextTab(1)
    expect(modal.activeTab).toBe('models')
  })

  it('handles /redraw client-side and /tokens toggle live over kreeyad RPC with usage in ui_state_sync', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-tuiux-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'ux-1')

    // Record usage so ui_state_sync carries live totals
    daemon.usageLedger.record('ux-1', {
      inputTokens: 500,
      outputTokens: 120,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.005,
    })

    // /redraw returns shouldRedraw: true without calling daemon
    const redrawRes = await dispatchCliInput(client, 'ux-1', '/redraw')
    expect(redrawRes).toEqual({ output: '', shouldRedraw: true })

    // Attach and verify initialSync carries usage + /tokens off pushes ui_config_updated
    const pushes: DaemonPushEvent[] = []
    const conn = await client.attach('ux-1', (ev) => pushes.push(ev))
    expect(conn.initialSync.event).toBe('ui_state_sync')
    if (conn.initialSync.event === 'ui_state_sync') {
      expect(conn.initialSync.usage.inputTokens).toBe(500)
      expect(conn.initialSync.usage.outputTokens).toBe(120)
    }

    const offRes = await dispatchCliInput(client, 'ux-1', '/tokens off')
    expect(offRes.output).toContain('disabled')
    await new Promise((r) => setTimeout(r, 30))

    const uiPush = pushes.find((e) => e.event === 'ui_config_updated')
    expect(uiPush).toBeDefined()
    if (uiPush && uiPush.event === 'ui_config_updated') {
      expect(uiPush.ui.showTokenCounter).toBe(false)
    }

    const toggleRes = await dispatchCliInput(client, 'ux-1', '/tokens toggle')
    expect(toggleRes.output).toContain('enabled')

    conn.detach()
  })
})
