import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const installShPath = path.resolve(import.meta.dirname, '../../install.sh')

/**
 * Extract everything in install.sh up to `# Main` so we can unit-test `setup_web_search`
 * in an isolated temp KREEYA_HOME without invoking network downloads or bootstrap.sh.
 */
async function buildHarnessScript(): Promise<string> {
  const raw = await fs.readFile(installShPath, 'utf8')
  const marker = '# ---------------------------------------------------------------------------\n# Main'
  const idx = raw.indexOf(marker)
  if (idx === -1) throw new Error('Could not locate # Main section in install.sh')
  return `${raw.slice(0, idx)}\nsetup_web_search\n`
}

describe('install.sh web_search setup', () => {
  it('passes POSIX sh syntax check', () => {
    execFileSync('sh', ['-n', installShPath], { stdio: 'pipe' })
  })

  it('configures local SearXNG settings, start script, and config.json when KREEYA_SEARCH_PROVIDER=searxng', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-searxng-'))
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(
        path.join(tmpHome, 'config.json'),
        JSON.stringify({ preferences: { model: 'default' } }, null, 2),
        'utf8',
      )

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          KREEYA_HOME: tmpHome,
          KREEYA_SEARCH_PROVIDER: 'searxng',
          KREEYA_SEARXNG_PORT: '8899',
          KREEYA_SEARXNG_START: '0',
        },
        stdio: 'pipe',
      })

      const settingsYml = await fs.readFile(path.join(tmpHome, 'searxng', 'settings.yml'), 'utf8')
      expect(settingsYml).toContain('formats:')
      expect(settingsYml).toContain('- json')
      expect(settingsYml).toMatch(/secret_key:\s+"[0-9a-f]{64}"/)

      const startScript = await fs.readFile(path.join(tmpHome, 'searxng', 'start-searxng.sh'), 'utf8')
      expect(startScript).toContain('127.0.0.1:${PORT}:8080')
      expect(startScript).toContain('searxng/searxng:latest')
      execFileSync('sh', ['-n', path.join(tmpHome, 'searxng', 'start-searxng.sh')], { stdio: 'pipe' })

      const cfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(cfg.preferences.model).toBe('default')
      expect(cfg.tools.webSearch).toEqual({
        enabled: true,
        provider: 'searxng',
        searxngBaseUrl: 'http://127.0.0.1:8899',
      })
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('stores API key in auth.json (mode 0600) and configures config.json for brave/tavily/exa', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-brave-'))
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(path.join(tmpHome, 'config.json'), '{}', 'utf8')

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          KREEYA_HOME: tmpHome,
          KREEYA_SEARCH_PROVIDER: 'brave',
          KREEYA_SEARCH_API_KEY: 'bsa-test-secret-key',
        },
        stdio: 'pipe',
      })

      const authStat = await fs.stat(path.join(tmpHome, 'auth.json'))
      expect(authStat.mode & 0o777).toBe(0o600)
      const auth = JSON.parse(await fs.readFile(path.join(tmpHome, 'auth.json'), 'utf8'))
      expect(auth.brave).toBe('bsa-test-secret-key')

      const cfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(cfg.tools.webSearch).toEqual({
        enabled: true,
        provider: 'brave',
      })
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('supports native and skip options cleanly', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-skip-'))
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(path.join(tmpHome, 'config.json'), '{"preferences":{}}', 'utf8')

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          KREEYA_HOME: tmpHome,
          KREEYA_SEARCH_PROVIDER: 'skip',
        },
        stdio: 'pipe',
      })
      const afterSkip = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(afterSkip.tools).toBeUndefined()

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          KREEYA_HOME: tmpHome,
          KREEYA_SEARCH_PROVIDER: 'native',
        },
        stdio: 'pipe',
      })
      const afterNative = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(afterNative.tools.webSearch).toEqual({
        enabled: true,
        provider: 'native',
      })
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })
})
