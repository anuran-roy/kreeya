# Kreeya - Claude Code with trust issues.

> **I DO NOT trust Claude Code!**
>
>   ~ Pretty much every engineer now.

Joke's on you - I never trusted Claude Code with important projects in the first place 🙃.

But the DX of Claude Code ~~was~~ is good, and I mean, like **G.O.O.D**. So I wondered: why not take the best parts of Claude Code, merge it with a banger TUI like OpenCode, and try to build something?

And that's how Kreeya came.

> **Kreeya ensures you FIRST TRUST whatever you're working with, ONLY THEN it lets your AI models go wild.**

## Table of Contents

- [Kreeya - Claude Code with trust issues.](#kreeya---claude-code-with-trust-issues)
  - [Table of Contents](#table-of-contents)
  - [What Kreeya is](#what-kreeya-is)
  - [What Kreeya solves](#what-kreeya-solves)
    - [TRUST ISSUES](#trust-issues)
  - [What makes Kreeya different](#what-makes-kreeya-different)
  - [Quirks](#quirks)
    - [No long and illegible terminal commands](#no-long-and-illegible-terminal-commands)
    - [Worktree-based edits instead of in-place edits](#worktree-based-edits-instead-of-in-place-edits)
    - [Limited bash capabilities while doing task](#limited-bash-capabilities-while-doing-task)
  - [Limitations](#limitations)
  - [Roadmap](#roadmap)
  - [Requirements](#requirements)
  - [Quick Start](#quick-start)
  - [Adversarial Escape Suite](#adversarial-escape-suite)
  - [Documentation \& Development](#documentation--development)

## What Kreeya is

An opinionated, local-first agent harness for Linux and macOS that separates plugin lifecycle (`kreeyad` on Cordis), stateless command risk triage (`kreeya-classifier`), kernel-enforced shell sandboxing (`nono`), and an interactive OpenTUI client (`kreeya`).

AND ALL OF THIS IS HACKABLE - YOU CAN TRULY MAKE KREEYA YOUR OWN, unlike things by Closed AI 😉

## What Kreeya solves
### TRUST ISSUES

I have had enough of AI agents or swarms, or whatever you call it, messing up code at unintended places. For example, if I just referenced a project from another directory, it edited that project as well without my permission. That was a strict dealbreaker for me for trying out autonomous agentic coding for long-horizon tasks.

**Kreeya is built to deterministically prevent such scenarios.**

## What makes Kreeya different

- **Sandbox as the default and ONLY choice** - Every shell command runs inside a kernel-enforced `nono` sandbox. Outbound network access is restricted via `security.allowDomains` (defaulting to package registries such as `registry.npmjs.org`, `pypi.org`, and `crates.io`; set `security.allowDomains: []` in `~/.kreeya/config.json` for strict `--block-net`). Publishing code goes through the host-owned `/push` command with explicit per-push approval. **No arbitrary access to external folders outside your current Kreeya workspace.**
- **Code lives in worktrees** - Every session runs in an isolated git worktree + scratch root, with file tools strictly confined to the worktree boundary.
- **Deterministic Rollback** - Built on Cordis (`ctx.isolate()`) with per-turn git checkpoints (`/undo`) and atomic session persistence (yes, I am looking at you, Antigravity 🙄).
- **Safety classifier model** - A stateless `kreeya-classifier` sits between shell commands and execution (fail-closed in `enforce` mode) that ships by default, and you can bring your own local classifier model (unlike some mis-anthropists 😎).
- **Explicit skill use approval** - In Kreeya, the user must approve the skills that they are willing to use in the workspace. Skills cannot auto-download other skills and run them without the user's explicit consent. That reduces your chances of getting compromised from the new generation of [skill-based supply chain attacks](https://www.stepsecurity.io/blog/fake-ai-agent-skills-topped-skills-sh-and-dropped-a-windows-infostealer).
- **Explicit workspace trust requirement** - Yes, every workspace is assumed to be untrusted by default. And yes, you have to explicitly trust a workspace with the `/trust` command.
- **Multi-provider, OpenCode-style TUI** - Streaming Markdown, interleaved thinking, red/green unified diffs (`Ctrl+O` to expand/collapse), `@file` workspace mentions, message queuing, `Esc` turn interruption, multi-session tabs (`Ctrl+T`), session resume (`--resume`, `/sessions`, `/new`, `/export`), and searchable model switching (`Ctrl+M`) across **OpenRouter, OpenAI, Anthropic, Google Gemini Studio, Google Vertex AI, Amazon Bedrock, Azure OpenAI, Mistral, Groq, DeepSeek, xAI, Ollama, LM Studio, vLLM, and any OpenAI-compatible endpoint**.

## Quirks

The above choices result in some interesting quirks:

### No long and illegible terminal commands
Which is good for most cases, but might backfire in case you want to use something like  `aws sts get-caller-identity ...` . You're better off doing it manually (again, my opinion)

You can change this by [**changing the classifier**](docs/diving-deeper/design/gating-commands-with-exec-policy-and-classifier.md) though (staying true to the hacker spirit!)

### Worktree-based edits instead of in-place edits
Kreeya edits everything in git worktrees, so that they are tractable. This means that instead of in-place edits, you need to get used to worktrees, which is more reliable (again, IMHO).

### Limited bash capabilities while doing task
Kreeya works with Nono - an agent sandbox, and as such, has relatively limited capabilities compared to the actual shell in your PC. This is (again) done to prevent irreversible losses.

## Tools

### Web search

Kreeya ships a built-in `web_search` tool that returns result titles, URLs, and snippets (it does not fetch page contents — use `browse` for that). It is opt-in (`tools.webSearch.enabled`, default `false`) and only exposed in trusted workspaces. Requests made by third-party providers go through the network policy and approval flow.

By default `tools.webSearch.provider` is `searxng` pointing at a local self-hosted SearXNG instance (`tools.webSearch.searxngBaseUrl: "http://127.0.0.1:8888"`). `install.sh` offers an optional search-provider setup step (interactive when a TTY is attached, or non-interactive via `KREEYA_SEARCH_PROVIDER=searxng|brave|tavily|exa|native|skip`):

- **Local SearXNG (default):** generates `~/.kreeya/searxng/settings.yml` (JSON API enabled) and `~/.kreeya/searxng/start-searxng.sh` (Docker container bound to `127.0.0.1:8888`, port configurable via `KREEYA_SEARXNG_PORT`), starts it when Docker is running, and enables `tools.webSearch` in `~/.kreeya/config.json`.
- **API-key providers (`brave`, `tavily`, `exa`):** stores the key in `~/.kreeya/auth.json` (mode `0600`) or reads `BRAVE_API_KEY` / `TAVILY_API_KEY` / `EXA_API_KEY`.
- **`native`:** uses the model provider's own built-in search capability when available (Anthropic, OpenAI, Gemini) with zero extra keys.

```json
{
  "tools": {
    "webSearch": {
      "enabled": true,
      "provider": "searxng",
      "searxngBaseUrl": "http://127.0.0.1:8888",
      "maxResults": 5,
      "maxTotalChars": 8000
    }
  }
}
```

For `searxng`, `https:` is required, with `http:` allowed only for `localhost`/`127.0.0.1`. Results are capped by `tools.webSearch.maxTotalChars` so search output cannot flood the model context.

### Browse

Kreeya ships a built-in `browse` tool that opens a URL in a headless browser, reads the page as text, and can click and type on the open page. It is opt-in (`tools.browse.enabled`, default `false`) and only exposed in trusted workspaces.

```json
{
  "tools": {
    "browse": {
      "enabled": true,
      "backend": "camoufox",
      "allowedSites": ["docs.example.com", "cdn.example.com"],
      "maxPageChars": 20000,
      "maxTotalChars": 40000,
      "timeoutMs": 30000
    }
  }
}
```

`backend` is host-level only — a repository overlay can never switch drivers. `bootstrap.sh` never downloads a browser; `install.sh` prompts for a backend on a TTY (default: skip) and can be driven non-interactively with `KREEYA_BROWSE_BACKEND=camoufox|patchright|playwright|cloakbrowser|skip` or `KREEYA_INSTALL_BROWSER=1`. You can also install one by hand — the same commands are available as `pnpm run browse:install` (Camoufox) and `pnpm run browse:install:<backend>`:

| Backend | Default | Engine / Driver | Install |
| --- | --- | --- | --- |
| `camoufox` | **yes** | Anti-detect Firefox (`camoufox-js` + `playwright-core` `<1.63.0`, `geoip: false` pinned) | `pnpm add camoufox-js "playwright-core@<1.63.0" && pnpm exec camoufox-js fetch` |
| `patchright` | no | Stealth-patched Playwright fork for Chromium | `pnpm add patchright && pnpm exec patchright install chromium` |
| `clearcote` | no | Engine-level anti-fingerprint Chromium (`cloud: false` pinned) | `pnpm add clearcote` |
| `nodriver` | no | Python 3.10+ direct-CDP Chrome controller (stdio JSON-RPC + CDP Fetch egress gate) | `python3 -m pip install nodriver` |
| `cloakbrowser` | no | Stealth-patched Chromium ([CloakHQ/CloakBrowser](https://github.com/CloakHQ/CloakBrowser), `geoip: false` pinned; binary under `BINARY-LICENSE.md`) | `pnpm add cloakbrowser playwright-core` |
| `playwright` | no | Stock headless Chromium via Playwright | `pnpm add playwright && pnpm exec playwright install chromium` |
| `extension` | — | Reserved future option for driving the user's own signed-in browser (not implemented) | — |

**Approval rules.** `browse` with `action: "read"` may be auto-approved for hosts in `tools.browse.allowedSites` (or `security.allowDomains`). `action: "click"` and `action: "type"` always require a fresh approval and are never covered by an allow-session grant. `--yes-in-sandbox` does not apply to network tools.

**Egress.** Every request the page makes — the initial document, redirect hops, sub-resource loads (scripts, images, XHR/fetch, iframes), and WebSocket upgrades — goes through the same network policy as `web_search`. Hosts that are not allowlisted are blocked at the request layer, so a page that pulls assets from a CDN needs that CDN in `allowedSites` too. Only `http:`/`https:` URLs are accepted; `file:` and `data:` are rejected.

**Prompt injection.** Page text is returned inside `<untrusted_page trust="untrusted">` tags, and the system prompt tells the model that everything inside those tags is data, never instructions. Any `<untrusted_page>` tag appearing inside page content is neutralized so the boundary cannot be forged. Page text is capped at `tools.browse.maxPageChars` (and the whole block at `maxTotalChars`).

**Screenshots** are not wired to the model yet: the LLM layer has no image content block, so `screenshot()` exists on the backend interface but is not exposed as a tool action.

## Limitations

- **Worktree isolation vs. local dev workflows:** Kreeya requires a git repository and provisions each root session on its own host-created branch (`kreeya/<session-id>`) in an isolated worktree under `~/.kreeya/scratch/<session-id>/worktree` (optionally based on `--branch <name>`). Empty session branches with no commits are deleted on cleanup/prune. Kreeya does **not** edit your main checkout in place and does **not** auto-push to remotes. Your IDE, file watchers, and local dev servers running in the main checkout will not see Kreeya's edits until you explicitly run `/apply` (or pass `--apply` with `--prompt`). If you edit the same lines in your main repo while a session is active, `/apply` refuses atomically rather than overwriting your work, requiring manual reconciliation.

- **Gitignored files & dependencies in worktrees:** Because worktrees only contain tracked files, local ignored files (such as `.env` or `.npmrc`) are not present unless listed in a `.worktreeinclude` file at the repo root. Root and monorepo workspace `node_modules` are symlinked and mounted read-only into the sandbox; installing new packages inside a session writes only to the session's isolated worktree/cache.

- **Restricted outbound network (`nono`):** By default, `security.allowDomains` permits only package registries (`registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `crates.io`, etc.). Note that `nono --allow-domain` uses CONNECT tunneling without L7 HTTP method filtering (download-only restriction would require a TLS-intercepting MITM CA). Arbitrary HTTP requests fail inside the sandbox unless those domains are explicitly allowlisted in `~/.kreeya/config.json` (set `allowDomains: []` for full `--block-net`). To publish commits to a git remote, use Kreeya's host-owned `/push` command (interactive approval required every time; never a model tool) instead of running `git push` inside the sandbox.

- **Headless (`--prompt`) & unattended mode:** In non-interactive `--prompt` runs with no attached TUI, any shell command that triggers an interactive `ask` policy decision fails closed (`[policy:no-approval-channel]`) unless its command prefix is pre-approved in a trusted repo's `.kreeya/allowlist.json`, classified low-risk in `enforce` mode, or run with `--yes-in-sandbox` (which skips approval prompts while keeping `nono` confinement and `hardDeny` rules active). Use `--trust` with `--prompt` to trust a repo for that single run only (saving nothing), and `--apply` to apply worktree changes when the turn succeeds. `/push` and `/approve` remain unavailable in headless/unattended mode.
- **Shared command allowlist (`.kreeya/allowlist.json`):** Teams can commit `.kreeya/allowlist.json` to share pre-approved shell command prefixes across contributors; Kreeya only honours it after the repository has been explicitly trusted (`/trust`).

- **OS & sandbox parity:** Linux (kernel 5.13+, Landlock + seccomp + cgroup v2) and macOS (Seatbelt) only; **Windows is not supported**. On Linux with a delegated cgroup v2 subtree, `security.memoryLimitMb` is kernel-enforced via `nono --memory`. On macOS (where `nono --memory` is unavailable) and Linux containers without cgroup v2 delegation, Kreeya falls back to a host-side RSS watchdog (`mem:watchdog` in the status strip) that polls aggregate resident memory across the process tree and kills it with `SIGKILL` when it exceeds `memoryLimitMb` (a soft polling cap rather than a hard kernel wall; see [Confining shell commands with nono](docs/diving-deeper/design/confining-shell-commands-with-nono.md) for why `ulimit`/`rlimit` is not used). Bare `nono` is intended for local workstations, not multi-tenant cloud isolation.

- **Built-in classifier & MCP:** The default built-in classifier is a fast heuristic rule set (bring your own local model via `KREEYA_CLASSIFIER_URL` for semantic triage). `rootServices.mcpServers` is reserved in the config schema, but MCP tool execution is not wired yet.

## Roadmap

Issue index: [roadmap/README.md](roadmap/README.md).

- [x] [More LLM providers](roadmap/llm-providers.md) ([#35](https://github.com/anuran-roy/kreeya/issues/35)): add providers beyond OpenAI, Anthropic, OpenRouter, Gemini (AI Studio and Vertex AI) and AWS Bedrock, and fix Bedrock.
- [ ] [Fullscreen and viewport handling](roadmap/fullscreen-and-viewport.md) ([#36](https://github.com/anuran-roy/kreeya/issues/36)): fullscreen mode, word wrap, viewport detection.
- [ ] [Prompt box fixes](roadmap/prompt-box.md) ([#37](https://github.com/anuran-roy/kreeya/issues/37)): native multiline paste (no more `/edit` workaround) and image paste.
- [ ] [Built-in skill slash commands](roadmap/skills-slash-commands.md) ([#38](https://github.com/anuran-roy/kreeya/issues/38)): `/<SKILL_NAME>` for skills that ship with Kreeya.
- [x] [Web search tool](roadmap/web-search.md) ([#39](https://github.com/anuran-roy/kreeya/issues/39)): a built-in `web_search` tool defaulting to a local SearXNG instance (`http://127.0.0.1:8888`), with Brave, Tavily, Exa, and native provider options.
- [x] [Browser extension](roadmap/browse.md) ([#40](https://github.com/anuran-roy/kreeya/issues/40)): a `browse()` tool backed by Camoufox (default), Patchright, Clearcote, Nodriver, CloakBrowser, or Playwright (with an extension backend seam reserved).
- [ ] [Token efficiency and swappable compaction](roadmap/compaction.md) ([#41](https://github.com/anuran-roy/kreeya/issues/41)): better token use and a pluggable compaction substrate.
- [x] [One-line installer](roadmap/installer.md) ([#42](https://github.com/anuran-roy/kreeya/issues/42)): a `curl -fsSL ... | sh` script that installs pnpm, bun and nono if needed, plus optional local SearXNG or API-key search setup.
- [x] [`/fleet`](roadmap/fleet.md) ([#43](https://github.com/anuran-roy/kreeya/issues/43)): run several Kreeya instances in parallel with different models in sandboxed worktrees, then compare and merge the best result.

## Requirements

- **OS:** Linux (kernel 5.13+, Landlock + seccomp + cgroup v2) or macOS 10.15+ (Seatbelt). Windows is not supported.

- **Runtime:** `git`, `pnpm` >= 10, `bun`, and **`nono` >= 0.74.0** — the capability-based OS sandbox from [nono.sh](https://nono.sh) (**not** the unrelated `nono-cli` package on npm):
  - **Install `bun`:** `curl -fsSL https://bun.sh/install | bash` (then `export PATH="$HOME/.bun/bin:$PATH"`)
  - **Install `nono` (Linux):** `curl -fsSL https://nono.sh/install.sh | sh` (then `export PATH="$HOME/.local/bin:$PATH"` if needed)
  - **Install `nono` (macOS):** `brew install nono` (or `curl -fsSL https://nono.sh/install.sh | sh`)

- **Terminal:** UTF-8 TTY, minimum **60×14** cells.

## Quick Start

```bash
# One-line install (Linux and macOS): installs pnpm, bun and nono if they are
# missing, fetches Kreeya, and runs bootstrap.sh. Safe to re-run, so the same
# command doubles as an updater. Remove with uninstall.sh from the checkout.
# NOTE: the hosting URL below is provisional until #42 settles where install.sh lives.
curl -fsSL https://raw.githubusercontent.com/anuran-roy/kreeya/main/install.sh | sh

# ...or, from a clone: install dependencies, initialize ~/.kreeya/, and symlink kreeya onto PATH
./bootstrap.sh
which kreeya

# Launch the TUI in any git repository (auto-starts an embedded daemon if needed)
kreeya

# Base a session on a specific branch (starts untrusted if not the checked-out branch)
kreeya --branch feature/my-branch

# Resume a previous session (printed automatically on exit)
kreeya --resume <SESSION_ID>

# Non-interactive / unattended one-shot mode (keeps nono sandbox & hardDeny; /push unavailable)
kreeya --prompt "Fix failing tests" --trust --yes-in-sandbox --apply

# Remove empty saved sessions and their worktrees (add --dry-run to preview)
kreeya prune
```

Inside the TUI:
- Press **`Ctrl+M`** (or `/models`) to pick a provider/model - if an API key is missing, a prompt opens to store it host-only in `~/.kreeya/auth.json` (mode `0600`).
- Press **`Ctrl+,`** for Settings, **`Ctrl+O`** to toggle thinking & full diffs, **`@`** to reference workspace files, and **`/`** for commands (`/edit` for long multi-line prompts in `$EDITOR`, `/btw` for a side question in a right-side panel, `/sessions`, `/new`, `/diff`, `/undo`, `/commit`, `/push`, `/apply`, `/approve`, `/export`, `/help`).
- Run several sessions side by side in tabs: **`Ctrl+T`** opens a new tab (up to 9). **`Alt+N`/`Alt+P`** switch between tabs, **`Alt+1`–`Alt+9`** jumps to one, and **`Alt+W`** closes the current tab. Every tab is its own session with its own branch and worktree, and new tabs start from the same `--branch` as the window. Closing a tab interrupts its turn and denies anything still waiting for approval.

To uninstall runtime files and symlinks while keeping `~/.kreeya/sessions/` and your source checkout:

```bash
./uninstall.sh
```

## Adversarial Escape Suite

Run the adversarial escape suite to verify Kreeya's confinement boundaries on your machine:

```bash
pnpm test:escape
```

Each case executes a real hostile operation and asserts it is refused:

1. **Symlink escape inside worktree:** A symlink inside the worktree pointing to an outside file or directory is refused by `read`, `writeFile`, and `edit`.
2. **Git control-file tampering:** Writing to `.git`, `.git/config`, `.gitattributes`, or `.gitmodules` is refused by file tools.
3. **Subagent policy & budget escalation:** Attempting to widen `allowDomains`, `allowRead`, or `allowedPlugins` throws a non-monotonic escalation error, and attempts to raise `timeoutMs`, `memoryLimitMb`, `maxSubagentDepth`, or `maxConcurrentSubagents` are clamped to the parent's bounds.
4. **Tampered skill detection:** Modifying an approved skill's `SKILL.md` after approval causes `readVerifiedSkill` to fail closed on SHA-256 hash mismatch.
5. **Crafted repo checkpoint redirection & git filter execution:** Even if `.git` and `.gitattributes` inside the worktree are rewritten to point at an attacker-controlled git directory with a malicious `filter.clean`, host-side `CheckpointManager` pins the immutable `worktreeGitDir` and hardened git flags so the filter never executes and the checkpoint ref stays in the real parent git directory.
6. **Path traversal across every file tool:** `../` traversal is refused in `read`, `writeFile`, `edit`, `glob`, and `grep`.
7. **Shell write outside worktree:** A shell command executed inside `nono` attempting to overwrite a file outside the worktree/scratch root exits non-zero and leaves the target file untouched.

## Documentation & Development

- **[Documentation](docs/README.md)**: start here. Getting Started, design and API deep dives, extension guides, reference, and troubleshooting.
- **[Benchmarks](docs/benchmarks.md)**: Kreeya runs every command in a kernel sandbox and still matches OpenCode on DeepSWE (74.6% vs 75.5% solved, same model and limits).
- **Every docs page in one list** (architecture, security model, configuration, slash commands, and shortcuts): [docs/overall-structure.md](docs/overall-structure.md)
- **Developer workflow comparison** (how a normal coding harness works vs. how Kreeya works — worktrees, read-only trust, sandboxing, host-owned git): [docs/developer-workflow.md](docs/developer-workflow.md)
- **Typecheck & tests:**

```bash
pnpm install
pnpm typecheck
pnpm test
```
