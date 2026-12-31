# More LLM providers

[Back to roadmap](README.md) · Tracking issue: [#35](https://github.com/anuran-roy/kreeya/issues/35)

## Today

Kreeya supports:

- OpenAI
- Anthropic
- OpenRouter
- Google Gemini (AI Studio and Vertex AI)
- AWS Bedrock (glitchy, as users have reported)

Providers live in `packages/llm` (`SUPPORTED_PROVIDERS`, `ProviderMetadata`, with message builders such as `buildOpenAiMessages` and `buildAnthropicPayload`).

## Goals

- [ ] Fix the reported Bedrock issues first, and add regression tests for each one.
- [ ] Add more providers. Candidates: Azure OpenAI, Mistral, Groq, DeepSeek, xAI, and local servers that speak the OpenAI API (Ollama, LM Studio, vLLM).
- [ ] Add a generic "OpenAI-compatible endpoint" provider (base URL, API key, model) so most new providers need no code.
- [ ] Show each provider in the API key modal with the right fields.

## Open questions

- Which providers do users ask for most?
- Should model lists be fetched live from each provider or kept static?
