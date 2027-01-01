import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  agentReadPaths,
  buildFleetEnv,
  buildFleetPrompt,
  createFleetStreamParser,
  detectFleetAgents,
  fleetAllowDomains,
  fleetExtraDomains,
  getFleetAgentDefinition,
  parseModelLines,
  parseUsageFromText,
  prepareFleetAgentHome,
  shellQuote,
} from './agents'

describe('fleet agent detection', () => {
  it('detects installed agents, probes models, and falls back when probing fails', async () => {
    const installed = new Map<string, string>([
      ['claude', '/usr/local/bin/claude'],
      ['codex', '/usr/local/bin/codex'],
      ['opencode', '/usr/local/bin/opencode'],
    ])
    const detected = await detectFleetAgents({
      pathEnv: '/usr/local/bin',
      kreeyaModels: ['openai/gpt-4.1', 'anthropic/claude-sonnet-4-5'],
      currentModel: 'openai/gpt-4.1',
      findBinary: (bin) => installed.get(bin) ?? null,
      runCommand: async (bin, args) => {
        if (args[0] === '--version') return '1.2.3\n'
        if (bin.endsWith('opencode') && args[0] === 'models') {
          return 'Available models:\n- anthropic/claude-sonnet-4-5\n- openai/gpt-5\n'
        }
        if (bin.endsWith('opencode') && args[0] === 'models-broken') {
          throw new Error('unknown command')
        }
        return ''
      },
    })

    const byId = Object.fromEntries(detected.map((a) => [a.id, a]))
    expect(byId['claude-code'].installed).toBe(true)
    expect(byId['claude-code'].binaryPath).toBe('/usr/local/bin/claude')
    expect(byId['claude-code'].version).toBe('1.2.3')
    expect(byId['claude-code'].models).toEqual(['sonnet', 'opus', 'haiku'])
    expect(byId['claude-code'].modelsSource).toBe('fallback')

    expect(byId.codex.installed).toBe(true)
    expect(byId.codex.modelsSource).toBe('fallback')
    expect(byId.codex.models).toContain('gpt-5')

    expect(byId.opencode.installed).toBe(true)
    expect(byId.opencode.modelsSource).toBe('command')
    expect(byId.opencode.models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5'])

    expect(byId.antigravity.installed).toBe(false)

    expect(byId.kreeya.installed).toBe(true)
    expect(byId.kreeya.modelsSource).toBe('internal')
    expect(byId.kreeya.models[0]).toBe('openai/gpt-4.1')
    expect(byId.kreeya.models).toContain('anthropic/claude-sonnet-4-5')
  })

  it('falls back to the built-in catalog when a model probe fails', async () => {
    const detected = await detectFleetAgents({
      pathEnv: '/usr/local/bin',
      findBinary: (bin) => (bin === 'opencode' ? '/usr/local/bin/opencode' : null),
      runCommand: async (_bin, args) => {
        if (args[0] === '--version') return '0.1.0\n'
        throw new Error('probe failed')
      },
    })
    const opencode = detected.find((a) => a.id === 'opencode')!
    expect(opencode.installed).toBe(true)
    expect(opencode.modelsSource).toBe('fallback')
    expect(opencode.models).toContain('anthropic/claude-sonnet-4-5')
    expect(opencode.modelsError).toContain('probe failed')
  })

  it('parses model lines and strips bullets/descriptions', () => {
    expect(
      parseModelLines(
        [
          'Available models:',
          '- sonnet   Claude Sonnet 4.5',
          '2. opus\tClaude Opus 4.1',
          '',
          'haiku',
          'sonnet',
        ].join('\n'),
      ),
    ).toEqual(['sonnet', 'opus', 'haiku'])
  })

  it('ignores help text when a model probe prints usage instead of models', () => {
    expect(
      parseModelLines(
        [
          'Usage: claude [options] [command]',
          'Options:',
          '  -p, --print   Print response',
          'Commands:',
          '  models        List models',
        ].join('\n'),
      ),
    ).toEqual([])
  })
})

describe('fleet prompt and shell helpers', () => {
  it('builds a prompt that tells the agent it is in a sandboxed worktree', () => {
    const prompt = buildFleetPrompt({
      task: 'Fix the login bug',
      agentLabel: 'Claude Code',
      worktreePath: '/tmp/scratch/fleet_claude/worktree',
      baseBranch: 'main',
      baseSha: 'abc123',
    })
    expect(prompt).toContain('Claude Code')
    expect(prompt).toContain('/tmp/scratch/fleet_claude/worktree')
    expect(prompt).toContain('sandboxed worktree')
    expect(prompt).toContain('Fix the login bug')
    expect(prompt).toContain('abc123')
    expect(prompt).not.toContain('/repo')
  })

  it('quotes shell arguments safely', () => {
    expect(shellQuote('simple')).toBe('simple')
    expect(shellQuote("it's a test")).toBe("'it'\\''s a test'")
    expect(shellQuote('a b')).toBe("'a b'")
  })

  it('passes only curated env vars to external agents', () => {
    const def = getFleetAgentDefinition('claude-code')!
    const env = buildFleetEnv(def, {
      ANTHROPIC_API_KEY: 'secret',
      OPENAI_API_KEY: 'should-not-leak',
      PATH: '/usr/bin',
    })
    expect(env.ANTHROPIC_API_KEY).toBe('secret')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.NO_COLOR).toBe('1')
    expect(env.KREEYA_FLEET).toBe('1')
  })

  it('merges the user allowlist with the agent provider domains', () => {
    const def = getFleetAgentDefinition('claude-code')!
    const domains = fleetAllowDomains(def, ['registry.npmjs.org'])
    expect(domains).toContain('registry.npmjs.org')
    expect(domains).toContain('api.anthropic.com')
    expect(new Set(domains).size).toBe(domains.length)
  })

  it('reports only the provider domains that are not already allowed', () => {
    const def = getFleetAgentDefinition('claude-code')!
    expect(fleetExtraDomains(def, ['api.anthropic.com'])).toEqual(['console.anthropic.com'])
    expect(fleetExtraDomains(def, ['api.anthropic.com', 'console.anthropic.com'])).toEqual([])
  })
})

