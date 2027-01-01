# Getting Started

This guide takes you from a fresh clone to running `kreeya`, executing a kernel-confined shell command, approving a skill, and opening the OpenTUI interface.

## Bootstrapping your workstation

`kreeya` targets Linux and macOS. It requires `git`, `pnpm`, `bun` (for the `@opentui/core` terminal renderer), and the **`nono` capability-based OS sandbox** (`>= 0.74.0`) from [nono.sh](https://nono.sh):

- **Install `bun`:** `curl -fsSL https://bun.sh/install | bash` (then `export PATH="$HOME/.bun/bin:$PATH"`)
- **Install `nono` on Linux:** `curl -fsSL https://nono.sh/install.sh | sh` (then `export PATH="$HOME/.local/bin:$PATH"` if needed)
- **Install `nono` on macOS:** `brew install nono` (or `curl -fsSL https://nono.sh/install.sh | sh`)

> **Note:** `nono` is the OS-enforced capability sandbox at [nono.sh](https://nono.sh) — **not** the unrelated `nono-cli` package on npm. `bootstrap.sh` verifies that `nono` supports `nono run --block-net` and fails with install instructions if it is missing or the wrong binary is on `PATH`.

Run the one-line installer (which installs missing prerequisites, fetches Kreeya, runs `bootstrap.sh`, and offers an optional `web_search` setup defaulting to a local SearXNG Docker instance, or Brave/Tavily/Exa API keys):

```bash
curl -fsSL https://raw.githubusercontent.com/anuran-roy/kreeya/main/install.sh | sh
```

Or, from a clone, run the repository bootstrap script to install workspace dependencies, create `~/.kreeya/` with mode `0700`, write a default `~/.kreeya/config.json` in `shadow` classifier mode, and symlink `kreeya`, `kreeyad`, and `kreeya-classifier` onto your `PATH`:

```bash
./bootstrap.sh
which kreeya
```

> **Optional web tools:** Both `web_search` (default provider: `searxng` at `http://127.0.0.1:8888`) and `browse` (default backend: `camoufox`, with `patchright`, `clearcote`, `nodriver`, `cloakbrowser`, and `playwright` also supported) are opt-in in `~/.kreeya/config.json` (`tools.webSearch.enabled` / `tools.browse.enabled`) and only exposed in trusted workspaces. See [README.md](../README.md#tools) for per-backend install commands.

If `~/.local/bin` is not yet on your `PATH`, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile and open a new terminal.

## Connecting the safety classifier and control daemon

`kreeya` keeps control plane state, risk triage, and shell execution in separate OS processes. Both `kreeya` (embedded daemon mode) and `kreeyad` probe `rootServices.classifierSocket` (default `~/.kreeya/run/classifier.sock`) on startup. When no external classifier answers `{"op":"health"}` and `classifierMode` is not `"off"`, the daemon starts the built-in `HeuristicRiskScorer` on that socket and closes it on shutdown.

To run a local `llama-server` guard model instead of the built-in heuristic scorer, export `KREEYA_CLASSIFIER_URL` and `KREEYA_CLASSIFIER_MODEL` before launching `kreeya` or a standalone `kreeya-classifier`:

```bash
KREEYA_CLASSIFIER_URL=http://127.0.0.1:8787 \
KREEYA_CLASSIFIER_MODEL=local-guard \
KREEYA_CLASSIFIER_API_KEY="$TOKEN" \
kreeya-classifier
```

When a standalone `kreeya-classifier` or any custom UDS service already listens on `classifier.sock`, `kreeyad` detects the live health check and routes triage requests to it without starting the built-in scorer.

To run persistent background daemons in separate terminals:

```bash
# Terminal 1: standalone safety classifier on ~/.kreeya/run/classifier.sock
kreeya-classifier

# Terminal 2: Cordis control plane on ~/.kreeya/run/kreeyad.sock
kreeyad
```

If `kreeyad` is not running when you invoke `kreeya`, the CLI starts an embedded daemon (including the built-in classifier) and cleans up both sockets on exit.

## Launching the OpenTUI client

Inside any git repository, start the interactive OpenTUI client:

```bash
kreeya
```

`kreeya` creates a root session under `~/.kreeya/sessions/<session-id>/` and provisions a linked git worktree under `~/.kreeya/scratch/<session-id>/worktree/`. The OpenTUI layout stacks these regions vertically:

- **Top status strip:** Displays the session ID, sandbox badge (`nono:v<version>:net-allow` with the default registry allowlist, `net-off` when `allowDomains: []`, plus `mem:watchdog` when the host-side RSS watchdog is enforcing `memoryLimitMb` or `mem:unsupported` if neither cgroup v2 nor `ps` is available), active classifier mode, skill counts, and live busy state.
- **Tab bar:** A one-line strip of open session tabs with shortcut hints. Only shown when more than one tab is open (see [Working with multiple sessions (tabs)](#working-with-multiple-sessions-tabs)).
- **Transcript pane:** Streams interleaved thinking blocks (toggleable with `Ctrl+O`), markdown responses, each tool call as its own entry, and colored unified diffs from `edit_file` and `write_file`. Every entry carries a local `[HH:MM:SS]` stamp. Turn stamps off or on with `/timestamps [on|off|toggle]` or in Settings → Appearance. A resumed session shows the same entries and stamps it showed live.
- **Inline loader and auto-suggest popup:** Shows turn progress and completes slash commands, `@file` paths, and prompt history.
- **Prompt box:** Accepts prompts, `@file` mentions, `!cmd` shell requests, and host slash commands (`/settings`, `/models`, `/sessions`, `/agents`, `/btw`, `/apply`, `/undo`, `/compact`). `/btw <question>` opens a right-side panel that answers from the main chat transcript only; `Esc` closes it and `Ctrl+B` toggles focus between the panel and the main prompt.
- **Footer bar:** Shows the active model, toggleable token/USD counter, and keybinding hints.

Selecting text in the terminal copies it automatically to the system clipboard via OSC 52 and native OS clipboard tools. While `kreeya` is running, the terminal title is set to `kreeya`. Your previous title is restored on exit in terminals that support a title stack.

Other useful launch flags: `--theme <name>` overrides the TUI theme for that window, `--no-color` forces a monochrome fallback, `-v`/`--version` prints the version, and `-h`/`--help` lists all options. Run `/help` inside the TUI for the full slash-command list.

### Working with multiple sessions (tabs)

One `kreeya` window can hold several sessions side by side as tabs:

| Shortcut | Action |
|---|---|
| `Ctrl+T` | Open a new tab with a fresh session |
| `Alt+N` / `Alt+P` (or `Alt+]` / `Alt+[`) | Next / previous tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab, in terminals that report it (e.g. the kitty keyboard protocol) |
| `Alt+1` … `Alt+9` | Jump to tab N |
| `Alt+W` | Close the current tab |

Closing uses `Alt+W`, not `Ctrl+W`, because the prompt box uses `Ctrl+W` to delete the previous word.

- **Each tab is its own root session.** It has its own `kreeya/<session-id>` branch, worktree, and scratch directory. At most **9** tabs can be open at once, which limits disk usage and matches the `Alt+1..9` keys.
- **New tabs start from the window's launch branch.** Tabs opened with `Ctrl+T`, and sessions started with `/new`, are based on the branch the window was launched with (`--branch`, which is kept across `--resume`). They are not based on whichever session happens to be on screen.
- **State is per tab.** Each tab keeps its own transcript, unsent prompt draft, queued prompts, pending approvals and questions, and token usage. A turn keeps running in a background tab while you work in another. In the tab bar, `⋯` marks a busy tab and `!` marks a tab waiting on you (an approval or question).
- **Closing a tab is fail-closed.** It interrupts the tab's running turn, denies its pending approvals, and cancels its pending questions. The session is saved and can be reopened with `/sessions`. The last tab cannot be closed; use `/quit` to exit.
- `/new` and `/resume` replace the session in the current tab. Both refuse while that tab is running a turn: interrupt it with `Esc` or open a new tab instead.
- When an approval dialog appears, for its first 400 ms it ignores the `y`/`s`/`n` keys. That way, keystrokes meant for the prompt can't approve something by accident. `Esc` (deny) always works immediately.

For one-shot scripting or CI verification, pass `--prompt` (optionally with `--trust`, `--yes-in-sandbox`, and `--apply`):

```bash
kreeya --prompt "/status"
kreeya --prompt "Run tests and fix lint errors" --trust --yes-in-sandbox --apply
```

`--trust`, `--yes-in-sandbox`, and `--apply` are only valid with `--prompt`. `--trust` trusts the repo for that run only without writing to `~/.kreeya/trusted-repos.json`; `--yes-in-sandbox` skips interactive approval prompts while keeping `nono` confinement and `hardDeny` rules enforced; `/push` and `/approve` stay unavailable headlessly. Non-zero exit codes are returned on failed turns, refused work, or failed `/apply`.

A headless run has no one to answer an approval prompt, so a command that needs one fails closed (`[policy:no-approval-channel]`). To pre-approve command prefixes for the whole team, commit `.kreeya/allowlist.json` to the repository. Kreeya honours it only after the repository is trusted with `/trust` or `--trust`.

## Connecting a model on first run

Running a turn requires an API key from a supported LLM provider account (such as [OpenRouter](https://openrouter.ai/keys), [OpenAI](https://platform.openai.com/api-keys), [Anthropic](https://console.anthropic.com/settings/keys), or [Google AI Studio](https://aistudio.google.com/apikey)).

`bootstrap.sh` writes `preferences.model: "default"`, which names no model. Your first chat prompt opens the model picker (`/models`, `Ctrl+M`) and holds your prompt until you finish setup. If the chosen provider has no stored key, the key modal prints the provider's key URL, accepts your key, saves it to `~/.kreeya/auth.json` with mode `0600`, and runs your prompt. `~/.kreeya/auth.json` sits under `blockedPaths`, so sandboxed commands can't read it.

To store a key without the picker, use `/login` or export the provider's variable before launching. A key saved with `/login` takes precedence over the environment. Lines that start with `/login` never enter prompt history.

```text
/login openrouter <key>
```

```bash
export OPENROUTER_API_KEY=...   # also ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, AWS_BEARER_TOKEN_BEDROCK
```

`/model <provider>/<id>` switches models and saves the choice to `config.json`. To configure a model headlessly without opening the TUI, run:

```bash
kreeya --prompt "/model openai/gpt-4.1"
```

Headless `--prompt` runs use that saved model (or pass `--model <provider>/<id>` for a single run). A model id missing from Kreeya's catalog still works, but it gets a 128k context window and a 16,384-token output cap. A reasoning model can spend that whole cap thinking and end the turn without an edit. Set the model's published limits in `~/.kreeya/config.json`:

Every `config.json` written by Kreeya includes `"$schema": "https://raw.githubusercontent.com/anuran-roy/kreeya/main/schema/config.schema.json"` so editors validate and autocomplete the file. The schema source is [`schema/config.schema.json`](../schema/config.schema.json) (strict JSON using Draft 2020-12 `$comment` fields for maintainer notes). User and repository config files may be named `config.json` or `config.jsonc` and support JSONC `//` / `/* */` comments and trailing commas.

```json
{
  "$schema": "https://raw.githubusercontent.com/anuran-roy/kreeya/main/schema/config.schema.json",
  "rootServices": {
    "providers": {
      "openrouter": {
        "models": {
          "deepseek/deepseek-v4.1-flash-1214": { "contextWindow": 1048576, "maxOutputTokens": 393216 }
        }
      }
    }
  }
}
```

## Trusting a repository and running a confined shell command

New repositories start untrusted. Until you trust the repository, `kreeya` restricts the main agent and its sub-agents to read-only inspection and blocks file writes, edits, git commits, and shell commands.

1. Trust the current repository (recorded in `~/.kreeya/trusted-repos.json`):
   ```text
   /trust
   ```
2. Prefix a line with `!` in the prompt box to send a command through the four `ExecPolicyService` checks and then the `NonoCliSandbox`:
   ```text
   !git status --short
   ```

Because `bootstrap.sh` writes `rootServices.classifierMode: "shadow"` into the default config, `ExecPolicyService` queries `kreeya-classifier`, writes the verdict and latency to `~/.kreeya/sessions/<session-id>/events.jsonl`, and returns `ask`. `ApprovalBrokerService` opens an interactive approval modal in the TUI (`y` allow once, `s` allow session, `n`/`Esc` deny).

> **Note:** `shadow` is only the bootstrap default. If `~/.kreeya/config.json` is missing or does not set `classifierMode`, the schema default applies, which is `"enforce"`. Use `/classifier [off|shadow|enforce]` to view or switch the mode.

When `classifierMode` is `"enforce"` and the classifier returns `low` risk, `NonoCliSandbox` runs `nono run --profile <profile> --workdir <worktreeDir> --allow <scratchRoot>` with selective read-only git mounts (`~/.kreeya/git-views/<session-id>`, `objects`, `refs`, `packed-refs`, `HEAD`, and `worktrees/<name>` — hiding `<repo>/.git/config`), `/tmp` and skill directories (`.kreeya/skills`, `.agents/skills`) denied via the profile, package-registry `allowDomains` (or `--block-net` when `allowDomains: []`), and `pipefail` enabled inside the sandboxed shell.

In a trusted repository, the sandbox also grants read and execute access, never write, to the toolchains on the daemon's `PATH`. That covers prefixes such as `/usr/local/go`, `~/.cargo/bin`, and `~/.rustup`, the Go module and Cargo registry caches, and `/usr/include`. List any other read-only folders in `security.allowRead`. The model's system prompt states these rules, so it treats a `Permission denied` outside the worktree as a sandbox block, not a project bug. `go mod download` needs `proxy.golang.org` added to `allowDomains`, because the default list doesn't include it.

## Working with branches, commits, and host-owned `/push`

- Every root session gets its own host-created branch `kreeya/<session-id>` (empty branches with zero commits are deleted on cleanup/prune).
- Pass `--branch <name>` to base a session on another branch. If `<name>` is not the branch currently checked out in the main repo, the session starts untrusted even if the repo path is trusted; running `/trust` trusts only that session and its pinned base commit.
- Both `/commit [message]` and the model's `git_commit` tool share one host-side implementation using your configured git `user.name` and `user.email`, excluding `node_modules` and returning the commit hash and branch.
- Run `/push` to publish commits from the host. Without `--to`, Kreeya always asks which remote branch to push into: the `--branch` base (if the session was started with one) is listed first, then the session branch `kreeya/<session-id>`, then "Other…" for any branch name (validated with `git check-ref-format`). The session keeps committing on `kreeya/<session-id>` because git does not allow committing to a branch that is checked out in another worktree; `/push` then fast-forwards the remote branch you chose. Run `git pull` in your own checkout afterwards. `/push --to <branch>` skips the question. Either way, Kreeya previews the sanitized remote URL (credentials stripped), target branch, commits, changed files, and warnings for `.env`/key/credential or `.worktreeinclude` files, and requires interactive confirmation every time (never forced, refuses diverged remotes, never exposed as a model tool).

## Applying worktree changes and inspecting sub-agents

All edits stay isolated inside the session worktree until you apply them back to your main repository:

- Run `/diff` to inspect worktree changes, `/undo [n]` to restore a previous turn checkpoint (removing untracked files created after it), or `/apply` to merge tracked diffs (`git apply --3way`) and new untracked files into the main repository without reverting mid-session commits or overwriting conflicting files.
- Empty sessions (zero turns and zero recorded events) are pruned automatically when their last client detaches and when the daemon stops. To clean up saved empty sessions and their worktrees by hand, run `kreeya prune` from your shell or `/sessions prune` in the TUI. Add `--dry-run` to either one to list what would be removed without deleting anything.
- Run `/agents` at any time (including while a turn is busy) to list spawned sub-agents. Selecting a sub-agent opens a read-only live progress view with typing disabled; press `Esc` to interrupt a running sub-agent or return to the main session, or press `d` in the `/agents` list to clean up a finished sub-agent's worktree.

## Approving a repository skill

Skills discovered inside `.agents/skills/` or `.kreeya/skills/` never enter the model prompt until a human approves them over `kreeyad.sock`.

1. Scan for skills at a turn boundary:
   ```text
   /skills refresh
   ```
2. Inspect the listed `sha256` prefix and provenance source (`host-global`, `repo-locked`, `repo-committed`).
3. Approve the skill by ID (which previews the full `SKILL.md` and lists all other files in the skill folder before prompting you to confirm):
   ```text
   /approve <skill-id>
   ```

`kreeyad` re-hashes the entire canonical skill directory before storing the pin in `session.json` and appending a `skill_enabled` event to `events.jsonl`. Direct file-tool and shell access to `.kreeya/skills` and `.agents/skills` is blocked so `load_skill` is the only route, and `load_skill` returns `SKILL.md` and makes the skill's other files readable, read-only, for the rest of the session. If any file inside the skill directory changes later, `SessionSkillsService` revokes the skill on the next read.

## Running the verification suite

Run TypeScript typechecking and the full Vitest suite (unit, real `nono` confinement, classifier evaluation, and lifecycle tests):

```bash
pnpm typecheck
pnpm test
```
