# Kreeya - Claude Code with trust issues.

> **I DO NOT trust Claude Code!**
>
>   ~ Pretty much every engineer now.

Joke's on you - I never trusted Claude Code with important projects in the first place 🙃.

But the DX of Claude Code ~~was~~ is good, and I mean like **G.O.O.D**. So I wondered: why not take the best parts of Claude Code, merge it with a banger TUI like OpenCode, and try to build something?

And that's how Kreeya came.

## What Kreeya is

A local-first agent harness for Linux and macOS that separates plugin lifecycle, stateless command risk triage, kernel-enforced shell sandboxing, and an interactive client.

AND ALL OF THIS IS HACKABLE - YOU CAN TRULY MAKE KREEYA YOUR OWN, unlike things by Closed AI 😉

## What Kreeya solves
### TRUST ISSUES

I have had enough of AI agents or swarms, or whatever you call it, messing up code at unintended places. For example, if I just referenced a project from another directory, it edited that project as well without my permission. That was a strict dealbreaker for me for trying out autonomous agentic coding for long-horizon tasks.

**Kreeya is built to deterministically prevent such scenarios.**

## What makes Kreeya different
Kreeya has some interesting features, which makes it different from both Claude Code and OpenCode.

- **Sandbox as the default and ONLY choice** - Yes, sandboxes are the default choice, and you don't have any other choice other than this. Kreeya is supposed to be opinionated, and sandboxes are the first and the foremost thing, in my opinion, for secure development without disrupting anything else. Kreeya uses local sandboxing as the only choice. **No arbitrary access to external folders other than your current Kreeya workspace.**

- **Deterministic Rollback** - Yes, I took inspiration from the deepseek harness here. The backbone of Kreeya is Cordis, allowing for deterministic rollbacks of code (yes, I am looking at you, Antigravity 🙄).

- **Safety classifier model** - A model sits between the shell commands and the instructions to issue them. You know, can't trust a model to not do `rm -rf /` 🥸. You can bring your own classfication models too (unlike some mis-anthropists 😎).

## Requirements

- **OS:** Linux (canonical strict: kernel 5.13+, Landlock + seccomp + cgroup v2) or macOS 10.15+ (Seatbelt parity). Windows is not supported.
- **Runtime:** `bun` (for `@opentui/core`), `pnpm` >= 10, `git`, and `nono` (`nono-cli >= 0.84.0` recommended).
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

# Non-interactive one-shot mode (script- and pipe-friendly)
kreeya --prompt "/status"
kreeya --help
kreeya --version
```

If `kreeyad` is not already running, `kreeya` starts an embedded daemon for the session and cleans up on exit. When `stdout` is not a TTY (e.g., piped in CI), `kreeya` prints plain status output instead of entering fullscreen.

## Configuration

- **Global config:** `~/.kreeya/config.json` (mode `0600`)
- **Repo config:** `<repo>/.kreeya/config.json` (monotonic merge; `rootServices` and `preferences.ui` are stripped unless the repo is approved via `/trust`)
- **Credentials:** Stored host-only in `~/.kreeya/auth.json` (mode `0600`) via `/login <provider> <token>` or resolved from environment variables (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_VERTEX_ACCESS_TOKEN`).

Supported model providers in **Settings → `2:Models`** (`Ctrl+,` → `2`):
- OpenRouter (`openrouter`)
- OpenAI (`openai`)
- Anthropic (`anthropic`)
- Google Gemini Studio (`google-studio`)
- Google Vertex AI (`google-vertex`)

Model selections write atomically to the **nearest `config.json`** by default (`<repo>/.kreeya/config.json` if present, otherwise `~/.kreeya/config.json`).

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Enter` | Submit prompt or confirm selection in Settings |
| `Tab` | Accept highlighted auto-suggest completion (or switch tabs in Settings) |
| `↑` / `↓` | Navigate auto-suggest list, Settings rows, or prompt history |
| `←` / `→` | Cycle theme preview, provider, model, or target `config.json` scope in Settings |
| `Ctrl+,` | Open / close interactive Settings Dialog (`/settings`) |
| `Ctrl+L` | Clear and fully redraw the terminal window (`/redraw`) |
| `y` / `s` / `n` | Allow Once / Allow Session / Deny in the Approval Modal |
| `Esc` | Dismiss auto-suggest, revert theme preview & close Settings, or deny approval |
| `Ctrl+C` | Exit cleanly and restore terminal state |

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

## Development & Testing

```bash
pnpm install
pnpm typecheck
pnpm test
```

Developer documentation lives in [docs/overall-structure.md](docs/overall-structure.md).
