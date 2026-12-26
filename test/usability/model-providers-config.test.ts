import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AutoSuggestEngine, KreeyaIpcClient, ModelPickerController } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { fetchProviderModels, SUPPORTED_PROVIDERS } from '@kreeya/llm'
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

  it('lists all 5 providers (OpenRouter, OpenAI, Anthropic, Gemini Studio, Vertex AI) and supports dropdowns + auto-suggest', async () => {
    expect(SUPPORTED_PROVIDERS.map((p) => p.id)).toEqual([
      'openrouter',
      'openai',
      'anthropic',
      'google-studio',
      'google-vertex',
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

    // List models over IPC returns all 5 providers
    const listRes = await client.listModels()
    expect(listRes.providers.map((p) => p.id)).toEqual([
      'openrouter',
      'openai',
      'anthropic',
      'google-studio',
      'google-vertex',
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

    // 2. Create <repo>/.kreeya/config.json -> 'nearest' writes to <repo>/.kreeya/config.json
    const repoConfigPath = path.join(repo, '.kreeya', 'config.json')
    await fs.mkdir(path.dirname(repoConfigPath), { recursive: true })
    await fs.writeFile(repoConfigPath, '{}\n', 'utf8')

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
})
