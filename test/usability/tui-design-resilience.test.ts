import { describe, expect, it } from 'vitest'
import {
  displayWidth,
  formatResponsiveFooterBar,
  formatResponsiveTopBar,
  isBelowMinSize,
  MIN_TERMINAL_HEIGHT,
  MIN_TERMINAL_WIDTH,
  padEndToWidth,
  parseCliArgs,
  renderApprovalModalContent,
  renderTooSmallScreen,
  renderWelcomeEmptyState,
  resolveFrontmostEscLayer,
  resolveFrontmostLayer,
  truncateToWidth,
} from '@kreeya/cli'

describe('TUI Design Resilience: Unicode/RTL width, resize gates, accessible symbols & modals', () => {
  it('computes display widths for ASCII, CJK, emoji, combining marks, and preserves Arabic RTL without reversing', () => {
    expect(displayWidth('kreeya')).toBe(6)
    expect(displayWidth('日本語')).toBe(6) // 3 wide CJK chars = 6 cells
    expect(displayWidth('🚀✅')).toBe(4) // 2 emoji = 4 cells
    expect(displayWidth('e\u0301')).toBe(1) // combining acute accent = 0 width

    // Arabic text must NEVER be reversed or mutated
    const arabic = 'مرحبا بالعالم'
    expect(truncateToWidth(arabic, 20)).toBe(arabic)

    // Grapheme-safe truncation respects cell width
    const clippedCjk = truncateToWidth('日本語テスト', 7)
    expect(displayWidth(clippedCjk)).toBeLessThanOrEqual(7)
    expect(clippedCjk.endsWith('…')).toBe(true)

    const padded = padEndToWidth('日本', 6)
    expect(displayWidth(padded)).toBe(6)
  })

  it('enforces minimum terminal size gate (60x14) and renders polite resize screen', () => {
    expect(isBelowMinSize(MIN_TERMINAL_WIDTH - 1, 24)).toBe(true)
    expect(isBelowMinSize(80, MIN_TERMINAL_HEIGHT - 1)).toBe(true)
    expect(isBelowMinSize(80, 24)).toBe(false)

    const msg = renderTooSmallScreen(45, 10)
    expect(msg).toContain('! Terminal too small')
    expect(msg).toContain('45×10')
    expect(msg).toContain(`${MIN_TERMINAL_WIDTH}×${MIN_TERMINAL_HEIGHT}`)
  })

  it('keeps responsive top and bottom bars within terminal width across narrow (60) and wide (120) sizes', () => {
    const usage = {
      inputTokens: 2450,
      outputTokens: 610,
      cachedTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.02,
    }

    for (const width of [60, 80, 120]) {
      const top = formatResponsiveTopBar({
        sessionId: 'sess_abc123',
        status: 'running',
        netBlocked: true,
        classifierMode: 'enforce',
        activeSkillsCount: 2,
        pendingSkillsCount: 1,
        busy: true,
        width,
      })
      expect(displayWidth(top)).toBeLessThanOrEqual(width)
      expect(top).toContain('● running') // Symbol-paired accessible busy state

      const bottom = formatResponsiveFooterBar({
        model: 'openrouter/anthropic/claude-sonnet-4',
        showTokenCounter: true,
        usage,
        busy: false,
        width,
      })
      expect(displayWidth(bottom)).toBeLessThanOrEqual(width)
      expect(bottom).toContain('model:')
    }
  })

  it('renders designed welcome empty state, focused Approval Modal, and parses CLI --help/--version/--no-color', () => {
    const welcome = renderWelcomeEmptyState({
      sessionId: 'sess_1',
      model: 'openai/gpt-4.1',
      worktreePath: '/tmp/wt',
      pendingSkillsCount: 2,
    })
    expect(welcome).toContain('kreeya — local-first confined agent harness')
    expect(welcome).toContain('! 2 pending skills waiting for review')

    const approval = renderApprovalModalContent(
      {
        approvalId: 'appr_123',
        tool: 'shell',
        command: 'rm -rf ./dist',
        reason: 'destructive local delete',
      },
      64,
    )
    expect(approval).toContain('! Approval Required (shell)')
    expect(approval).toContain('[y] Allow Once')
    expect(approval).toContain('[s] Allow Session')
    expect(approval).toContain('[n / Esc] Deny')

    expect(parseCliArgs(['--help']).showHelp).toBe(true)
    expect(parseCliArgs(['--version']).showVersion).toBe(true)
    expect(parseCliArgs(['--no-color']).noColor).toBe(true)
  })

  it('routes Esc strictly to the visible component with the largest z-index (frontmost)', () => {
    const fired: string[] = []
    const mk = (id: string, zIndex: number, visible: boolean) => ({
      id,
      zIndex,
      visible,
      onEscape: () => {
        fired.push(id)
      },
    })

    // Nested stack: activeTurn (0) < subagentInspect (1) < settings (100) < approval (110) < modelPicker (120) < apiKey (130)
    const layers = [
      mk('activeTurn', 0, true),
      mk('subagentInspect', 1, true),
      mk('settings', 100, true),
      mk('approval', 110, true),
      mk('modelPicker', 120, true),
      mk('apiKey', 130, true),
      mk('tooSmall', 200, false),
    ]
    const winner1 = resolveFrontmostEscLayer(layers)
    expect(winner1?.id).toBe('apiKey')
    winner1?.onEscape()
    expect(fired).toEqual(['apiKey'])

    // Once apiKey closes, modelPicker (120) wins over approval (110) and settings (100)
    layers[5].visible = false
    const winner2 = resolveFrontmostEscLayer(layers)
    expect(winner2?.id).toBe('modelPicker')

    // Once modals close, subagentInspect (1) wins over activeTurn (0)
    layers[4].visible = false
    layers[3].visible = false
    layers[2].visible = false
    const winner3 = resolveFrontmostEscLayer(layers)
    expect(winner3?.id).toBe('subagentInspect')

    // When nothing is visible, returns null
    expect(resolveFrontmostEscLayer([mk('a', 100, false), mk('b', 120, false)])).toBeNull()

    // Generic resolveFrontmostLayer routes ANY key (Enter, arrows, Ctrl+M, etc.) strictly to max z-index
    const keyLog: string[] = []
    const uiLayers = [
      { id: 'mainWorkspace', zIndex: 0, visible: true, onKey: (k: { name?: string }) => keyLog.push(`main:${k.name}`) },
      { id: 'settings', zIndex: 100, visible: true, onKey: (k: { name?: string }) => keyLog.push(`settings:${k.name}`) },
      { id: 'approval', zIndex: 110, visible: true, onKey: (k: { name?: string }) => keyLog.push(`approval:${k.name}`) },
      { id: 'agents', zIndex: 120, visible: true, onKey: (k: { name?: string }) => keyLog.push(`agents:${k.name}`) },
    ]
    resolveFrontmostLayer(uiLayers)?.onKey({ name: 'return' })
    resolveFrontmostLayer(uiLayers)?.onKey({ name: 'down' })
    expect(keyLog).toEqual(['agents:return', 'agents:down'])
  })
})
