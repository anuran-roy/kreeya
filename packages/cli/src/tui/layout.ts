import { TokenUsageSummary } from '../tui'

export const MIN_TERMINAL_WIDTH = 60
export const MIN_TERMINAL_HEIGHT = 14
export const MAX_CONTENT_WIDTH = 120
/** `/btw` side panel takes at most this fraction of the terminal width. */
export const BTW_PANEL_MAX_WIDTH_RATIO = 0.35

/** Width in cells of the `/btw` side panel: up to 35% of the window, never more. */
export function computeBtwPanelWidth(termWidth: number): number {
  if (!Number.isFinite(termWidth) || termWidth <= 0) return 0
  return Math.max(1, Math.floor(termWidth * BTW_PANEL_MAX_WIDTH_RATIO))
}

export interface UiKeyEvent {
  name?: string
  ctrl?: boolean
  shift?: boolean
  /** Cmd on macOS terminals that report it (kitty protocol, iTerm2, Ghostty). */
  meta?: boolean
  option?: boolean
  super?: boolean
  sequence?: string
  preventDefault?: () => void
}

export interface UiLayer {
  id: string
  zIndex: number
  visible: boolean
  onKey: (key: UiKeyEvent) => void | Promise<void>
}

export interface EscLayer {
  id: string
  zIndex: number
  visible: boolean
  onEscape: () => void | Promise<void>
}

/**
 * Selects the single visible component with the largest z-index (the frontmost component).
 * Ties break in favor of the later-registered layer (matching painter's order).
 */
export function resolveFrontmostLayer<T extends { zIndex: number; visible: boolean }>(
  layers: readonly T[],
): T | null {
  let winner: T | null = null
  for (const layer of layers) {
    if (!layer.visible) continue
    if (!winner || layer.zIndex >= winner.zIndex) {
      winner = layer
    }
  }
  return winner
}

export function resolveFrontmostEscLayer(layers: readonly EscLayer[]): EscLayer | null {
  return resolveFrontmostLayer(layers)
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Computes terminal display width in cells (ASCII = 1, combining/ZWJ = 0, CJK/wide/emoji = 2).
 * Never mutates or reverses logical text (safe for Arabic/Hebrew RTL).
 */
export function displayWidth(input: string): number {
  let width = 0
  for (const { segment } of segmenter.segment(input)) {
    const cp = segment.codePointAt(0)
    if (cp === undefined) continue
    // Control chars and combining diacritics / zero-width joiners occupy 0 cells
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue
    if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) continue
    if (/^\p{Mark}$/u.test(segment)) continue

    // Emoji clusters (surrogate pairs / Extended_Pictographic / regional flags) = 2 cells
    if (/\p{Extended_Pictographic}/u.test(segment) || segment.length > 2) {
      width += 2
      continue
    }

    // East Asian Wide / Fullwidth CJK ranges = 2 cells
    if (isWideCodePoint(cp)) {
      width += 2
    } else {
      width += 1
    }
  }
  return width
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

/**
 * Truncates text on grapheme-cluster boundaries to fit `maxCells`, appending `…` when clipped.
 */
export function truncateToWidth(input: string, maxCells: number): string {
  if (maxCells <= 0) return ''
  if (displayWidth(input) <= maxCells) return input
  if (maxCells === 1) return '…'

  let acc = ''
  let used = 0
  const limit = maxCells - 1
  for (const { segment } of segmenter.segment(input)) {
    const w = displayWidth(segment)
    if (used + w > limit) break
    acc += segment
    used += w
  }
  return `${acc}…`
}

/**
 * Wraps atomic tokens (e.g. provider pills) into lines that each fit within `maxCells`.
 * Tokens are never split across lines; a token wider than `maxCells` is truncated on its own line.
 */
export function wrapTokensToWidth(tokens: readonly string[], maxCells: number): string[] {
  if (maxCells <= 0) return ['']
  const lines: string[] = []
  let current = ''
  let currentWidth = 0

  const startLine = (token: string) => {
    const tokenWidth = displayWidth(token)
    if (tokenWidth <= maxCells) {
      current = token
      currentWidth = tokenWidth
    } else {
      current = truncateToWidth(token, maxCells)
      currentWidth = displayWidth(current)
    }
  }

  for (const token of tokens) {
    const tokenWidth = displayWidth(token)
    if (currentWidth === 0) {
      startLine(token)
    } else if (currentWidth + 1 + tokenWidth <= maxCells) {
      current += ` ${token}`
      currentWidth += 1 + tokenWidth
    } else {
      lines.push(current)
      startLine(token)
    }
  }
  if (currentWidth > 0 || lines.length === 0) lines.push(current)
  return lines
}

function takePrefixByWidth(input: string, maxCells: number): string {
  let acc = ''
  let used = 0
  for (const { segment } of segmenter.segment(input)) {
    const w = displayWidth(segment)
    if (used + w > maxCells) break
    acc += segment
    used += w
  }
  return acc
}

export interface WrapTextOptions {
  /** Prefix for the first line (counts toward the width budget). */
  firstPrefix?: string
  /** Prefix for continuation lines (defaults to `firstPrefix`). */
  continuationPrefix?: string
}

/**
 * Word-wraps text to fit `maxCells` per line, preserving explicit newlines.
 * Long words are hard-split on grapheme boundaries. Prefixes count toward the width budget.
 */
export function wrapTextToWidth(
  input: string,
  maxCells: number,
  opts: WrapTextOptions = {},
): string[] {
  const width = Math.max(1, maxCells)
  const firstPrefix = opts.firstPrefix ?? ''
  const continuationPrefix = opts.continuationPrefix ?? firstPrefix
  const lines: string[] = []
  let lineIndex = 0

  const prefixFor = (idx: number) => (idx === 0 ? firstPrefix : continuationPrefix)
  const availableFor = (idx: number) => Math.max(1, width - displayWidth(prefixFor(idx)))
  const pushLine = (content: string) => {
    lines.push(`${prefixFor(lineIndex)}${content}`)
    lineIndex++
  }

  for (const paragraph of input.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean)
    if (words.length === 0) {
      pushLine('')
      continue
    }
    let current = ''
    let currentWidth = 0
    const flush = () => {
      pushLine(current)
      current = ''
      currentWidth = 0
    }
    for (const word of words) {
      let remaining = word
      while (remaining.length > 0) {
        const available = availableFor(lineIndex)
        const remainingWidth = displayWidth(remaining)
        if (currentWidth === 0) {
          if (remainingWidth <= available) {
            current = remaining
            currentWidth = remainingWidth
            remaining = ''
          } else {
            const chunk = takePrefixByWidth(remaining, available)
            const safeChunk =
              chunk || [...segmenter.segment(remaining)][0]?.segment || remaining.slice(0, 1)
            current = safeChunk
            currentWidth = displayWidth(safeChunk)
            remaining = remaining.slice(safeChunk.length)
            flush()
          }
        } else if (currentWidth + 1 + remainingWidth <= available) {
          current += ` ${remaining}`
          currentWidth += 1 + remainingWidth
          remaining = ''
        } else {
          flush()
        }
      }
    }
    if (currentWidth > 0) flush()
  }

  return lines.length > 0 ? lines : [firstPrefix]
}

