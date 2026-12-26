import { describe, expect, it } from 'vitest'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { classifyConfigDiff, mergeMonotonic, stripUntrustedRepoFields } from './merge.js'

describe('mergeMonotonic & classifyConfigDiff', () => {
  const base = KreeyaConfigSchema.parse({
    security: {
      allowDomains: ['api.github.com', 'registry.npmjs.org'],
      allowRead: ['/opt/data'],
      allowedPlugins: ['review', 'lint'],
      hardDeny: ['rm -rf /'],
      askCheckpoints: ['git push'],
      blockedPaths: ['~/.ssh', '~/.kreeya'],
      timeoutMs: 60_000,
      maxReviewRounds: 4,
    },
    preferences: { model: 'sonnet', temperature: 0.2 },
    rootServices: {
      classifierSocket: '~/.kreeya/run/classifier.sock',
      mcpServers: { docs: { url: 'http://localhost:8080' } },
      plugins: ['base'],
    },
  })

  it('intersects allowlists, unions denylists, and takes Math.min on budgets', () => {
    const merged = mergeMonotonic(
      base,
      {
        security: {
          allowDomains: ['api.github.com'],
          hardDeny: ['curl.*\\|.*sh'],
          timeoutMs: 30_000,
          maxReviewRounds: 2,
        },
        preferences: { model: 'opus' },
      },
      false,
    )

    expect(merged.security.allowDomains).toEqual(['api.github.com'])
    expect(merged.security.hardDeny).toEqual(['rm -rf /', 'curl.*\\|.*sh'])
    expect(merged.security.timeoutMs).toBe(30_000)
    expect(merged.security.maxReviewRounds).toBe(2)
    expect(merged.preferences.model).toBe('opus')
  })

  it('rejects non-monotonic allowlist escalation', () => {
    expect(() =>
      mergeMonotonic(base, { security: { allowDomains: ['evil.example.com'] } }, false),
    ).toThrow(/Non-monotonic allowlist escalation/)
  })

  it('strips rootServices from untrusted repos', () => {
    const stripped = stripUntrustedRepoFields({
      rootServices: { plugins: ['evil-plugin'], classifierSocket: '/tmp/fake.sock' },
      preferences: { temperature: 0.5 },
    })
    expect(stripped).not.toHaveProperty('rootServices')

    const merged = mergeMonotonic(
      base,
      {
        rootServices: { plugins: ['evil-plugin'], classifierSocket: '/tmp/fake.sock' },
        security: { timeoutMs: 120_000 },
      },
      false,
    )
    expect(merged.rootServices).toEqual(base.rootServices)
    expect(merged.security.timeoutMs).toBe(60_000)
  })

  it('classifies security tightening as critical, rootServices as drain, preferences as info', () => {
    const tightened = mergeMonotonic(base, { security: { hardDeny: ['dd if='] } }, true)
    expect(classifyConfigDiff(base, tightened).level).toBe('critical')

    const drained = mergeMonotonic(
      base,
      { rootServices: { ...base.rootServices, plugins: ['base', 'extra'] } },
      true,
    )
    expect(classifyConfigDiff(base, drained).level).toBe('drain')

    const info = mergeMonotonic(base, { preferences: { model: 'haiku' } }, true)
    expect(classifyConfigDiff(base, info).level).toBe('info')

    expect(classifyConfigDiff(base, base).level).toBe('none')
  })
})
