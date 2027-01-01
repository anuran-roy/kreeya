import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { FleetUsage } from '@kreeya/protocol'

const execFileAsync = promisify(execFile)

export type FleetAgentId = 'antigravity' | 'kreeya' | 'claude-code' | 'codex' | 'opencode'

export type FleetStreamFormat = 'text' | 'claude-stream-json' | 'codex-jsonl'

export interface FleetAgentDefinition {
  id: FleetAgentId
  label: string
  /** Binary names to look for on PATH. Empty for agents handled internally (Kreeya). */
  binaries: string[]
  /** True when the agent is Kreeya itself and runs through the internal subagent runtime. */
  internal?: boolean
  /** Models offered when the agent has no model-listing command (or the probe fails). */
  fallbackModels: string[]
  /** Optional command that lists models, e.g. `opencode models`. */
  listModels?: { args: string[]; parse: (stdout: string) => string[] }
  /** Builds the non-interactive argv for a task. */
  buildArgs: (opts: { prompt: string; model: string }) => string[]
  /** Environment variables passed through to the sandboxed agent (API keys, etc.). */
  envVars?: string[]
  /** Provider API domains the sandboxed agent must reach to call its model. */
  allowDomains?: string[]
  /**
   * Small auth/config files copied from the host home into the sandbox scratch HOME so the
   * agent can authenticate without exposing the rest of the host home directory.
   */
  authFiles?: string[]
  streamFormat: FleetStreamFormat
}

export interface DetectedFleetAgent {
  id: FleetAgentId
  label: string
  installed: boolean
  binaryPath?: string
  version?: string
  models: string[]
  modelsSource: 'command' | 'fallback' | 'internal'
  modelsError?: string
}

export interface DetectFleetAgentsOptions {
  pathEnv?: string
  homeDir?: string
  kreeyaModels?: string[]
  currentModel?: string
  /** Test seam: resolve a binary name to an absolute path (or null). */
  findBinary?: (bin: string, pathEnv: string) => string | null
  /** Test seam: run a command and return stdout (or throw). */
  runCommand?: (bin: string, args: string[], timeoutMs: number) => Promise<string>
}

export const FLEET_AGENTS: readonly FleetAgentDefinition[] = [
  {
    id: 'antigravity',
    label: 'Antigravity',
    binaries: ['agy'],
    fallbackModels: ['gemini-2.5-pro', 'gemini-2.5-flash', 'claude-sonnet-4-5'],
    buildArgs: ({ prompt, model }) => ['run', '--model', model, prompt],
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_API_KEY'],
    allowDomains: [
      'generativelanguage.googleapis.com',
      'cloudcode-pa.googleapis.com',
      'oauth2.googleapis.com',
    ],
    authFiles: [
      '.config/antigravity/credentials.json',
      '.antigravity/auth.json',
      '.gemini/oauth_creds.json',
      '.gemini/settings.json',
    ],
    streamFormat: 'text',
  },
  {
    id: 'kreeya',
    label: 'Kreeya',
    binaries: [],
    internal: true,
    fallbackModels: [],
    buildArgs: () => [],
    streamFormat: 'text',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    binaries: ['claude'],
    fallbackModels: ['sonnet', 'opus', 'haiku'],
    buildArgs: ({ prompt, model }) => [
      '-p',
      prompt,
      '--model',
      model,
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
    ],
    envVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    allowDomains: ['api.anthropic.com', 'console.anthropic.com'],
    authFiles: ['.claude.json', '.claude/.credentials.json', '.claude/settings.json'],
    streamFormat: 'claude-stream-json',
  },
  {
    id: 'codex',
    label: 'Codex',
    binaries: ['codex'],
    fallbackModels: ['gpt-5', 'gpt-5-codex', 'o3', 'o4-mini', 'gpt-4.1'],
    buildArgs: ({ prompt, model }) => [
      'exec',
      '--model',
      model,
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      prompt,
    ],
    envVars: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    allowDomains: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
    authFiles: ['.codex/auth.json', '.codex/config.toml'],
    streamFormat: 'codex-jsonl',
  },
  {
    id: 'opencode',
    label: 'opencode',
    binaries: ['opencode'],
    fallbackModels: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5', 'google/gemini-2.5-pro'],
    listModels: { args: ['models'], parse: parseModelLines },
    buildArgs: ({ prompt, model }) => ['run', '--model', model, prompt],
    envVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY'],
    allowDomains: [
      'api.anthropic.com',
      'api.openai.com',
      'generativelanguage.googleapis.com',
      'openrouter.ai',
    ],
    authFiles: [
      '.local/share/opencode/auth.json',
      '.config/opencode/opencode.json',
      '.config/opencode/config.json',
    ],
    streamFormat: 'text',
  },
]

