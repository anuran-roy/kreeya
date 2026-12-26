# Kreeya - Claude Code with trust issues.

> **I DO NOT trust Claude Code!**
>
>   ~ Pretty much every engineer now.

Joke's on you - I never trusted Claude Code with important projects in the first place 🙃.

But the DX of Claude Code ~~was~~ is good, and I mean like **G.O.O.D**. So I wondered: why not take the best parts of Claude Code, merge it with a banger TUI like OpenCode, and try to build something?

And that's how Kreeya came.

## What Kreeya is

A local-first agent harness for Linux and macOS that separates plugin lifecycle, stateless command risk triage, kernel-enforced shell sandboxing, and an interactive OpenTUI client.

AND ALL OF THIS IS HACKABLE - YOU CAN TRULY MAKE KREEYA YOUR OWN, unlike things by Closed AI 😉

## What Kreeya solves
### TRUST ISSUES

I have had enough of AI agents or swarms, or whatever you call it, messing up code at unintended places. For example, if I just referenced a project from another directory, it edited that project as well without my permission. That was a strict dealbreaker for me for trying out autonomous agentic coding for long-horizon tasks.

**Kreeya is built to deterministically prevent such scenarios.**

## What makes Kreeya different

Kreeya has some opinionated design choices that set it apart from both Claude Code and OpenCode:

- **Sandbox as the default and ONLY choice** — Every shell command runs inside a kernel-enforced `nono` sandbox (`--block-net` by default, isolated scratch `HOME`, process-group `-pid` orphan reaping). **No arbitrary access to external folders outside your current Kreeya workspace.**
- **Code lives in git worktrees** — Every session provisions an isolated git worktree + scratch root. File tools (`read_file`, `write_file`, `edit_file`, `glob_files`, `grep_files`) are strictly confined to the worktree boundary (resolving symlinks before read/write).
- **Deterministic Rollback & Isolated Lifecycles** — Built on **Cordis** (`ctx.isolate()`) with per-turn git snapshot checkpoints (`/undo`) and atomic `session.json` + append-only `events.jsonl` persistence (yes, I am looking at you, Antigravity 🙄).
- **Stateless Safety Classifier** — A separate `kreeya-classifier` process triages shell commands between `ExecPolicy` and execution (`enforce`, `shadow`, or `off` mode; fail-closed in `enforce`), with a circuit breaker that trips on repeated blocks. Bring your own local GGUF/llama.cpp classifier model too (unlike some mis-anthropists 😎).
- **Pinned Skills & Layered Instructions** — Repo-local skills require explicit SHA-256 approval (`/skills`, `/approve`) and are re-hashed at every turn boundary and on session resume to detect tampering. `AGENTS.md` / `CLAUDE.md` instructions load monotonically with untrusted-repo guardrails.

---

## Architecture Overview

Kreeya separates concerns across **3 processes** communicating over mode-`0600` local Unix domain sockets:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  kreeya (Thin OpenTUI Client — @opentui/core on Bun)                    │
│  • Streaming Markdown, interleaved thinking, red/green unified diffs    │
│  • Searchable modals (/models, /sessions, /settings, API key, Question) │
│  • Detach/reattach without losing in-flight state or pending approvals  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Unix socket (~/.kreeya/run/kreeyad.sock)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  kreeyad (Persistent Control-Plane Daemon — Cordis IoC + ControlBus)    │
│  • Per-session isolated Cordis contexts (worktree, ExecPolicy, tools)   │
│  • Multi-provider LLM service & agentic tool-calling loop               │
│  • Hot config reload generations (info / drain / critical signals)      │
│  • Turn checkpoints (/undo), compaction (/compact), usage ledger        │
│  • Sub-agents (depth-limited readonly / isolated-write) & /cycle        │
└──────────┬───────────────────────────────────────────────┬──────────────┘
           │ Unix socket (classifier.sock)                 │ Subprocess
           ▼                                               ▼
