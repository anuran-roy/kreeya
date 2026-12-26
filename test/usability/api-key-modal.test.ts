import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiKeyModalController, KreeyaIpcClient, ModelPickerController } from '@kreeya/cli'
import { KreeyaDaemon } from '@kreeya/daemon'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apikey-git-'))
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

describe('Nested API Key Dialog & auth_status / auth_set IPC', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('validates keys, renders provider-specific env hints, and shows ✓/○ key badges in Model Picker', () => {
    const modal = new ApiKeyModalController({
      provider: 'openrouter',
      pendingModelId: 'openrouter/anthropic/claude-sonnet-4',
      configScope: 'nearest',
    })

    expect(modal.validateKey('').ok).toBe(false)
    expect(modal.validateKey('short').ok).toBe(false)
    expect(modal.validateKey('  sk-or-v1-validtoken12345  ')).toEqual({
      ok: true,
      token: 'sk-or-v1-validtoken12345',
    })

    const header = modal.renderHeader(70)
    expect(header).toContain('Connect OpenRouter')
    expect(header).toContain('$OPENROUTER_API_KEY')
    expect(header).toContain('~/.kreeya/auth.json')

    const picker = new ModelPickerController()
    const body = picker.renderBody({
      activeModel: 'default',
      configuredProviders: ['openrouter'],
      innerWidth: 100,
    })
    expect(body).toContain('OpenRouter ✓')
    expect(body).toContain('Anthropic ○')
  })

  it('stores API keys in mode 0600 auth.json via auth_set without leaking secrets in auth_status', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-apikey-home-'))
    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    const before = await client.authStatus()
    expect(before.configuredProviders).not.toContain('openrouter')

    const saved = await client.setAuth('openrouter', 'sk-or-v1-supersecretkey999')
    expect(saved.configuredProviders).toContain('openrouter')
    // Ensure raw secret is never returned over auth_status
    const after = await client.authStatus()
    expect(JSON.stringify(after)).not.toContain('sk-or-v1-supersecretkey999')

    // Verify mode 0600 auth.json on disk
    const authPath = path.join(home, 'auth.json')
    const stat = await fs.stat(authPath)
    expect(stat.mode & 0o777).toBe(0o600)
    const resolved = await daemon.authStore.resolveSecret('openrouter')
    expect(resolved).toBe('sk-or-v1-supersecretkey999')
  })
})
