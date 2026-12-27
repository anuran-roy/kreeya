import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KreeyaDaemon } from '@kreeya/daemon'
import { KreeyaIpcClient } from '@kreeya/cli'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-cordis-repo-'))
  await runHardenedGit(dir, ['init', '-b', 'main'])
  await fs.writeFile(path.join(dir, 'README.md'), 'hello cordis\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('Cordis services, typed events, LIFO teardown, and rootServices.plugins loader', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => {})
    }
  })

  it('isolates checkpoint/compaction per session, triggers checkpoints on session/turn-starting, and lets plugins register/dispose slash commands', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-cordis-home-'))
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async (ctx) => `ok:${ctx.prompt}`,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    // Two concurrent sessions must have isolated checkpoint & compaction services without colliding
    await client.createSession(repo, 'cordis-s1')
    await client.createSession(repo, 'cordis-s2')
    expect(daemon.getCheckpoints('cordis-s1')).toBeDefined()
    expect(daemon.getCheckpoints('cordis-s2')).toBeDefined()
    expect(daemon.getCheckpoints('cordis-s1')).not.toBe(daemon.getCheckpoints('cordis-s2'))

    // Turn start triggers SessionCheckpointService via session/turn-starting Cordis event
    await client.sendPrompt('cordis-s1', 'hello')
    const events = await daemon.getSession('cordis-s1')!.store.readEvents()
    expect(events.some((e) => e.type === 'checkpoint_created' && e.turn === 1)).toBe(true)

    // A Cordis plugin can register a slash command via ctx.commands and it unregisters on dispose
    const fork = daemon.rootCtx.plugin((ctx) => {
      ctx.commands.register(ctx, 'ping-plugin', async (args) => ({
        kind: 'control',
        output: `pong:${args.join(' ')}`,
      }))
    })
    await fork

    const r1 = await client.slash('cordis-s1', '/ping-plugin world')
    expect(r1.output).toBe('pong:world')

    await fork.dispose()
    const r2 = await client.slash('cordis-s1', '/ping-plugin world')
    expect(r2.output).toContain('Unknown slash command')
  })

  it('loads allowlisted rootServices.plugins and rejects unlisted plugins fail-closed', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-plug-home-'))
    const pluginFile = path.join(home, 'custom-plugin.mjs')
    await fs.writeFile(
      pluginFile,
      `export default {
        name: 'custom-slash-plugin',
        apply(ctx) {
          ctx.commands.register(ctx, 'greet', async (args) => ({
            kind: 'control',
            output: 'hello-from-plugin:' + args.join(' '),
          }))
        },
      }\n`,
      'utf8',
    )
    const blockedPlugin = path.join(home, 'blocked-plugin.mjs')
    await fs.writeFile(blockedPlugin, `export default () => {}\n`, 'utf8')

    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({
        security: { allowedPlugins: [pluginFile] },
        rootServices: { plugins: [pluginFile, blockedPlugin] },
      }),
      'utf8',
    )

    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async (ctx) => `echo:${ctx.prompt}`,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const loaded = daemon.getLoadedPlugins()
    expect(loaded?.loaded.map((p) => p.specifier)).toEqual([pluginFile])
    expect(loaded?.rejected.map((r) => r.specifier)).toEqual([blockedPlugin])

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.createSession(repo, 'plug-s1')
    const res = await client.slash('plug-s1', '/greet kreeya')
    expect(res.output).toBe('hello-from-plugin:kreeya')
  })
})
