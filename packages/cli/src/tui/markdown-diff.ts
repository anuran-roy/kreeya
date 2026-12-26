import {
  createMarkdownCodeBlockRenderer,
  DiffRenderable,
  fg,
  MarkdownRenderable,
  Renderable,
  StyledText,
  SyntaxStyle,
  TextRenderable,
  type NativeResourceOwner,
  type RenderContext,
  type StyleDefinitionInput,
  type TextChunk,
} from '@opentui/core'
import { KreeyaTheme } from './theme'

export type DiffLineKind = 'added' | 'removed' | 'hunk' | 'header' | 'context'

export function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ')
  ) {
    return 'header'
  }
  if (line.startsWith('@@ ')) {
    return 'hunk'
  }
  if (line.startsWith('+')) {
    return 'added'
  }
  if (line.startsWith('-')) {
    return 'removed'
  }
  return 'context'
}

/**
 * Returns true when the text looks like a unified git diff (e.g. from /diff or git diff).
 */
export function isUnifiedDiff(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('diff --git ')) return true
  const hasMinusHeader = /^---\s+\S+/m.test(trimmed)
  const hasPlusHeader = /^\+\+\+\s+\S+/m.test(trimmed)
  const hasHunk = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(trimmed)
  return (hasMinusHeader && hasPlusHeader) || hasHunk
}

/**
 * Returns true when a diff has unified hunk headers (`@@ -a,b +c,d @@`) that DiffRenderable can parse.
 */
export function hasUnifiedHunks(text: string): boolean {
  return /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(text)
}

export interface DiffThemePalette {
  addedFg: string
  removedFg: string
  addedBg: string
  removedBg: string
  addedContentBg: string
  removedContentBg: string
  hunkFg: string
  headerFg: string
  contextFg: string
}

export function getDiffPalette(theme: KreeyaTheme): DiffThemePalette {
  const isLight = theme.name === 'kreeya-light'
  return {
    addedFg: theme.colors.success,
    removedFg: theme.colors.danger,
    addedBg: isLight ? '#dcfce7' : '#122b1e',
    removedBg: isLight ? '#fee2e2' : '#2d1519',
    addedContentBg: isLight ? '#ecfdf5' : '#0f2419',
    removedContentBg: isLight ? '#fef2f2' : '#261216',
    hunkFg: theme.colors.accent,
    headerFg: theme.colors.textMuted,
    contextFg: theme.colors.text,
  }
}

export function buildMarkdownStyleDefs(theme: KreeyaTheme): Record<string, StyleDefinitionInput> {
  return {
    default: { fg: theme.colors.assistantText },
    conceal: { fg: theme.colors.textMuted },
    'markup.heading': { fg: theme.colors.accent, bold: true },
    'markup.heading.1': { fg: theme.colors.accent, bold: true, underline: true },
    'markup.heading.2': { fg: theme.colors.accent, bold: true },
    'markup.heading.3': { fg: theme.colors.userPrompt, bold: true },
    'markup.strong': { fg: theme.colors.text, bold: true },
    'markup.italic': { fg: theme.colors.text, italic: true },
    'markup.strikethrough': { fg: theme.colors.textMuted, strikethrough: true },
    'markup.raw': { fg: theme.colors.warning },
    'markup.raw.block': { fg: theme.colors.text },
    'markup.link.label': { fg: theme.colors.accent, underline: true },
    'markup.link.url': { fg: theme.colors.textMuted },
    'markup.list': { fg: theme.colors.accent },
    'markup.quote': { fg: theme.colors.thinkingText, italic: true },
    keyword: { fg: theme.colors.accent, bold: true },
    string: { fg: theme.colors.success },
    comment: { fg: theme.colors.textMuted, italic: true },
    number: { fg: theme.colors.warning },
    function: { fg: theme.colors.userPrompt },
    type: { fg: theme.colors.accent },
  }
}

export function createMarkdownSyntaxStyle(
  owner: NativeResourceOwner,
  theme: KreeyaTheme,
): SyntaxStyle {
  return SyntaxStyle.fromStyles(buildMarkdownStyleDefs(theme), owner)
}

