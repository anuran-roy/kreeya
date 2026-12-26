import { describe, expect, it } from 'vitest'
import {
  buildColoredDiffStyledText,
  buildCompactDiffPreview,
  buildMarkdownStyleDefs,
  BUILTIN_THEMES,
  classifyDiffLine,
  getDiffPalette,
  hasUnifiedHunks,
  isUnifiedDiff,
} from '@kreeya/cli'

const SAMPLE_GIT_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' export function greet() {',
  '-  return "hello"',
  '+  return "hello kreeya"',
  ' }',
].join('\n')

describe('Streaming Markdown & Diff rendering helpers', () => {
  it('detects unified diffs and hunk headers without false positives on prose', () => {
    expect(isUnifiedDiff(SAMPLE_GIT_DIFF)).toBe(true)
    expect(hasUnifiedHunks(SAMPLE_GIT_DIFF)).toBe(true)

    const headerlessSnippet = '- const a = 1\n+ const a = 2'
    expect(isUnifiedDiff(headerlessSnippet)).toBe(false)
    expect(hasUnifiedHunks(headerlessSnippet)).toBe(false)

    expect(isUnifiedDiff('Here is a normal markdown paragraph with - a bullet.')).toBe(false)
  })

  it('classifies diff lines and colors removed (-) red and added (+) green', () => {
    expect(classifyDiffLine('diff --git a/x b/x')).toBe('header')
    expect(classifyDiffLine('--- a/x')).toBe('header')
    expect(classifyDiffLine('+++ b/x')).toBe('header')
    expect(classifyDiffLine('@@ -1,2 +1,2 @@')).toBe('hunk')
    expect(classifyDiffLine('-old line')).toBe('removed')
    expect(classifyDiffLine('+new line')).toBe('added')
    expect(classifyDiffLine(' unchanged')).toBe('context')

    const darkTheme = BUILTIN_THEMES['kreeya-dark']
    const lightTheme = BUILTIN_THEMES['kreeya-light']
    const darkPalette = getDiffPalette(darkTheme)
    const lightPalette = getDiffPalette(lightTheme)

    expect(darkPalette.removedFg).toBe(darkTheme.colors.danger)
    expect(darkPalette.addedFg).toBe(darkTheme.colors.success)
    expect(lightPalette.removedFg).toBe(lightTheme.colors.danger)
    expect(lightPalette.addedFg).toBe(lightTheme.colors.success)

    const styled = buildColoredDiffStyledText('-removed line\n+added line\n context', darkTheme)
    expect(styled.chunks).toHaveLength(3)
    expect(styled.chunks[0].text).toBe('-removed line\n')
    expect(styled.chunks[1].text).toBe('+added line\n')
    expect(styled.chunks[2].text).toBe(' context')
    // Removed chunk has red fg (R > G), added chunk has green fg (G > R)
    expect(styled.chunks[0].fg!.r).toBeGreaterThan(styled.chunks[0].fg!.g)
    expect(styled.chunks[1].fg!.g).toBeGreaterThan(styled.chunks[1].fg!.r)
  })

  it('builds complete Markdown and code syntax style definitions from the active theme', () => {
    const styles = buildMarkdownStyleDefs(BUILTIN_THEMES['kreeya-dark'])
    expect(styles['markup.heading']).toBeDefined()
    expect(styles['markup.strong']).toMatchObject({ bold: true })
    expect(styles['markup.italic']).toMatchObject({ italic: true })
    expect(styles['markup.raw']).toBeDefined()
    expect(styles['markup.quote']).toBeDefined()
    expect(styles.keyword).toBeDefined()
  })

  it('truncates long diffs for compact preview with Ctrl+O expand hint', () => {
    const shortRes = buildCompactDiffPreview(SAMPLE_GIT_DIFF, 10)
    expect(shortRes.truncated).toBe(false)
    expect(shortRes.hiddenLines).toBe(0)

    const longDiff = [
      '--- a/big.ts',
      '+++ b/big.ts',
      '@@ -1,15 +1,15 @@',
      ...Array.from({ length: 15 }, (_, i) => `+line ${i + 1}`),
    ].join('\n')
    const longRes = buildCompactDiffPreview(longDiff, 8)
    expect(longRes.truncated).toBe(true)
    expect(longRes.hiddenLines).toBe(10)
    expect(longRes.preview).toContain('Ctrl+O to expand full diff')
  })
})
