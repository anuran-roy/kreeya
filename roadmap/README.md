# Kreeya Roadmap

What's planned next for Kreeya. Each item links to its own page with the problem, scope and open questions. Tick a box when the feature ships.

## Checklist

- [ ] [More LLM providers](llm-providers.md) ([#35](https://github.com/anuran-roy/kreeya/issues/35)): add providers beyond OpenAI, Anthropic, OpenRouter, Gemini (AI Studio and Vertex AI) and AWS Bedrock, and fix Bedrock.
- [ ] [Fullscreen and viewport handling](fullscreen-and-viewport.md) ([#36](https://github.com/anuran-roy/kreeya/issues/36)): fullscreen mode, word wrap, viewport detection.
- [ ] [Prompt box fixes](prompt-box.md) ([#37](https://github.com/anuran-roy/kreeya/issues/37)): native multiline paste (no more `/edit` workaround) and image paste.
- [ ] [Built-in skill slash commands](skills-slash-commands.md) ([#38](https://github.com/anuran-roy/kreeya/issues/38)): `/<SKILL_NAME>` for skills that ship with Kreeya.
- [ ] [Web search tool](web-search.md) ([#39](https://github.com/anuran-roy/kreeya/issues/39)): a built-in web search tool, with optional third-party providers.
- [ ] [Browser extension](browse.md) ([#40](https://github.com/anuran-roy/kreeya/issues/40)): a `browse()` tool backed by the user's browser or a headless agentic browser.
- [ ] [Token efficiency and swappable compaction](compaction.md) ([#41](https://github.com/anuran-roy/kreeya/issues/41)): better token use and a pluggable compaction substrate.
- [ ] [One-line installer](installer.md) ([#42](https://github.com/anuran-roy/kreeya/issues/42)): a `curl -fsSL ... | sh` script that installs pnpm, bun and nono if needed.
- [ ] [`/fleet`](fleet.md) ([#43](https://github.com/anuran-roy/kreeya/issues/43)): detect other coding agents on the machine and run them on tasks in sandboxed worktrees.

## Suggested order

Some items depend on others:

- **Prompt box** comes before **`/fleet`** and **built-in skill slash commands**, since both add new input flows.
- **Web search** and **`browse()`** share tool plumbing and safety rules; build web search first.
- **Compaction** should land before **`/fleet`**, which runs several agents at once and multiplies context cost.
- **Installer** doesn't depend on anything else and can ship any time.