export function getFleetAgentDefinition(id: string): FleetAgentDefinition | undefined {
  return FLEET_AGENTS.find((a) => a.id === id)
}

function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p)
    if (!st.isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findBinaryOnPath(bin: string, pathEnv = process.env.PATH ?? ''): string | null {
  if (bin.includes(path.sep)) {
    return isExecutableFile(bin) ? bin : null
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, bin)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

async function runCommandDefault(bin: string, args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  return stdout
}

export function normalizeModels(models: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of models) {
    const model = raw.trim()
    if (!model || seen.has(model)) continue
    seen.add(model)
    out.push(model)
    if (out.length >= 50) break
  }
  return out
}

const NON_MODEL_TOKENS = new Set([
  'models',
  'help',
  'run',
  'exec',
  'login',
  'logout',
  'config',
  'mcp',
  'update',
  'doctor',
  'completion',
  'version',
  'init',
  'auth',
  'serve',
  'agent',
  'chat',
  'print',
])

/** Parses one-model-per-line output from agent model-listing commands. */
export function parseModelLines(stdout: string): string[] {
  const out: string[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line) continue
    if (/^(available\s+)?models?:?$/i.test(line)) continue
    if (/^(usage|options|commands|flags|arguments|examples?):/i.test(line)) continue
    line = line.replace(/^[-*•]\s*/, '').replace(/^\d+[.)]\s*/, '')
    const cut = line.split(/\s{2,}|\t/)[0]?.trim() ?? line
    // Model ids are single tokens (e.g. `sonnet`, `gpt-5`, `anthropic/claude-sonnet-4-5`).
    // Lines with whitespace, flags, or CLI subcommand names are help text, not model ids.
    if (!cut || cut.length > 120 || /\s/.test(cut)) continue
    if (cut.startsWith('-') || /[\[\]<>]/.test(cut)) continue
    if (NON_MODEL_TOKENS.has(cut.toLowerCase())) continue
    out.push(cut)
  }
  return normalizeModels(out)
}

export async function detectFleetAgents(
  opts: DetectFleetAgentsOptions = {},
): Promise<DetectedFleetAgent[]> {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
  const findBinary = opts.findBinary ?? findBinaryOnPath
  const runCommand = opts.runCommand ?? runCommandDefault
  const results: DetectedFleetAgent[] = []

  for (const def of FLEET_AGENTS) {
    if (def.internal) {
      const models = normalizeModels([
        ...(opts.currentModel && opts.currentModel !== 'default' ? [opts.currentModel] : []),
        ...(opts.kreeyaModels ?? []),
      ])
      results.push({
        id: def.id,
        label: def.label,
        installed: true,
        models: models.length > 0 ? models : ['default'],
        modelsSource: 'internal',
      })
      continue
    }

    let binaryPath: string | null = null
    for (const bin of def.binaries) {
      binaryPath = findBinary(bin, pathEnv)
      if (binaryPath) break
    }
    if (!binaryPath) {
      results.push({
        id: def.id,
        label: def.label,
        installed: false,
        models: [...def.fallbackModels],
        modelsSource: 'fallback',
      })
      continue
    }

    let version: string | undefined
    try {
      const out = await runCommand(binaryPath, ['--version'], 3000)
      version = out.trim().split('\n')[0]?.slice(0, 80)
    } catch {
      // Version probing is best-effort.
    }

    let models: string[] = []
    let modelsSource: DetectedFleetAgent['modelsSource'] = 'fallback'
    let modelsError: string | undefined
    if (def.listModels) {
      try {
        const out = await runCommand(binaryPath, def.listModels.args, 5000)
        const parsed = normalizeModels(def.listModels.parse(out))
        if (parsed.length > 0) {
          models = parsed
          modelsSource = 'command'
        }
      } catch (err) {
        modelsError = (err as Error).message
      }
    }
    if (models.length === 0) {
      models = [...def.fallbackModels]
      modelsSource = 'fallback'
    }

    results.push({
      id: def.id,
      label: def.label,
      installed: true,
      binaryPath,
      version,
      models,
      modelsSource,
      modelsError,
    })
  }

  return results
}

