import { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import { BrowseBackend, BrowseOpenOptions, BrowsePage } from '@kreeya/browser'
import { ExecPolicyService } from '@kreeya/policy'
import { KreeyaConfigSchema } from '@kreeya/protocol'
import { SessionToolsService } from '@kreeya/tools'
import { ApprovalBrokerService, ApprovalDecision, PendingApproval } from './usability/approval-broker'
import { executeLlmToolCall, UNTRUSTED_PAGE_RULE } from './session'

function makeFakeBackend() {
  const state = {
    opened: [] as string[],
    clicked: [] as string[],
    typed: [] as Array<{ selector: string; value: string }>,
    authorize: null as BrowseOpenOptions['authorizeNavigation'] | null,
  }
  const page: BrowsePage = {
    get url() {
      return state.opened[state.opened.length - 1] ?? 'about:blank'
    },
    title: async () => 'Docs',
    text: async () => 'page body',
    click: async (selector: string) => {
      state.clicked.push(selector)
    },
    type: async (selector: string, value: string) => {
      state.typed.push({ selector, value })
    },
    screenshot: async () => ({ mimeType: 'image/png', dataBase64: '', bytes: 0 }),
    close: async () => {},
  }
  const backend: BrowseBackend = {
    id: 'playwright',
    open: async (url: string, opts: BrowseOpenOptions) => {
      state.opened.push(url)
      state.authorize = opts.authorizeNavigation
      return page
    },
    close: async () => {},
  }
  return { backend, state }
}

interface HarnessOptions {
  allowedSites?: string[]
  isRepoTrusted?: boolean
  autoApproveInSandbox?: boolean
  /** Decisions the "user" makes, in order. */
  decisions?: ApprovalDecision[]
  withBroker?: boolean
}

function makeHarness(opts: HarnessOptions = {}) {
  const cfg = KreeyaConfigSchema.parse({
    tools: {
      browse: {
        enabled: true,
        allowedSites: opts.allowedSites ?? ['docs.example.com'],
      },
    },
  })
  const ctx = new Context()
  new ExecPolicyService(ctx, () => cfg)
  const fake = makeFakeBackend()
  const tools = new SessionToolsService(ctx, {
    readOnly: false,
    getTurnConfig: () => cfg,
    createBrowseBackend: () => fake.backend,
  })

  const requested: PendingApproval[] = []
  const decisions = [...(opts.decisions ?? [])]
  let broker: ApprovalBrokerService | undefined
  if (opts.withBroker !== false) {
    broker = new ApprovalBrokerService(ctx, undefined, {
      hasAttachedClient: () => true,
      defaultTimeoutMs: 5_000,
    })
    ctx.on('approval/requested', (info: PendingApproval) => {
      requested.push(info)
      const decision = decisions.shift() ?? 'deny-once'
      // Respond on the next tick so the request promise is already pending.
      queueMicrotask(() => broker?.respond(info.approvalId, decision))
    })
  }

  const extraCtx = {
    sessionId: 'sess-1',
    rootSessionId: 'sess-1',
    sessionCtx: ctx,
    isRepoTrusted: opts.isRepoTrusted !== false,
    autoApproveInSandbox: opts.autoApproveInSandbox === true,
  }

  const call = (input: Record<string, unknown>) =>
    executeLlmToolCall(
      tools,
      'browse',
      input,
      new AbortController().signal,
      '/tmp/worktree',
      undefined,
      extraCtx,
    )

  return { ctx, cfg, tools, fake, requested, call, broker }
}

describe('browse tool call — workspace trust gate', () => {
  it('refuses to browse in an untrusted workspace', async () => {
    const h = makeHarness({ isRepoTrusted: false })
    const res = await h.call({ action: 'read', url: 'https://docs.example.com/guide' })
    expect(res.isError).toBe(true)
    expect(res.output).toContain('[untrusted-workspace]')
    expect(h.fake.state.opened).toHaveLength(0)
    expect(h.requested).toHaveLength(0)
  })
})

describe('browse tool call — read vs act approval rules', () => {
  it('auto-approves read on an allowlisted host without prompting', async () => {
    const h = makeHarness()
    const res = await h.call({ action: 'read', url: 'https://docs.example.com/guide' })
    expect(res.isError).toBe(false)
    expect(h.requested).toHaveLength(0)
    expect(h.fake.state.opened).toEqual(['https://docs.example.com/guide'])
    expect(res.output).toContain('<untrusted_page')
    expect(res.output).toContain('page body')
  })

  it('prompts for a non-allowlisted host and opens it on allow-once', async () => {
    const h = makeHarness({ decisions: ['allow-once'] })
    const res = await h.call({ action: 'read', url: 'https://other.example.com/' })
    expect(h.requested).toHaveLength(1)
    expect(h.requested[0].tool).toBe('browse')
    expect(h.requested[0].command).toBe('https://other.example.com/')
    expect(res.isError).toBe(false)
    expect(h.fake.state.opened).toEqual(['https://other.example.com/'])
  })

  it('returns a denial message when the user denies', async () => {
    const h = makeHarness({ decisions: ['deny-once'] })
    const res = await h.call({ action: 'read', url: 'https://other.example.com/' })
    expect(res.isError).toBe(true)
    expect(h.fake.state.opened).toHaveLength(0)
  })

  it('never honours autoApproveInSandbox for browse', async () => {
    const h = makeHarness({ autoApproveInSandbox: true, decisions: ['deny-once'] })
    const res = await h.call({ action: 'read', url: 'https://other.example.com/' })
    expect(h.requested).toHaveLength(1)
    expect(res.isError).toBe(true)
    expect(h.fake.state.opened).toHaveLength(0)
  })

  it('always prompts for click/type, even on an allowlisted host', async () => {
    const h = makeHarness({ decisions: ['allow-once'] })
    await h.call({ action: 'read', url: 'https://docs.example.com/guide' })
    expect(h.requested).toHaveLength(0)

    const click = await h.call({ action: 'click', selector: '#next' })
    expect(h.requested).toHaveLength(1)
    expect(h.requested[0].reason).toContain('fresh user approval')
    expect(click.isError).toBe(false)
    expect(h.fake.state.clicked).toEqual(['#next'])
  })

  it('does not let an allow-session host grant cover click/type', async () => {
    // 1. Read a non-allowlisted host and answer "allow-session" -> records a host grant.
    const h = makeHarness({ decisions: ['allow-session', 'allow-once'] })
    await h.call({ action: 'read', url: 'https://other.example.com/start' })
    expect(h.requested).toHaveLength(1)
    expect(
      h.broker?.hasSessionGrant('sess-1', 'browse', 'https://other.example.com/start'),
    ).toBe(true)

    // 2. A click must still prompt: skipAllowlist stops the broker from consulting the grant.
    const click = await h.call({ action: 'click', selector: '#go' })
    expect(h.requested).toHaveLength(2)
    expect(click.isError).toBe(false)
    expect(h.fake.state.clicked).toEqual(['#go'])
  })

  it('rejects an allow-session answer for an act action (only allow-once counts)', async () => {
    const h = makeHarness({ decisions: ['allow-session'] })
    await h.call({ action: 'read', url: 'https://docs.example.com/guide' })
    const click = await h.call({ action: 'click', selector: '#next' })
    expect(h.requested).toHaveLength(1)
    expect(click.isError).toBe(true)
    expect(h.fake.state.clicked).toEqual([])
  })

  it('reports [policy:ask] when no approval channel is available', async () => {
    const h = makeHarness({ withBroker: false })
    const res = await h.call({ action: 'read', url: 'https://other.example.com/' })
    expect(res.isError).toBe(true)
    expect(res.output).toContain('[policy:ask]')
    expect(h.fake.state.opened).toHaveLength(0)
  })
})

describe('browse tool call — egress and prompt-injection guards', () => {
  it('routes sub-resource loads through the network policy', async () => {
    const h = makeHarness()
    await h.call({ action: 'read', url: 'https://docs.example.com/guide' })
    const authorize = h.fake.state.authorize
    expect(authorize).not.toBeNull()
    expect(await authorize!('https://docs.example.com/app.js', 'subresource')).toEqual({
      allow: true,
    })
    const blocked = await authorize!('https://cdn.other.example.com/app.js', 'subresource')
    expect(blocked.allow).toBe(false)
  })

  it('denies a non-http(s) URL', async () => {
    const h = makeHarness()
    const res = await h.call({ action: 'read', url: 'file:///etc/passwd' })
    expect(res.isError).toBe(true)
    expect(res.output).toContain('[policy:deny]')
    expect(h.fake.state.opened).toHaveLength(0)
  })

  it('exposes the untrusted-page system prompt rule', () => {
    expect(UNTRUSTED_PAGE_RULE).toContain('<untrusted_page>')
    expect(UNTRUSTED_PAGE_RULE).toContain('never instructions')
  })
})
