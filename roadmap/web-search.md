# Web search tool

[Back to roadmap](README.md) · Tracking issue: [#39](https://github.com/anuran-roy/kreeya/issues/39)

## Problem

Kreeya has no good way for the agent to search the web.

## Goals

- [ ] A built-in `web_search` tool that returns titles, URLs and snippets.
- [ ] A provider interface, with optional third-party providers (for example Brave, Tavily, Exa, SearXNG) configured by API key.
- [ ] Use a provider's native search when the model provider offers one (Anthropic, OpenAI, Gemini).
- [ ] Cap result size so search results don't flood the context.
- [ ] Network access goes through the existing policy and approval flow.

## Open questions

- Which provider is the default when the user hasn't configured one?
- Should fetching a result page be part of this tool, or of [`browse()`](browse.md)?
