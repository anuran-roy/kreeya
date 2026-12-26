# kreeya

A local-first agent harness for Linux and macOS that separates plugin lifecycle (`kreeyad` on Cordis), stateless command risk triage (`kreeya-classifier`), kernel-enforced shell sandboxing (`nono`), and an interactive OpenTUI (`@opentui/core`) client.

```text
+------------------------------------------------------------------------------+
| kreeya · ○ ready · sess_4a1c                     nono:net-off · cls:enforce  |
+------------------------------------------------------------------------------+
|                                                                              |
|  kreeya — local-first confined agent harness                                 |
|                                                                              |
|  Session   sess_4a1c                                                         |
|  Model     openrouter/anthropic/claude-sonnet-4                              |
|                                                                              |
|  +------------------------------------------------------------------------+  |
|  | ▸ /settings               Open interactive settings dialog (Ctrl+,)    |  |
|  |   /theme                  Switch TUI theme live (/theme <name>)        |  |
|  +------------------------------------------------------------------------+  |
|  +------------------------------------------------------------------------+  |
|  | /se█                                                                   |  |
|  +------------------------------------------------------------------------+  |
| model: openrouter/anthropic/claude-sonnet-4 · tokens: 1.2k in / 340 out     |
+------------------------------------------------------------------------------+
```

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
