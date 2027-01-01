import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    authStore: AuthStoreService
  }
}

const ENV_FALLBACKS: Record<string, string[]> = {
  'openai-compatible': ['OPENAI_COMPATIBLE_API_KEY'],
  'azure-openai': ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  groq: ['GROQ_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
  'lm-studio': ['LM_STUDIO_API_KEY', 'LMSTUDIO_API_KEY'],
  vllm: ['VLLM_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  'google-studio': ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  'google-vertex': ['GOOGLE_VERTEX_ACCESS_TOKEN', 'GOOGLE_CLOUD_ACCESS_TOKEN'],
  bedrock: ['AWS_BEARER_TOKEN_BEDROCK', 'BEDROCK_API_KEY'],
  brave: ['BRAVE_API_KEY'],
  tavily: ['TAVILY_API_KEY'],
  exa: ['EXA_API_KEY'],
}

/** Credentials for optional web-search tools, not model providers. */
const TOOL_CREDENTIAL_KEYS = new Set(['brave', 'tavily', 'exa'])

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
    const envVars = ENV_FALLBACKS[authRef] ?? [authRef]
    for (const v of envVars) {
      if (process.env[v]) return process.env[v]
    }
    return undefined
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
    const names = new Set(
      Object.keys(stored).filter((name) => !TOOL_CREDENTIAL_KEYS.has(name)),
    )
    for (const [provider, envVars] of Object.entries(ENV_FALLBACKS)) {
      if (TOOL_CREDENTIAL_KEYS.has(provider)) continue
      if (envVars.some((v) => Boolean(process.env[v]))) names.add(provider)
    }
    return [...names].sort()
  }

  async listConfiguredToolKeys(): Promise<string[]> {
    const stored = await this.readAll()
    const names = new Set(
      Object.keys(stored).filter((name) => TOOL_CREDENTIAL_KEYS.has(name)),
    )
    for (const [provider, envVars] of Object.entries(ENV_FALLBACKS)) {
      if (!TOOL_CREDENTIAL_KEYS.has(provider)) continue
      if (envVars.some((v) => Boolean(process.env[v]))) names.add(provider)
    }
    return [...names].sort()
  }
}
