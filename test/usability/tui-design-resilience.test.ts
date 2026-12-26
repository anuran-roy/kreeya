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
})