export function buildFleetPrompt(opts: {
  task: string
  agentLabel: string
  worktreePath: string
  baseBranch?: string
  baseSha?: string
}): string {
  return [
    `You are ${opts.agentLabel}, one member of a fleet of AI coding agents working in parallel on the same task.`,
    `Your sandboxed git worktree is at: ${opts.worktreePath}`,
    opts.baseBranch ? `Your worktree is based on branch: ${opts.baseBranch}` : '',
    opts.baseSha ? `Base commit: ${opts.baseSha}` : '',
    '',
    'IMPORTANT: You are working inside an isolated sandboxed worktree. Only read and write files inside that worktree. Do not attempt to access the host repository or files outside it. Leave your changes uncommitted in the worktree; Kreeya captures the diff. Your changes will be compared with the other fleet members and merged only if selected.',
    '',
    'Task:',
    opts.task,
    '',
    'When you are done, summarize the files you changed and any tests or checks you ran.',
  ]
    .filter(Boolean)
    .join('\n')
}

export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Host paths an external agent needs read access to inside the sandbox: the resolved binary,
 * its real directory, and the npm package root when installed under node_modules.
 */
export function agentReadPaths(binaryPath: string | undefined): string[] {
  const out = new Set<string>()
  const add = (p: string | undefined) => {
    if (!p) return
    if (fs.existsSync(p)) out.add(p)
  }
  if (binaryPath) {
    add(binaryPath)
    try {
      const real = fs.realpathSync(binaryPath)
      add(real)
      add(path.dirname(real))
      const marker = `${path.sep}node_modules${path.sep}`
      const nmIdx = real.lastIndexOf(marker)
      if (nmIdx !== -1) {
        const rest = real.slice(nmIdx + marker.length)
        const pkg = rest.split(path.sep)[0]
        if (pkg) add(path.join(real.slice(0, nmIdx), 'node_modules', pkg))
      }
    } catch {
      // Unresolvable binary; the raw path was already added.
    }
  }
  return [...out]
}

/** Provider API domains the agent needs that are not already in the user's allowlist. */
export function fleetExtraDomains(
  def: FleetAgentDefinition,
  base: readonly string[] = [],
): string[] {
  const baseSet = new Set(base)
  return (def.allowDomains ?? []).filter((d) => !baseSet.has(d))
}

/** Merges the user's allowlist with the provider API domains the agent needs. */
export function fleetAllowDomains(
  def: FleetAgentDefinition,
  base: readonly string[] = [],
): string[] {
  return [...new Set([...base, ...(def.allowDomains ?? [])])]
}

export function buildFleetEnv(
  def: FleetAgentDefinition,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    CI: '1',
    KREEYA_FLEET: '1',
  }
  for (const key of def.envVars ?? []) {
    const val = env[key]
    if (val) out[key] = val
  }
  return out
}

/**
 * Copies small auth/config files from the host home into the sandbox scratch HOME. The sandbox
 * sets HOME to the scratch dir, so this is where external agents look for credentials.
 */
export async function prepareFleetAgentHome(
  scratchRoot: string,
  def: FleetAgentDefinition,
  homeDir = os.homedir(),
): Promise<void> {
  for (const rel of def.authFiles ?? []) {
    const src = path.join(homeDir, rel)
    let st: fs.Stats
    try {
      st = await fs.promises.stat(src)
    } catch {
      continue
    }
    if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
    const dst = path.join(scratchRoot, rel)
    try {
      await fs.promises.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 })
      await fs.promises.copyFile(src, dst)
      await fs.promises.chmod(dst, 0o600)
    } catch {
      // Best-effort: env-var auth may still work.
    }
  }
}

export interface FleetStreamEvent {
  text?: string
  usage?: FleetUsage
}

export interface FleetStreamParser {
  push(chunk: string): FleetStreamEvent[]
  flush(): FleetStreamEvent[]
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined
}

