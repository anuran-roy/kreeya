# Developer Workflow: Coding Harness vs. Kreeya

This page compares how a developer usually works with a mainstream coding harness (Claude Code, Codex CLI, Cursor Agent, OpenCode, and friends) against how the same work happens in Kreeya. It is written for developers who already know the "agent in my repo" workflow and want to understand **what changes, why it changes, and which habits to unlearn**.

If you only read one section, read [The five principles](#the-five-principles). Everything else is those principles applied to a normal day of work.

---

## TL;DR

| | Typical coding harness | Kreeya |
|---|---|---|
| **Where the agent edits** | Your working tree, in place | A linked git worktree under `~/.kreeya/scratch/<session-id>/worktree` |
| **What the agent can touch** | Anything your user account can | Only the worktree + scratch root, enforced by the kernel (`nono`) |
| **When the agent may write** | Immediately | Only after you explicitly `/trust` the repo |
| **Shell commands** | Run directly on your machine | Run inside a `nono` sandbox, gated by `ExecPolicy` + a risk classifier |
| **Network** | Whatever the process can reach | Package registries only by default; `--block-net` when `allowDomains: []` |
| **Sub-agents** | Share your checkout, race with each other | `readonly` (parent worktree mounted read-only) or `isolated-write` (own worktree) |
| **Getting changes back** | Already there | Explicit `/apply` (to your checkout) or `/push` (to a remote) |
| **Undo** | `git checkout` / hope | `/undo [n]` per-turn checkpoints, plus `/diff` before you commit to anything |
| **Skills / plugins** | Auto-discovered and loaded | Must be approved by a human with a SHA-256 pin |
| **Publishing** | `git push` from the agent | Host-owned `/push`, interactive approval every time, never a model tool |

The one-sentence version: **a normal harness lets the model act on your repo and asks for forgiveness; Kreeya makes the model act on a disposable copy and asks for permission.**

---

## The five principles

### 1. Worktrees, not in-place edits

A mainstream harness opens your repository and edits files where you stand. That is convenient, and it is also why a stray `rm`, a bad refactor, or a hallucinated path can damage work you never asked it to touch — including *other* projects you happened to reference in the prompt.

Kreeya never edits your checkout. Every root session is provisioned on its own host-created branch (`kreeya/<session-id>`) in a linked git worktree:

```text
~/.kreeya/scratch/<session-id>/
├── worktree/   # the only directory the model can write to
├── tmp/        # $TMPDIR inside the sandbox
└── cache/      # package-manager caches
```

Consequences you will actually feel:

- **Your IDE, file watchers, and dev server do not see Kreeya's edits.** They live in the worktree until you run `/apply`. This is the single biggest workflow change.
- **Your main checkout is never a race.** If you edit the same lines while a session is running, `/apply` refuses atomically instead of overwriting you; you reconcile by hand.
- **`/apply` is diff-based, not HEAD-based.** It diffs the worktree against the session's starting `baseSha`, so commits you make on `main` mid-session are never reverted. Tracked changes go in via `git apply --3way`; new untracked files are copied in only when they do not collide.
- **Ignored files need `.worktreeinclude`.** Worktrees only contain tracked files, so `.env`, `.npmrc`, and friends are absent unless listed in a `.worktreeinclude` at the repo root. Root/monorepo `node_modules` are symlinked and mounted read-only; installing packages inside a session writes only to the session's own worktree and cache.
- **Empty sessions clean themselves up.** Zero-turn, zero-event sessions are pruned when the last client detaches and on daemon stop; `kreeya prune [--dry-run]` and `/sessions prune` do it by hand.

### 2. Read-only by default, write only after trust

In most harnesses the model has write access the moment you launch it. Kreeya inverts that: **every repository starts untrusted**, and trust is a deliberate act.

Until you run `/trust`:

- `write_file`, `edit_file`, `git_commit`, `run_shell`, and `apply_subagent_changes` are **not even present** in the model's tool list — they are omitted, not merely refused.
- Direct `!cmd` shell requests return `[untrusted-workspace]`.
- `spawn_subagent` silently downgrades to `readonly`.
- The model can still `read_file`, `glob_files`, `grep_files`, `git_status`, and `git_diff` — inspection is always allowed.

Trust is fail-closed (`isRepoTrusted === true`, missing means untrusted) and it propagates: every sub-agent runner receives the parent's trust flag explicitly, so an untrusted repo cannot be laundered by spawning a child. Basing a session on a branch other than the one checked out (`--branch <name>`) starts untrusted even if the repo path is trusted, and `/trust` then pins trust to that session and its base commit.

Read-only is also a first-class *mode*, not just a startup state. `readonly` sub-agents mount the parent worktree read-only (`--read` instead of `--allow-cwd` in `nono`) and have mutating tools stripped from their service. That is how reviewers can look at a diff without being able to "helpfully" fix it.

### 3. The sandbox is the only way to run a shell

A normal harness runs `bash` as you. Kreeya runs every shell command through a five-stage gate: four policy checks, then the run itself inside a kernel-enforced `nono` sandbox:

1. **Synchronous gate** — a latched breaker returns `deny` immediately.
2. **Static rules** — `security.hardDeny` denies, `security.askCheckpoints` asks.
3. **Circuit breaker** — 3 consecutive blocks or 20 session blocks trips to `ask`.
4. **Classifier** — a stateless `kreeya-classifier` daemon scores the command with the sandbox envelope attached (`off` / `shadow` / `enforce`).
5. **`nono`** — Landlock + seccomp + cgroup v2 on Linux, Seatbelt on macOS.

What the sandbox actually enforces:

- **Write scope:** the worktree and scratch root only. A shell command that tries to overwrite a file outside them exits non-zero and leaves the target untouched.
- **`/tmp` is not writable** — `$TMPDIR` is redirected to `scratchRoot/tmp`.
- **Skill directories are denied at the kernel level** — `load_skill` is the only route to an approved skill.
- **Git is read-only and credential-free.** Kreeya builds a host-owned git view (`~/.kreeya/git-views/<session-id>`) with a clean `config` containing no remotes, URLs, or tokens, and mounts only `objects`, `refs`, `packed-refs`, `HEAD`, and this session's `worktrees/<name>`. `git status`, `git diff`, and `git log` work; `git push` and `.git/config` reads do not.
- **Network is allowlisted.** `security.allowDomains` defaults to package registries; set it to `[]` for strict `--block-net`. Arbitrary HTTP fails unless you allowlist the domain.
- **Process trees are reaped.** Every child spawns detached in its own process group, so timeouts, `Esc`, and session teardown `SIGKILL` the whole tree.

The practical cost: long, exotic commands (`aws sts get-caller-identity`, ad-hoc `curl`, inline `python -c`) are either blocked or require approval. That is the trade. You can loosen it by [changing the classifier](./diving-deeper/design/gating-commands-with-exec-policy-and-classifier.md) or allowlisting domains — but the kernel boundary stays.

### 4. Host-owned git: the model never holds the keys

In a normal harness the agent runs `git commit` and `git push` with your credentials. Kreeya splits git into two halves:

- **Model-side git is read-only.** Inside the sandbox, git can inspect history but cannot write refs or read your remote config.
- **Host-side git is pinned and hardened.** `CheckpointManager`, `SessionToolsService`, `/apply`, and `apply_subagent_changes` all run through `runHardenedWorktreeGit(worktreeGitDir, worktreePath, args)` with `--git-dir`/`--work-tree` pointing *outside* the model-writable worktree, plus `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.attributesFile=/dev/null`, `protocol.ext.allow=never`, and `GIT_CONFIG_NOSYSTEM=1`. Rewriting `.git` or `.gitattributes` inside the worktree cannot redirect git or trigger a malicious `filter.clean`.
- **Control files are unwritable.** `write_file` and `edit_file` reject `.git`, `.git/*`, `.gitattributes`, and `.gitmodules` before touching disk.
- **Publishing is a human command.** `/push` is host-owned, previews the sanitized remote URL, target branch, commits, changed files, and warnings for `.env`/key/credential or `.worktreeinclude` files, and requires interactive confirmation **every time**. It is never exposed as a model tool, refuses diverged remotes, and is unavailable headlessly.

### 5. Everything is reversible, and reversibility is explicit

A harness gives you `git` and hope. Kreeya gives you three distinct verbs, and it matters which one you reach for:

| Verb | What it does | When to use it |
|---|---|---|
| `/diff` | Shows worktree changes vs. the session base | Before you decide anything |
| `/undo [n]` | Restores a per-turn checkpoint, removing untracked files created after it | The model went sideways |
| `/apply` | Merges tracked diffs + new untracked files into your main checkout | You are happy and want it in your repo |
| `/commit [msg]` | Commits to the session branch `kreeya/<session-id>` | You want history before applying |
| `/push [--to <branch>]` | Fast-forwards a remote branch from the host, with approval | You are ready to publish |

Note the ordering: **`/apply` is not `/push`.** `/apply` moves changes into your checkout so your IDE and tests can see them; `/push` publishes commits to a remote. Neither happens automatically, and neither is available to the model.

---

## A day in the life, side by side

### Setup

**Typical harness**

```bash
cd ~/code/my-app
claude            # or codex, opencode, cursor-agent, ...
```

The agent is now live in your checkout with your permissions.

**Kreeya**

```bash
cd ~/code/my-app
kreeya            # provisions ~/.kreeya/scratch/<session-id>/worktree on kreeya/<session-id>
```

The session starts **untrusted**. You get a read-only assistant until you type `/trust`. If you want to work off a different branch, `kreeya --branch feature/my-branch` — and note that this starts untrusted even if the repo is already trusted, because the base commit is different.

### Asking for a change

**Typical harness**

> "Refactor the auth middleware to use the new token store."

The model edits `src/auth/middleware.ts` in place. Your editor shows the change immediately; your dev server hot-reloads; your tests run against it.

**Kreeya**

> "Refactor the auth middleware to use the new token store."

The model edits `~/.kreeya/scratch/<session-id>/worktree/src/auth/middleware.ts`. **Your editor shows nothing.** Your dev server is still running the old code. This is expected — the change is isolated until you bring it back.

To see it:

```text
/diff
```

To bring it into your checkout:

```text
/apply
```

Now your IDE, watchers, and dev server pick it up. If you had edited the same lines in the meantime, `/apply` refuses rather than clobbering you.

### Running tests and builds

**Typical harness**

The agent runs `pnpm test` directly. It can also run `curl`, `docker`, `aws`, or anything else on your `PATH`.

**Kreeya**

The agent runs `pnpm test` through `ExecPolicy` and inside `nono`. It works, because package registries are allowlisted and the worktree is writable. What does *not* work without extra setup:

- `curl https://api.example.com` — blocked unless you add the domain to `security.allowDomains`.
- `docker`, `kubectl`, `aws` — likely blocked by the sandbox or flagged `high` risk by the classifier.
- `python -c "..."`, `node -e "..."` — flagged as `obfuscated_exec` by the built-in heuristic scorer.
- `rm -rf <anything>` — flagged as `destructive_local`.

When the classifier returns `ask` (always, in `shadow` mode), an approval modal appears in the TUI: `y` allow once, `s` allow session, `n`/`Esc` deny. The modal ignores `y`/`s`/`n` for its first 400 ms so a stray keystroke cannot approve something.

### Delegating to sub-agents

**Typical harness**

Sub-agents (if any) share your checkout. Two of them editing the same file is a race you find out about later.

**Kreeya**

Two explicit modes, and two concurrent sessions never write to the same directory:

- **`readonly`** — mounts the parent worktree read-only and strips `edit`, `writeFile`, `gitSnapshotCommit`, and `gitCommit`. Use it for review, audit, and research.
- **`isolated-write`** — provisions its own linked worktree under `~/.kreeya/scratch/<child-id>/worktree/`, retained by default until you clean it up.

The main agent drives them with four tools: `spawn_subagent`, `message_subagent` (resumes the child in its retained worktree with its history), `apply_subagent_changes` (merges the child's diff into the *parent session's* worktree, gated on `/trust`), and `cleanup_subagent`. Recursion is bounded (`maxSubagentDepth` default 1, `maxConcurrentSubagents` default 3), and every high-risk block rolls up to the root session's 20-block breaker — spawning fresh children cannot reset it.

Inspect them with `/agents`: a read-only live progress view, `Esc` to interrupt or return, `d` to clean up a finished child's worktree.

### Review cycles

**Typical harness**

You ask the model to review its own diff, or you read it yourself.

**Kreeya**

`/cycle <verify> -- <task>` runs the opt-in coder/reviewer loop, with five rules that make the review meaningful:

1. The reviewer gets the diff wrapped in `<candidate_diff trust="untrusted">` and **zero** coder reasoning trace.
2. The coder's tree is frozen to an immutable ref `refs/kreeya/sessions/<coder-id>/round-<n>` before review.
3. `verifyCommand` runs inside `nono` **before** any reviewer tokens are spent; a non-zero exit bounces the log straight back to the coder.
4. Any `blocker` or `major` finding triggers another round even if the reviewer said `approve`.
5. Round 2+ reuses the coder's warm worktree (build caches survive) but spawns a **fresh** `readonly` reviewer at `temperature: 0.1`.

### Committing and publishing

**Typical harness**

The agent runs `git add -A && git commit -m "..." && git push`. Done.

**Kreeya**

- `/commit [message]` commits to the session branch `kreeya/<session-id>` using your configured git identity, excluding `node_modules`. The model's `git_commit` tool shares the same host-side implementation.
- `/push` publishes from the host. Without `--to`, Kreeya **always asks** which remote branch to push into: the `--branch` base first, then `kreeya/<session-id>`, then "Other…". The session keeps committing on `kreeya/<session-id>` because git will not let you commit to a branch checked out in another worktree; `/push` fast-forwards the remote branch you chose. Run `git pull` in your own checkout afterwards.
- `/push` is refused headlessly and is never a model tool.

### Undoing a bad turn

**Typical harness**

`git checkout -- .`, `git stash`, or `git reset --hard` — and hope you did not lose unrelated work.

**Kreeya**

```text
/undo 1
```

Restores the previous turn checkpoint and removes untracked files created after it. Because the worktree is disposable and the checkpoints are host-owned, this cannot reach your main checkout.

### Cleaning up

**Typical harness**

Nothing to clean up — the agent worked in your repo.

**Kreeya**

- Closing a tab is fail-closed: it interrupts the running turn, denies pending approvals, cancels pending questions, and saves the session for `/sessions`.
- Empty sessions (0 turns, 0 events) are pruned automatically on client detach and daemon stop.
- `kreeya prune [--dry-run]` or `/sessions prune [--dry-run]` removes saved empty sessions and their worktrees by hand.
- Empty session branches with zero commits are deleted on cleanup/prune.

---

## Habits to unlearn

| If you are used to… | In Kreeya, do this instead |
|---|---|
| "The agent edits my files, I watch the diff in my editor" | `/diff` in the TUI, then `/apply` when you are happy |
| "The agent can run anything I can" | Expect `ask`/`deny` on network, cloud CLIs, and inline interpreters; allowlist domains or change the classifier if you need more |
| "The agent pushes when it is done" | `/commit` then `/push` yourself; `/push` always asks |
| "Sub-agents share my checkout" | Pick `readonly` for review, `isolated-write` for parallel edits, and merge with `apply_subagent_changes` |
| "Skills just load" | `/skills refresh`, inspect the SHA-256 prefix, then `/approve <skill-id>` |
| "`git checkout` is my undo" | `/undo [n]` for turn-level rollback; `/apply` is the only path into your checkout |
| "`.env` is just there" | Add it to `.worktreeinclude` at the repo root |
| "I can reference another project in the prompt" | You can read it, but the sandbox will not let the model write outside the worktree — by design |

---

## What Kreeya deliberately does not do

- **No in-place edits.** There is no mode that lets the model write directly to your main checkout.
- **No auto-push.** Publishing is always a human `/push` with a preview and confirmation.
- **No auto-downloaded skills.** Skills cannot fetch and run other skills; approval is per-skill and hash-pinned, and any later change to a skill file revokes it.
- **No arbitrary network.** Outbound access is allowlisted, and `nono --allow-domain` uses CONNECT tunneling without L7 method filtering — so "download-only" is not a guarantee.
- **No Windows.** Linux (kernel 5.13+, Landlock + seccomp + cgroup v2) and macOS (Seatbelt) only.
- **No multi-tenant cloud isolation.** `nono` is built for local workstations.
- **No MCP yet.** `rootServices.mcpServers` is reserved in the schema but not wired.

---

## Where to go next

- [Getting Started](./getting-started.md) — bootstrap, trust a repo, run a confined command, approve a skill, open the TUI.
- [Confining shell commands with nono](./diving-deeper/design/confining-shell-commands-with-nono.md) — the git view, `/tmp` denial, `pipefail`, and process reaping in detail.
- [Gating commands with ExecPolicy and the safety classifier](./diving-deeper/design/gating-commands-with-exec-policy-and-classifier.md) — the four policy checks before the `nono` run, `shadow` vs `enforce`, and how to bring your own classifier.
- [Spawning sub-agents and running review cycles](./diving-deeper/design/spawning-subagents-and-running-review-cycles.md) — `readonly` vs `isolated-write`, change merging, and the five review rules.
- [Sub-Agent, Review Workflow, Daemon, and CLI](./reference/subagent-workflow-daemon-and-cli.md) — full CLI flag list, slash-command table, and tab shortcuts.
