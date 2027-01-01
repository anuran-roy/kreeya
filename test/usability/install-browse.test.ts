import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const installShPath = path.resolve(import.meta.dirname, '../../install.sh')

/**
 * Extract everything in install.sh up to `# Main` so we can unit-test `setup_browse`
 * in an isolated temp KREEYA_HOME without invoking network downloads or bootstrap.sh.
 */
async function buildHarnessScript(): Promise<string> {
  const raw = await fs.readFile(installShPath, 'utf8')
  const marker = '# ---------------------------------------------------------------------------\n# Main'
  const idx = raw.indexOf(marker)
  if (idx === -1) throw new Error('Could not locate # Main section in install.sh')
  return `${raw.slice(0, idx)}\nsetup_browse "$KREEYA_TEST_DIR"\n`
}

/** A fake `pnpm` that records its argv instead of touching the network. */
async function writePnpmShim(dir: string): Promise<string> {
  const logPath = path.join(dir, 'pnpm.log')
  const shimPath = path.join(dir, 'pnpm')
  await fs.writeFile(
    shimPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PNPM_LOG"\nexit 0\n`,
    'utf8',
  )
  await fs.chmod(shimPath, 0o755)
  return logPath
}

describe('install.sh browse backend setup', () => {
  it('passes POSIX sh syntax check', () => {
    execFileSync('sh', ['-n', installShPath], { stdio: 'pipe' })
  })

  it('installs camoufox via pnpm and enables tools.browse in config.json', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-camoufox-'))
    const shimDir = path.join(tmpHome, 'shim')
    await fs.mkdir(shimDir)
    const logPath = await writePnpmShim(shimDir)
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
          PATH: `${shimDir}:${process.env.PATH ?? ''}`,
          PNPM_LOG: logPath,
          KREEYA_HOME: tmpHome,
          KREEYA_TEST_DIR: tmpHome,
          KREEYA_BROWSE_BACKEND: 'camoufox',
        },
        stdio: 'pipe',
      })

      const calls = (await fs.readFile(logPath, 'utf8')).trim().split('\n')
      expect(calls).toEqual(['add camoufox-js playwright-core@<1.63.0', 'exec camoufox-js fetch'])

      const cfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(cfg.preferences.model).toBe('default')
      expect(cfg.tools.browse).toEqual({ enabled: true, backend: 'camoufox' })
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('skips without touching config.json or invoking pnpm', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-browse-skip-'))
    const shimDir = path.join(tmpHome, 'shim')
    await fs.mkdir(shimDir)
    const logPath = await writePnpmShim(shimDir)
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(path.join(tmpHome, 'config.json'), '{"preferences":{}}', 'utf8')

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          PATH: `${shimDir}:${process.env.PATH ?? ''}`,
          PNPM_LOG: logPath,
          KREEYA_HOME: tmpHome,
          KREEYA_TEST_DIR: tmpHome,
          KREEYA_BROWSE_BACKEND: 'skip',
        },
        stdio: 'pipe',
      })

      await expect(fs.readFile(logPath, 'utf8')).rejects.toThrow()
      const cfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(cfg.tools).toBeUndefined()
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('skips when non-interactive and no backend was requested', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-browse-ci-'))
    const shimDir = path.join(tmpHome, 'shim')
    await fs.mkdir(shimDir)
    const logPath = await writePnpmShim(shimDir)
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(path.join(tmpHome, 'config.json'), '{}', 'utf8')

      execFileSync('sh', [harnessPath], {
        env: {
          ...process.env,
          PATH: `${shimDir}:${process.env.PATH ?? ''}`,
          PNPM_LOG: logPath,
          KREEYA_HOME: tmpHome,
          KREEYA_TEST_DIR: tmpHome,
          CI: '1',
          KREEYA_BROWSE_BACKEND: '',
          KREEYA_INSTALL_BROWSER: '0',
        },
        stdio: 'pipe',
      })

      await expect(fs.readFile(logPath, 'utf8')).rejects.toThrow()
      const cfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'))
      expect(cfg.tools).toBeUndefined()
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('rejects an unknown backend name', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-install-browse-bad-'))
    const harnessPath = path.join(tmpHome, 'harness.sh')
    try {
      await fs.writeFile(harnessPath, await buildHarnessScript(), 'utf8')
      await fs.writeFile(path.join(tmpHome, 'config.json'), '{}', 'utf8')

      expect(() =>
        execFileSync('sh', [harnessPath], {
          env: {
            ...process.env,
            KREEYA_HOME: tmpHome,
            KREEYA_TEST_DIR: tmpHome,
            KREEYA_BROWSE_BACKEND: 'netscape',
          },
          stdio: 'pipe',
        }),
      ).toThrow()
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true })
    }
  })
})
