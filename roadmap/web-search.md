# Web search tool

[Back to roadmap](README.md) · Tracking issue: [#39](https://github.com/anuran-roy/kreeya/issues/39) · **Status: Shipped**

## Problem

Kreeya has no good way for the agent to search the web.

## Goals

- [x] A built-in `web_search` tool that returns titles, URLs and snippets.
- [x] A provider interface, with optional third-party providers (Brave, Tavily, Exa, SearXNG) configured by API key or base URL.
- [x] Use a provider's native search when the model provider offers one (Anthropic, OpenAI, Gemini).
- [x] Cap result size so search results don't flood the context (`tools.webSearch.maxTotalChars`).
- [x] Network access goes through the existing policy and approval flow.

## Shipped implementation

- **Opt-in & trust-gated:** `tools.webSearch.enabled` defaults to `false` and is only exposed in trusted workspaces.
- **Default provider (`searxng`):** `tools.webSearch.provider` defaults to `"searxng"` with `searxngBaseUrl: "http://127.0.0.1:8888"`. `install.sh` includes an optional search-provider setup step (`KREEYA_SEARCH_PROVIDER=searxng|brave|tavily|exa|native|skip`) that provisions `~/.kreeya/searxng/{settings.yml,start-searxng.sh}` (Docker container bound to `127.0.0.1:8888`) or stores an API key in `~/.kreeya/auth.json` (mode `0600`).
- **Scope boundary:** `web_search` returns titles, URLs, and snippets only; fetching and interacting with full web pages belongs to [`browse()`](browse.md).
- **Schema & code:** `packages/protocol/src/web-tools.ts`, `packages/tools/src/network-tools.ts`, `packages/tools/src/tools.ts`, `schema/config.schema.json`.
