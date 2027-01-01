import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    commands: CommandRegistryService
  }
}

export interface SlashCommandResult {
  kind: 'control' | 'prompt_template'
  output?: string
  expandedPrompt?: string
  openModal?: 'settings' | 'models' | 'sessions' | 'agents'
  /** When true, the TUI appends `output` to the transcript before opening `openModal`. */
  showOutputWithModal?: boolean
  shouldExit?: boolean
}

export type ControlCommandHandler = (args: string) => Promise<SlashCommandResult>

export type SessionCommandHandler = (
  args: string[],
  session: unknown,
) => Promise<SlashCommandResult>

/**
 * Host-only slash command registry. Never exposed as an LLM tool so prompt-injected
 * text cannot invoke /settings, /model, /skills enable, /trust, or /resume.
 */
export class CommandRegistry {
  private readonly handlers = new Map<string, ControlCommandHandler>()

  constructor(private readonly kreeyaHome: string) {}

  register(name: string, handler: ControlCommandHandler) {
    this.handlers.set(name.toLowerCase(), handler)
  }

  listNames(): string[] {
    return [...this.handlers.keys()].sort()
  }

  async dispatch(raw: string): Promise<SlashCommandResult> {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('/')) {
      throw new Error(`Not a slash command: ${trimmed}`)
    }
    const spaceIdx = trimmed.indexOf(' ')
    const name = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase()
    const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

    const handler = this.handlers.get(name)
    if (handler) {
      return handler(args)
    }

    // Check custom user prompt templates under ~/.kreeya/commands/<name>.md
    if (/^[a-z0-9_-]+$/i.test(name)) {
      const tplPath = path.join(this.kreeyaHome, 'commands', `${name}.md`)
      const tpl = await fs.readFile(tplPath, 'utf8').catch(() => null)
      if (tpl !== null) {
        const expanded = args ? `${tpl.trim()}\n\nArguments: ${args}` : tpl.trim()
        return { kind: 'prompt_template', expandedPrompt: expanded }
      }
    }

    return {
      kind: 'control',
      output: `Unknown slash command "/${name}". Type /help for available commands.`,
    }
  }
}

export class CommandRegistryService extends Service {
  private readonly handlers = new Map<string, SessionCommandHandler>()

  constructor(ctx: Context, private readonly kreeyaHome: string) {
    super(ctx, 'commands')
  }

  register(ctx: Context, name: string, handler: SessionCommandHandler): () => void {
    const key = name.trim().replace(/^\/+/, '').toLowerCase()
    return ctx.effect(() => {
      this.handlers.set(key, handler)
      return () => {
        if (this.handlers.get(key) === handler) {
          this.handlers.delete(key)
        }
      }
    })
  }

  listNames(): string[] {
    return [...this.handlers.keys()].sort()
  }

  async execute(rawInput: string, session?: unknown): Promise<SlashCommandResult> {
    const trimmed = rawInput.trim()
    if (!trimmed.startsWith('/')) {
      throw new Error(`Not a slash command: ${trimmed}`)
    }
    const spaceIdx = trimmed.indexOf(' ')
    const name = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase()
    const rawArgs = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()
    const args = rawArgs ? rawArgs.split(/\s+/) : []

    const handler = this.handlers.get(name)
    if (handler) {
      return handler(args, session)
    }

    if (/^[a-z0-9_-]+$/i.test(name)) {
      const tplPath = path.join(this.kreeyaHome, 'commands', `${name}.md`)
      const tpl = await fs.readFile(tplPath, 'utf8').catch(() => null)
      if (tpl !== null) {
        const expanded = rawArgs ? `${tpl.trim()}\n\nArguments: ${rawArgs}` : tpl.trim()
        return { kind: 'prompt_template', expandedPrompt: expanded }
      }
    }

    return {
      kind: 'control',
      output: `Unknown slash command "/${name}". Type /help for available commands.`,
    }
  }
}