┌──────────────────────────────┐        ┌─────────────────────────────────┐
│  kreeya-classifier           │        │  nono Sandbox + Git Worktree    │
│  • Stateless risk scorer     │        │  • Linux Landlock/seccomp/cgroup│
│  • Heuristic + llama-server  │        │  • macOS Seatbelt               │
│  • Fail-closed in enforce    │        │  • Isolated worktree & scratch  │
└──────────────────────────────┘        └─────────────────────────────────┘
```

If `kreeyad` is not already running when you launch `kreeya`, the CLI automatically starts an embedded in-process daemon and cleans it up on exit.

### Built-in Agentic Tools

Every non-readonly session exposes worktree-confined tools to the LLM in a multi-round tool-calling loop (up to 12 rounds per turn):

- `read_file` — Read UTF-8 files inside the session worktree
- `write_file` — Create or overwrite files inside the worktree (emits a live unified `tool_diff`)
- `edit_file` — Exact target/replacement edits inside the worktree (emits a live unified `tool_diff`)
- `glob_files` / `grep_files` — Search files and contents within the worktree
- `run_shell` — Run commands through `ExecPolicy` → `kreeya-classifier` → Approval Modal → `nono` sandbox
- `git_status` / `git_diff` — Inspect repository state inside the worktree

Readonly sub-agents have mutating tools (`write_file`, `edit_file`, mutating git tools) stripped deterministically.

---

## Requirements

- **OS:** Linux (canonical strict: kernel 5.13+, Landlock + seccomp + cgroup v2) or macOS 10.15+ (Seatbelt parity). Windows is not supported.
- **Runtime:** `bun` (for `@opentui/core`), `pnpm` >= 10, `git`, and `nono` (`nono-cli >= 0.74.0` / `0.84.0+` recommended).
- **Terminal:** UTF-8 TTY with a minimum grid of **60×14** cells (80×24+ recommended).

## Installation

Run the bootstrap script to install dependencies, initialize `~/.kreeya/` (mode `0700`), write a default `~/.kreeya/config.json`, and symlink `kreeya`, `kreeyad`, and `kreeya-classifier` onto your `PATH`:

```bash
./bootstrap.sh
which kreeya
```

To uninstall runtime files and symlinks while keeping `~/.kreeya/sessions/` and your source checkout:

```bash
./uninstall.sh
```

## Quick Start

```bash
# Optional: run persistent background daemons in separate terminals
kreeya-classifier
kreeyad

# Launch the interactive OpenTUI client in any git repository
kreeya

# Resume a previous session (printed automatically when Kreeya exits)
kreeya --resume <SESSION_ID>
kreeya -r <SESSION_ID>

# Non-interactive one-shot mode (script- and pipe-friendly)
kreeya --prompt "/status"
kreeya --help
kreeya --version
```

When `stdout` is not a TTY (e.g., piped in CI), `kreeya` prints plain status output instead of entering fullscreen. When you exit the TUI (`Ctrl+C` or `/quit`), Kreeya restores the main screen buffer and prints:

```text
Resume session using kreeya --resume <SESSION_ID>
```

---

## Interactive TUI Features

- **Streaming Markdown & Interleaved Thinking:** Assistant responses stream token-by-token into OpenTUI's native `MarkdownRenderable` (`streaming: true`) with headings, tables, and syntax-highlighted code blocks. Reasoning models render chronologically interleaved `┄ thinking ┄` blocks right where they occur.
- **Live Red/Green Unified Diffs:** Both `/diff`, fenced ```` ```diff ```` blocks in Markdown, and live `edit_file` / `write_file` tool edits render removed lines in **red (`-`)** and added lines in **green (`+`)**. Long diffs show a compact preview and expand/collapse to the full diff with **`Ctrl+O`**.
- **`@file` Workspace Mentions:** Type `@` anywhere in the prompt to search and `Tab`-complete workspace files. Referenced `@<path>` files are automatically read (within the worktree boundary) and injected as `<referenced_file>` context for the LLM.
- **Message Queuing & Interruption:** Submit follow-up messages while Kreeya is thinking or streaming to queue them automatically. Press **`Esc`** while busy to interrupt the active turn (aborting the LLM stream and killing sandboxed child processes) and immediately steer into your next queued message.
- **Searchable Modals:**
  - **Model Picker (`Ctrl+M` or `/models`):** OpenCode-style searchable dialog across all 6 providers with live `/models` fetching and automatic nested **API Key Dialog** if the selected provider has no key configured yet.
  - **Sessions Picker (`/sessions`):** Browse and filter recent sessions from the nearest `.kreeya/sessions` directory (with status, turn count, relative time, and last prompt preview), resume in-place with `Enter`, or press `Ctrl+N` for a fresh session.
  - **Settings Dialog (`Ctrl+,` or `/settings`):** Tabbed dialog for Appearance (live theme preview + token counter toggle), Models (nests the `/models` picker), Security (`classifierMode` + sandbox status), Skills (approve pending SHA-256 pins), and Session info.
  - **Approval Modal & AI Question Dialog:** Interactive `y`/`s`/`n` shell-command approvals and multi-choice AI questions with an automatic **`Other…`** custom text input.
