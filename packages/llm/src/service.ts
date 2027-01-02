import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    llm: LlmService
  }
}

export type CanonicalContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'thinking'
      text: string
      opaqueSignature?: string
      /** Provider-specific structured reasoning blocks (e.g. OpenRouter `reasoning_details`). */
      reasoningDetails?: unknown[]
      originProvider: string
    }
  | {
      type: 'tool_call'
      id: string
      name: string
      input: Record<string, unknown>
      /** Provider-specific thought signature attached to a tool call (e.g. Gemini `thoughtSignature`). */
      thoughtSignature?: string
    }

/** Image formats accepted for user-message image attachments. */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export interface UserImageBlock {
  type: 'image'
  mediaType: ImageMediaType
  /** Base64-encoded image bytes (no data: URL prefix). */
  data: string
  /** Optional display name, used only for logging/summaries. */
  name?: string
}

export type UserContentBlock = { type: 'text'; text: string } | UserImageBlock

export type CanonicalMessage =
  | { role: 'user'; content: string | UserContentBlock[] }
  | { role: 'assistant'; content: CanonicalContentBlock[]; provider: string; model: string }
  | { role: 'tool_result'; toolCallId: string; name: string; output: string; isError: boolean }

export interface LlmUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  reasoningTokens: number
  /** Exact USD cost reported directly by the provider (e.g. OpenRouter usage.cost), when available. */
  costUsd?: number
}

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | {
      type: 'thinking_complete'
      text: string
      opaqueSignature?: string
      reasoningDetails?: unknown[]
    }
  | { type: 'tool_call_delta'; id: string; name?: string; partialJson: string }
  | {
      type: 'tool_call_complete'
      id: string
      name: string
      input: Record<string, unknown>
      thoughtSignature?: string
    }
  | {
      type: 'done'
      stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted'
      usage: LlmUsage
    }

export interface ModelSpec {
  id: string
  provider: string
  api:
    | 'openai-completions'
    | 'openai-responses'
    | 'anthropic-messages'
    | 'google-genai'
    | 'bedrock-converse'
  baseUrl?: string
  authRef?: string
  contextWindow: number
  maxOutputTokens: number
  supportsThinking: boolean
  /**
   * Whether the model accepts image inputs. `undefined` means unknown (attachments are allowed
   * and the provider reports any mismatch); `false` blocks attaching images to this model.
   */
  supportsImages?: boolean
  cacheStyle: 'none' | 'anthropic-breakpoints' | 'auto-prefix'
  pricingPerMTok: { input: number; output: number; cachedInput?: number }
}

export interface LlmRequest {
  model: ModelSpec
  systemPrefix: string
  tailContext?: string
  messages: CanonicalMessage[]
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  temperature?: number
  thinkingLevel?: 'off' | 'low' | 'medium' | 'high'
  signal: AbortSignal
  nativeSearch?: { enabled: boolean; maxUses?: number }
}

export interface ProviderAdapter {
  readonly id: string
  stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent>
}

export type LlmErrorKind = 'retryable' | 'context_overflow' | 'auth_error' | 'aborted' | 'fatal'

export class LlmProviderError extends Error {
  constructor(
    message: string,
    public readonly kind: LlmErrorKind,
    public readonly statusCode?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'LlmProviderError'
  }
}

export function classifyLlmHttpError(
  status: number,
  bodyText: string,
  retryAfterHeader?: string | null,
): LlmProviderError {
  if (status === 401 || status === 403) {
    return new LlmProviderError(`Authentication failed (HTTP ${status})`, 'auth_error', status)
  }
  if (
    status === 400 &&
    /context_length|maximum context|too many tokens|prompt is too long/i.test(bodyText)
  ) {
    return new LlmProviderError(`Context window exceeded: ${bodyText.slice(0, 200)}`, 'context_overflow', status)
  }
  if (status === 429 || status >= 500) {
    const retrySec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN
    const retryAfterMs = Number.isFinite(retrySec) ? Math.max(0, retrySec * 1000) : undefined
    return new LlmProviderError(
      `Provider transient error (HTTP ${status}): ${bodyText.slice(0, 200)}`,
      'retryable',
      status,
      retryAfterMs,
    )
  }
  return new LlmProviderError(`Provider error (HTTP ${status}): ${bodyText.slice(0, 200)}`, 'fatal', status)
}

