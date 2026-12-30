# Tracing kreeya's trust boundaries

## Intent

This page is the security model in one place. It names what Kreeya protects, what it treats as hostile, where each boundary is enforced, and what it doesn't cover. The mechanisms each have their own page. This one shows how they fit together, so an auditor can check one claim at a time.

**Protected assets:**

- provider API keys in `~/.kreeya/auth.json`;
- host credentials: `~/.ssh`, `~/.aws`, `~/.gnupg`, and git credentials or hooks in `<repo>/.git/config`;
- your main checkout and its branches;
- git remotes;
- Kreeya's own state under `~/.kreeya`: config, keys, and other sessions.

**Untrusted inputs:**

- everything the model produces: tool calls, shell commands, file edits;
- repository content the model reads, including `AGENTS.md`, skills, and config committed to the repo;
- sub-agent diffs, which the review cycle hands the reviewer as untrusted.

You, at the TUI, are trusted. The host user account is trusted.

## Design decisions

### Splitting the harness into three processes

`kreeyad` holds the keys, the config, and the session state. `kreeya-classifier` scores command risk. `nono` children run shell commands. They talk over Unix sockets in `~/.kreeya/run/` with mode `0600`. `kreeyad` itself is never sandboxed, so it can reach the provider API and write session state, but it never runs model-written code. Every model command crosses into a `nono` child first. See [Confining shell commands with nono](./design/confining-shell-commands-with-nono.md).

### Granting access from an allow-list

The sandbox starts from nothing and grants paths. Writes reach the session worktree and the scratch `HOME`. Reads reach system libraries from the base `nono` profile, a read-only git view, and, in trusted workspaces, toolchains. `~/.ssh`, `/tmp`, and `~/.kreeya` outside the session's own scratch and git view are unreadable because nothing grants them. `security.blockedPaths` doesn't enforce anything in the sandbox. It is sent to the classifier as `denyPaths`, so commands naming those paths score as riskier. Network access follows the same rule: only `security.allowDomains`, or nothing.

### Gating every capability on trust

A new repository is untrusted. Untrusted sessions, and their sub-agents, get read-only file tools and no shell. Trust is recorded per repository in `~/.kreeya/trusted-repos.json` with `/trust`, or granted for one headless run with `--trust`. A session started with `--branch` on a branch other than the one checked out starts untrusted, because its content hasn't been reviewed.

Trust unlocks:

- the shell, inside `nono`;
- edits in the worktree;
- read-only access to toolchains on `PATH` and `security.allowRead`;
- a committed `.kreeya/allowlist.json`;
- repository config fields that are stripped while untrusted.

### Letting repository config only tighten

Config merges from global to repository, and the repository layer can only narrow access. `allowDomains`, `allowRead`, and `allowedPlugins` are intersected with the parent's list. `hardDeny`, `askCheckpoints`, and `blockedPaths` are combined. Timeouts, memory, output caps, and block limits take the lower value. A malicious repository can't open the network, add read paths, or raise limits by committing a config file. See [Merging configuration and propagating control signals](./design/merging-config-and-propagating-control-signals.md).

### Approving commands before they run

Every shell command passes `ExecPolicyService` before it reaches `nono`. `hardDeny` rules refuse, `askCheckpoints` force a prompt, and the classifier scores the rest against the sandbox envelope. A `y`/`s`/`n` dialog, which ignores keys for its first 400 ms, records your answer. Headless runs have no one to ask, so they fail closed unless the command is pre-approved. After repeated blocks, a circuit breaker sends every command to a prompt, even ones the classifier scores low-risk. See [Gating commands with ExecPolicy and the safety classifier](./design/gating-commands-with-exec-policy-and-classifier.md).

### Keeping skills behind a human approval

Skills are instructions the model follows, so a repository could use them to inject a prompt. A skill enters the prompt only after you `/approve` it, which pins a SHA-256 of the whole skill directory. Every read re-hashes the directory and revokes the skill if anything changed. Skill directories are kept out of the worktree, and the sandbox refuses all commands while one is reachable. See [Isolating skills and project instructions](./design/isolating-skills-and-project-instructions.md).

### Keeping git and remotes host-owned

The model works in its own worktree on `kreeya/<session-id>`. Commits run on the host with hardened git, and the sandbox sees a git view without `.git/config`. Changes reach your checkout only through `/apply`. They reach a remote only through `/push`, which previews the commits and asks you every time, and which is never a model tool.

## Known limits

- **Allowed domains are tunnels, not filters.** `nono --allow-domain` uses CONNECT without HTTP method filtering. Any allowed domain can receive data as well as serve it. A model with shell access can upload worktree content to an allowed registry.
- **Toolchains are readable in trusted workspaces.** Anything under a toolchain prefix or `security.allowRead`, including package caches, is visible to model commands.
- **Soft memory cap on macOS and cgroup-less Linux containers.** `nono --memory` requires Linux cgroup v2 memory delegation. On macOS and containers without it, Kreeya enforces `security.memoryLimitMb` through a host-side RSS watchdog (`mem:watchdog` in the status strip) that polls aggregate process-tree RSS every 250 ms and kills the process group on overshoot. Because it is polling-based (and `ulimit`/`rlimit` cannot safely cap RSS for V8/Go/Rust), a sudden allocation spike can briefly exceed the limit between ticks.
- **Not multi-tenant.** `nono` is a workstation sandbox. It isolates model commands from your account, not one hostile tenant from another.
- **The classifier is advisory in `shadow` mode.** `bootstrap.sh` writes `shadow`, which logs verdicts and still asks you. `enforce` lets low-risk commands run unasked.
- **Read-only file tools see the worktree.** An untrusted session can read every file in the repository, including secrets committed to it.
