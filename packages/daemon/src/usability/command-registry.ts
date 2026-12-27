import fs from 'node:fs/promises'
import path from 'node:path'

export interface SlashCommandResult {
  kind: 'control' | 'prompt_template'
  output?: string
  expandedPrompt?: string
  openModal?: 'settings' | 'models' | 'sessions' | 'agents'
  shouldExit?: boolean
}

export type ControlCommandHandler = (args: string) => Promise<SlashCommandResult>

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
