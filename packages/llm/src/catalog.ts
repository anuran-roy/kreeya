import { ModelSpec } from './service'

export type SupportedProviderId =
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'google-studio'
  | 'google-vertex'
  | 'bedrock'
  | 'openai-compatible'
  | 'azure-openai'
  | 'mistral'
  | 'groq'
  | 'deepseek'
  | 'xai'
  | 'ollama'
  | 'lm-studio'
  | 'vllm'

export interface ProviderMetadata {
  id: SupportedProviderId
  label: string
  authRef: string
  defaultBaseUrl: string
  supportsLiveFetch: boolean
  /** Whether the provider requires an API key. Local servers usually do not. */
  requiresApiKey?: boolean
  /** True for local servers that speak the OpenAI API (Ollama, LM Studio, vLLM). */
  local?: boolean
  /** Environment variables checked for credentials (used by docs and the API key modal). */
  envVars?: string[]
  /** Where to obtain an API key. */
  keyUrl?: string
  /** Placeholder/hint for the API key format. */
  keyHint?: string
  /** Default model/deployment ID for providers that need one configured. */
  defaultModel?: string
  /** Whether the provider accepts a user-supplied base URL. */
  supportsCustomBaseUrl?: boolean
}

export const SUPPORTED_PROVIDERS: ProviderMetadata[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    authRef: 'openrouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    supportsLiveFetch: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    authRef: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supportsLiveFetch: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    authRef: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    supportsLiveFetch: true,
  },
  {
    id: 'google-studio',
    label: 'Google (Gemini Studio)',
    authRef: 'google-studio',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    supportsLiveFetch: true,
  },
  {
    id: 'google-vertex',
    label: 'Google (Vertex AI)',
    authRef: 'google-vertex',
    defaultBaseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
    supportsLiveFetch: true,
  },
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    authRef: 'bedrock',
    defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    supportsLiveFetch: true,
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    authRef: 'openai-compatible',
    defaultBaseUrl: 'http://localhost:8000/v1',
    supportsLiveFetch: true,
    requiresApiKey: false,
    supportsCustomBaseUrl: true,
    envVars: ['OPENAI_COMPATIBLE_API_KEY'],
    keyUrl: 'https://platform.openai.com/docs/api-reference',
    keyHint: 'optional — any key your endpoint expects (base URL + model are configurable)',
    defaultModel: 'custom-model',
  },
  {
    id: 'azure-openai',
    label: 'Azure OpenAI',
    authRef: 'azure-openai',
    defaultBaseUrl: 'https://YOUR-RESOURCE.openai.azure.com',
    supportsLiveFetch: true,
    requiresApiKey: true,
    supportsCustomBaseUrl: true,
    envVars: ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_KEY'],
    keyUrl: 'https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub',
    keyHint: 'Azure OpenAI key (sent as api-key; set AZURE_OPENAI_API_VERSION for the API version)',
    defaultModel: 'gpt-4.1',
  },
  {
    id: 'mistral',
    label: 'Mistral',
    authRef: 'mistral',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    supportsLiveFetch: true,
    requiresApiKey: true,
    envVars: ['MISTRAL_API_KEY'],
    keyUrl: 'https://console.mistral.ai/api-keys',
    keyHint: 'Mistral API key',
  },
  {
    id: 'groq',
    label: 'Groq',
    authRef: 'groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    supportsLiveFetch: true,
    requiresApiKey: true,
    envVars: ['GROQ_API_KEY'],
    keyUrl: 'https://console.groq.com/keys',
    keyHint: 'gsk_...',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authRef: 'deepseek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    supportsLiveFetch: true,
    requiresApiKey: true,
    envVars: ['DEEPSEEK_API_KEY'],
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyHint: 'sk-...',
  },
  {
    id: 'xai',
    label: 'xAI',
    authRef: 'xai',
    defaultBaseUrl: 'https://api.x.ai/v1',
    supportsLiveFetch: true,
    requiresApiKey: true,
    envVars: ['XAI_API_KEY'],
    keyUrl: 'https://console.x.ai',
    keyHint: 'xai-...',
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    authRef: '',
    defaultBaseUrl: 'http://localhost:11434/v1',
    supportsLiveFetch: true,
    requiresApiKey: false,
    local: true,
    supportsCustomBaseUrl: true,
    envVars: ['OLLAMA_API_KEY'],
    keyUrl: 'https://ollama.com',
    keyHint: 'optional — local Ollama usually needs no key',
    defaultModel: 'llama3.2',
  },
  {
    id: 'lm-studio',
    label: 'LM Studio (local)',
    authRef: '',
    defaultBaseUrl: 'http://localhost:1234/v1',
    supportsLiveFetch: true,
    requiresApiKey: false,
    local: true,
    supportsCustomBaseUrl: true,
    envVars: ['LM_STUDIO_API_KEY', 'LMSTUDIO_API_KEY'],
    keyUrl: 'https://lmstudio.ai',
    keyHint: 'optional — local LM Studio usually needs no key',
    defaultModel: 'local-model',
  },
  {
    id: 'vllm',
    label: 'vLLM (local)',
    authRef: '',
    defaultBaseUrl: 'http://localhost:8000/v1',
    supportsLiveFetch: true,
    requiresApiKey: false,
    local: true,
    supportsCustomBaseUrl: true,
    envVars: ['VLLM_API_KEY'],
    keyUrl: 'https://docs.vllm.ai',
    keyHint: 'optional — local vLLM usually needs no key',
    defaultModel: 'local-model',
  },
]