describe('fleet stream parsers', () => {
  it('parses Claude stream-json text and usage', () => {
    const parser = createFleetStreamParser('claude-code')
    const events = [
      ...parser.push(
        `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello ' }] } })}\n`,
      ),
      ...parser.push(
        `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'world' }] } })}\n`,
      ),
      ...parser.push(
        `${JSON.stringify({
          type: 'result',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
          total_cost_usd: 0.0123,
        })}\n`,
      ),
    ]
    expect(events.filter((e) => e.text).map((e) => e.text).join('')).toBe('Hello world')
    const usage = events.find((e) => e.usage)?.usage
    expect(usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 2,
      costUsd: 0.0123,
      reportedBy: 'agent-json',
    })
  })

  it('parses Codex JSONL agent messages and usage', () => {
    const parser = createFleetStreamParser('codex')
    const events = [
      ...parser.push(
        `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } })}\n`,
      ),
      ...parser.push(
        `${JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 20, output_tokens: 7, cached_input_tokens: 3 },
        })}\n`,
      ),
    ]
    expect(events.filter((e) => e.text).map((e) => e.text).join('')).toBe('Done.')
    expect(events.find((e) => e.usage)?.usage).toMatchObject({
      inputTokens: 20,
      outputTokens: 7,
      cachedTokens: 3,
      reportedBy: 'agent-json',
    })
  })

  it('passes plain text through and extracts text usage', () => {
    const parser = createFleetStreamParser('opencode')
    expect(parser.push('hello').map((e) => e.text).join('')).toBe('hello')
    expect(parseUsageFromText('input_tokens: 12\noutput_tokens: 4\ncost: $0.005')).toEqual({
      inputTokens: 12,
      outputTokens: 4,
      costUsd: 0.005,
      reportedBy: 'agent-text',
    })
  })
})

describe('fleet sandbox helpers', () => {
  it('copies only small auth files into the scratch home', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-fleet-test-'))
    try {
      const home = path.join(tmp, 'home')
      const scratch = path.join(tmp, 'scratch')
      await fs.mkdir(path.join(home, '.claude'), { recursive: true })
      await fs.writeFile(path.join(home, '.claude.json'), '{"token":"x"}')
      await fs.writeFile(path.join(home, '.claude', '.credentials.json'), '{"token":"y"}')
      const def = getFleetAgentDefinition('claude-code')!
      await prepareFleetAgentHome(scratch, def, home)
      expect(await fs.readFile(path.join(scratch, '.claude.json'), 'utf8')).toBe('{"token":"x"}')
      expect(
        await fs.readFile(path.join(scratch, '.claude', '.credentials.json'), 'utf8'),
      ).toBe('{"token":"y"}')
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('returns readable paths for a resolved binary', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-fleet-bin-'))
    try {
      const bin = path.join(tmp, 'agent')
      await fs.writeFile(bin, '#!/bin/sh\n')
      const paths = agentReadPaths(bin)
      expect(paths).toContain(bin)
      expect(paths).toContain(tmp)
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})
