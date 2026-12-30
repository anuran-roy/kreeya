#!/usr/bin/env bun
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KreeyaDaemon, pruneEmptySessionsOnDisk } from '@kreeya/daemon'
import { TranscriptEntry } from '@kreeya/protocol'
import { dispatchCliInput } from './commands'
import { KreeyaIpcClient } from './ipc-client'
import { launchKreeyaTui } from './tui'
import { KREEYA_TERMINAL_TITLE } from './tui/tui-tabs'

export interface CliArgs {
  command?: 'prune'
  dryRun: boolean
  repoRoot: string
  branch?: string
  socketPath?: string
  sessionId?: string
  resumeSessionId?: string
  prompt?: string
  model?: string
  trust: boolean
  yesInSandbox: boolean
  apply: boolean
  theme?: string
  embeddedDaemon: boolean
  showHelp: boolean
  showVersion: boolean
  noColor: boolean
}

export function formatResumeHint(sessionId: string): string {
  return `\nResume session using kreeya --resume ${sessionId}\n`
}

export function parseCliArgs(argv: string[]): CliArgs {
  let command: 'prune' | undefined
  let dryRun = false
  let repoRoot = process.cwd()
  let branch: string | undefined
  let socketPath: string | undefined
  let sessionId: string | undefined
  let resumeSessionId: string | undefined
  let prompt: string | undefined
  let model: string | undefined
  let trust = false
  let yesInSandbox = false
  let apply = false
  let theme: string | undefined
  let embeddedDaemon = false
  let showHelp = false
  let showVersion = false
  let noColor = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === 'prune' && !command && i === 0) {
      command = 'prune'
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else if (arg === '-v' || arg === '--version') {
      showVersion = true
    } else if (arg === '--no-color') {
      noColor = true
    } else if (arg === '--repo' && argv[i + 1]) {
      repoRoot = path.resolve(argv[++i])
    } else if (arg === '--branch' && argv[i + 1]) {
      branch = argv[++i]
    } else if (arg === '--socket' && argv[i + 1]) {
      socketPath = argv[++i]
    } else if ((arg === '-r' || arg === '--resume') && argv[i + 1]) {
      resumeSessionId = argv[++i]
    } else if (arg === '--session' && argv[i + 1]) {
      sessionId = argv[++i]
    } else if ((arg === '-p' || arg === '--prompt') && argv[i + 1]) {
      prompt = argv[++i]
    } else if ((arg === '-m' || arg === '--model') && argv[i + 1]) {
      model = argv[++i]
    } else if (arg === '--trust') {
      trust = true
    } else if (arg === '--yes-in-sandbox') {
      yesInSandbox = true
    } else if (arg === '--apply') {
      apply = true
    } else if (arg === '--theme' && argv[i + 1]) {
      theme = argv[++i]
    } else if (arg === '--embedded') {
      embeddedDaemon = true
    }
  }

  return {
    command,
    dryRun,
    repoRoot,
    branch,
    socketPath,
    sessionId,
    resumeSessionId,
    prompt,
    model,
    trust,
    yesInSandbox,
    apply,
    theme,
    embeddedDaemon,
    showHelp,
    showVersion,
    noColor,
  }
}

export function isFailedPromptOutput(output: string): boolean {
  const trimmed = output.trim()
  if (!trimmed) return false
  return (
    trimmed.startsWith('Authentication required for ') ||
    trimmed.startsWith('LLM request failed (') ||
    trimmed.includes('No LLM model selected yet') ||
    trimmed.startsWith('[untrusted-workspace]') ||
    trimmed.startsWith('[policy:') ||
    trimmed.startsWith('Refused to ') ||
    trimmed.startsWith('Commit failed:') ||
    trimmed.startsWith('Error:')
  )
}