/**
 * Builds a StyledText representation of a diff where removed lines (`-`) are red
 * and added lines (`+`) are green. Used for headerless ```diff snippets that lack @@ hunks.
 */
export function buildColoredDiffStyledText(diffText: string, theme: KreeyaTheme): StyledText {
  const palette = getDiffPalette(theme)
  const lines = diffText.replace(/\r\n/g, '\n').split('\n')
  const chunks: TextChunk[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const suffix = i < lines.length - 1 ? '\n' : ''
    const kind = classifyDiffLine(line)
    const color =
      kind === 'added'
        ? palette.addedFg
        : kind === 'removed'
          ? palette.removedFg
          : kind === 'hunk'
            ? palette.hunkFg
            : kind === 'header'
              ? palette.headerFg
              : palette.contextFg
    chunks.push(fg(color)(`${line}${suffix}`))
  }

  return new StyledText(chunks)
}

export function buildCompactDiffPreview(
  diffText: string,
  maxLines = 10,
): { preview: string; truncated: boolean; hiddenLines: number } {
  const lines = diffText.replace(/\r\n/g, '\n').split('\n')
  if (lines.length <= maxLines) {
    return { preview: diffText, truncated: false, hiddenLines: 0 }
  }
  const hiddenLines = lines.length - maxLines
  const preview = [
    ...lines.slice(0, maxLines),
    `… +${hiddenLines} more lines (press Ctrl+O to expand full diff)`,
  ].join('\n')
  return { preview, truncated: true, hiddenLines }
}

/**
 * Creates a diff Renderable:
 * - Full unified diffs (with @@ hunks) use OpenTUI's native DiffRenderable with
 *   red `-` removed lines and green `+` added lines.
 * - Headerless diff snippets fall back to a line-colored TextRenderable (red `-`, green `+`).
 */
export function createDiffRenderable(
  renderer: RenderContext,
  id: string,
  diffText: string,
  theme: KreeyaTheme,
  syntaxStyle: SyntaxStyle,
): Renderable {
  const palette = getDiffPalette(theme)
  if (hasUnifiedHunks(diffText)) {
    return new DiffRenderable(renderer, {
      id,
      diff: diffText,
      view: 'unified',
      width: '100%',
      flexShrink: 0,
      fg: palette.contextFg,
      syntaxStyle,
      showLineNumbers: true,
      lineNumberFg: theme.colors.textMuted,
      addedSignColor: palette.addedFg,
      removedSignColor: palette.removedFg,
      addedBg: palette.addedBg,
      removedBg: palette.removedBg,
      addedContentBg: palette.addedContentBg,
      removedContentBg: palette.removedContentBg,
      wrapMode: 'word',
    })
  }

  return new TextRenderable(renderer, {
    id,
    width: '100%',
    flexShrink: 0,
    content: buildColoredDiffStyledText(diffText, theme),
  })
}

let diffBlockSeq = 0

/**
 * Creates a streaming-capable OpenTUI MarkdownRenderable (like Streamdown for terminals)
 * with custom ```diff / ```patch block rendering (red `-` removed lines, green `+` added lines).
 */
export function createStreamingMarkdownRenderable(opts: {
  renderer: RenderContext
  id: string
  content: string
  streaming: boolean
  theme: KreeyaTheme
  syntaxStyle: SyntaxStyle
}): MarkdownRenderable {
  const renderDiffBlock = (block: { text: string }) =>
    createDiffRenderable(
      opts.renderer,
      `md-diff-${++diffBlockSeq}`,
      block.text,
      opts.theme,
      opts.syntaxStyle,
    )

  return new MarkdownRenderable(opts.renderer, {
    id: opts.id,
    width: '100%',
    flexShrink: 0,
    content: opts.content,
    syntaxStyle: opts.syntaxStyle,
    fg: opts.theme.colors.assistantText,
    conceal: true,
    streaming: opts.streaming,
    tableOptions: {
      style: 'grid',
      borderColor: opts.theme.colors.border,
    },
    renderBlock: createMarkdownCodeBlockRenderer({
      diff: renderDiffBlock,
      patch: renderDiffBlock,
    }),
  })
}
