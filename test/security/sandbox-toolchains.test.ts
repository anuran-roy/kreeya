import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { formatSandboxRules } from '@kreeya/daemon'
import { buildNonoArgs, detectLanguageToolchainPaths, NonoCliSandbox } from '@kreeya/sandbox-nono'
import { runHardenedGit, WorkspaceService } from '@kreeya/workspace'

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

  it('builds a real Go and a real Rust project inside nono when trustedWorkspace is true', async () => {
    const hasBin = (name: string) => {
      try {
        execFileSync('/usr/bin/which', [name], { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    }
    const hasGo = hasBin('go')
    const hasCargo = hasBin('cargo')
    expect(hasGo || hasCargo).toBe(true)

    // Provision a real worktree via WorkspaceService (placed under .scratch, outside macOS /var/folders)
    const scratchBase = path.join(process.cwd(), '.scratch')
    fs.mkdirSync(scratchBase, { recursive: true })
    const root = fs.realpathSync(fs.mkdtempSync(path.join(scratchBase, 'kreeya-toolchain-live-')))
    tmpDirs.push(root)
    const repo = path.join(root, 'repo')
    const home = path.join(root, 'home')
    fs.mkdirSync(path.join(repo, 'go-app'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'rust-app', 'src'), { recursive: true })

    fs.writeFileSync(path.join(repo, 'go-app', 'go.mod'), 'module example.com/smoke\n\ngo 1.21\n', 'utf8')
    fs.writeFileSync(
      path.join(repo, 'go-app', 'main.go'),
      'package main\nimport "fmt"\nfunc main() { fmt.Println("go-nono-ok") }\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(repo, 'rust-app', 'Cargo.toml'),
      '[package]\nname = "smoke"\nversion = "0.1.0"\nedition = "2021"\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(repo, 'rust-app', 'src', 'main.rs'),
      'fn main() { println!("rust-nono-ok"); }\n',
      'utf8',
    )

    await runHardenedGit(repo, ['init'])
    await runHardenedGit(repo, ['add', '.'])
    await runHardenedGit(repo, ['commit', '-m', 'init'], {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    })

    const ctx = new Context()
    const ws = await WorkspaceService.provision(ctx, {
      kreeyaHome: home,
      sessionId: 'tc-live',
      repoRoot: repo,
      mode: 'root',
    })
    const sandbox = new NonoCliSandbox(ctx)

    try {
      if (hasGo) {
        const goRes = await sandbox.run({
          sessionId: 'tc-go',
          command: 'cd go-app && go build -o ./smoke . && ./smoke',
          scratchRoot: ws.paths.scratchRoot,
          worktreeDir: ws.paths.worktreePath,
          parentGitDir: ws.paths.parentGitDir,
          worktreeGitDir: ws.paths.worktreeGitDir,
          gitViewDir: ws.paths.gitViewDir,
          trustedWorkspace: true,
          allowDomains: [],
          memoryLimitMb: 2048,
          timeoutMs: 30_000,
          maxOutputBytes: 64 * 1024,
        })
        expect(goRes.code, `go build failed: ${goRes.stderr}`).toBe(0)
        expect(goRes.stdout.trim()).toBe('go-nono-ok')
      }

      if (hasCargo) {
        const rustRes = await sandbox.run({
          sessionId: 'tc-rust',
          command: 'cd rust-app && cargo run --offline --quiet',
          scratchRoot: ws.paths.scratchRoot,
          worktreeDir: ws.paths.worktreePath,
          parentGitDir: ws.paths.parentGitDir,
          worktreeGitDir: ws.paths.worktreeGitDir,
          gitViewDir: ws.paths.gitViewDir,
          trustedWorkspace: true,
          allowDomains: [],
          memoryLimitMb: 2048,
          timeoutMs: 30_000,
          maxOutputBytes: 64 * 1024,
        })
        expect(rustRes.code, `cargo run failed: ${rustRes.stderr}`).toBe(0)
        expect(rustRes.stdout.trim()).toBe('rust-nono-ok')
      }
    } finally {
      await ws.cleanup().catch(() => {})
    }
  }, 60_000)
})
