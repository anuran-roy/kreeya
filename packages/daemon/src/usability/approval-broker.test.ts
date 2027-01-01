import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApprovalBrokerService,
  commandMatchesPrefix,
  loadProjectAllowlist,
  saveProjectAllowlistRule,
} from './approval-broker'

describe('approval broker host matching for network tools', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('keeps prefix matching for shell commands and still rejects chained payloads', () => {
    expect(commandMatchesPrefix('pnpm test --watch', 'pnpm test')).toBe(true)
    expect(commandMatchesPrefix('pnpm test && rm -rf /', 'pnpm test')).toBe(false)
  })

  it('loads string entries as run_shell prefix rules and object entries with match', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-allowlist-'))
    cleanups.push(async () => {
      await fs.rm(repo, { recursive: true, force: true })
    })
    await fs.mkdir(path.join(repo, '.kreeya'), { recursive: true })
    await fs.writeFile(
      path.join(repo, '.kreeya', 'allowlist.json'),
      JSON.stringify({
        version: 1,
        commands: [
          'pnpm test',
          { tool: 'web_search', prefix: 'api.search.brave.com', match: 'host' },
        ],
      }),
      'utf8',
    )
    expect(loadProjectAllowlist(repo)).toEqual([
      { tool: 'run_shell', prefix: 'pnpm test' },
      { tool: 'web_search', prefix: 'api.search.brave.com', match: 'host' },
    ])
  })

  it('matches a host rule even when the URL query string contains &', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-allowlist-'))
    cleanups.push(async () => {
      await fs.rm(repo, { recursive: true, force: true })
    })
    saveProjectAllowlistRule(repo, 'web_search', 'api.search.brave.com', 'host')
    expect(loadProjectAllowlist(repo)).toEqual([
      { tool: 'web_search', prefix: 'api.search.brave.com', match: 'host' },
    ])

    const ctx = new Context()
    const broker = new ApprovalBrokerService(ctx)
    const url = 'https://api.search.brave.com/res/v1/web/search?q=hello&count=5'
    // Prefix matching would reject the '&' in the query string; host matching must not.
    expect(commandMatchesPrefix(url, 'api.search.brave.com')).toBe(false)
    expect(
      broker.hasSessionGrant('s1', 'web_search', url, {
        repoRoot: repo,
        isRepoTrusted: true,
      }),
    ).toBe(true)
    // Untrusted repos must ignore the committed allowlist.
    expect(
      broker.hasSessionGrant('s1', 'web_search', url, {
        repoRoot: repo,
        isRepoTrusted: false,
      }),
    ).toBe(false)
    // A different host must not match.
    expect(
      broker.hasSessionGrant('s1', 'web_search', 'https://api.tavily.com/search?q=x', {
        repoRoot: repo,
        isRepoTrusted: true,
      }),
    ).toBe(false)
  })

  it('stores the host (not the full URL) when allow-session is granted for a network tool', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-allowlist-'))
    cleanups.push(async () => {
      await fs.rm(repo, { recursive: true, force: true })
    })
    const ctx = new Context()
    const broker = new ApprovalBrokerService(ctx)
    const url = 'https://api.search.brave.com/res/v1/web/search?q=hello&count=5'
    const pending = broker.requestApproval({
      sessionId: 's1',
      tool: 'web_search',
      command: url,
      reason: 'network access requires approval',
      repoRoot: repo,
      isRepoTrusted: true,
    })
    const [approval] = broker.listPending('s1')
    expect(approval).toBeDefined()
    broker.respond(approval.approvalId, 'allow-session')
    const outcome = await pending
    expect(outcome.decision).toBe('allow-session')

    expect(loadProjectAllowlist(repo)).toEqual([
      { tool: 'web_search', prefix: 'api.search.brave.com', match: 'host' },
    ])
    expect(
      broker.hasSessionGrant('s1', 'web_search', 'https://api.search.brave.com/other?q=a&b=c'),
    ).toBe(true)
  })
})
