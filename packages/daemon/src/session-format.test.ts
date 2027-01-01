import { describe, expect, it } from 'vitest'
import { formatSandboxRules } from './session'

describe('formatSandboxRules', () => {
  it('appends one sentence when network tools are available', () => {
    const base = formatSandboxRules(['registry.npmjs.org'])
    expect(base).toContain('Network: only registry.npmjs.org')
    expect(base).not.toContain('Network tools available')

    const withTools = formatSandboxRules(['registry.npmjs.org'], ['web_search'])
    expect(withTools).toContain('Network tools available: web_search')
    expect(withTools).toContain('network policy and approval flow')
  })
})