export function estimateUsageCostUsd(spec: ModelSpec, usage: LlmUsage): number {
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
    return usage.costUsd
  }
  const cachedRate = spec.pricingPerMTok.cachedInput ?? spec.pricingPerMTok.input
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cachedTokens)
  // Both OpenAI completion_tokens and Anthropic output_tokens already include reasoning/thinking tokens
  return (
    (uncachedInput / 1_000_000) * spec.pricingPerMTok.input +
    (usage.cachedTokens / 1_000_000) * cachedRate +
    (usage.outputTokens / 1_000_000) * spec.pricingPerMTok.output
  )
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class LlmService extends Service {
  private readonly adapters = new Map<string, ProviderAdapter>()
  private readonly models = new Map<string, ModelSpec>()
  private readonly aliases = new Map<string, string>()

  constructor(
    ctx: Context,
    private readonly resolveSecret: (authRef: string) => Promise<string | undefined>,
  ) {
    super(ctx, 'llm')
  }

  registerAdapter(adapter: ProviderAdapter) {
    return this.ctx.effect(() => {
      this.adapters.set(adapter.id, adapter)
      return () => {
        this.adapters.delete(adapter.id)
      }
    })
  }

  registerModel(spec: ModelSpec) {
    this.models.set(spec.id, spec)
  }

  listModels(): ModelSpec[] {
    return [...this.models.values()]
  }

  setAlias(alias: string, modelId: string) {
    this.aliases.set(alias, modelId)
  }

  resolveModel(nameOrAlias: string): ModelSpec {
    const resolvedId = this.aliases.get(nameOrAlias) ?? nameOrAlias
    const spec = this.models.get(resolvedId)
    if (!spec) throw new Error(`Unknown model or alias: ${nameOrAlias}`)
    return spec
  }

  async *stream(
    req: LlmRequest,
    opts: { maxRetries?: number; baseRetryDelayMs?: number } = {},
  ): AsyncIterable<LlmStreamEvent> {
    const adapter =
      this.adapters.get(req.model.provider) ??
      (req.model.api === 'anthropic-messages'
        ? this.adapters.get('anthropic')
        : req.model.api === 'google-genai'
          ? this.adapters.get('google-studio')
          : req.model.api === 'bedrock-converse'
            ? this.adapters.get('bedrock')
            : this.adapters.get('openai') ?? this.adapters.get('local'))
    if (!adapter) throw new Error(`No LLM adapter registered for provider: ${req.model.provider}`)

    const apiKey = req.model.authRef ? await this.resolveSecret(req.model.authRef) : undefined
    if (req.model.authRef && !apiKey) {
      throw new LlmProviderError(
        `Missing credential "${req.model.authRef}". Run /login ${req.model.provider}.`,
        'auth_error',
      )
    }

    const maxRetries = opts.maxRetries ?? 3
    const baseDelayMs = opts.baseRetryDelayMs ?? 400

    for (let attempt = 0; ; attempt++) {
      let yieldedAny = false
      try {
        for await (const ev of adapter.stream(req, apiKey)) {
          yieldedAny = true
          yield ev
        }
        return
      } catch (err) {
        const isRetryable =
          err instanceof LlmProviderError && err.kind === 'retryable' && !yieldedAny
        if (!isRetryable || attempt >= maxRetries || req.signal.aborted) {
          throw err
        }
        const delayMs =
          err.retryAfterMs !== undefined
            ? Math.min(err.retryAfterMs, 30_000)
            : Math.min(8_000, baseDelayMs * 2 ** attempt)
        await sleepAbortable(delayMs, req.signal)
      }
    }
  }
}