export function padEndToWidth(input: string, targetCells: number): string {
  const truncated = truncateToWidth(input, targetCells)
  const w = displayWidth(truncated)
  return w < targetCells ? `${truncated}${' '.repeat(targetCells - w)}` : truncated
}

export function isBelowMinSize(width: number, height: number): boolean {
  return width < MIN_TERMINAL_WIDTH || height < MIN_TERMINAL_HEIGHT
}

export function renderTooSmallScreen(width: number, height: number): string {
  return [
    '',
    '  ! Terminal too small',
    '',
    `  Current: ${width}×${height}`,
    `  Minimum: ${MIN_TERMINAL_WIDTH}×${MIN_TERMINAL_HEIGHT}`,
    '',
    '  Resize your terminal window to continue.',
    '  Press Ctrl+C to quit.',
  ].join('\n')
}

export function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

/**
 * Responsive 1-line top bar with symbol-paired accessible status indicators.
 * Gracefully drops secondary badges on narrow terminals and truncates cleanly to `width`.
 */
/** Default classifier mode written by bootstrap.sh and used by all chrome badges until ui_state_sync arrives. */
export const DEFAULT_CLASSIFIER_MODE = 'shadow' as const

export function formatResponsiveTopBar(params: {
  sessionId: string
  status: string
  netBlocked: boolean
  nonoInstalled?: boolean
  nonoVersion?: string
  memoryCap?: 'cgroup' | 'rss-watchdog' | 'unsupported'
  trusted?: boolean
  classifierMode?: string
  activeSkillsCount: number
  pendingSkillsCount: number
  busy: boolean
  width: number
}): string {
  const stateSymbol = params.busy
    ? '● running'
    : params.status === 'interrupted'
      ? '! interrupted'
      : '○ ready'

  const leftParts = ['kreeya', stateSymbol]
  if (params.width >= 72) {
    leftParts.push(params.sessionId)
  }

  const rightParts: string[] = []
  if (params.pendingSkillsCount > 0) {
    rightParts.push(`! ${params.pendingSkillsCount} skill${params.pendingSkillsCount === 1 ? '' : 's'} pending`)
  } else if (params.activeSkillsCount > 0 && params.width >= 90) {
    rightParts.push(`✓ ${params.activeSkillsCount} skill${params.activeSkillsCount === 1 ? '' : 's'}`)
  }
  if (params.width >= 84) {
    if (params.nonoInstalled === false) {
      rightParts.push('nono:MISSING')
    } else {
      const ver = params.nonoVersion ? `v${params.nonoVersion}:` : ''
      rightParts.push(`nono:${ver}${params.netBlocked ? 'net-off' : 'net-allow'}`)
    }
    if (params.memoryCap === 'rss-watchdog') {
      rightParts.push('mem:watchdog')
    } else if (params.memoryCap === 'unsupported') {
      rightParts.push('mem:unsupported')
    }
    rightParts.push(params.trusted ? 'trusted' : 'untrusted')
    rightParts.push(`cls:${params.classifierMode ?? DEFAULT_CLASSIFIER_MODE}`)
  }

  const left = leftParts.join(' · ')
  const right = rightParts.join(' · ')
  const innerWidth = Math.max(20, params.width - 2)

  if (!right) return truncateToWidth(left, innerWidth)

  const gap = innerWidth - displayWidth(left) - displayWidth(right)
  if (gap >= 2) {
    return `${left}${' '.repeat(gap)}${right}`
  }
  return truncateToWidth(`${left} · ${right}`, innerWidth)
}