- **Below-Prompt Status Bar:** Displays the active model and a toggleable compact token/cost counter (`/tokens`).

---

## Providers & Configuration

- **Global config:** `~/.kreeya/config.json` (mode `0600`)
- **Repo config:** `<repo>/.kreeya/config.json` (monotonic merge; `rootServices` and `preferences.ui` are stripped unless the repo is approved via `/trust`)
- **Credentials:** Stored host-only in `~/.kreeya/auth.json` (mode `0600`, hidden from `nono` sandboxes) via the interactive API Key modal or `/login <provider> <token>`, or resolved from environment variables.

### Supported LLM Providers

| Provider | ID | Auth Env Var(s) | Live Model Discovery |
|---|---|---|---|
| **OpenRouter** | `openrouter` | `OPENROUTER_API_KEY` | `GET /models` |
| **OpenAI** | `openai` | `OPENAI_API_KEY` | `GET /models` |
| **Anthropic** | `anthropic` | `ANTHROPIC_API_KEY` | `GET /v1/models` |
| **Google (Gemini Studio)** | `google-studio` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | `GET /models` |
| **Google (Vertex AI)** | `google-vertex` | `GOOGLE_VERTEX_ACCESS_TOKEN`, `GOOGLE_CLOUD_ACCESS_TOKEN` (+ `GOOGLE_CLOUD_PROJECT`) | Vertex publisher models |
| **Amazon Bedrock** | `bedrock` | `AWS_BEARER_TOKEN_BEDROCK`, `BEDROCK_API_KEY` (+ `AWS_REGION`, default `us-east-1`) | `GET /foundation-models` (Converse API) |

Model selections write atomically to the **nearest `config.json`** by default (`<repo>/.kreeya/config.json` if present, otherwise `~/.kreeya/config.json`), configurable with `Ctrl+T` in the Model Picker.

---

## Slash Commands

| Command | Description |
|---|---|
| `/models` (or `/model [id]`) | Open searchable Model Picker (`Ctrl+M`) or set active model directly |
| `/sessions` | Open searchable dialog of recent sessions in nearest `.kreeya/sessions` |
| `/new` | Start a brand-new session in the current repository |
| `/resume <session-id>` | Resume a saved session by ID (restores transcript & worktree) |
| `/export [path]` | Export the current session transcript to Markdown (default `~/.kreeya/exports/<id>.md`) |
| `/settings` | Open interactive Settings Dialog (`Ctrl+,`) |
| `/theme [name\|list]` | Switch TUI theme live (`kreeya-dark`, `kreeya-light`, `high-contrast`, `nord`, `catppuccin-mocha`, `ansi-16`) |
| `/tokens [on\|off\|toggle]` | Toggle the below-prompt token & cost counter |
| `/thinking <off\|low\|medium\|high>` | Set reasoning/thinking effort level |
| `/classifier <status\|off\|shadow\|enforce>` | View or change safety classifier mode |
| `/skills [refresh]` | List active pinned skills and pending unapproved skills |
| `/approve <skill-id>` | Approve a pending skill with SHA-256 pin verification |
| `/diff` | Show uncommitted worktree diff (rendered in red `-` / green `+`) |
| `/undo [n]` | Restore previous turn git checkpoint |
| `/compact` | Summarize and compact session conversation context |
| `/cost` | Show session token and USD usage totals |
| `/status` | Show session ID, worktree path, config generation, circuit breaker, and usage |
| `/trust` | Trust the current repository in `~/.kreeya/trusted-repos.json` |
| `/cycle <verify> -- <task>` | Run the opt-in coder/reviewer workflow cycle |
| `/login <provider> <token>` / `/logout <provider>` | Store or remove a provider API key in `~/.kreeya/auth.json` |
| `/reload` | Hot-reload `~/.kreeya/config.json` via `ControlBus` |
| `/redraw` | Clear and fully redraw the terminal window (`Ctrl+L`) |
| `/help` / `/quit` | Show help or exit Kreeya cleanly |
| `!<command>` | Run a shell command directly through `ExecPolicy` + `nono` sandbox |