export const BUILTIN_MODEL_CATALOG: ModelSpec[] = [
  // OpenRouter
  {
    id: 'openrouter/anthropic/claude-sonnet-4',
    provider: 'openrouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authRef: 'openrouter',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 3, output: 15, cachedInput: 0.3 },
  },
  {
    id: 'openrouter/openai/gpt-4.1',
    provider: 'openrouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authRef: 'openrouter',
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 8, cachedInput: 0.5 },
  },
  {
    id: 'openrouter/google/gemini-2.5-pro',
    provider: 'openrouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authRef: 'openrouter',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 1.25, output: 10 },
  },
  {
    id: 'openrouter/deepseek/deepseek-r1',
    provider: 'openrouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authRef: 'openrouter',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'none',
    pricingPerMTok: { input: 0.55, output: 2.19 },
  },

  // OpenAI
  {
    id: 'openai/gpt-4.1',
    provider: 'openai',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    authRef: 'openai',
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 8, cachedInput: 0.5 },
  },
  {
    id: 'openai/gpt-4.1-mini',
    provider: 'openai',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    authRef: 'openai',
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.4, output: 1.6, cachedInput: 0.1 },
  },
  {
    id: 'openai/o3',
    provider: 'openai',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    authRef: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 8, cachedInput: 0.5 },
  },
  {
    id: 'openai/o4-mini',
    provider: 'openai',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    authRef: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 1.1, output: 4.4, cachedInput: 0.275 },
  },

  // Anthropic
  {
    id: 'anthropic/claude-opus-4-1',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authRef: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsThinking: true,
    cacheStyle: 'anthropic-breakpoints',
    pricingPerMTok: { input: 15, output: 75, cachedInput: 1.5 },
  },
  {
    id: 'anthropic/claude-sonnet-4-5',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authRef: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
    cacheStyle: 'anthropic-breakpoints',
    pricingPerMTok: { input: 3, output: 15, cachedInput: 0.3 },
  },
  {
    id: 'anthropic/claude-haiku-4-5',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authRef: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'anthropic-breakpoints',
    pricingPerMTok: { input: 0.8, output: 4, cachedInput: 0.08 },
  },

  // Google Gemini Studio (AI Studio / Generative Language API)
  {
    id: 'google-studio/gemini-2.5-pro',
    provider: 'google-studio',
    api: 'google-genai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authRef: 'google-studio',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 1.25, output: 10 },
  },
  {
    id: 'google-studio/gemini-2.5-flash',
    provider: 'google-studio',
    api: 'google-genai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authRef: 'google-studio',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.15, output: 0.6 },
  },
  {
    id: 'google-studio/gemini-2.5-flash-lite',
    provider: 'google-studio',
    api: 'google-genai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authRef: 'google-studio',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.075, output: 0.3 },
  },

  // Google Vertex AI
  {
    id: 'google-vertex/gemini-2.5-pro',
    provider: 'google-vertex',
    api: 'google-genai',
    baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
    authRef: 'google-vertex',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 1.25, output: 10 },
  },
  {
    id: 'google-vertex/gemini-2.5-flash',
    provider: 'google-vertex',
    api: 'google-genai',
    baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
    authRef: 'google-vertex',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.15, output: 0.6 },
  },
  {
    id: 'google-vertex/gemini-2.0-flash',
    provider: 'google-vertex',
    api: 'google-genai',
    baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
    authRef: 'google-vertex',
    contextWindow: 1_048_576,
    maxOutputTokens: 8_192,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.1, output: 0.4 },
  },

  // Amazon Bedrock
  {
    id: 'bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'none',
    pricingPerMTok: { input: 3, output: 15, cachedInput: 0.3 },
  },
  {
    id: 'bedrock/us.anthropic.claude-opus-4-20250514-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'none',
    pricingPerMTok: { input: 15, output: 75, cachedInput: 1.5 },
  },
  {
    id: 'bedrock/us.anthropic.claude-3-7-sonnet-20250219-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'none',
    pricingPerMTok: { input: 3, output: 15, cachedInput: 0.3 },
  },
  {
    id: 'bedrock/us.amazon.nova-pro-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 300_000,
    maxOutputTokens: 5_120,
    supportsThinking: false,
    cacheStyle: 'none',
    pricingPerMTok: { input: 0.8, output: 3.2 },
  },
  {
    id: 'bedrock/us.amazon.nova-lite-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 300_000,
    maxOutputTokens: 5_120,
    supportsThinking: false,
    cacheStyle: 'none',
    pricingPerMTok: { input: 0.06, output: 0.24 },
  },
  {
    id: 'bedrock/us.deepseek.r1-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'none',
    pricingPerMTok: { input: 1.35, output: 5.4 },
  },
  {
    id: 'bedrock/us.meta.llama4-maverick-17b-instruct-v1:0',
    provider: 'bedrock',
    api: 'bedrock-converse',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    authRef: 'bedrock',
    contextWindow: 1_000_000,
    maxOutputTokens: 8_192,
    supportsThinking: false,
    cacheStyle: 'none',
    pricingPerMTok: { input: 0.24, output: 0.97 },
  },

  // Generic OpenAI-compatible endpoint (base URL + API key + model are configurable)
  {
    id: 'openai-compatible/custom-model',
    provider: 'openai-compatible',
    api: 'openai-completions',
    baseUrl: 'http://localhost:8000/v1',
    authRef: 'openai-compatible',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },

  // Azure OpenAI
  {
    id: 'azure-openai/gpt-4.1',
    provider: 'azure-openai',
    api: 'openai-completions',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com',
    authRef: 'azure-openai',
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 8, cachedInput: 0.5 },
  },
  {
    id: 'azure-openai/gpt-4o',
    provider: 'azure-openai',
    api: 'openai-completions',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com',
    authRef: 'azure-openai',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2.5, output: 10, cachedInput: 1.25 },
  },
  {
    id: 'azure-openai/o3',
    provider: 'azure-openai',
    api: 'openai-completions',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com',
    authRef: 'azure-openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 8, cachedInput: 0.5 },
  },

  // Mistral
  {
    id: 'mistral/mistral-large-latest',
    provider: 'mistral',
    api: 'openai-completions',
    baseUrl: 'https://api.mistral.ai/v1',
    authRef: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 2, output: 6 },
  },
  {
    id: 'mistral/mistral-small-latest',
    provider: 'mistral',
    api: 'openai-completions',
    baseUrl: 'https://api.mistral.ai/v1',
    authRef: 'mistral',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.2, output: 0.6 },
  },
  {
    id: 'mistral/codestral-latest',
    provider: 'mistral',
    api: 'openai-completions',
    baseUrl: 'https://api.mistral.ai/v1',
    authRef: 'mistral',
    contextWindow: 256_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.3, output: 0.9 },
  },

  // Groq
  {
    id: 'groq/llama-3.3-70b-versatile',
    provider: 'groq',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    authRef: 'groq',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.59, output: 0.79 },
  },
  {
    id: 'groq/llama-3.1-8b-instant',
    provider: 'groq',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    authRef: 'groq',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.05, output: 0.08 },
  },
  {
    id: 'groq/qwen-qwq-32b',
    provider: 'groq',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    authRef: 'groq',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.29, output: 0.39 },
  },

  // DeepSeek
  {
    id: 'deepseek/deepseek-chat',
    provider: 'deepseek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    authRef: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.27, output: 1.1 },
  },
  {
    id: 'deepseek/deepseek-reasoner',
    provider: 'deepseek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    authRef: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.55, output: 2.19 },
  },

  // xAI
  {
    id: 'xai/grok-3',
    provider: 'xai',
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    authRef: 'xai',
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 3, output: 15 },
  },
  {
    id: 'xai/grok-3-mini',
    provider: 'xai',
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    authRef: 'xai',
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0.3, output: 0.5 },
  },

  // Ollama (local)
  {
    id: 'ollama/llama3.2',
    provider: 'ollama',
    api: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    authRef: '',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },
  {
    id: 'ollama/qwen2.5-coder',
    provider: 'ollama',
    api: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    authRef: '',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },
  {
    id: 'ollama/deepseek-r1',
    provider: 'ollama',
    api: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    authRef: '',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: true,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },

  // LM Studio (local)
  {
    id: 'lm-studio/local-model',
    provider: 'lm-studio',
    api: 'openai-completions',
    baseUrl: 'http://localhost:1234/v1',
    authRef: '',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },

  // vLLM (local)
  {
    id: 'vllm/local-model',
    provider: 'vllm',
    api: 'openai-completions',
    baseUrl: 'http://localhost:8000/v1',
    authRef: '',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
    cacheStyle: 'auto-prefix',
    pricingPerMTok: { input: 0, output: 0 },
  },
]

