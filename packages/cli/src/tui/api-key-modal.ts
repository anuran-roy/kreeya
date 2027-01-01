import { SUPPORTED_PROVIDERS, SupportedProviderId } from '@kreeya/llm'
import { wrapTextToWidth } from './layout'

export type ApiKeyModalFieldKey = 'apiKey' | 'baseUrl' | 'model'

export interface ApiKeyModalField {
  key: ApiKeyModalFieldKey
  label: string
  required: boolean
  placeholder: string
  value: string
}

export interface ProviderEnvHint {
  envVar: string
  keyHint: string
  keyUrl: string
  /** Defaults to true. Local servers and generic endpoints may not need a key. */
  requiresApiKey?: boolean
  /** Which fields the modal should show for this provider. Defaults to ['apiKey']. */
  fields?: ApiKeyModalFieldKey[]
  defaultBaseUrl?: string
  defaultModel?: string
}

const PROVIDER_ENV_HINTS: Record<SupportedProviderId, ProviderEnvHint> = {
  openrouter: {
    envVar: 'OPENROUTER_API_KEY',
    keyHint: 'sk-or-v1-...',
    keyUrl: 'https://openrouter.ai/keys',
  },
  openai: {
    envVar: 'OPENAI_API_KEY',
    keyHint: 'sk-proj-...',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  anthropic: {
    envVar: 'ANTHROPIC_API_KEY',
    keyHint: 'sk-ant-...',
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  'google-studio': {
    envVar: 'GEMINI_API_KEY',
    keyHint: 'AIza...',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  'google-vertex': {
    envVar: 'GOOGLE_VERTEX_ACCESS_TOKEN',
    keyHint: 'ya29.... (or gcloud auth print-access-token)',
    keyUrl: 'https://console.cloud.google.com/vertex-ai',
  },
  bedrock: {
    envVar: 'AWS_BEARER_TOKEN_BEDROCK',
    keyHint: 'ABSK... (Amazon Bedrock API Key; region via AWS_REGION)',
    keyUrl: 'https://console.aws.amazon.com/bedrock',
  },
  'openai-compatible': {
    envVar: 'OPENAI_COMPATIBLE_API_KEY',
    keyHint: 'optional — any key your endpoint expects',
    keyUrl: 'https://platform.openai.com/docs/api-reference',
    requiresApiKey: false,
    fields: ['baseUrl', 'apiKey', 'model'],
    defaultBaseUrl: 'http://localhost:8000/v1',
    defaultModel: 'custom-model',
  },
  'azure-openai': {
    envVar: 'AZURE_OPENAI_API_KEY',
    keyHint: 'Azure OpenAI key (sent as api-key; set AZURE_OPENAI_API_VERSION)',
    keyUrl: 'https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub',
    requiresApiKey: true,
    fields: ['baseUrl', 'apiKey', 'model'],
    defaultBaseUrl: 'https://YOUR-RESOURCE.openai.azure.com',
    defaultModel: 'gpt-4.1',
  },
  mistral: {
    envVar: 'MISTRAL_API_KEY',
    keyHint: 'Mistral API key',
    keyUrl: 'https://console.mistral.ai/api-keys',
  },
  groq: {
    envVar: 'GROQ_API_KEY',
    keyHint: 'gsk_...',
    keyUrl: 'https://console.groq.com/keys',
  },
  deepseek: {
    envVar: 'DEEPSEEK_API_KEY',
    keyHint: 'sk-...',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  xai: {
    envVar: 'XAI_API_KEY',
    keyHint: 'xai-...',
    keyUrl: 'https://console.x.ai',
  },
  ollama: {
    envVar: 'OLLAMA_API_KEY',
    keyHint: 'optional — local Ollama usually needs no key',
    keyUrl: 'https://ollama.com',
    requiresApiKey: false,
    fields: ['baseUrl', 'apiKey', 'model'],
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
  },
  'lm-studio': {
    envVar: 'LM_STUDIO_API_KEY',
    keyHint: 'optional — local LM Studio usually needs no key',
    keyUrl: 'https://lmstudio.ai',
    requiresApiKey: false,
    fields: ['baseUrl', 'apiKey', 'model'],
    defaultBaseUrl: 'http://localhost:1234/v1',
    defaultModel: 'local-model',
  },
  vllm: {
    envVar: 'VLLM_API_KEY',
    keyHint: 'optional — local vLLM usually needs no key',
    keyUrl: 'https://docs.vllm.ai',
    requiresApiKey: false,
    fields: ['baseUrl', 'apiKey', 'model'],
    defaultBaseUrl: 'http://localhost:8000/v1',
    defaultModel: 'local-model',
  },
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
  baseUrl: string
  model: string
  apiKey = ''
  errorMessage = ''

  constructor(opts: {
    provider: SupportedProviderId
    pendingModelId: string
    configScope: 'nearest' | 'repo' | 'global'
    baseUrl?: string
    model?: string
    apiKey?: string
  }) {
    this.provider = opts.provider
    this.providerLabel =
      SUPPORTED_PROVIDERS.find((p) => p.id === opts.provider)?.label ?? opts.provider
    this.pendingModelId = opts.pendingModelId
    this.configScope = opts.configScope
    const hint = PROVIDER_ENV_HINTS[opts.provider]
    this.baseUrl = opts.baseUrl ?? hint?.defaultBaseUrl ?? ''
    const derivedModel = opts.pendingModelId.startsWith(`${opts.provider}/`)
      ? opts.pendingModelId.slice(opts.provider.length + 1)
      : opts.pendingModelId
    this.model = opts.model ?? (derivedModel || hint?.defaultModel || '')
    this.apiKey = opts.apiKey ?? ''
  }

  get envHint(): ProviderEnvHint {
    return (
      PROVIDER_ENV_HINTS[this.provider] ?? {
        envVar: 'API_KEY',
        keyHint: '...',
        keyUrl: 'https://openrouter.ai/keys',
      }
    )
  }

  get requiresApiKey(): boolean {
    return this.envHint.requiresApiKey !== false
  }

  /** Fields the modal should render for this provider (API key, base URL, model). */
  getFields(): ApiKeyModalField[] {
    const hint = this.envHint
    const keys = hint.fields ?? ['apiKey']
    return keys.map((key) => {
      if (key === 'baseUrl') {
        return {
          key,
          label: 'Base URL',
          required: true,
          placeholder: hint.defaultBaseUrl ?? '',
          value: this.baseUrl,
        }
      }
      if (key === 'model') {
        return {
          key,
          label: 'Model',
          required: true,
          placeholder: hint.defaultModel ?? '',
          value: this.model,
        }
      }
      return {
        key,
        label: 'API key',
        required: this.requiresApiKey,
        placeholder: hint.keyHint,
        value: this.apiKey,
      }
    })
  }

  validateKey(rawKey: string): { ok: true; token: string } | { ok: false; error: string } {
    const trimmed = rawKey.trim()
    if (!trimmed) {
      if (!this.requiresApiKey) {
        this.errorMessage = ''
        // Local servers and generic endpoints may not need a key. Store a harmless placeholder
        // so the auth store still records the provider as configured.
        return { ok: true, token: 'local' }
      }
      this.errorMessage = 'API key cannot be empty. Paste your key or press Esc to cancel.'
      return { ok: false, error: this.errorMessage }
    }
    if (this.requiresApiKey && trimmed.length < 8) {
      this.errorMessage = 'API key looks too short (minimum 8 characters).'
      return { ok: false, error: this.errorMessage }
    }
    this.errorMessage = ''
    this.apiKey = trimmed
    return { ok: true, token: trimmed }
  }

  renderHeader(innerWidth = 64): string {
    const width = Math.max(40, innerWidth)
    const rule = '─'.repeat(Math.min(width, 84))
    const hint = this.envHint
    const labeled = (label: string, value: string) =>
      wrapTextToWidth(value, width, {
        firstPrefix: label,
        continuationPrefix: ' '.repeat(label.length),
      })
    const lines = [
      ...wrapTextToWidth(`! Connect ${this.providerLabel}`, width, { continuationPrefix: '  ' }),
      rule,
      ...labeled('Model:   ', this.pendingModelId),
    ]
    if (hint.fields?.includes('baseUrl')) {
      lines.push(...labeled('Base URL: ', this.baseUrl))
    }
    lines.push(
      ...wrapTextToWidth(`No API key found in ~/.kreeya/auth.json or $${hint.envVar}.`, width, {
        continuationPrefix: '  ',
      }),
      ...labeled('Get key: ', hint.keyUrl),
      ...labeled('Format:  ', hint.keyHint),
      ...labeled('Storage: ', '~/.kreeya/auth.json (mode 0600, host-only, hidden from nono)'),
    )
    if (this.errorMessage) {
      lines.push(
        '',
        ...wrapTextToWidth(`✗ ${this.errorMessage}`, width, { continuationPrefix: '  ' }),
      )
    }
    return lines.join('\n')
  }

  renderFooter(innerWidth = 64): string {
    return wrapTextToWidth(
      'Enter: save key & select model   ·   Esc: cancel back to model picker',
      Math.max(40, innerWidth),
      { continuationPrefix: '  ' },
    ).join('\n')
  }
}