function createTextStreamParser(): FleetStreamParser {
  return {
    push(chunk) {
      return chunk ? [{ text: chunk }] : []
    },
    flush() {
      return []
    },
  }
}

function createClaudeStreamParser(): FleetStreamParser {
  let buf = ''
  let emittedText = false

  const parseLine = (line: string): FleetStreamEvent[] => {
    const trimmed = line.trim()
    if (!trimmed) return []
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return [{ text: `${line}\n` }]
    }
    const events: FleetStreamEvent[] = []
    if (obj.type === 'assistant') {
      const message = obj.message as { content?: unknown } | undefined
      const content = Array.isArray(message?.content) ? message.content : []
      for (const block of content) {
        const b = block as { type?: string; text?: string }
        if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
          emittedText = true
          events.push({ text: b.text })
        }
      }
    } else if (obj.type === 'result') {
      const usage = obj.usage as Record<string, unknown> | undefined
      if (usage && typeof usage === 'object') {
        events.push({
          usage: {
            inputTokens: num(usage.input_tokens),
            outputTokens: num(usage.output_tokens),
            cachedTokens:
              num(usage.cache_read_input_tokens) ?? num(usage.cache_creation_input_tokens),
            costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
            reportedBy: 'agent-json',
          },
        })
      }
      if (!emittedText && typeof obj.result === 'string' && obj.result) {
        emittedText = true
        events.push({ text: obj.result })
      }
    }
    return events
  }

  return {
    push(chunk) {
      buf += chunk
      const events: FleetStreamEvent[] = []
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        events.push(...parseLine(line))
        nl = buf.indexOf('\n')
      }
      return events
    },
    flush() {
      const events = buf.trim() ? parseLine(buf) : []
      buf = ''
      return events
    },
  }
}

function createCodexStreamParser(): FleetStreamParser {
  let buf = ''
  let emittedText = false

  const parseLine = (line: string): FleetStreamEvent[] => {
    const trimmed = line.trim()
    if (!trimmed) return []
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return [{ text: `${line}\n` }]
    }
    const events: FleetStreamEvent[] = []
    if (obj.type === 'item.completed') {
      const item = obj.item as { type?: string; text?: string } | undefined
      if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text) {
        emittedText = true
        events.push({ text: item.text })
      }
    } else if (obj.type === 'turn.completed') {
      const usage = obj.usage as Record<string, unknown> | undefined
      if (usage && typeof usage === 'object') {
        events.push({
          usage: {
            inputTokens: num(usage.input_tokens),
            outputTokens: num(usage.output_tokens),
            cachedTokens: num(usage.cached_input_tokens),
            reasoningTokens: num(usage.reasoning_output_tokens),
            reportedBy: 'agent-json',
          },
        })
      }
    } else if (obj.type === 'error' && typeof obj.message === 'string') {
      events.push({ text: `\n[codex error] ${obj.message}\n` })
    }
    return events
  }

  return {
    push(chunk) {
      buf += chunk
      const events: FleetStreamEvent[] = []
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        events.push(...parseLine(line))
        nl = buf.indexOf('\n')
      }
      return events
    },
    flush() {
      const events = buf.trim() ? parseLine(buf) : []
      buf = ''
      return events
    },
  }
}

export function createFleetStreamParser(agentId: FleetAgentId): FleetStreamParser {
  const def = getFleetAgentDefinition(agentId)
  if (def?.streamFormat === 'claude-stream-json') return createClaudeStreamParser()
  if (def?.streamFormat === 'codex-jsonl') return createCodexStreamParser()
  return createTextStreamParser()
}

/** Best-effort usage extraction from plain-text agent output. */
export function parseUsageFromText(text: string): FleetUsage | undefined {
  const input = /input[_ ]tokens["']?\s*[:=]\s*(\d+)/i.exec(text)
  const output = /output[_ ]tokens["']?\s*[:=]\s*(\d+)/i.exec(text)
  const cost = /(?:total[_ ])?cost[_ ]?(?:usd)?["']?\s*[:=]\s*\$?([0-9.]+)/i.exec(text)
  if (!input && !output && !cost) return undefined
  return {
    inputTokens: input ? Number(input[1]) : undefined,
    outputTokens: output ? Number(output[1]) : undefined,
    costUsd: cost ? Number(cost[1]) : undefined,
    reportedBy: 'agent-text',
  }
}
