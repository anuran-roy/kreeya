# Getting Started

This guide takes you from a fresh clone to running `kreeya`, executing a kernel-confined shell command, approving a skill, and opening the OpenTUI interface.

## Bootstrapping your workstation

`kreeya` targets Linux and macOS. It requires `git`, `pnpm`, `bun` (for the `@opentui/core` terminal renderer), and the **`nono` capability-based OS sandbox** (`>= 0.74.0`) from [nono.sh](https://nono.sh) (install via `brew install nono` on macOS/Linuxbrew or from [nono.sh](https://nono.sh)).

> **Note:** `nono` is the OS-enforced capability sandbox at [nono.sh](https://nono.sh) — **not** the unrelated `nono-cli` package on npm. `bootstrap.sh` verifies that `nono` supports `nono run --block-net` and fails with install instructions if it is missing or the wrong binary is on `PATH`.

Run the repository bootstrap script to install workspace dependencies, create `~/.kreeya/` with mode `0700`, write a default `~/.kreeya/config.json` in `shadow` classifier mode, and symlink `kreeya`, `kreeyad`, and `kreeya-classifier` onto your `PATH`:

```bash
./bootstrap.sh
which kreeya
```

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

`kreeya` creates a root session under `~/.kreeya/sessions/<session-id>/` and provisions a linked git worktree under `~/.kreeya/scratch/<session-id>/worktree/`. The OpenTUI layout stacks five regions vertically:

- **Top status strip:** Displays the session ID, network boundary (`nono:block-net`), active classifier mode, skill counts, and live busy state.
- **Transcript pane:** Streams interleaved thinking blocks (toggleable with `Ctrl+O`), markdown responses, and colored unified diffs from `edit_file` and `write_file`.
- **Inline loader and auto-suggest popup:** Shows turn progress and completes slash commands, `@file` paths, and prompt history.
- **Prompt box:** Accepts prompts, `@file` mentions, `!cmd` shell requests, and host slash commands (`/settings`, `/models`, `/sessions`, `/agents`, `/apply`, `/undo`, `/compact`).
- **Footer bar:** Shows the active model, toggleable token/USD counter, and keybinding hints.

Selecting text in the terminal copies it automatically to the system clipboard via OSC 52 and native OS clipboard tools.

For one-shot scripting or CI verification, pass `--prompt` (optionally with `--trust`, `--yes-in-sandbox`, and `--apply`):

```bash
kreeya --prompt "/status"
kreeya --prompt "Run tests and fix lint errors" --trust --yes-in-sandbox --apply
```

`--trust`, `--yes-in-sandbox`, and `--apply` are only valid with `--prompt`. `--trust` trusts the repo for that run only without writing to `~/.kreeya/trusted-repos.json`; `--yes-in-sandbox` skips interactive approval prompts while keeping `nono` confinement and `hardDeny` rules enforced; `/push` and `/approve` stay unavailable headlessly. Non-zero exit codes are returned on failed turns, refused work, or failed `/apply`.

## Trusting a repository and running a confined shell command

New repositories start untrusted. Until you trust the repository, `kreeya` restricts the main agent and its sub-agents to read-only inspection and blocks file writes, edits, git commits, and shell commands.

1. Trust the current repository (recorded in `~/.kreeya/trusted-repos.json`):
   ```text
   /trust
   ```
2. Prefix a line with `!` in the prompt box to send a command through the 5-stage `ExecPolicyService` gate and `NonoCliSandbox`:
   ```text
   !git status --short
   ```

Because `bootstrap.sh` defaults `rootServices.classifierMode` to `"shadow"`, `ExecPolicyService` queries `kreeya-classifier`, writes the verdict and latency to `~/.kreeya/sessions/<session-id>/events.jsonl`, and returns `ask`. `ApprovalBrokerService` opens an interactive approval modal in the TUI (`y` allow once, `s` allow session, `n`/`Esc` deny).

When `classifierMode` is `"enforce"` and the classifier returns `low` risk, `NonoCliSandbox` runs `nono run --profile <profile> --workdir <worktreeDir> --allow <scratchRoot>` with selective read-only git mounts (`~/.kreeya/git-views/<session-id>`, `objects`, `refs`, `packed-refs`, `HEAD`, and `worktrees/<name>` — hiding `<repo>/.git/config`), `/tmp` and skill directories (`.kreeya/skills`, `.agents/skills`) denied via the profile, package-registry `allowDomains` (or `--block-net` when `allowDomains: []`), and `pipefail` enabled inside the sandboxed shell.

## Working with branches, commits, and host-owned `/push`

- Every root session gets its own host-created branch `kreeya/<session-id>` (empty branches with zero commits are deleted on cleanup/prune).
- Pass `--branch <name>` to base a session on another branch. If `<name>` is not the branch currently checked out in the main repo, the session starts untrusted even if the repo path is trusted; running `/trust` trusts only that session and its pinned base commit.
- Both `/commit [message]` and the model's `git_commit` tool share one host-side implementation using your configured git `user.name` and `user.email`, excluding `node_modules` and returning the commit hash and branch.
- Run `/push [--to <branch>]` to publish commits from the host. Kreeya previews the sanitized remote URL (credentials stripped), target branch, commits, changed files, and warnings for `.env`/key/credential or `.worktreeinclude` files, and requires interactive confirmation every time (never forced, refuses diverged remotes, never exposed as a model tool).

## Applying worktree changes and inspecting sub-agents

All edits stay isolated inside the session worktree until you apply them back to your main repository:

- Run `/diff` to inspect worktree changes, `/undo [n]` to restore a previous turn checkpoint (removing untracked files created after it), or `/apply` to merge tracked diffs (`git apply --3way`) and new untracked files into the main repository without reverting mid-session commits or overwriting conflicting files.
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

`kreeyad` re-hashes the entire canonical skill directory before storing the pin in `session.json` and appending a `skill_enabled` event to `events.jsonl`. Direct file-tool and shell access to `.kreeya/skills` and `.agents/skills` is blocked so `load_skill` is the only route, and only `SKILL.md` is loaded (both you and the model are told how many extra files are withheld). If any file inside the skill directory changes later, `SessionSkillsService` revokes the skill on the next read.

## Running the verification suite

Run TypeScript typechecking and the full Vitest suite (unit, real `nono` confinement, classifier evaluation, and lifecycle tests):

```bash
pnpm typecheck
pnpm test
```