function isInsideGitRepo(dir: string): boolean {
  let cur = path.resolve(dir)
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  // Name the process "kreeya" instead of the runtime ("bun") for ps/terminal tab detection.
  try {
    process.title = KREEYA_TERMINAL_TITLE
  } catch {
    // Ignore platforms that restrict process.title.
  }
  const args = parseCliArgs(argv)
  if (args.showVersion) {
    process.stdout.write('kreeya 0.1.0\n')
    return
  }
  if (args.showHelp) {
    process.stdout.write(
      [
        'Usage: kreeya [options] | kreeya prune [--dry-run]',
        '',
        'Commands:',
        '  prune [--dry-run]     Remove empty sessions (0 turns, 0 events) and their worktrees',
        '',
        'Options:',
        '  -r, --resume <id>     Resume a previous session by ID (restores transcript & state)',
        '  -p, --prompt <text>   Run a single prompt or slash command non-interactively',
        '  -m, --model <id>      Select provider/model (e.g. openai/gpt-4.1) before running',
        '  --trust               (--prompt only) Trust this repo for this run only (saves nothing)',
        '  --yes-in-sandbox      (--prompt only) Skip approval prompts; keeps nono sandbox & hardDeny',
        '  --apply               (--prompt only) Apply worktree changes to repo when turn ends',
        '  --repo <path>         Target git repository (default: current directory)',
        '  --branch <name>       Base the session worktree on this branch',
        '  --session <id>        Attach to an active session ID',
        '  --theme <name>        Override TUI theme for this window',
        '  --socket <path>       Override kreeyad Unix socket path',
        '  --embedded            Force an embedded in-process daemon',
        '  --no-color            Disable color output (monochrome fallback)',
        '  -v, --version         Print version and exit',
        '  -h, --help            Show this help and exit',
      ].join('\n') + '\n',
    )
    return
  }
  if (args.noColor) {
    process.env.NO_COLOR = '1'
  }

  if (args.command === 'prune') {
    const res = await pruneEmptySessionsOnDisk({ dryRun: args.dryRun })
    if (res.pruned.length === 0) {
      process.stdout.write(
        args.dryRun ? 'No empty sessions would be pruned.\n' : 'No empty sessions to prune.\n',
      )
      return
    }
    const header = args.dryRun
      ? `Would prune ${res.pruned.length} empty session(s):`
      : `Pruned ${res.pruned.length} empty session(s):`
    process.stdout.write(
      `${[header, ...res.pruned.map((p) => `  ${p.sessionId}  (${p.repoRoot})`)].join('\n')}\n`,
    )
    return
  }

  if ((args.trust || args.yesInSandbox || args.apply) && !args.prompt) {
    throw new Error('--trust, --yes-in-sandbox, and --apply can only be used with --prompt.')
  }

  if (!args.resumeSessionId && !args.sessionId) {
    if (!fs.existsSync(args.repoRoot) || !fs.statSync(args.repoRoot).isDirectory()) {
      throw new Error(`Directory not found: "${args.repoRoot}"`)
    }
    if (!isInsideGitRepo(args.repoRoot)) {
      throw new Error(
        `"${args.repoRoot}" is not a git repository. Run kreeya inside a git repository or initialize one with "git init".`,
      )
    }
  }

  const client = new KreeyaIpcClient(args.socketPath)
  let embedded: KreeyaDaemon | null = null
  let activeSessionId: string | null = null
  let printedResumeHint = false

  const kreeyaHome = process.env.KREEYA_HOME ?? path.join(os.homedir(), '.kreeya')

  const printResumeOnce = () => {
    if (printedResumeHint || !activeSessionId) return
    printedResumeHint = true
    // Skip resume hint if the session was auto-pruned on exit (no messages sent)
    if (!fs.existsSync(path.join(kreeyaHome, 'sessions', activeSessionId, 'session.json'))) {
      return
    }
    try {
      fs.writeSync(1, formatResumeHint(activeSessionId))
    } catch {
      process.stdout.write(formatResumeHint(activeSessionId))
    }
  }

  process.once('exit', () => {
    printResumeOnce()
  })

  if (args.embeddedDaemon || !(await client.ping())) {
    embedded = new KreeyaDaemon({
      socketPath: args.socketPath,
      repoRoot: args.repoRoot,
      autoStartClassifier: true,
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
    void cleanup().finally(() => {
      printResumeOnce()
      process.exit(0)
    })
  })
  process.once('SIGTERM', () => {
    void cleanup().finally(() => {
      printResumeOnce()
      process.exit(0)
    })
  })

  try {
    let session
    let initialTranscript: TranscriptEntry[] | undefined
    let tamperedSkills: string[] | undefined

    if (args.resumeSessionId) {
      const resumed = await client.resumeSession(args.resumeSessionId)
      session = resumed.state
      initialTranscript = resumed.transcript
      tamperedSkills = resumed.tamperedSkills
    } else if (args.sessionId) {
      session = await client.getSession(args.sessionId)
    } else {
      session = await client.createSession(args.repoRoot, undefined, args.branch, {
        ephemeralTrust: args.trust || undefined,
        autoApproveInSandbox: args.yesInSandbox || undefined,
      })
    }

    activeSessionId = session.sessionId

    if (args.model) {
      const modelRes = await client.slash(session.sessionId, `/model ${args.model}`)
      if (modelRes.output && isFailedPromptOutput(modelRes.output)) {
        process.stdout.write(`${modelRes.output}\n`)
        process.exitCode = 1
        return
      }
    }

    if (args.prompt) {
      const res = await dispatchCliInput(client, session.sessionId, args.prompt)
      if (res.output) {
        process.stdout.write(`${res.output}\n`)
      }
      if (isFailedPromptOutput(res.output)) {
        process.exitCode = 1
        return
      }
      if (args.apply) {
        const applyRes = await client.slash(session.sessionId, '/apply')
        if (applyRes.output) {
          process.stdout.write(`${applyRes.output}\n`)
        }
        if (isFailedPromptOutput(applyRes.output ?? '')) {
          process.exitCode = 1
        }
      }
      return
    }

    // Never enter fullscreen TUI when stdout is not a TTY (pipes, CI, redirects)
    if (!process.stdout.isTTY) {
      const res = await dispatchCliInput(client, session.sessionId, '/status')
      process.stdout.write(
        `${res.output}\n\nNote: stdout is not a TTY. Pass --prompt "<text>" for non-interactive use.\n`,
      )
      return
    }

    await launchKreeyaTui({
      client,
      session,
      cliThemeOverride: args.theme,
      initialTranscript,
      tamperedSkills,
      onSessionChange: (newSessionId) => {
        activeSessionId = newSessionId
      },
      onExit: (finalSessionId) => {
        activeSessionId = finalSessionId
      },
    })
  } finally {
    await cleanup()
    // Wait briefly so OpenTUI's native terminal teardown (\x1b[?1049l) flushes first
    await new Promise((r) => setTimeout(r, 50))
    printResumeOnce()
  }
}

if (import.meta.main) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`Error: ${msg}\n`)
    process.exit(1)
  })
}
