#!/usr/bin/env bun
import path from 'node:path'
import { KreeyaDaemon } from '@kreeya/daemon'
import { dispatchCliInput } from './commands.js'
import { KreeyaIpcClient } from './ipc-client.js'
import { launchKreeyaTui } from './tui.js'

export interface CliArgs {
  repoRoot: string
  socketPath?: string
  sessionId?: string
  prompt?: string
  theme?: string
  embeddedDaemon: boolean
}

export function parseCliArgs(argv: string[]): CliArgs {
  let repoRoot = process.cwd()
  let socketPath: string | undefined
  let sessionId: string | undefined
  let prompt: string | undefined
  let theme: string | undefined
  let embeddedDaemon = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--repo' && argv[i + 1]) {
      repoRoot = path.resolve(argv[++i])
    } else if (arg === '--socket' && argv[i + 1]) {
      socketPath = argv[++i]
    } else if (arg === '--session' && argv[i + 1]) {
      sessionId = argv[++i]
    } else if ((arg === '-p' || arg === '--prompt') && argv[i + 1]) {
      prompt = argv[++i]
    } else if (arg === '--theme' && argv[i + 1]) {
      theme = argv[++i]
    } else if (arg === '--embedded') {
      embeddedDaemon = true
    }
  }

  return { repoRoot, socketPath, sessionId, prompt, theme, embeddedDaemon }
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv)
  const client = new KreeyaIpcClient(args.socketPath)
  let embedded: KreeyaDaemon | null = null

  if (args.embeddedDaemon || !(await client.ping())) {
    embedded = new KreeyaDaemon({
      socketPath: args.socketPath,
      repoRoot: args.repoRoot,
    })
    await embedded.start()
  }

  const cleanup = async () => {
    if (embedded) {
      await embedded.stop()
      embedded = null
    }
  }
  process.once('SIGINT', () => {
    void cleanup().finally(() => process.exit(0))
  })
  process.once('SIGTERM', () => {
    void cleanup().finally(() => process.exit(0))
  })

  try {
    const session = args.sessionId
      ? await client.getSession(args.sessionId)
      : await client.createSession(args.repoRoot)

    if (args.prompt) {
      const res = await dispatchCliInput(client, session.sessionId, args.prompt)
      if (res.output) {
        process.stdout.write(`${res.output}\n`)
      }
      return
    }

    await launchKreeyaTui({ client, session, cliThemeOverride: args.theme })
  } finally {
    await cleanup()
  }
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