---

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Enter` | Submit prompt (queues if busy) or confirm modal selection |
| `Tab` | Accept highlighted auto-suggest completion (`/` commands or `@file`), cycle provider filter in Model Picker, or switch Settings tabs |
| `↑` / `↓` | Navigate auto-suggest list, modal rows, or prompt history |
| `PageUp` / `PageDown` or `Ctrl+U` / `Ctrl+D` | Scroll the transcript up/down while keeping focus in the prompt |
| `Ctrl+M` | Open searchable Model Picker (`/models`) |
| `Ctrl+,` | Open / close interactive Settings Dialog (`/settings`) |
| `Ctrl+O` | Toggle thinking blocks and full diffs live (and retroactively) |
| `Ctrl+L` | Clear and fully redraw the terminal window (`/redraw`) |
| `Ctrl+T` / `Ctrl+R` | Inside Model Picker: cycle target `config.json` scope / refresh live `/models` |
| `Ctrl+N` | Inside Sessions Dialog: start a new session |
| `y` / `s` / `n` | Allow Once / Allow Session / Deny in the Approval Modal |
| `Esc` | Interrupt active turn when busy; dismiss auto-suggest, close modals, or deny approval |
| `Ctrl+C` | Exit cleanly, restore main terminal screen, and print `kreeya --resume <SESSION_ID>` |

---

## Terminal Compatibility

| Capability | Status | Notes |
|---|---|---|
| **TTY + UTF-8 + ≥60×14** | Required | Below 60×14 displays a polite resize gate |
| **Truecolor / 256 / 16-color** | Supported | Built-in themes degrade cleanly; `--no-color`, `NO_COLOR=1`, and `TERM=dumb` switch to monochrome `ansi-16` |
| **Symbols + Color** | Accessible | Status indicators always pair symbols (`○`, `●`, `✓`, `✗`, `!`) with text |
| **Wide CJK & Emoji** | Supported | Grapheme-cluster display-width math prevents bar wrapping and alignment drift |
| **Arabic / Hebrew (RTL)** | Terminal-dependent | Logical text is never reversed or mutated; visual BiDi shaping relies on the terminal emulator (Kitty, Ghostty, WezTerm, iTerm2, Windows Terminal). Emulators without BiDi (e.g., Alacritty) render logical order |

## Troubleshooting

- **Glitched or corrupted screen after resize/output:** Press `Ctrl+L` or type `/redraw` to suspend, resume, resize, and repaint the entire terminal.
- **Terminal stuck after a hard crash (`kill -9`):** Run `reset` or `stty sane`.
- **Command blocked with `classifier unavailable (fail-closed)`:** Start `kreeya-classifier` or set `rootServices.classifierMode` to `"shadow"` or `"off"` in Settings (`Ctrl+,` → `3`).
- **Running latest changes after pulling/editing source:** Because `bin/kreeya` and `bin/kreeyad` run directly via `bun`, no build or reinstall is needed. If a standalone `kreeyad` is running in the background, restart it once (`pkill -f "packages/daemon/src/bin.ts" || true && kreeya`).

## Development & Testing

```bash
pnpm install
pnpm typecheck
pnpm test
```

Developer documentation lives in [docs/overall-structure.md](docs/overall-structure.md).
