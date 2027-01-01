import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AutoSuggestEngine, KreeyaIpcClient, ModelPickerController } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { BedrockConverseAdapter, fetchProviderModels, SUPPORTED_PROVIDERS } from '@kreeya/llm'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-models-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const ok = true\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Multi-provider model catalog, live loading, dropdowns, and nearest config.json writing', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('lists all providers (OpenRouter, OpenAI, Anthropic, Gemini Studio, Vertex AI, Amazon Bedrock, and the new OpenAI-compatible providers) and supports dropdowns + auto-suggest', async () => {
    expect(SUPPORTED_PROVIDERS.map((p) => p.id)).toEqual([
      'openrouter',
      'openai',
      'anthropic',
      'google-studio',
      'google-vertex',
      'bedrock',
      'openai-compatible',
      'azure-openai',
      'mistral',
      'groq',
      'deepseek',
      'xai',
      'ollama',
      'lm-studio',
      'vllm',
    ])

    const ctrl = new ModelPickerController({
      activeModel: 'google-studio/gemini-2.5-pro',
      openedFromSettings: true,
    })
    expect(ctrl.getSelectedEntry()?.id).toBe('google-studio/gemini-2.5-pro')

    ctrl.providerFilter = 'google-studio'
    expect(ctrl.cycleProviderFilter(1)).toBe('google-vertex')
    expect(ctrl.getSelectedEntry()?.id).toContain('google-vertex/')
    ctrl.moveSelection(1)
    expect(ctrl.getSelectedEntry()?.id).toContain('google-vertex/')

    const suggest = new AutoSuggestEngine()
    const matches = suggest.update('/model vertex', { pendingSkills: [], history: [] })
    expect(matches.some((m) => m.value.startsWith('/model google-vertex/'))).toBe(true)
  })

  it('fetches live models from provider API and falls back to built-in catalog when offline', async () => {
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              { id: 'anthropic/claude-sonnet-live', context_length: 200000 },
              { id: 'google/gemini-2.5-pro-live', context_length: 1000000 },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockServer.address() as { port: number }).port
    cleanups.push(async () => {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    })

    const live = await fetchProviderModels({
      provider: 'openrouter',
      baseUrl: `http://127.0.0.1:${port}`,
    })
    expect(live.source).toBe('live')
    expect(live.models.map((m) => m.id)).toEqual([
      'openrouter/anthropic/claude-sonnet-live',
      'openrouter/google/gemini-2.5-pro-live',
    ])

    const fallback = await fetchProviderModels({
      provider: 'openai',
      apiKey: undefined,
    })
    expect(fallback.source).toBe('builtin')
    expect(fallback.models.length).toBeGreaterThan(0)
  })

  it('writes model selection to nearest config.json (global fallback vs repo .kreeya/config.json)', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-models-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'mod-1')

    // List models over IPC returns all providers
    const listRes = await client.listModels()
    expect(listRes.providers.map((p) => p.id)).toEqual([
      'openrouter',
      'openai',
      'anthropic',
      'google-studio',
      'google-vertex',
      'bedrock',
      'openai-compatible',
      'azure-openai',
      'mistral',
      'groq',
      'deepseek',
      'xai',
      'ollama',
      'lm-studio',
      'vllm',
    ])

    // 1. No repo .kreeya/config.json exists -> 'nearest' writes to ~/.kreeya/config.json
    const globalRes = await client.configPatch(
      'nearest',
      { preferences: { model: 'openrouter/anthropic/claude-sonnet-4' } },
      repo,
    )
    expect(globalRes.writtenPath).toBe(path.join(home, 'config.json'))
    const globalJson = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
      preferences: { model: string }
    }
    expect(globalJson.preferences.model).toBe('openrouter/anthropic/claude-sonnet-4')

    // 2. Create <repo>/.kreeya/config.json. While the repo is untrusted, 'nearest' still writes
    // global (untrusted repo configs strip these keys); once trusted it writes the repo config.
    const repoConfigPath = path.join(repo, '.kreeya', 'config.json')
    await fs.mkdir(path.dirname(repoConfigPath), { recursive: true })
    await fs.writeFile(repoConfigPath, '{}\n', 'utf8')

    const untrustedRes = await client.configPatch(
      'nearest',
      { preferences: { model: 'openrouter/anthropic/claude-sonnet-4' } },
      repo,
    )
    expect(untrustedRes.writtenPath).toBe(path.join(home, 'config.json'))

    await client.slash('mod-1', '/trust')
    const repoRes = await client.configPatch(
      'nearest',
      { preferences: { model: 'google-vertex/gemini-2.5-pro' } },
      repo,
    )
    expect(repoRes.writtenPath).toBe(repoConfigPath)
    const repoJson = JSON.parse(await fs.readFile(repoConfigPath, 'utf8')) as {
      preferences: { model: string }
    }
    expect(repoJson.preferences.model).toBe('google-vertex/gemini-2.5-pro')

    // Global config remains unchanged
    const globalAfter = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
      preferences: { model: string }
    }
    expect(globalAfter.preferences.model).toBe('openrouter/anthropic/claude-sonnet-4')
  })

  it('fetches live Amazon Bedrock models and streams Converse responses with thinking and usage', async () => {
    const mockBedrock = http.createServer((req, res) => {
      if (req.url?.startsWith('/foundation-models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            modelSummaries: [
              { modelId: 'us.anthropic.claude-sonnet-4-20250514-v1:0', modelName: 'Claude Sonnet 4' },
              { modelId: 'us.amazon.nova-pro-v1:0', modelName: 'Amazon Nova Pro' },
            ],
          }),
        )
        return
      }
      if (req.url?.endsWith('/converse-stream') || req.url?.endsWith('/converse')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            output: {
              message: {
                role: 'assistant',
                content: [
                  { reasoningContent: { reasoningText: { text: 'Planning on Bedrock...' } } },
                  { text: 'Hello from Amazon Bedrock!' },
                ],
              },
            },
            stopReason: 'end_turn',
            usage: { inputTokens: 19, outputTokens: 11, cacheReadInputTokens: 4 },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockBedrock.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockBedrock.address() as { port: number }).port
    cleanups.push(async () => {
      await new Promise<void>((resolve) => mockBedrock.close(() => resolve()))
    })

    const live = await fetchProviderModels({
      provider: 'bedrock',
      apiKey: 'ABSK-test-bedrock-key',
      baseUrl: `http://127.0.0.1:${port}`,
    })
    expect(live.source).toBe('live')
    expect(live.models.map((m) => m.id)).toEqual([
      'bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0',
      'bedrock/us.amazon.nova-pro-v1:0',
    ])

    const adapter = new BedrockConverseAdapter()
    const events = []
    for await (const ev of adapter.stream(
      {
        model: live.models[0],
        systemPrefix: 'You are helpful.',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        signal: new AbortController().signal,
      },
      'ABSK-test-bedrock-key',
    )) {
      events.push(ev)
    }

    expect(events).toEqual([
      { type: 'thinking_delta', text: 'Planning on Bedrock...' },
      { type: 'thinking_complete', text: 'Planning on Bedrock...' },
      { type: 'text_delta', text: 'Hello from Amazon Bedrock!' },
      {
        type: 'done',
        stopReason: 'stop',
        usage: { inputTokens: 19, outputTokens: 11, cachedTokens: 4, reasoningTokens: 0 },
      },
    ])
  })
})
