import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { ExecPolicyService } from './exec-policy'
import { evaluateNetworkPolicy, validateSearxngBaseUrl } from './network-policy'

function makeConfig(overrides: Record<string, unknown> = {}) {
  return KreeyaConfigSchema.parse({
    security: {
      allowDomains: ['api.search.brave.com'],
      hardDeny: ['blocked\\.example'],
      askCheckpoints: ['checkpoint\\.example'],
    },
    tools: {
      browse: { enabled: true, allowedSites: ['docs.example.com'] },
    },
    ...overrides,
  })
}

describe('evaluateNetworkPolicy', () => {
  it('denies hardDeny matches before allowlists', () => {
    const cfg = makeConfig({
      security: {
        allowDomains: ['blocked.example'],
        hardDeny: ['blocked\\.example'],
      },
    })
    const decision = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'https://blocked.example/search?q=x',
    })
    expect(decision.action).toBe('deny')
    if (decision.action === 'deny') expect(decision.reason).toContain('hardDeny')
  })

  it('asks on askCheckpoints matches before allowlists', () => {
    const cfg = makeConfig({
      security: {
        allowDomains: ['checkpoint.example'],
        askCheckpoints: ['checkpoint\\.example'],
      },
    })
    const decision = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'https://checkpoint.example/search',
    })
    expect(decision.action).toBe('ask')
    if (decision.action === 'ask') expect(decision.reason).toContain('checkpoint')
  })

  it('allows hosts in security.allowDomains', () => {
    const cfg = makeConfig()
    const decision = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'https://api.search.brave.com/res/v1/web/search?q=hello&count=5',
    })
    expect(decision.action).toBe('allow')
  })

  it('allows browse hosts in tools.browse.allowedSites but not web_search', () => {
    const cfg = makeConfig()
    const browse = evaluateNetworkPolicy(cfg, {
      tool: 'browse',
      url: 'https://docs.example.com/page',
    })
    expect(browse.action).toBe('allow')

    const search = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'https://docs.example.com/page',
    })
    expect(search.action).toBe('ask')
  })

  it('asks with a reason naming the host when no rule matches', () => {
    const cfg = makeConfig()
    const decision = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'https://api.tavily.com/search',
    })
    expect(decision.action).toBe('ask')
    if (decision.action === 'ask') expect(decision.reason).toContain('api.tavily.com')
  })

  it('denies invalid URLs (fail closed)', () => {
    const cfg = makeConfig()
    const decision = evaluateNetworkPolicy(cfg, {
      tool: 'web_search',
      url: 'not a url',
    })
    expect(decision.action).toBe('deny')
  })
})

describe('validateSearxngBaseUrl', () => {
  it('accepts https and loopback http only', () => {
    expect(validateSearxngBaseUrl('https://search.example.com').ok).toBe(true)
    expect(validateSearxngBaseUrl('http://localhost:8080').ok).toBe(true)
    expect(validateSearxngBaseUrl('http://127.0.0.1:8080').ok).toBe(true)
    expect(validateSearxngBaseUrl('http://search.example.com').ok).toBe(false)
    expect(validateSearxngBaseUrl('ftp://search.example.com').ok).toBe(false)
    expect(validateSearxngBaseUrl('not a url').ok).toBe(false)
  })
})

describe('ExecPolicyService.evaluateNetwork', () => {
  it('respects the fail-closed gate latch', () => {
    const cfg = makeConfig()
    const ctx = new Context()
    const policy = new ExecPolicyService(ctx, () => cfg)
    expect(
      policy.evaluateNetwork({
        tool: 'web_search',
        url: 'https://api.search.brave.com/res/v1/web/search?q=x',
      }).action,
    ).toBe('allow')

    policy.latchClosedSync('critical reload')
    const denied = policy.evaluateNetwork({
      tool: 'web_search',
      url: 'https://api.search.brave.com/res/v1/web/search?q=x',
    })
    expect(denied.action).toBe('deny')
    if (denied.action === 'deny') expect(denied.reason).toContain('latched closed')
  })
})
