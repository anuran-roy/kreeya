import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { ExecPolicyService } from '@kreeya/policy'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { SessionToolsService } from '@kreeya/tools'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'
import {
  ApprovalBrokerService,
  executeLlmToolCall,
  loadProjectAllowlist,
  PendingApproval,
} from '@kreeya/daemon'

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@local',
}

async function initRepo(): Promise<{ repo: string; base: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-websearch-approval-'))
  const repo = path.join(base, 'repo')
  await fs.mkdir(repo, { recursive: true })
  await runHardenedGit(repo, ['init', '-b', 'main'], GIT_ENV)
  await fs.writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await runHardenedGit(repo, ['add', '.'], GIT_ENV)
  await runHardenedGit(repo, ['commit', '-m', 'initial'], GIT_ENV)
  return { repo, base }
}

describe('web_search approval shows provider and full query, and asks every time', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.unstubAllGlobals()
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  for (const provider of ['brave', 'tavily'] as const) {
    it(`shows provider and full query for ${provider}, ignores saved rules, and does not reuse allow-session`, async () => {
      const { repo, base } = await initRepo()
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-websearch-home-'))
      cleanups.push(async () => {
        await fs.rm(base, { recursive: true, force: true })
        await fs.rm(home, { recursive: true, force: true })
      })

      // A pre-existing saved web_search rule must be ignored.
      await fs.mkdir(path.join(repo, '.kreeya'), { recursive: true })
      await fs.writeFile(
        path.join(repo, '.kreeya', 'allowlist.json'),
        JSON.stringify({
          version: 1,
          commands: [
            {
              tool: 'web_search',
              prefix: provider === 'brave' ? 'api.search.brave.com' : 'api.tavily.com',
              match: 'host',
            },
          ],
        }),
        'utf8',
      )

      const cfg = KreeyaConfigSchema.parse({
        security: { allowDomains: [] },
        tools: { webSearch: { enabled: true, provider } },
      })
      const ctx = new Context()
      new ExecPolicyService(ctx, () => cfg)
      const broker = new ApprovalBrokerService(ctx)
      const ws = await WorkspaceService.provision(ctx, {
        kreeyaHome: home,
        sessionId: `websearch-${provider}`,
        repoRoot: repo,
        mode: 'root',
      })
      cleanups.push(async () => {
        await ws.cleanup().catch(() => {})
      })
      const tools = new SessionToolsService(ctx, {
        readOnly: false,
        getTurnConfig: () => cfg,
        resolveSecret: async () => 'test-key',
      })

      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () =>
          provider === 'brave'
            ? {
                web: {
                  results: [
                    { title: 'Brave result', url: 'https://example.test', description: 'snippet' },
                  ],
                },
              }
            : {
                results: [
                  { title: 'Tavily result', url: 'https://example.test', content: 'snippet' },
                ],
              },
      }))
      vi.stubGlobal('fetch', fetchMock)

      const requested: PendingApproval[] = []
      ctx.on('approval/requested', (info: PendingApproval) => {
        requested.push(info)
        broker.respond(info.approvalId, requested.length === 1 ? 'allow-session' : 'allow-once')
      })

      const query1 = 'first query with "quotes" & symbols'
      const query2 = 'second different query'
      const signal = new AbortController().signal
      const extraCtx = {
        sessionId: `websearch-${provider}`,
        rootSessionId: `websearch-${provider}`,
        sessionCtx: ctx,
        isRepoTrusted: true,
      }

      const first = await executeLlmToolCall(
        tools,
        'web_search',
        { query: query1 },
        signal,
        ws.paths.worktreePath,
        undefined,
        extraCtx,
      )
      expect(first.isError).toBe(false)
      expect(requested).toHaveLength(1)
      expect(requested[0]!.tool).toBe('web_search')
      expect(requested[0]!.command).toContain(provider)
      expect(requested[0]!.command).toContain(query1)

      // "Allow session" must not save a project rule for web_search.
      expect(loadProjectAllowlist(repo)).toEqual([
        {
          tool: 'web_search',
          prefix: provider === 'brave' ? 'api.search.brave.com' : 'api.tavily.com',
          match: 'host',
        },
      ])

      // The next search must ask again, even after allow-session and with a saved rule present.
      const second = await executeLlmToolCall(
        tools,
        'web_search',
        { query: query2 },
        signal,
        ws.paths.worktreePath,
        undefined,
        extraCtx,
      )
      expect(second.isError).toBe(false)
      expect(requested).toHaveLength(2)
      expect(requested[1]!.command).toContain(provider)
      expect(requested[1]!.command).toContain(query2)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  }

  it('never persists a web_search rule into an empty allowlist on allow-session and strips ANSI controls', async () => {
    const { repo, base } = await initRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-websearch-empty-home-'))
    cleanups.push(async () => {
      await fs.rm(base, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // Start with an empty project allowlist (no pre-existing rules).
    expect(loadProjectAllowlist(repo)).toEqual([])

    const cfg = KreeyaConfigSchema.parse({
      tools: {
        webSearch: {
          enabled: true,
          provider: 'brave',
        },
      },
    })
    const ctx = new Context()
    new ExecPolicyService(ctx, () => cfg)
    const broker = new ApprovalBrokerService(ctx)
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'websearch-empty-allowlist',
      repoRoot: repo,
      mode: 'root',
    })
    cleanups.push(async () => {
      await ws.cleanup().catch(() => {})
    })
    const tools = new SessionToolsService(ctx, {
      readOnly: false,
      getTurnConfig: () => cfg,
      resolveSecret: async () => 'test-key',
    })
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        web: { results: [{ title: 'Result', url: 'https://example.test', description: 'ok' }] },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const requested: PendingApproval[] = []
    ctx.on('approval/requested', (info: PendingApproval) => {
      requested.push(info)
      broker.respond(info.approvalId, 'allow-session')
    })

    const res = await executeLlmToolCall(
      tools,
      'web_search',
      { query: 'safe \x1b[31mspoofed\x1b[0m\nquery' },
      new AbortController().signal,
      ws.paths.worktreePath,
      undefined,
      {
        sessionId: 'websearch-empty-allowlist',
        rootSessionId: 'websearch-empty-allowlist',
        sessionCtx: ctx,
        isRepoTrusted: true,
      },
    )
    expect(res.isError).toBe(false)
    expect(requested).toHaveLength(1)
    expect(requested[0]!.command).not.toContain('\x1b')
    expect(requested[0]!.command).not.toContain('\n')
    expect(requested[0]!.command).toContain('safe spoofed query')
    // Must still be empty — allow-session never persists a web_search rule.
    expect(loadProjectAllowlist(repo)).toEqual([])
  })
})
