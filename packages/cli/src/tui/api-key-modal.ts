import { SUPPORTED_PROVIDERS, SupportedProviderId } from '@kreeya/llm'
import { truncateToWidth } from './layout'

const PROVIDER_ENV_HINTS: Record<SupportedProviderId, { envVar: string; keyHint: string }> = {
  openrouter: { envVar: 'OPENROUTER_API_KEY', keyHint: 'sk-or-v1-...' },
  openai: { envVar: 'OPENAI_API_KEY', keyHint: 'sk-proj-...' },
  anthropic: { envVar: 'ANTHROPIC_API_KEY', keyHint: 'sk-ant-...' },
  'google-studio': { envVar: 'GEMINI_API_KEY', keyHint: 'AIza...' },
  'google-vertex': { envVar: 'GOOGLE_VERTEX_ACCESS_TOKEN', keyHint: 'ya29.... (or gcloud auth print-access-token)' },
  bedrock: { envVar: 'AWS_BEARER_TOKEN_BEDROCK', keyHint: 'ABSK... (Amazon Bedrock API Key; region via AWS_REGION)' },
}

export interface ApiKeyModalState {
  provider: SupportedProviderId
  providerLabel: string
  pendingModelId: string
  configScope: 'nearest' | 'repo' | 'global'
  errorMessage?: string
}

export class ApiKeyModalController {
  readonly provider: SupportedProviderId
  readonly providerLabel: string
  readonly pendingModelId: string
  readonly configScope: 'nearest' | 'repo' | 'global'
  errorMessage = ''

  constructor(opts: {
    provider: SupportedProviderId
    pendingModelId: string
    configScope: 'nearest' | 'repo' | 'global'
  }) {
    this.provider = opts.provider
    this.providerLabel =
      SUPPORTED_PROVIDERS.find((p) => p.id === opts.provider)?.label ?? opts.provider
    this.pendingModelId = opts.pendingModelId
    this.configScope = opts.configScope
  }

  get envHint(): { envVar: string; keyHint: string } {
    return PROVIDER_ENV_HINTS[this.provider] ?? { envVar: 'API_KEY', keyHint: '...' }
  }

  validateKey(rawKey: string): { ok: true; token: string } | { ok: false; error: string } {
    const trimmed = rawKey.trim()
    if (!trimmed) {
      this.errorMessage = 'API key cannot be empty. Paste your key or press Esc to cancel.'
      return { ok: false, error: this.errorMessage }
    }
    if (trimmed.length < 8) {
      this.errorMessage = 'API key looks too short (minimum 8 characters).'
      return { ok: false, error: this.errorMessage }
    }
    this.errorMessage = ''
    return { ok: true, token: trimmed }
  }

  renderHeader(innerWidth = 64): string {
    const width = Math.max(40, innerWidth)
    const rule = '─'.repeat(Math.min(width, 84))
    const hint = this.envHint
    const lines = [
      truncateToWidth(`! Connect ${this.providerLabel}`, width),
      rule,
      truncateToWidth(`Model:   ${this.pendingModelId}`, width),
      truncateToWidth(`No API key found in ~/.kreeya/auth.json or $${hint.envVar}.`, width),
      truncateToWidth(`Format:  ${hint.keyHint}`, width),
      truncateToWidth(`Storage: ~/.kreeya/auth.json (mode 0600, host-only, hidden from nono)`, width),
    ]
    if (this.errorMessage) {
      lines.push('', truncateToWidth(`✗ ${this.errorMessage}`, width))
    }
    return lines.join('\n')
  }

  renderFooter(innerWidth = 64): string {
    return truncateToWidth(
      'Enter: save key & select model   ·   Esc: cancel back to model picker',
      Math.max(40, innerWidth),
    )
  }
}
