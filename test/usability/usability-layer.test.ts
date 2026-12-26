import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  KreeyaIpcClient,
  previewSettingsPatch,
  PromptHistoryNavigator,
  resolveEffectiveTheme,
  SettingsModalController,
  ThemeTokenOverridesSchema,
} from '@kreeya/cli'
import { mergeMonotonic } from '@kreeya/config'
import { KreeyaDaemon } from '@kreeya/daemon'
import {
  AnthropicMessagesAdapter,
  CanonicalMessage,
  LlmService,
  OpenAICompatibleAdapter,
  sanitizeMessagesForProvider,
} from '@kreeya/llm'
import { DaemonPushEvent, KreeyaConfigSchema, UiPreferencesSchema } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-usab-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'file.txt'), 'original\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Usability Layer verification checklist (USABILITY_LAYER.md §9)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('supports detach & reattach with pending approval recovery and session-only allow-session grants', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-usab-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'reattach-1')

    const pushedToClient1: DaemonPushEvent[] = []
    const conn1 = await client.attach('reattach-1', (ev) => pushedToClient1.push(ev))

    // Trigger pending approval while Client 1 is attached
    const approvalPromise = daemon.approvalBroker.requestApproval({
      sessionId: 'reattach-1',
      tool: 'shell',
      command: 'rm -rf ./dist',
      reason: 'high risk local delete',
    })

    await new Promise((r) => setTimeout(r, 30))
    expect(pushedToClient1.some((e) => e.event === 'approval_request')).toBe(true)

    // Client 1 detaches mid-approval
    conn1.detach()

    // Client 2 attaches and sees the pending approval immediately in initialSync
    const conn2 = await client.attach('reattach-1', () => {})
    expect(conn2.initialSync.event).toBe('ui_state_sync')
    if (conn2.initialSync.event === 'ui_state_sync') {
      expect(conn2.initialSync.pendingApprovals).toHaveLength(1)
      const pendingId = conn2.initialSync.pendingApprovals[0].approvalId
      await client.respondApproval(pendingId, 'allow-session')
    }
    conn2.detach()

    const resolved = await approvalPromise
    expect(resolved.decision).toBe('allow-session')

    // Identical command in same session resolves immediately from in-memory grant
    const second = await daemon.approvalBroker.requestApproval({
      sessionId: 'reattach-1',
      tool: 'shell',
      command: 'rm -rf ./dist',
      reason: 'repeat',
    })
    expect(second.decision).toBe('allow-session')

    // Session grant must NEVER be written into config.json
    const cfgRaw = await fs.readFile(path.join(home, 'config.json'), 'utf8').catch(() => '')
    expect(cfgRaw).not.toContain('rm -rf ./dist')
  })

  it('handles multi-provider handoff (Anthropic -> OpenAI) stripping foreign opaque thinking signatures', async () => {
    let openaiReceivedBody = ''
    const mockServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => {
        body += c.toString('utf8')
      })
      req.on('end', () => {
        if (req.url === '/v1/messages') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              content: [
                { type: 'thinking', thinking: 'internal thoughts' },
                { type: 'text', text: 'Anthropic reply' },
              ],
              stop_reason: 'end_turn',
              usage: { input_tokens: 100, output_tokens: 25 },
            }),
          )
          return
        }
        if (req.url === '/v1/chat/completions') {
          openaiReceivedBody = body
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'OpenAI reply' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 120, completion_tokens: 15 },
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
    })

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockServer.address() as { port: number }).port
    cleanups.push(async () => {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    })

    const ctx = new Context()
    const llm = new LlmService(ctx, async () => 'test-key')
    llm.registerAdapter(new AnthropicMessagesAdapter())
    llm.registerAdapter(new OpenAICompatibleAdapter('openai'))

    llm.registerModel({
      id: 'anthropic/sonnet',
      provider: 'anthropic',
      api: 'anthropic-messages',
      baseUrl: `http://127.0.0.1:${port}`,
      authRef: 'anthropic',
      contextWindow: 200_000,
      maxOutputTokens: 4096,
      supportsThinking: true,
      cacheStyle: 'anthropic-breakpoints',
      pricingPerMTok: { input: 3, output: 15 },
    })
    llm.registerModel({
      id: 'openai/gpt-test',
      provider: 'openai',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openai',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 2, output: 8 },
    })

    const history: CanonicalMessage[] = [{ role: 'user', content: 'Turn 1' }]
    let turn1Text = ''
    for await (const ev of llm.stream({
      model: llm.resolveModel('anthropic/sonnet'),
      systemPrefix: 'You are kreeya.',
      messages: history,
      tools: [],
      signal: AbortSignal.timeout(5000),
    })) {
      if (ev.type === 'text_delta') turn1Text += ev.text
    }
    expect(turn1Text).toBe('Anthropic reply')

    // Append canonical assistant turn with provider-specific opaque thinking signature
    history.push({
      role: 'assistant',
      provider: 'anthropic',
      model: 'anthropic/sonnet',
      content: [
        {
          type: 'thinking',
          text: 'internal thoughts',
          opaqueSignature: 'sig_anthropic_secret_xyz',
          originProvider: 'anthropic',
        },
        { type: 'text', text: turn1Text },
      ],
    })
    history.push({ role: 'user', content: 'Turn 2 on OpenAI' })

    const sanitized = sanitizeMessagesForProvider(history, 'openai')
    const assistantMsg = sanitized[1]
    expect(assistantMsg.role).toBe('assistant')
    if (assistantMsg.role === 'assistant') {
      const thinkingBlock = assistantMsg.content.find((b) => b.type === 'thinking')
      expect(thinkingBlock && 'opaqueSignature' in thinkingBlock ? thinkingBlock.opaqueSignature : undefined).toBeUndefined()
    }

    let turn2Text = ''
    for await (const ev of llm.stream({
      model: llm.resolveModel('openai/gpt-test'),
      systemPrefix: 'You are kreeya.',
      messages: history,
      tools: [],
      signal: AbortSignal.timeout(5000),
    })) {
      if (ev.type === 'text_delta') turn2Text += ev.text
    }
    expect(turn2Text).toBe('OpenAI reply')
    expect(openaiReceivedBody).not.toContain('sig_anthropic_secret_xyz')
  })

  it('cycles prompt history with draft preservation, multi-line guards, and reverse search', () => {
    const nav = new PromptHistoryNavigator([
      { id: '1', prompt: 'first prompt', sessionId: 's1', repoRoot: '/r', ts: '2026-01-01T00:00:00Z' },
      { id: '2', prompt: 'second prompt', sessionId: 's1', repoRoot: '/r', ts: '2026-01-01T00:01:00Z' },
    ])

    // Multi-line guard: cursor on line 2 does NOT trigger history cycling
    expect(nav.previous('line1\nline2', 9)).toBeNull()

    // Draft preservation on line 0: Up x2, Down x2 restores draft verbatim
    expect(nav.previous('my live draft', 0)).toBe('second prompt')
    expect(nav.previous('second prompt', 0)).toBe('first prompt')
    expect(nav.next('first prompt', 12)).toBe('second prompt')
    expect(nav.next('second prompt', 13)).toBe('my live draft')

    // Reverse search (Ctrl+R)
    expect(nav.search('first').map((e) => e.prompt)).toEqual(['first prompt'])
  })

  it('enforces inherited themes, untrusted repo UI stripping, strict hex validation, live config_patch, and slash isolation', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-theme-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    // 1. Strict #RRGGBB hex validation rejects raw ANSI escape sequences
    expect(() =>
      ThemeTokenOverridesSchema.parse({ accent: '\u001b[31mred' }),
    ).toThrow(/#RRGGBB/)

    // 2. Untrusted repo preferences.ui is stripped; trusted repo inherits & overrides accent
    const baseCfg = KreeyaConfigSchema.parse({
      preferences: { ui: { theme: 'nord' } },
      security: { allowDomains: ['api.github.com'] },
    })
    const untrustedMerged = mergeMonotonic(
      baseCfg,
      { preferences: { ui: { theme: 'kreeya-light', themeOverrides: { accent: '#ff0000' } } } },
      false,
    )
    expect(untrustedMerged.preferences.ui.theme).toBe('nord')
    expect(untrustedMerged.preferences.ui.themeOverrides.accent).toBeUndefined()

    const trustedMerged = mergeMonotonic(
      baseCfg,
      { preferences: { ui: { themeOverrides: { accent: '#ff00aa' } } } },
      true,
    )
    expect(trustedMerged.preferences.ui.theme).toBe('nord')
    expect(trustedMerged.preferences.ui.themeOverrides.accent).toBe('#ff00aa')

    const resolvedTheme = await resolveEffectiveTheme({
      ui: trustedMerged.preferences.ui,
      env: { TERM: 'xterm-256color' },
    })
    expect(resolvedTheme.colors.accent).toBe('#ff00aa')

    const noColorTheme = await resolveEffectiveTheme({
      ui: UiPreferencesSchema.parse({ theme: 'nord' }),
      env: { NO_COLOR: '1' },
    })
    expect(noColorTheme.id).toBe('ansi-16')

    // 3. Live config_patch emits ui_config_updated immediately to attached clients
    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'ui-1')
    const pushes: DaemonPushEvent[] = []
    const conn = await client.attach('ui-1', (ev) => pushes.push(ev))

    await client.configPatch('global', { preferences: { ui: { theme: 'catppuccin-mocha' } } })
    await new Promise((r) => setTimeout(r, 30))
    expect(pushes.some((e) => e.event === 'ui_config_updated')).toBe(true)

    // 4. Settings preview warns on critical hardDeny & rejects repo security widening
    const critPreview = previewSettingsPatch(
      baseCfg,
      'global',
      { security: { hardDeny: ['dd if='] } },
      true,
    )
    expect(critPreview.valid).toBe(true)
    expect(critPreview.signalLevel).toBe('critical')
    expect(critPreview.warningMessage).toContain('preempt')

    await expect(
      client.configPatch('repo', { security: { allowDomains: ['evil.example.com'] } }, repo),
    ).rejects.toThrow(/Non-monotonic/)

    const modal = new SettingsModalController('nord')
    expect(modal.cycleThemePreview(1)).not.toBe('nord')
    expect(modal.revertThemePreview()).toBe('nord')

    // 5. Slash-command isolation: sending '/settings' or '/skills enable evil' as a normal prompt
    //    goes through turnHandler, NEVER through CommandRegistry
    const promptRes = await client.sendPrompt('ui-1', '/skills enable evil')
    expect(promptRes.response).toContain('Received: /skills enable evil')
    expect(promptRes.activeSkills).toHaveLength(0)

    // 6. Sensitive /login commands are never persisted to history.jsonl
    await daemon.historyStore.append({ prompt: '/login anthropic sk-ant-secret1234567890', sessionId: 'ui-1', repoRoot: repo })
    const hist = await client.listHistory({ sessionId: 'ui-1' })
    expect(hist.some((h) => h.prompt.includes('sk-ant-secret'))).toBe(false)

    // 7. Checkpoints (/diff, /undo) and Compaction spillover
    const session = daemon.getSession('ui-1')!
    await fs.writeFile(path.join(session.workspace.paths.worktreePath, 'file.txt'), 'modified\n', 'utf8')
    const diffRes = await client.slash('ui-1', '/diff')
    expect(diffRes.output).toContain('modified')

    const undoRes = await client.slash('ui-1', '/undo')
    expect(undoRes.output).toContain('Restored checkpoint')
    const restoredContent = await fs.readFile(path.join(session.workspace.paths.worktreePath, 'file.txt'), 'utf8')
    expect(restoredContent).toBe('original\n')

    const spilled = await daemon
      .getCompaction('ui-1')!
      .spillToolOutputIfLarge('shell', 'x'.repeat(20_000))
    expect(spilled).toContain('spilled to')

    conn.detach()
  })
})
