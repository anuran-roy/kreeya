import { describe, expect, it } from 'vitest'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { classifyConfigDiff, mergeMonotonic, stripUntrustedRepoFields } from './merge'

describe('tools config merge, strip, and diff classification', () => {
  const base = KreeyaConfigSchema.parse({
    tools: {
      webSearch: {
        enabled: true,
        provider: 'brave',
        maxResults: 5,
        maxTotalChars: 8_000,
        timeoutMs: 15_000,
      },
      browse: {
        enabled: true,
        allowedSites: ['docs.example.com', 'api.example.com'],
        maxPageChars: 20_000,
        maxTotalChars: 40_000,
      },
    },
  })

  it('strips tools from untrusted repo overlays', () => {
    const stripped = stripUntrustedRepoFields({
      tools: { webSearch: { provider: 'tavily' }, browse: { allowedSites: ['evil.example'] } },
      preferences: { temperature: 0.5 },
    })
    expect(stripped).not.toHaveProperty('tools')

    const merged = mergeMonotonic(
      base,
      { tools: { webSearch: { provider: 'tavily' }, browse: { allowedSites: ['evil.example'] } } },
      false,
    )
    expect(merged.tools).toEqual(base.tools)
  })

  it('only allows enabled to flip true -> false and clamps size caps with Math.min', () => {
    const merged = mergeMonotonic(
      base,
      {
        tools: {
          webSearch: { enabled: false, maxTotalChars: 1_000, maxResults: 2 },
          browse: { enabled: false, maxPageChars: 5_000, maxTotalChars: 10_000 },
        },
      },
      true,
    )
    expect(merged.tools.webSearch.enabled).toBe(false)
    expect(merged.tools.webSearch.maxTotalChars).toBe(1_000)
    expect(merged.tools.webSearch.maxResults).toBe(2)
    expect(merged.tools.browse.enabled).toBe(false)
    expect(merged.tools.browse.maxPageChars).toBe(5_000)
    expect(merged.tools.browse.maxTotalChars).toBe(10_000)

    // A child cannot re-enable a disabled tool or raise a cap.
    const disabledParent = mergeMonotonic(base, { tools: { webSearch: { enabled: false } } }, true)
    const reenabled = mergeMonotonic(
      disabledParent,
      { tools: { webSearch: { enabled: true, maxTotalChars: 99_999 } } },
      true,
    )
    expect(reenabled.tools.webSearch.enabled).toBe(false)
    expect(reenabled.tools.webSearch.maxTotalChars).toBe(8_000)
  })

  it('intersects browse.allowedSites and rejects escalation', () => {
    const merged = mergeMonotonic(
      base,
      { tools: { browse: { allowedSites: ['docs.example.com'] } } },
      true,
    )
    expect(merged.tools.browse.allowedSites).toEqual(['docs.example.com'])

    expect(() =>
      mergeMonotonic(base, { tools: { browse: { allowedSites: ['evil.example'] } } }, true),
    ).toThrow(/Non-monotonic allowlist escalation/)
  })

  it('keeps the browse backend host-level: a child overlay can never switch drivers', () => {
    const host = KreeyaConfigSchema.parse({
      tools: { browse: { enabled: true, backend: 'playwright', allowedSites: ['docs.example.com'] } },
    })
    expect(host.tools.browse.backend).toBe('playwright')

    // Even a trusted repo overlay cannot switch to the (future) extension backend, which
    // would drive the user's own signed-in browser.
    const merged = mergeMonotonic(
      host,
      { tools: { browse: { backend: 'extension', timeoutMs: 1_000 } } },
      true,
    )
    expect(merged.tools.browse.backend).toBe('playwright')
    // timeoutMs is still clamped with Math.min
    expect(merged.tools.browse.timeoutMs).toBe(1_000)
  })

  it('defaults webSearch to searxng and browse backend to camoufox, rejecting unknown drivers', () => {
    const cfg = KreeyaConfigSchema.parse({})
    expect(cfg.tools.webSearch.provider).toBe('searxng')
    expect(cfg.tools.webSearch.searxngBaseUrl).toBe('http://127.0.0.1:8888')
    expect(cfg.tools.browse.backend).toBe('camoufox')
    expect(cfg.tools.browse.timeoutMs).toBe(30_000)
    expect(() =>
      KreeyaConfigSchema.parse({ tools: { browse: { backend: 'selenium' } } }),
    ).toThrow()
  })

  it('classifies tools changes as info except enabled true->false and allowedSites shrink', () => {
    const providerChange = mergeMonotonic(
      base,
      { tools: { webSearch: { provider: 'tavily' } } },
      true,
    )
    expect(classifyConfigDiff(base, providerChange).level).toBe('info')

    const disabled = mergeMonotonic(base, { tools: { webSearch: { enabled: false } } }, true)
    expect(classifyConfigDiff(base, disabled).level).toBe('critical')

    const shrunk = mergeMonotonic(
      base,
      { tools: { browse: { allowedSites: ['docs.example.com'] } } },
      true,
    )
    expect(classifyConfigDiff(base, shrunk).level).toBe('critical')
  })
})
