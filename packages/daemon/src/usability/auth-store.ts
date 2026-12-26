import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    authStore: AuthStoreService
  }
}

const ENV_FALLBACKS: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
}

export class AuthStoreService extends Service {
  private readonly authPath: string

  constructor(ctx: Context, kreeyaHome: string) {
    super(ctx, 'authStore')
    this.authPath = path.join(kreeyaHome, 'auth.json')
  }

  private async readAll(): Promise<Record<string, string>> {
    const raw = await fs.readFile(this.authPath, 'utf8').catch(() => null)
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, string>
      }
      return {}
    } catch {
      return {}
    }
  }

  private async writeAll(records: Record<string, string>): Promise<void> {
    await fs.mkdir(path.dirname(this.authPath), { recursive: true, mode: 0o700 })
    const tmp = `${this.authPath}.tmp.${process.pid}.${Date.now()}`
    const handle = await fs.open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(records, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, this.authPath)
  }

  async resolveSecret(authRef: string): Promise<string | undefined> {
    const stored = await this.readAll()
    if (stored[authRef]) return stored[authRef]
    const envVar = ENV_FALLBACKS[authRef] ?? authRef
    return process.env[envVar]
  }

  async setSecret(provider: string, token: string): Promise<void> {
    const stored = await this.readAll()
    stored[provider] = token
    await this.writeAll(stored)
  }

  async deleteSecret(provider: string): Promise<void> {
    const stored = await this.readAll()
    delete stored[provider]
    await this.writeAll(stored)
  }

  async listConfiguredProviders(): Promise<string[]> {
    const stored = await this.readAll()
    const names = new Set(Object.keys(stored))
    for (const [provider, envVar] of Object.entries(ENV_FALLBACKS)) {
      if (process.env[envVar]) names.add(provider)
    }
    return [...names].sort()
  }
}