/**
 * Responsive 1-line below-prompt footer bar showing active model, optional token counter,
 * and right-aligned keyboard hints.
 */
export function formatUsdCost(costUsd: number): string {
  if (costUsd > 0 && costUsd < 0.01) {
    return `$${costUsd.toFixed(4)}`
  }
  return `$${costUsd.toFixed(2)}`
}

export function formatResponsiveFooterBar(params: {
  model: string
  showTokenCounter: boolean
  usage: TokenUsageSummary
  busy: boolean
  width: number
}): string {
  const leftParts: string[] = [`model: ${params.model}`]
  if (params.showTokenCounter) {
    const inStr = formatCompactCount(params.usage.inputTokens)
    const outStr = formatCompactCount(params.usage.outputTokens)
    leftParts.push(`tokens: ${inStr} in / ${outStr} out (${formatUsdCost(params.usage.costUsd)})`)
  }
  if (params.busy) {
    leftParts.push('⋯ working')
  }

  const left = leftParts.join('  ·  ')
  const hints =
    params.width >= 116
      ? 'Tab suggest · Ctrl+T tab · Ctrl+, settings · Ctrl+L redraw'
      : params.width >= 96
        ? 'Tab suggest · Ctrl+, settings · Ctrl+L redraw'
        : params.width >= 72
          ? 'Ctrl+, settings · Ctrl+L redraw'
          : ''

  const innerWidth = Math.max(20, params.width - 2)
  if (!hints) return truncateToWidth(left, innerWidth)

  const gap = innerWidth - displayWidth(left) - displayWidth(hints)
  if (gap >= 2) {
    return `${left}${' '.repeat(gap)}${hints}`
  }
  return truncateToWidth(left, innerWidth)
}

export function renderWelcomeEmptyState(params: {
  sessionId: string
  model: string
  worktreePath: string
  pendingSkillsCount: number
}): string {
  const lines = [
    '',
    '  kreeya — local-first confined agent harness',
    '',
    `  Session   ${params.sessionId}`,
    `  Model     ${params.model}`,
    `  Worktree  ${params.worktreePath}`,
    '',
    '  Quick start:',
    '    • Type a prompt and press Enter to begin a turn',
    '    • Prefix with ! to run a nono-confined shell command',
    '    • Type / for live command auto-suggest (Tab to complete)',
    '    • Press Ctrl+, to open Settings (models, themes, security, skills)',
    '    • Press Ctrl+L or /redraw if the terminal ever needs a clean repaint',
  ]
  if (params.pendingSkillsCount > 0) {
    lines.push(
      '',
      `  ! ${params.pendingSkillsCount} pending skill${params.pendingSkillsCount === 1 ? '' : 's'} waiting for review — open Settings (Ctrl+, → 4) or run /skills`,
    )
  }
  return lines.join('\n')
}

export interface ApprovalModalData {
  approvalId: string
  tool: string
  command: string
  reason: string
}

export function renderApprovalModalContent(data: ApprovalModalData, innerWidth = 64): string {
  const safeWidth = Math.max(36, Math.min(innerWidth, 92))
  const rule = '─'.repeat(safeWidth)
  const labeled = (label: string, value: string) =>
    wrapTextToWidth(value, safeWidth, {
      firstPrefix: label,
      continuationPrefix: ' '.repeat(label.length),
    })
  return [
    ...wrapTextToWidth(`! Approval Required (${data.tool})`, safeWidth, {
      continuationPrefix: '  ',
    }),
    rule,
    '',
    ...labeled('Command:  ', data.command),
    ...labeled('Reason:   ', data.reason),
    ...labeled('ID:       ', data.approvalId),
    '',
    rule,
    ...wrapTextToWidth('[y] Allow Once    [s] Allow Session    [n / Esc] Deny', safeWidth, {
      continuationPrefix: '  ',
    }),
  ].join('\n')
}
