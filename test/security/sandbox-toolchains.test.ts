import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatSandboxRules } from '@kreeya/daemon'
import { buildNonoArgs, detectLanguageToolchainPaths } from '@kreeya/sandbox-nono'

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kreeya-toolchain-')))
  tmpDirs.push(d)
  return d
}

const baseSpec = {
  sessionId: 's1',
  command: 'go version',
  scratchRoot: '/tmp/s1',
  worktreeDir: '/tmp/s1/worktree',
  parentGitDir: '/tmp/repo/.git',
  allowDomains: [],
  memoryLimitMb: 2048,
  timeoutMs: 5000,
  maxOutputBytes: 1024,
}

/** Paths granted with a given nono flag (the argument right after it). */
function granted(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []))
}

describe('sandbox language toolchains', () => {
  it('detects toolchains on PATH: prefix outside HOME, only the bin dir inside HOME, never HOME itself', () => {
    const root = tmp()
    const home = path.join(root, 'home')
    const goBin = path.join(root, 'go', 'bin')
    const linkDir = path.join(root, 'links', 'bin')
    const cargoBin = path.join(home, '.cargo', 'bin')
    const rustup = path.join(home, '.rustup')
    for (const d of [goBin, linkDir, cargoBin, rustup, path.join(home, '.local', 'share')]) {
      fs.mkdirSync(d, { recursive: true })
    }
    fs.writeFileSync(path.join(goBin, 'go'), '')
    fs.symlinkSync(path.join(goBin, 'go'), path.join(linkDir, 'go'))

    const headers = path.join(root, 'include')
    fs.mkdirSync(headers)
    const found = detectLanguageToolchainPaths(
      { PATH: [linkDir, cargoBin, '/usr/local/bin', 'relative/bin'].join(path.delimiter) },
      home,
      [headers, path.join(root, 'missing-include')],
    )

    expect(found).toContain(path.join(root, 'go')) // resolved through the /usr/local/bin-style symlink
    expect(found).toContain(cargoBin) // inside HOME: the bin dir only
    expect(found).toContain(rustup) // Rust toolchain store under the real HOME
    expect(found).toContain(headers) // C headers for cgo / native builds
    expect(found).not.toContain(path.join(root, 'missing-include'))
    expect(found).not.toContain(home)
    expect(found).not.toContain(path.join(home, '.cargo'))
    expect(found).not.toContain('/usr/local')
    expect(found.some((p) => p.startsWith(path.join(home, '.local')))).toBe(false)
  })

  it('grants toolchain paths read-only, and only when the workspace is trusted', () => {
    const toolchainReadPaths = ['/opt/toolchain/go']
    const untrusted = buildNonoArgs({ ...baseSpec, toolchainReadPaths }, { isLinux: true })
    expect(untrusted).not.toContain('/opt/toolchain/go')

    const explicitlyUntrusted = buildNonoArgs(
      { ...baseSpec, toolchainReadPaths, trustedWorkspace: false },
      { isLinux: true },
    )
    expect(explicitlyUntrusted).not.toContain('/opt/toolchain/go')

    const trusted = buildNonoArgs(
      { ...baseSpec, toolchainReadPaths, trustedWorkspace: true },
      { isLinux: true },
    )
    expect(granted(trusted, '--read')).toContain('/opt/toolchain/go')
    expect(granted(trusted, '--allow')).not.toContain('/opt/toolchain/go')
  })

  it('tells the model the sandbox rules, including the allowed network domains', () => {
    const withDomains = formatSandboxRules(['registry.npmjs.org', 'crates.io'])
    expect(withDomains).toContain('Network: only registry.npmjs.org, crates.io')
    expect(withDomains).toContain('Permission denied')
    expect(formatSandboxRules([])).toContain('Network: blocked')
  })
})