export interface FetchProviderModelsResult {
  provider: SupportedProviderId
  source: 'live' | 'builtin'
  models: ModelSpec[]
  error?: string
}

/** Providers that speak the standard OpenAI `/models` + `/chat/completions` API. */
const OPENAI_COMPATIBLE_PROVIDER_IDS = new Set<SupportedProviderId>([
  'openai-compatible',
  'mistral',
  'groq',
  'deepseek',
  'xai',
  'ollama',
  'lm-studio',
  'vllm',
])

export async function fetchProviderModels(opts: {
  provider: SupportedProviderId
  apiKey?: string
  baseUrl?: string
  signal?: AbortSignal
}): Promise<FetchProviderModelsResult> {
  const builtin = BUILTIN_MODEL_CATALOG.filter((m) => m.provider === opts.provider)
  const meta = SUPPORTED_PROVIDERS.find((p) => p.id === opts.provider)
  if (!meta || !meta.supportsLiveFetch) {
    return { provider: opts.provider, source: 'builtin', models: builtin }
  }

  const base = (opts.baseUrl ?? meta.defaultBaseUrl).replace(/\/$/, '')
  const signal = opts.signal ?? AbortSignal.timeout(10_000)

  try {
    if (opts.provider === 'openrouter') {
      const headers: Record<string, string> = {}
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`
      const res = await fetch(`${base}/models`, { headers, signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        data?: Array<{
          id: string
          context_length?: number
          pricing?: { prompt?: string; completion?: string }
        }>
      }
      const models: ModelSpec[] = (body.data ?? []).map((m) => ({
        id: `openrouter/${m.id}`,
        provider: 'openrouter',
        api: 'openai-completions',
        baseUrl: base,
        authRef: 'openrouter',
        contextWindow: m.context_length ?? 128_000,
        maxOutputTokens: 16_384,
        supportsThinking: /r1|thinking|claude|gemini-2\.5|o1|o3|o4/i.test(m.id),
        cacheStyle: 'auto-prefix',
        pricingPerMTok: {
          input: m.pricing?.prompt ? Number.parseFloat(m.pricing.prompt) * 1_000_000 : 0,
          output: m.pricing?.completion ? Number.parseFloat(m.pricing.completion) * 1_000_000 : 0,
        },
      }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'openai') {
      if (!opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'No OpenAI API key configured; showing built-in fallback',
        }
      }
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${opts.apiKey}` },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { data?: Array<{ id: string }> }
      const models: ModelSpec[] = (body.data ?? [])
        .map((m) => m.id)
        .filter((id) => !/^(text-embedding|whisper|tts-|dall-e|moderation|babbage|davinci)/i.test(id))
        .sort()
        .map((id) => ({
          id: `openai/${id}`,
          provider: 'openai',
          api: 'openai-completions',
          baseUrl: base,
          authRef: 'openai',
          contextWindow: 128_000,
          maxOutputTokens: 16_384,
          supportsThinking: /^o[134]/i.test(id),
          cacheStyle: 'auto-prefix',
          pricingPerMTok: { input: 0, output: 0 },
        }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'anthropic') {
      if (!opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'No Anthropic API key configured; showing built-in fallback',
        }
      }
      const res = await fetch(`${base}/v1/models?limit=1000`, {
        headers: { 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { data?: Array<{ id: string }> }
      const models: ModelSpec[] = (body.data ?? []).map((m) => ({
        id: `anthropic/${m.id}`,
        provider: 'anthropic',
        api: 'anthropic-messages',
        baseUrl: base,
        authRef: 'anthropic',
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        supportsThinking: /opus-4|sonnet-4|3-7/i.test(m.id),
        cacheStyle: 'anthropic-breakpoints',
        pricingPerMTok: { input: 0, output: 0 },
      }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'google-studio') {
      if (!opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'No Gemini Studio API key configured; showing built-in fallback',
        }
      }
      const res = await fetch(`${base}/models?pageSize=1000&key=${encodeURIComponent(opts.apiKey)}`, {
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        models?: Array<{
          name: string
          inputTokenLimit?: number
          outputTokenLimit?: number
          supportedGenerationMethods?: string[]
        }>
      }
      const models: ModelSpec[] = (body.models ?? [])
        .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m) => {
          const shortName = m.name.replace(/^models\//, '')
          return {
            id: `google-studio/${shortName}`,
            provider: 'google-studio',
            api: 'google-genai',
            baseUrl: base,
            authRef: 'google-studio',
            contextWindow: m.inputTokenLimit ?? 1_048_576,
            maxOutputTokens: m.outputTokenLimit ?? 8_192,
            supportsThinking: /2\.5|thinking/i.test(shortName),
            cacheStyle: 'auto-prefix',
            pricingPerMTok: { input: 0, output: 0 },
          }
        })
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'google-vertex') {
      const project = process.env.GOOGLE_CLOUD_PROJECT
      const location = process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1'
      if (!opts.apiKey || !project) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'Set GOOGLE_CLOUD_PROJECT + google-vertex token to fetch live Vertex models',
        }
      }
      const url = `${base}/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models?pageSize=1000`
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${opts.apiKey}` },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        publisherModels?: Array<{ name: string }>
      }
      const models: ModelSpec[] = (body.publisherModels ?? [])
        .map((m) => m.name.split('/').pop() ?? m.name)
        .filter((id) => /gemini/i.test(id))
        .map((shortName) => ({
          id: `google-vertex/${shortName}`,
          provider: 'google-vertex',
          api: 'google-genai',
          baseUrl: base,
          authRef: 'google-vertex',
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          supportsThinking: /2\.5|thinking/i.test(shortName),
          cacheStyle: 'auto-prefix',
          pricingPerMTok: { input: 0, output: 0 },
        }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'bedrock') {
      const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1'
      const configuredBase = opts.baseUrl?.replace(/\/$/, '')
      // The built-in catalog hardcodes us-east-1; if the user has not overridden the base URL
      // (or left the catalog default in place), honour AWS_REGION instead of silently pinning
      // every request to us-east-1.
      const catalogDefault = 'https://bedrock-runtime.us-east-1.amazonaws.com'
      const effectiveBase =
        configuredBase && !(configuredBase === catalogDefault && region !== 'us-east-1')
          ? configuredBase
          : undefined
      // Accept either a runtime endpoint or a control-plane endpoint as the configured base URL
      // and derive the other one. Previously a runtime base URL was also used for the control
      // plane `/foundation-models` call (404), and a control-plane base URL was stored on every
      // returned model (so inference hit the wrong endpoint).
      const runtimeBase = effectiveBase
        ? effectiveBase.replace(
            /^https:\/\/bedrock\.([^.]+)\.amazonaws\.com$/,
            'https://bedrock-runtime.$1.amazonaws.com',
          )
        : `https://bedrock-runtime.${region}.amazonaws.com`
      const controlBase = effectiveBase
        ? effectiveBase.replace(
            /^https:\/\/bedrock-runtime\.([^.]+)\.amazonaws\.com$/,
            'https://bedrock.$1.amazonaws.com',
          )
        : `https://bedrock.${region}.amazonaws.com`
      if (!opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'Set AWS_BEARER_TOKEN_BEDROCK or configure bedrock key to fetch live Bedrock models',
        }
      }
      const res = await fetch(
        `${controlBase}/foundation-models?byOutputModality=TEXT&byInferenceType=ON_DEMAND`,
        {
          headers: { authorization: `Bearer ${opts.apiKey}` },
          signal,
        },
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        modelSummaries?: Array<{ modelId: string; modelName?: string }>
      }
      const models: ModelSpec[] = (body.modelSummaries ?? [])
        .filter((m) => Boolean(m.modelId))
        .map((m) => ({
          id: `bedrock/${m.modelId}`,
          provider: 'bedrock',
          api: 'bedrock-converse',
          baseUrl: runtimeBase,
          authRef: 'bedrock',
          contextWindow: /claude|nova/i.test(m.modelId) ? 200_000 : 128_000,
          maxOutputTokens: 8_192,
          supportsThinking: /claude-(3-7|sonnet-4|opus-4)|deepseek.*r1/i.test(m.modelId),
          cacheStyle: 'none',
          pricingPerMTok: { input: 0, output: 0 },
        }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (opts.provider === 'azure-openai') {
      if (!opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: 'No Azure OpenAI API key configured; showing built-in fallback',
        }
      }
      let apiVersion = process.env.AZURE_OPENAI_API_VERSION || '2024-10-21'
      let azureBase = base
      const queryIndex = azureBase.indexOf('?')
      if (queryIndex !== -1) {
        const params = new URLSearchParams(azureBase.slice(queryIndex + 1))
        const fromUrl = params.get('api-version')
        if (fromUrl) apiVersion = fromUrl
        azureBase = azureBase.slice(0, queryIndex)
      }
      const resourceBase = azureBase.includes('/openai/deployments/')
        ? azureBase.slice(0, azureBase.indexOf('/openai/deployments/'))
        : azureBase.endsWith('/openai')
          ? azureBase.slice(0, -'/openai'.length)
          : azureBase
      let res = await fetch(
        `${resourceBase}/openai/models?api-version=${encodeURIComponent(apiVersion)}`,
        {
          headers: { 'api-key': opts.apiKey },
          signal,
        },
      )
      if (!res.ok && res.status === 404) {
        // Some Azure-compatible proxies expose the standard OpenAI `/models` path instead.
        res = await fetch(
          `${resourceBase}/models?api-version=${encodeURIComponent(apiVersion)}`,
          {
            headers: { 'api-key': opts.apiKey },
            signal,
          },
        )
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        data?: Array<{ id: string; context_length?: number }>
        models?: Array<{ id: string; context_length?: number }>
      }
      const rawModels = body.data ?? body.models ?? []
      const models: ModelSpec[] = rawModels
        .filter((m) => Boolean(m.id))
        .map((m) => ({
          id: `azure-openai/${m.id}`,
          provider: 'azure-openai',
          api: 'openai-completions',
          baseUrl: base,
          authRef: 'azure-openai',
          contextWindow: m.context_length ?? 128_000,
          maxOutputTokens: 16_384,
          supportsThinking: /(^|\/)(o1|o3|o4|gpt-5)(-|$)/i.test(m.id),
          cacheStyle: 'auto-prefix',
          pricingPerMTok: { input: 0, output: 0 },
        }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    if (OPENAI_COMPATIBLE_PROVIDER_IDS.has(opts.provider)) {
      if (meta.requiresApiKey && !opts.apiKey) {
        return {
          provider: opts.provider,
          source: 'builtin',
          models: builtin,
          error: `No ${meta.label} API key configured; showing built-in fallback`,
        }
      }
      const headers: Record<string, string> = {}
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`
      const res = await fetch(`${base}/models`, { headers, signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as {
        data?: Array<{ id?: string; name?: string; context_length?: number; context_window?: number }>
        models?: Array<{ id?: string; name?: string; context_length?: number; context_window?: number }>
      }
      const rawModels = body.data ?? body.models ?? []
      const models: ModelSpec[] = rawModels
        .map((m) => ({
          id: typeof m.id === 'string' && m.id ? m.id : typeof m.name === 'string' ? m.name : '',
          contextWindow: m.context_length ?? m.context_window,
        }))
        .filter((m) => Boolean(m.id))
        .map((m) => ({
          id: `${opts.provider}/${m.id}`,
          provider: opts.provider,
          api: 'openai-completions',
          baseUrl: base,
          authRef: meta.authRef,
          contextWindow: m.contextWindow ?? 128_000,
          maxOutputTokens: 16_384,
          supportsThinking: /r1|reasoner|thinking|qwq|o1|o3|o4|gpt-5/i.test(m.id),
          cacheStyle: 'auto-prefix',
          pricingPerMTok: { input: 0, output: 0 },
        }))
      return models.length > 0
        ? { provider: opts.provider, source: 'live', models }
        : { provider: opts.provider, source: 'builtin', models: builtin }
    }

    return { provider: opts.provider, source: 'builtin', models: builtin }
  } catch (err) {
    return {
      provider: opts.provider,
      source: 'builtin',
      models: builtin,
      error: `Live model fetch failed (${(err as Error).message}); showing built-in catalog`,
    }
  }
}

export * from './adapters-extra'
