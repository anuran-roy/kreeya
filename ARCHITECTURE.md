# kreeya: Architecture & Implementation Specification

## 1. Overview & Design Goals

**kreeya** is a local-first agent harness for **Linux** (canonical strict target) and **macOS** (best-effort parity). Windows is explicitly out of scope.

The architecture separates three concerns that are commonly tangled in agent harnesses:

1. **Plugin wiring and lifecycle (`kreeyad` on Cordis):** Hot-swappable services, isolated per-session dependency subtrees, and LIFO resource cleanup for in-process handles. Cordis is treated strictly as a lifecycle and dependency kernel, never as a security boundary or algebraic effect system.

2. **Command risk triage (`kreeya-classifier`):** A local, stateless classifier daemon that reduces confirmation fatigue inside bounded risk, paired with deterministic rules and a per-session circuit breaker.

3. **Kernel-enforced execution confinement (`nono`):** Deny-by-default OS sandboxing (Landlock + seccomp on Linux; Seatbelt on macOS) applied to ephemeral child processes for every shell execution, paired with a host supervisor for timeouts, output caps, and process-tree reaping.

### Core Harness Invariants vs. Optional Workflows

`kreeya` remains a general-purpose, unopinionated agent harness—it does **not** force normal turns through multi-agent loops or fixed state machines:

* **Always enforced (core harness invariants):** `nono` confinement for `shell()`, the 5-stage `ExecPolicy` + `kreeya-classifier` + circuit breaker gate, monotonic config inheritance, `ControlBus` signals, host-only `~/.kreeya/` isolation, human-gated skill approvals, and sub-agent guardrails (`maxSubagentDepth`, `maxConcurrentSubagents`).
* **Default turn loop (unopinionated):** A standard single-agent turn loop with `read`, `edit`, `grep`, `glob`, hardened host `git`, `shell`, MCP tools, and optional ad-hoc `spawn_subagent`. Quick edits, debugging, and exploration run directly without spawning extra worktrees, verification commands, or reviewer models.
* **Structured workflows (opt-in Cordis plugins):** Deterministic multi-step orchestrations such as `runReviewCycle` live on top as optional, swappable Cordis plugins—disabled on standard turns and invoked only when explicitly requested (e.g., via `/cycle`, a CLI flag, or an API parameter over `kreeyad.sock`).

### Deliberate Non-Goals

* **No `just-bash` virtual shell layer:** Host-owned typed file tools (`read`, `edit`, `grep`, `glob`) cover routine workspace exploration with zero `fork`/`exec` overhead, while the `nono`-confined `shell` tool handles real native toolchains (`tsc`, `pytest`, `cargo`, pipes). Omitting `just-bash` avoids virtual-to-real workspace sync drift, missing CLI flag retries, and maintaining two shell runtimes.

* **No `nono-ts` bindings:** `nolabs-ai/nono-ts` was archived on October 1, 2026. `kreeya` drives **`nono-cli >= 0.84.0`** directly from its `sandbox` Cordis service.

* **No bare `nono` for multi-tenant cloud:** On a personal Linux/macOS workstation, bare `nono` avoids container storage and daemon RAM overhead. For multi-tenant or untrusted cloud deployments, wrap the container/daemon inside a hardware-virtualized microVM (Firecracker or Kata Containers) and run `nono` inside as an inner per-tool policy layer. Do not rely on gVisor where Landlock syscalls are unavailable.

## 2. Process Topology

`kreeya` runs as three distinct OS process roles (plus ephemeral `nono` children per shell command):

| Process | Lifecycle | Writable Surface | Responsibility | 
| ----- | ----- | ----- | ----- | 
| **`kreeya`** (CLI / UI Client) | Short-lived or interactive client | None directly (talks over `kreeyad.sock`) | Sends user prompts, skill approvals, and control commands; auto-spawns `kreeyad` if idle | 
| **`kreeyad`** (Cordis Control Plane) | 1 persistent host daemon (unsandboxed) | Host filesystem, `$KREEYA_HOME` | Root `Context` (LLM pools, MCP servers, config loader, `ControlBus`, typed tools) + isolated child contexts (`ctx.extend` / `ctx.isolate`) per root session and sub-agent | 
| **`kreeya-classifier`** (Risk Triage) | 1 persistent stateless host daemon | Read-only model weights | Scores shell commands over a private UDS with bounded concurrency and fail-closed timeouts | 
| **`nono` Exec Child** (Execution Plane) | 1 ephemeral detached process per `shell` call | Session scratchpad only (`~/.kreeya/scratch/<id>/`) | Runs compilers, test suites, linters, and shell pipelines via `/bin/sh -c` with `--block-net` by default and read-only parent `.git` | 

### Hard Process Rules

* **Never apply `nono` to `kreeyad`.** Sandbox confinement is irreversible for the calling process; applying it to the Cordis daemon breaks plugin reloads, LLM API calls, and session storage writes.

* **Keep `kreeya-classifier` stateless.** Per-session circuit breakers live inside each session's isolated Cordis context, not in the classifier daemon, so one noisy session cannot trip another.

* **Design for single-daemon recovery.** Because one Cordis daemon hosts all active sessions, every session service must register cleanup through `ctx.effect()`, and daemon startup must cleanly rehydrate active sessions from `session.json` and `events.jsonl`.

## 3. Directory Layout & Trust Boundaries

Control files, sockets, host skills, and session logs live strictly outside the single directory tree writable by `nono`. Session storage stays flat under `~/.kreeya/sessions/<session-id>/` even for sub-agents, with parent/child lineage and role tracked in `session.json`.

```
~/.kreeya/                              # $KREEYA_HOME (Host-only, NEVER writable by nono)
├── config.json                         # Global declarative config (root of monotonic merge)
├── AGENTS.md                           # Host-global trusted personal instructions
├── trusted-repos.json                  # Host-only registry of explicitly trusted repo hashes
├── skills/                             # Host-global skills (unwritable by nono)
├── run/
│   ├── kreeyad.sock                    # Mode 0600 UDS for CLI/UI clients (hidden from nono)
│   └── classifier.sock                 # Mode 0600 UDS for local classifier (hidden from nono)
├── sessions/
│   └── <session-id>/                   # Host-only session control & durability (flat for root & sub-agents)
│       ├── session.json                # Compact runtime metadata, lineage, role, pinned skills (atomic rename)
│       └── events.jsonl                # Append-only transcript, tool calls, skill/instruction/review/interrupt events
└── scratch/
    └── <session-id>/                   # ONLY writable root granted to nono for this session
        ├── worktree/                   # Linked git worktree (omitted for readonly sub-agents)
        ├── tmp/                        # TMPDIR redirected here
        └── cache/                      # XDG_CACHE_HOME, npm/pip/cargo caches redirected here

~/.agents/skills/                       # Optional host-global npx skills hub (read-only to host loader)

<repo>/
├── AGENTS.md / CLAUDE.md               # Repo instructions (UNTRUSTED; AGENTS.md primary, CLAUDE.md fallback)
├── .kreeya/
│   ├── config.json                     # Optional repo-level overrides (treated as UNTRUSTED)
│   └── skills/                         # Repo-local skills (may symlink into .agents/skills/)
├── .agents/skills/                     # First-class npx skills directory (UNTRUSTED)
├── skills-lock.json                    # Optional npx skills lockfile (used for provenance badges)
└── .git/                               # Mounted READ-ONLY into nono (GIT_OPTIONAL_LOCKS=0)

```

### Git Worktree Security Rules

A linked git worktree stores a `.git` pointer file referencing `<repo>/.git/worktrees/<name>`. Granting read-write access to `<repo>/.git` lets a sandboxed command poison `.git/hooks/pre-commit` or `.git/config` (`core.fsmonitor`), achieving host code execution the next time `git` runs outside `nono`.

1. Mount `<repo>/.git` **read-only** inside `nono`.

2. Inject `GIT_OPTIONAL_LOCKS=0` into every `nono` child environment so read-only commands (`git status`, `git diff`, `git log`) do not fail attempting to write `index.lock`.

3. Exclude `<repo>/.git/config` from `nono` read access (or enforce credential helpers with zero inline HTTPS URL tokens) to prevent secret exfiltration via stdout.

4. Keep all mutating git commands (`commit`, `checkout`, `stash`, `merge`, `push`) in `kreeyad` as host-owned typed tools invoked with hardened overrides:

   ```
   git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.ext.allow=never <subcommand>
   
   ```

### Storage Split (`session.json` vs. `events.jsonl`)

* **`session.json`** stores only compact, current state: `sessionId`, `parentSessionId`, `rootSessionId`, `depth`, `mode`, `role`, `repoRoot`, `worktreePath`, `scratchPath`, `configGeneration`, `configHash`, `turnCount`, `breaker: { consecutiveBlocks, sessionBlocks }`, `approvedSkills` (content-addressed SHA-256 pins), and `status`. Every update writes to `session.json.tmp.<pid>`, calls `fsync`, and atomically renames over `session.json`.

* **`events.jsonl`** is append-only and holds all growing history: messages, tool invocations, tool outputs, classifier verdicts, sub-agent lifecycle events, review verdicts, skill approvals/revocations, instruction updates, and `turn_interrupted` markers. Never mix mutable runtime state into `config.json`.

## 4. Cordis Seam Architecture

### Pinning Against Cordis API Drift

Classic/DSH-vendored Cordis exposes `ctx.waterfall`, `ctx.parallel`, `ctx.serial`, and `EventsService` on `ctx`. Upstream `cordis@4.0.0-rc.16` (Dec 20, 2026) replaces `EventsService` with `EventEmitter`, deprecates event methods on `Context`, and renames `parallel`/`serial`/`waterfall` to `emitAsync`/`bailAsync`/`cascade`.

Pin an exact Cordis version in `package.json` and isolate event dispatch behind a tiny internal helper (`dispatchCascade`) so upgrading Cordis only touches one file.

### Core Seams (Service Definition / Provider / Consumer)

| Seam Name | Scope | Purpose | 
| ----- | ----- | ----- | 
| `config` | Root | Validates, merges monotonically, diffs, and snapshots configs | 
| `controlBus` | Root | Broadcasts `error`/`warning`/`info`/`drain`/`critical` signals to registered sessions | 
| `classifier` | Root | Private UDS client to `kreeya-classifier` with bounded queue and fail-closed timeout | 
| `sandbox` | Root | `NonoCliSandbox` wrapper (`nono-cli >= 0.84.0`) + per-session PID tracking & OS supervisor | 
| `tools` | Root + Session | Host typed tools (`read`, `edit`, `grep`, `glob`, `load_skill`, hardened `git`, MCP gateway) + `shell(command)` | 
| `sessionStore` | Session (`ctx.isolate`) | Atomic `session.json` writer + append-only `events.jsonl` stream | 
| `workspace` | Session (`ctx.isolate`) | Creates/cleans `~/.kreeya/scratch/<id>/` and linked git worktree | 
| `execPolicy` | Session (`ctx.isolate`) | Synchronous fail-closed barrier, static rules, per-session circuit breaker, classifier call | 
| `sessionSkills` | Session (`ctx.isolate`) | Turn-boundary skill discovery, user-only activation, SHA-256 pinning, tamper revocation | 
| `sessionInstructions` | Session (`ctx.isolate`) | Turn-boundary + lazy downward `AGENTS.md`/`CLAUDE.md` loader with byte budgets & trust tags | 

### Fail-Closed Cordis Invariants

* Bind the `shell` tool's `inject` array to `['execPolicy', 'sandbox', 'workspace']` so unloading or reloading any safety provider automatically deactivates `shell`.

* Never assume `ctx.effect()` catches unhandled async escapes or proxy reference-identity mismatches; guard every policy entry point with an explicit synchronous `gateOpen` boolean check.

## 5. Monotonic Configuration & Trust Model

### Top-Down Merge & Operators

Configuration loads top-down: `~/.kreeya/config.json` -> intermediate `.kreeya/config.json` -> localmost `.kreeya/config.json` (and `parentTurnConfig -> subagentOverrides` when spawning sub-agents). Using `.kreeya/config.json` avoids colliding with unrelated `config.json` files in target repos. Lower layers can never drop or weaken parent security bounds.

| Field Category | Examples | Merge Operator | 
| ----- | ----- | ----- | 
| **Allowlists** | `allowDomains`, `allowRead`, `allowedPlugins` | **Set Intersection** (child entries absent from parent are rejected) | 
| **Denylists** | `hardDeny`, `askCheckpoints`, `blockedPaths` | **Set Union** (lower layers can only add restrictions) | 
| **Budgets & Thresholds** | `timeoutMs`, `memoryLimitMb`, `maxOutputBytes`, `maxConsecutiveBlocks`, `maxSessionBlocks`, `maxSubagentDepth`, `maxConcurrentSubagents`, `maxProjectInstructionBytes`, `maxReviewRounds` | **`Math.min()`** | 
| **Preferences** | `model`, `temperature`, `promptStyle` | **Last-writer-wins** | 

### Untrusted Repository Restrictions

Any `.kreeya/config.json` inside a repository (unless explicitly pinned in `~/.kreeya/trusted-repos.json` by user consent) is stripped of privileged keys before merging:

* Cannot load or configure Cordis plugins

* Cannot register or modify MCP servers

* Cannot change `classifier.sock`, classifier model, or disable auto-mode circuit breakers

* Cannot override core system instructions or bypass `hardDeny` / `askCheckpoints`

### Turn-Boundary Snapshots

At the start of every agent turn, the session snapshots the current validated config generation as an immutable frozen object. In-flight turns never observe half-applied config edits.

## 6. ControlBus Signals & Reload Lifecycle

Every edit to `~/.kreeya/config.json` (or local `.kreeya/config.json`) goes through a three-step pipeline:

1. **Stage & Validate:** Parse JSON, validate against Zod schema, and compute the monotonic merge into a staging object. Never touch running fibers if validation fails.

2. **Diff & Classify:** Compare active config vs. staged config to emit the lowest-impact signal.

3. **Broadcast & Apply:** Coordinate across all registered sessions (both root sessions and active sub-agents) via `ControlBus`.

| Signal | Trigger | Session Reaction | In-Flight `nono` Children | 
| ----- | ----- | ----- | ----- | 
| **`error` / `warning`** | Bad JSON, schema failure, non-monotonic escalation attempt, failed plugin init | Reject candidate, keep running last valid generation, emit alert | Untouched | 
| **`info`** | Non-breaking preference changes (model alias, temperature, prompt tweaks) | Increment `configGeneration`; root sessions pick up at next turn boundary (sub-agents stay pinned to spawn snapshot) | Untouched | 
| **`drain`** (Default root reload) | Structural root changes (LLM provider adapters, MCP bindings, root Cordis services) | Latch barrier against new turns; let active LLM streams, MCP calls, sub-agents, and `nono` runs finish up to grace deadline (e.g., 15s); flush `session.json` + `events.jsonl`; cold-reload session contexts | Finish up to grace deadline, then reap | 
| **`critical`** (Security preemption) | Security tightening (new `hardDeny`, revoked domain/path, banned plugin) or classifier outage | Flip `execPolicy` barrier closed **synchronously** on current tick across parent and all descendants; abort active turns; `SIGKILL` in-flight `nono` trees; append `turn_interrupted` to `events.jsonl`; flush `session.json`; cold-reload | Killed immediately | 

## 7. Shell Tool & Policy Pipeline

`kreeya` exposes a single **`shell(command: string)`** tool (Option 1) for open-ended local verification: compilers, test suites, linters, build scripts, and POSIX pipelines (`|`, `&&`, redirection). Routine file operations stay on host-owned typed tools (`read`, `edit`, `grep`, `glob`), and mutating git/external API calls stay on hardened host tools.

### Host-to-Sandbox Execution Shape

* **Model-facing interface:** `shell({ command: string, intentSummary: string })`

* **Host-to-`nono` invocation:** `kreeyad` **never** invokes an unsandboxed host shell. `NonoCliSandbox` spawns `nono run ... -- /bin/sh -c <command>` using an `argv` array, so shell parsing and expansion occur strictly *inside* the kernel-confined `nono` child process. Because Landlock/seccomp (Linux) and Seatbelt (macOS) inherit across all descendants of that `/bin/sh` process, shell indirection cannot escape the sandbox.

### Five-Stage Fail-Closed Gate

Every `shell` invocation flows sequentially through five stages inside the session's isolated context:

1. **Synchronous Barrier & Fiber Check:** Verify `gateOpen === true` and `execPolicy`/`sandbox` fibers are `ACTIVE`. Otherwise return `deny` or `ask`.

2. **Deterministic Static Rules (Always First):** Match `req.command` against `hardDeny` (immediate `deny`) and `askCheckpoints` (immediate `ask`). The classifier cannot override these.

3. **Per-Session Circuit Breaker:** If `consecutiveBlocks >= 3` or root `sessionBlocks >= 20`, short-circuit to `ask` to defeat iterative prompt-injection rephrasing.

4. **Global Local Classifier (`classifier.sock`):** Send `{ command, cwd, intentSummary, preflightGrants }` over UDS.

   * `risk === 'high'` -> increment `consecutiveBlocks` and root `sessionBlocks`, return `ask`.

   * `risk === 'low'` -> reset `consecutiveBlocks = 0`, return `allow`.

   * Timeout, socket error, or queue full -> **fail closed** (`ask` or `deny`).

5. **Sandboxed Spawn (`NonoCliSandbox`):** Run `nono run` with `argv` `['--', '/bin/sh', '-c', command]` on a detached process group with `--block-net` (unless domains are allowlisted), RW scoped strictly to `~/.kreeya/scratch/<id>/`, RO `<repo>/.git` with `GIT_OPTIONAL_LOCKS=0`, redirected `TMPDIR`/`XDG_CACHE_HOME`, output byte caps, wall-clock timeout, and per-session tree reaping.

## 8. Sub-Agent Architecture & Opt-In Coder/Reviewer Cycle

Sub-agents run as **nested Cordis child sessions** mounted under `parentCtx` inside `kreeyad`. Because Cordis tracks fiber ownership hierarchically, disposing or preempting a parent session automatically aborts its sub-agents and reaps their `nono` child processes.

### Workspace Isolation Modes

Two concurrent sessions must never write to the same worktree directory. Sub-agents are restricted to two explicit modes:

| Mode | Typical Role | Writable in `nono` | Worktree Access | Return Value to Parent | 
| ----- | ----- | ----- | ----- | ----- | 
| **`readonly`** | Explore, search, code review, log analysis | `~/.kreeya/scratch/<child-id>/tmp` only | Parent's `worktree/` mounted **read-only** | Structured text report / findings | 
| **`isolated-write`** | Parallel coding, refactoring, test generation | `~/.kreeya/scratch/<child-id>/` (own worktree, tmp, cache) | New linked git worktree branched from parent's current commit or ephemeral snapshot | Git diff / patch or branch ref for parent to review and apply | 

* **Handling dirty parent edits in `isolated-write`:** If the parent worktree has uncommitted changes when spawning a writing sub-agent, the host git tool captures an ephemeral tree/commit snapshot (`git stash create` or temporary commit) and bases the child's linked worktree on that hash. When the child completes, the parent reviews/applies the resulting patch via host git tools and removes `~/.kreeya/scratch/<child-id>/`.

* **Tool stripping:** `readonly` sub-agents omit `edit`, mutating `git`, and external mutating MCP tools from their Cordis child context completely.

### Monotonic Attenuation, Recursion Caps, Inheritance & Breaker Rollup

* **Monotonic narrowing:** `childConfig = mergeMonotonic(parentTurnConfig, spec.policyOverrides, false)`. A parent can only tighten domains, paths, or budgets for a child, never widen them.

* **Anti-fork-bomb limits:** Enforce `maxSubagentDepth` (default `1`, preventing nested sub-agents from spawning further sub-agents unless explicitly configured) and `maxConcurrentSubagents` (default `3`) in the parent session context.

* **Shared root circuit breaker rollup:** Each sub-agent maintains its own `consecutiveBlocks` counter (failing fast at 3), while every high-risk block **also increments the root session's `sessionBlocks` counter**. A prompt-injected parent cannot reset its 20-block session limit by spawning fresh sub-agents.

* **Skills & instructions inheritance:** Sub-agents inherit an attenuated subset of the parent's already-approved, hash-pinned skills and verified instruction snapshots. Sub-agents never run skill discovery and never prompt for new skill approvals.

* **Clean parent transcripts:** Sub-agent raw tool outputs stay inside `~/.kreeya/sessions/<child-id>/events.jsonl`. The parent only logs `subagent_spawn` and `subagent_complete` events and receives the child's compact final summary (and patch ref if `isolated-write`), protecting the parent's KV prompt cache from context rot.

### Opt-In Coder / Reviewer Cycle Plugin (`@kreeya/workflow-review`)

`runReviewCycle` is **not** part of the core `kreeyad` turn loop and is **disabled on standard turns**. Normal edits, debugging, and ad-hoc delegation (e.g., calling `spawn_subagent` once in `readonly` mode) bypass it completely.

It ships as an optional, swappable Cordis workflow plugin triggered only when explicitly requested (via `/cycle`, a CLI flag, or an API parameter over `kreeyad.sock`). Putting the loop in deterministic TypeScript inside the plugin guarantees that *when* a user opts in, the coder cannot silently skip the requested review.

#### Supported Topologies

| Topology | Execution Shape | Trade-off | 
| ----- | ----- | ----- | 
| **A. Root = coder, child = reviewer** | User collaborates in the root session; on completion, `kreeyad` snapshots the diff and spawns a `readonly` reviewer child | Fast, zero extra worktree setup, keeps workspace warm; root session retains coder context | 
| **B. Root = coordinator, sibling children** | Coordinator spawns an `isolated-write` coder (`depth: 1`) and a `readonly` reviewer (`depth: 1`) against the coder's frozen snapshot | Cleanest context isolation, minimal confirmation bias, effortless cross-model pairing; preserves `maxSubagentDepth: 1` | 

#### Five Design Rules for an Honest Review Loop

1. **Information isolation & untrusted diff framing:** Pass the reviewer only `{ task, acceptanceCriteria, baseSha, headSha, diff, verificationOutput }`. Never pass the coder's reasoning trace or tool chatter (which anchors the reviewer into confirming the coder's assumptions). Wrap the diff in `<candidate_diff trust="untrusted">` because prompt injections can hide inside added comments, docstrings, or test fixtures.

2. **Immutable snapshot before review:** Pause the coder and capture an immutable commit ref via hardened host `git` (`refs/kreeya/sessions/<coder-id>/round-<n>`) before launching the reviewer. Mount the coder's frozen worktree read-only into the reviewer with its own writable `~/.kreeya/scratch/<reviewer-id>/tmp` and `cache/`.

3. **Deterministic gates before reviewer LLM tokens:** Run the configured `verifyCommand` (build/lint/test) inside the coder's `nono` sandbox first. If it exits non-zero, bounce the truncated failure log straight back to the coder as a `blocker` finding without spending reviewer LLM tokens. Note: test runners that write caches into `cwd` (e.g., `.pytest_cache`, `tsconfig.tsbuildinfo`) should be redirected to `$TMPDIR` via CLI flags when invoked on a read-only worktree.

4. **Typed verdict schema & severity gating:** Require strict JSON matching `ReviewVerdict` (`verdict: 'approve' | 'request_changes'`, `findings: [{ id, severity: 'blocker' | 'major' | 'nit', file, line, issue, reproOrEvidence }]`). Trigger another coder round **only** if at least one `blocker` or `major` finding is present (even if the model erroneously returned `approve`). Surface `nit` entries to the human without churning rounds.

5. **Round-to-round lifecycle, cross-model pairing & `ControlBus` safety:**

   * **Coder (Round 2+):** Resume the same `isolated-write` worktree to keep incremental build caches warm.

   * **Reviewer (Round 2+):** Spawn a **fresh** `readonly` reviewer against the updated `baseSha..headSha` diff plus prior blocking finding IDs so it does not anchor on its earlier critique.

   * **Cross-model pairing:** Override `preferences.model` and lower `temperature` (e.g., `0.1`) via `mergeMonotonic`—security policies stay strictly monotonic automatically.

   * **Bounding & escalation:** Enforce `maxReviewRounds` (default `3`, capped monotonically). If the final round still has blocking findings, escalate the diff, verification logs, and open findings to the human over `kreeyad.sock`.

   * **Preemption:** Because both roles are mounted under `coordCtx`, a `critical` signal latches the coordinator, active coder/reviewer child, and any running `nono` verification command closed synchronously while preserving the last completed snapshot ref (`round-<n-1>`).

## 9. Skills Loader (`sessionSkills`) & `npx skills` Compatibility

Skills are managed by a dedicated Cordis seam (`sessionSkills`) designed around one hard rule: **discovery is never activation**. This defeats chained malicious skills (where an active skill writes a second `SKILL.md` into the worktree mid-turn) while letting users enable skills live without restarting the session.

### Five Core Rules

1. **Scan only at human turn boundaries:** Discovery runs when the human submits a prompt (or invokes `/skills refresh`), never between autonomous tool steps. Any skill created or modified inside the worktree mid-loop is ignored until the next human turn, where it surfaces in a `pending` list tagged with provenance (`host-global`, `repo-locked` via `skills-lock.json`, `repo-committed`, or `worktree-untracked`).

2. **Hide unapproved skills completely from the LLM:** Unapproved skills' names and descriptions are never injected into the model prompt (preventing frontmatter description injection). They exist only in host CLI/UI state until explicitly enabled.

3. **Pin full-directory SHA-256 digests per session:** Approving a skill hashes `SKILL.md` plus all bundled scripts and assets, storing `{ id, canonicalDir, sha256, source, approvedAtTurn }` in `session.json` and appending `skill_enabled` to `events.jsonl`. Every subsequent read re-verifies the digest; any mismatch immediately revokes the skill as `tampered` and blocks it until the human re-reviews.

4. **User-only activation & monotonic authority:** Zero LLM tools can enable or install skills. Activation happens strictly over `kreeyad.sock` with `{ op: 'enable_skill', sessionId, skillId, expectedSha256 }` (closing TOCTOU races between inspection and approval). Skills can provide instructions and optionally *narrow* allowed tools, never pre-approve `shell`, register hooks, bypass `kreeya-classifier`, widen `nono` grants, or load Cordis plugins. Bundled helper scripts still execute exclusively through `ExecPolicyService` + `NonoCliSandbox`.

5. **Optional `nono` Sigstore attestation:** For shared or org skills, layer `nono`'s Sigstore attestation (`.bundle` sidecars verified against a signed `trust-policy.json`) so unsigned or runtime-dropped instruction files are rejected at the kernel/pre-exec boundary.

### Boundary-Confined Symlinks for `npx skills`

`npx skills` (`vercel-labs/skills`) stores one canonical copy in `.agents/skills/` (or `~/.agents/skills/`) and symlinks each agent's skills directory to it. Rather than banning symlinks outright, `sessionSkills` enforces **boundary-confined symlink resolution**:

* **Skill roots & hub symlinks:** Read `.agents/skills/` and `~/.agents/skills/` directly as first-class skill roots alongside `.kreeya/skills/` and `~/.kreeya/skills/`. Resolve skill directories via `fs.realpath()` and permit symlinks whose real target stays inside the corresponding trust tier's allowed roots (`worktreeRoot` for repo skills; `~/.kreeya/skills` and `~/.agents/skills` for host-global skills). Deduplicate by `canonicalDir` so linked skills appear once.

* **Internal skill symlinks:** Inside a resolved canonical skill directory, any symlink must resolve within that same canonical skill directory, with cycle detection and broken-link rejection.

### Live Activation Without Busting the KV Cache

Enabling a skill mid-session never restarts the session and never rewrites the Turn 0 system prompt prefix. Instead, append a one-line notice at the **tail** of the current turn announcing that skill `<id>` is enabled, and let the model pull its body via a host-owned `load_skill(id)` tool that checks `session.json` approvals and re-verifies the SHA-256 digest before returning text.

## 10. Instructions Loader (`sessionInstructions`) for `AGENTS.md` & `CLAUDE.md`

`kreeya` supports both `AGENTS.md` (primary) and `CLAUDE.md` (per-directory fallback) through an isolated `sessionInstructions` Cordis service.

### Discovery, Fallback & Deduplication

* **Host-global (trusted):** Load `~/.kreeya/AGENTS.md` first (outside `nono` write access). Fallback to `~/.claude/CLAUDE.md` is disabled by default unless explicitly opted in via `~/.kreeya/config.json`.

* **Upward / ambient project chain (untrusted):** Walk from `worktreeRoot` down to `cwd`. In each directory, `AGENTS.md` wins over `CLAUDE.md` (skipping fallback once primary matches); optionally load `AGENTS.local.md` / `CLAUDE.local.md`.

* **Lazy downward discovery:** When host `read`, `edit`, or `grep` touches a deeper subdirectory in a monorepo, load any unseen `AGENTS.md` / `CLAUDE.md` along the path from `worktreeRoot` to that target directory.

* **Symlink deduplication:** Resolve via `fs.realpath()` and deduplicate by canonical path so `ln -s AGENTS.md CLAUDE.md` never loads twice.

### Security Rules & KV Cache Preservation

1. **Intra-worktree symlink confinement:** Allow symlinks inside the repo *only* if `fs.realpath()` resolves inside `~/.kreeya/scratch/<id>/worktree/`. Reject symlinks escaping the worktree (e.g., pointing to `~/.ssh/id_rsa`) and log a security warning.

2. **No `@path` host expansion:** Never auto-expand Claude Code-style `@path/to/file` imports in the unsandboxed `kreeyad` daemon. Leave referenced docs to progressive disclosure via the worktree-bounded `read` tool.

3. **Untrusted boundary tags:** Wrap repo instruction files in `<repo_instructions path="..." trust="untrusted">` delimiters so system rules clearly separate project conventions from policy authority.

4. **Turn-boundary gating & tail updates:** Scan ambient files only at human turn boundaries. Mid-turn edits to `AGENTS.md` are ignored until the next human turn. When nested files are discovered lazily or ambient files change on a new turn, append an `<instruction_update path="..." sha256="...">` block at the **tail** of the conversation to preserve KV prompt caching.

5. **Hard byte budget (default 64 KiB):** Enforce `maxProjectInstructionBytes` across the project chain, dropping or truncating the broadest ancestor files first so the file closest to the edited code survives intact.

## 11. Platform Parity & Security Hardening (Linux vs. macOS)

| Dimension | Linux (Canonical Strict) | macOS (Best-Effort Parity) | 
| ----- | ----- | ----- | 
| **Minimum Requirement** | Kernel 5.13+ (6.7+ for Landlock ABI v4+ TCP rules; ABI v5+ socket/signal scoping) | macOS 10.15+ (Intel or Apple Silicon) | 
| **Kernel Mechanism** | Landlock LSM + seccomp (denying Internet sockets & `io_uring` in restricted network modes) | Seatbelt (`sandbox_init` / SBPL) | 
| **Memory & PID Caps** | Supported via `nono` cgroup v2 (`--memory`, OOM exit 137) | Not supported by `nono`; enforce wall-clock timeout, output byte caps, and `-pid` process-group `SIGKILL` in supervisor | 
| **Network Default** | Pass `--block-net` explicitly on every run (`nono` leaves network open by default) | Pass `--block-net` explicitly on every run | 
| **OS-Specific Quirks** | Keep D-Bus and `systemd-run --user` Unix sockets closed; verify `/dev/null`, `/dev/urandom`, `/dev/tty`, and local bin paths for Node/Bun/Python JIT runtimes | Seatbelt `ProxyOnly` emits `(deny network*)`, which also blocks `AF_UNIX` sockets (e.g., `$SSH_AUTH_SOCK`) even if file paths are granted; test Mach service/framework grants per toolchain | 
| **Required Version Floor** | Pin `nono-cli >= 0.84.0` (covers `CVE-2026-47128` D-Bus escape and `CVE-2026-152880` pack yank-check bypass) | Pin `nono-cli >= 0.84.0` | 

## 12. Monorepo Package Layout

```
kreeya/
├── package.json                        # pnpm workspace, pinned cordis & zod versions
├── packages/
│   ├── protocol/                       # Shared Zod schemas (IPC, config, session.json, review, events)
│   ├── config/                         # Top-down monotonic merger, trust filter, config differ
│   ├── control-bus/                    # ControlBus Cordis service & signal orchestration
│   ├── session-store/                  # Atomic session.json + append-only events.jsonl
│   ├── workspace/                      # Scratchpad & linked git worktree lifecycle
│   ├── policy/                         # ExecPolicyService (barrier, static rules, breaker, UDS client)
│   ├── sandbox-nono/                   # NonoCliSandbox (Linux/macOS CLI builder + per-session reaper)
│   ├── subagent/                       # Nested Cordis child spawner (readonly & isolated-write)
│   ├── workflow-review/                # OPTIONAL Cordis plugin: opt-in coder/reviewer cycle (disabled by default)
│   ├── skills/                         # SessionSkillsService (npx skills symlinks, SHA-256 pinning)
│   ├── instructions/                   # SessionInstructionsService (AGENTS.md / CLAUDE.md loader)
│   ├── tools/                          # Host typed tools (read, edit, grep, glob, load_skill, git, MCP) + shell
│   ├── classifier-daemon/              # kreeya-classifier stateless UDS server
│   ├── daemon/                         # kreeyad entry point, root Context, session factory
│   └── cli/                            # kreeya CLI client & daemon auto-spawner
└── test/
    ├── security/                       # Escape tests (hooks, .git/config, symlinks, UDS, skills/AGENTS)
    └── lifecycle/                      # Signal drain, critical preemption, sub-agent/review cascade, rehydration

```

## 13. Core Implementation Reference

### 13.1 Schemas & Shared Types (`packages/protocol/src/types.ts`)

```ts
import { z } from 'zod'

export const SecurityPolicySchema = z.object({
  allowDomains: z.array(z.string()).default([]),
  allowRead: z.array(z.string()).default([]),
  allowedPlugins: z.array(z.string()).default([]),
  hardDeny: z.array(z.string()).default([]),
  askCheckpoints: z.array(z.string()).default([]),
  blockedPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg', '~/.kreeya']),
  timeoutMs: z.number().int().positive().default(60_000),
  memoryLimitMb: z.number().int().positive().default(2048),
  maxOutputBytes: z.number().int().positive().default(128 * 1024),
  maxConsecutiveBlocks: z.number().int().positive().default(3),
  maxSessionBlocks: z.number().int().positive().default(20),
  maxSubagentDepth: z.number().int().min(0).default(1),
  maxConcurrentSubagents: z.number().int().positive().default(3),
  maxProjectInstructionBytes: z.number().int().positive().default(64 * 1024),
  maxReviewRounds: z.number().int().positive().default(3),
})

export const KreeyaConfigSchema = z.object({
  security: SecurityPolicySchema.default({}),
  preferences: z.object({
    model: z.string().default('default'),
    temperature: z.number().min(0).max(2).default(0.2),
    drainGraceMs: z.number().int().positive().default(15_000),
    allowGlobalClaudeMdFallback: z.boolean().default(false),
  }).default({}),
  rootServices: z.object({
    classifierSocket: z.string().default('~/.kreeya/run/classifier.sock'),
    mcpServers: z.record(z.string(), z.unknown()).default({}),
    plugins: z.array(z.string()).default([]),
  }).default({}),
})

export type KreeyaConfig = z.infer<typeof KreeyaConfigSchema>

export type SkillSource = 'host-global' | 'repo-locked' | 'repo-committed' | 'worktree-untracked'

export interface ApprovedSkillPin {
  id: string
  canonicalDir: string
  sha256: string
  source: SkillSource
  approvedAtTurn: number
}

export const ReviewFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(['blocker', 'major', 'nit']),
  file: z.string(),
  line: z.number().int().min(0),
  issue: z.string(),
  reproOrEvidence: z.string(),
})

export const ReviewVerdictSchema = z.object({
  verdict: z.enum(['approve', 'request_changes']),
  findings: z.array(ReviewFindingSchema),
  summary: z.string(),
})

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

export interface SessionState {
  sessionId: string
  parentSessionId: string | null
  rootSessionId: string
  depth: number
  mode: 'root' | 'readonly' | 'isolated-write'
  role?: 'coordinator' | 'coder' | 'reviewer'
  repoRoot: string
  worktreePath: string
  scratchPath: string
  configGeneration: number
  configHash: string
  turnCount: number
  breaker: {
    consecutiveBlocks: number
    sessionBlocks: number
  }
  approvedSkills: ApprovedSkillPin[]
  status: 'idle' | 'running' | 'draining' | 'interrupted' | 'closed'
  updatedAt: string
}

export type SessionEvent =
  | { type: 'turn_start'; turn: number; generation: number; ts: string }
  | { type: 'tool_call'; turn: number; tool: string; args: unknown; ts: string }
  | { type: 'tool_result'; turn: number; tool: string; ok: boolean; output: string; ts: string }
  | { type: 'classifier_verdict'; command: string; risk: 'low' | 'high'; reason: string; ts: string }
  | { type: 'subagent_spawn'; childId: string; mode: 'readonly' | 'isolated-write'; role?: 'coder' | 'reviewer'; task: string; ts: string }
  | { type: 'subagent_complete'; childId: string; ok: boolean; summary: string; patchRef?: string; ts: string }
  | { type: 'review_verdict'; round: number; headSha: string; verdict: 'approve' | 'request_changes'; findingCount: number; ts: string }
  | { type: 'skill_enabled'; id: string; sha256: string; source: SkillSource; turn: number; ts: string }
  | { type: 'skill_revoked'; id: string; reason: string; ts: string }
  | { type: 'instruction_updated'; logicalPath: string; sha256: string; trust: 'host-global' | 'repo-untrusted'; ts: string }
  | { type: 'turn_interrupted'; turn: number; reason: string; killedPid?: number; ts: string }
```

### 13.2 Monotonic Config Merger & Signal Classifier (`packages/config/src/merge.ts`)

```ts
import { KreeyaConfig, KreeyaConfigSchema } from '@kreeya/protocol'

export type ConfigDiffSignal =
  | { level: 'none' }
  | { level: 'info'; reason: string }
  | { level: 'drain'; reason: string; graceMs: number }
  | { level: 'critical'; reason: string; killInFlight: boolean }

function intersectStrict(parent: string[], child?: string[]): string[] {
  if (!child) return [...parent]
  const parentSet = new Set(parent)
  for (const item of child) {
    if (!parentSet.has(item)) {
      throw new Error(`Non-monotonic allowlist escalation rejected: "${item}"`)
    }
  }
  return [...new Set(child)]
}

function union(parent: string[], child?: string[]): string[] {
  return [...new Set([...parent, ...(child ?? [])])]
}

export function stripUntrustedRepoFields(raw: Record<string, unknown>): Record<string, unknown> {
  // Untrusted repositories cannot alter rootServices, plugins, MCP, or classifier sockets
  const { rootServices: _ignored, ...safe } = raw
  return safe
}

export function mergeMonotonic(
  parent: KreeyaConfig,
  rawChild: Record<string, unknown>,
  isTrustedRepo: boolean,
): KreeyaConfig {
  const sanitized = isTrustedRepo ? rawChild : stripUntrustedRepoFields(rawChild)
  const parsed = KreeyaConfigSchema.partial().parse(sanitized)
  const pSec = parent.security
  const cSec = parsed.security

  return {
    security: {
      allowDomains: intersectStrict(pSec.allowDomains, cSec?.allowDomains),
      allowRead: intersectStrict(pSec.allowRead, cSec?.allowRead),
      allowedPlugins: intersectStrict(pSec.allowedPlugins, cSec?.allowedPlugins),
      hardDeny: union(pSec.hardDeny, cSec?.hardDeny),
      askCheckpoints: union(pSec.askCheckpoints, cSec?.askCheckpoints),
      blockedPaths: union(pSec.blockedPaths, cSec?.blockedPaths),
      timeoutMs: Math.min(pSec.timeoutMs, cSec?.timeoutMs ?? pSec.timeoutMs),
      memoryLimitMb: Math.min(pSec.memoryLimitMb, cSec?.memoryLimitMb ?? pSec.memoryLimitMb),
      maxOutputBytes: Math.min(pSec.maxOutputBytes, cSec?.maxOutputBytes ?? pSec.maxOutputBytes),
      maxConsecutiveBlocks: Math.min(
        pSec.maxConsecutiveBlocks,
        cSec?.maxConsecutiveBlocks ?? pSec.maxConsecutiveBlocks,
      ),
      maxSessionBlocks: Math.min(
        pSec.maxSessionBlocks,
        cSec?.maxSessionBlocks ?? pSec.maxSessionBlocks,
      ),
      maxSubagentDepth: Math.min(
        pSec.maxSubagentDepth,
        cSec?.maxSubagentDepth ?? pSec.maxSubagentDepth,
      ),
      maxConcurrentSubagents: Math.min(
        pSec.maxConcurrentSubagents,
        cSec?.maxConcurrentSubagents ?? pSec.maxConcurrentSubagents,
      ),
      maxProjectInstructionBytes: Math.min(
        pSec.maxProjectInstructionBytes,
        cSec?.maxProjectInstructionBytes ?? pSec.maxProjectInstructionBytes,
      ),
      maxReviewRounds: Math.min(
        pSec.maxReviewRounds,
        cSec?.maxReviewRounds ?? pSec.maxReviewRounds,
      ),
    },
    preferences: {
      ...parent.preferences,
      ...(parsed.preferences ?? {}),
    },
    rootServices: isTrustedRepo
      ? { ...parent.rootServices, ...(parsed.rootServices ?? {}) }
      : parent.rootServices,
  }
}

export function classifyConfigDiff(prev: KreeyaConfig, next: KreeyaConfig): ConfigDiffSignal {
  const revokedDomain = prev.security.allowDomains.some((d) => !next.security.allowDomains.includes(d))
  const addedDeny = next.security.hardDeny.some((r) => !prev.security.hardDeny.includes(r))
  const addedBlockedPath = next.security.blockedPaths.some((p) => !prev.security.blockedPaths.includes(p))
  const revokedPlugin = prev.security.allowedPlugins.some((p) => !next.security.allowedPlugins.includes(p))

  if (revokedDomain || addedDeny || addedBlockedPath || revokedPlugin) {
    return { level: 'critical', reason: 'security policy tightened', killInFlight: true }
  }

  if (JSON.stringify(prev.rootServices) !== JSON.stringify(next.rootServices)) {
    return {
      level: 'drain',
      reason: 'root services changed',
      graceMs: next.preferences.drainGraceMs,
    }
  }

  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    return { level: 'info', reason: 'preferences updated' }
  }

  return { level: 'none' }
}
```

### 13.3 Atomic Session Store (`packages/session-store/src/store.ts`)

```ts
import fs from 'node:fs/promises'
import path from 'node:path'
import { SessionEvent, SessionState } from '@kreeya/protocol'

export class SessionStore {
  private readonly statePath: string
  private readonly eventsPath: string

  constructor(private readonly sessionDir: string) {
    this.statePath = path.join(sessionDir, 'session.json')
    this.eventsPath = path.join(sessionDir, 'events.jsonl')
  }

  async init(initial: SessionState) {
    await fs.mkdir(this.sessionDir, { recursive: true, mode: 0o700 })
    await this.writeStateAtomic(initial)
  }

  async writeStateAtomic(state: SessionState) {
    const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now()}`
    const handle = await fs.open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, this.statePath)
  }

  async appendEvent(event: SessionEvent) {
    await fs.appendFile(this.eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }
}
```

### 13.4 ControlBus Service (`packages/control-bus/src/bus.ts`)

```ts
import { Context, Service } from 'cordis'

export type ControlSignal =
  | { level: 'critical'; generation: number; reason: string; killInFlight: boolean }
  | { level: 'drain'; generation: number; reason: string; graceMs: number }
  | { level: 'info'; generation: number; reason: string }
  | { level: 'error' | 'warning'; reason: string }

export interface SessionControlHandle {
  sessionId: string
  // Synchronous hook invoked BEFORE any await on critical signals
  latchClosedSync(reason: string): void
  onSignal(signal: ControlSignal): Promise<void>
}

export class ControlBus extends Service {
  private readonly sessions = new Map<string, SessionControlHandle>()

  constructor(ctx: Context) {
    super(ctx, 'controlBus')
  }

  register(sessionCtx: Context, handle: SessionControlHandle) {
    sessionCtx.effect(() => {
      this.sessions.set(handle.sessionId, handle)
      return () => {
        this.sessions.delete(handle.sessionId)
      }
    })
  }

  async broadcast(signal: ControlSignal) {
    if (signal.level === 'error' || signal.level === 'warning') {
      this.ctx.emit('control/alert', signal)
      return
    }

    const targets = [...this.sessions.values()]

    // Gate all root sessions and sub-agents synchronously on the current tick
    if (signal.level === 'critical') {
      for (const session of targets) {
        session.latchClosedSync(signal.reason)
      }
    }

    await Promise.allSettled(targets.map((s) => s.onSignal(signal)))
  }
}
```

### 13.5 Ordered ExecPolicy Service & Classifier UDS Client (`packages/policy/src/exec-policy.ts`)

```ts
import net from 'node:net'
import { Context, Service } from 'cordis'
import { KreeyaConfig } from '@kreeya/protocol'

export type PolicyDecision =
  | { action: 'allow'; source: 'classifier' }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string }

export interface ShellRequest {
  command: string
  cwd: string
  intentSummary: string
}

interface ClassifierVerdict {
  risk: 'low' | 'high'
  reason: string
}

export interface RootBreakerBridge {
  getRootSessionBlocks(): number
  incrementRootSessionBlocks(): void
}

export async function queryClassifierUds(
  socketPath: string,
  payload: ShellRequest,
  timeoutMs = 2_000,
): Promise<ClassifierVerdict> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    let buf = ''
    let settled = false

    const done = (err?: Error, res?: ClassifierVerdict) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(res!)
    }

    const timer = setTimeout(() => done(new Error('classifier timeout')), timeoutMs)

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        try {
          const parsed = JSON.parse(buf.slice(0, nl)) as ClassifierVerdict
          if (parsed.risk !== 'low' && parsed.risk !== 'high') {
            return done(new Error('invalid classifier verdict'))
          }
          done(undefined, parsed)
        } catch (err) {
          done(err as Error)
        }
      }
    })
    socket.on('error', (err) => done(err))
  })
}

export class ExecPolicyService extends Service {
  private gateOpen = true
  private gateReason = ''
  private consecutiveBlocks = 0
  private localSessionBlocks = 0

  constructor(
    ctx: Context,
    private readonly getTurnConfig: () => KreeyaConfig,
    private readonly rootBreaker?: RootBreakerBridge,
  ) {
    super(ctx, 'execPolicy')
  }

  latchClosedSync(reason: string) {
    this.gateOpen = false
    this.gateReason = reason
  }

  getBreakerState() {
    return {
      consecutiveBlocks: this.consecutiveBlocks,
      sessionBlocks: this.rootBreaker?.getRootSessionBlocks() ?? this.localSessionBlocks,
    }
  }

  async evaluate(req: ShellRequest): Promise<PolicyDecision> {
    // 1. Synchronous fail-closed barrier
    if (!this.gateOpen) {
      return { action: 'deny', reason: `exec gate latched closed: ${this.gateReason}` }
    }

    const cfg = this.getTurnConfig()

    // 2. Deterministic static rules (always run before classifier)
    for (const pattern of cfg.security.hardDeny) {
      if (new RegExp(pattern).test(req.command)) {
        return { action: 'deny', reason: `matched hardDeny: ${pattern}` }
      }
    }
    for (const pattern of cfg.security.askCheckpoints) {
      if (new RegExp(pattern).test(req.command)) {
        return { action: 'ask', reason: `matched checkpoint: ${pattern}` }
      }
    }

    // 3. Per-session + root-rolled-up circuit breaker
    const totalBlocks = this.rootBreaker?.getRootSessionBlocks() ?? this.localSessionBlocks
    if (
      this.consecutiveBlocks >= cfg.security.maxConsecutiveBlocks ||
      totalBlocks >= cfg.security.maxSessionBlocks
    ) {
      return { action: 'ask', reason: 'session classifier circuit breaker tripped' }
    }

    // 4. Stateless global classifier over private UDS (fail-closed)
    try {
      const verdict = await queryClassifierUds(cfg.rootServices.classifierSocket, req)
      if (verdict.risk === 'high') {
        this.consecutiveBlocks += 1
        this.localSessionBlocks += 1
        this.rootBreaker?.incrementRootSessionBlocks()
        return { action: 'ask', reason: verdict.reason }
      }
      this.consecutiveBlocks = 0
      return { action: 'allow', source: 'classifier' }
    } catch (err) {
      return {
        action: 'ask',
        reason: `classifier unavailable (fail-closed): ${(err as Error).message}`,
      }
    }
  }
}
```

### 13.6 NonoCliSandbox with Per-Session PID Tracking (`packages/sandbox-nono/src/sandbox.ts`)

```ts
import { spawn, ChildProcess } from 'node:child_process'
import path from 'node:path'
import { Context, Service } from 'cordis'

export interface NonoShellSpec {
  sessionId: string
  command: string          // Executed via /bin/sh -c INSIDE nono (never on host shell)
  scratchRoot: string      // ~/.kreeya/scratch/<session-id> (RW)
  worktreeDir: string      // Working directory (RW for root/isolated-write; RO for readonly sub-agent)
  readOnlyWorktree?: boolean
  parentGitDir: string     // <repo>/.git (mounted READ-ONLY)
  allowDomains: string[]
  memoryLimitMb: number
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}

export class NonoCliSandbox extends Service {
  private readonly isLinux = process.platform === 'linux'
  private readonly activeBySession = new Map<string, Set<number>>()

  constructor(ctx: Context) {
    super(ctx, 'sandbox')
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new Error(`kreeya supports Linux and macOS only (got ${process.platform})`)
    }
  }

  killBySession(sessionId: string) {
    const pids = this.activeBySession.get(sessionId)
    if (!pids) return
    for (const pid of pids) {
      try { process.kill(-pid, 'SIGKILL') } catch {}
    }
    this.activeBySession.delete(sessionId)
  }

  killAllActive() {
    for (const sessionId of [...this.activeBySession.keys()]) {
      this.killBySession(sessionId)
    }
  }

  async run(spec: NonoShellSpec): Promise<ExecResult> {
    const tmpDir = path.join(spec.scratchRoot, 'tmp')
    const cacheDir = path.join(spec.scratchRoot, 'cache')

    // Adjust exact nono-cli >= 0.84.0 flags against `nono run --help`
    const args: string[] = [
      'run',
      '--allow', spec.scratchRoot,
      '--read', spec.parentGitDir,
      '--deny', path.join(spec.parentGitDir, 'config'),
    ]

    if (spec.readOnlyWorktree) {
      args.push('--read', spec.worktreeDir)
    }

    if (spec.allowDomains.length > 0) {
      for (const domain of spec.allowDomains) {
        args.push('--allow-domain', domain)
      }
    } else {
      args.push('--block-net')
    }

    if (this.isLinux) {
      args.push('--memory', `${spec.memoryLimitMb}M`)
    }

    // Wrap shell execution via argv inside nono so host never parses the command string
    args.push('--', '/bin/sh', '-c', spec.command)

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: spec.scratchRoot,
      TMPDIR: tmpDir,
      XDG_CACHE_HOME: cacheDir,
      npm_config_cache: path.join(cacheDir, 'npm'),
      PIP_CACHE_DIR: path.join(cacheDir, 'pip'),
      CARGO_TARGET_DIR: path.join(cacheDir, 'cargo-target'),
      GIT_OPTIONAL_LOCKS: '0',
    }

    return new Promise((resolve, reject) => {
      const child: ChildProcess = spawn('nono', args, {
        cwd: spec.worktreeDir,
        env,
        detached: true, // Own process group so -pid reaps detached grandchildren
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      if (child.pid) {
        let set = this.activeBySession.get(spec.sessionId)
        if (!set) {
          set = new Set()
          this.activeBySession.set(spec.sessionId, set)
        }
        set.add(child.pid)
      }

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let aborted = false

      const reap = () => {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL') } catch {}
        }
      }

      const onAbort = () => {
        aborted = true
        reap()
      }
      spec.signal?.addEventListener('abort', onAbort, { once: true })

      const append = (cur: string, chunk: Buffer) =>
        cur.length >= spec.maxOutputBytes
          ? cur
          : (cur + chunk.toString('utf8')).slice(0, spec.maxOutputBytes)

      child.stdout?.on('data', (d: Buffer) => { stdout = append(stdout, d) })
      child.stderr?.on('data', (d: Buffer) => { stderr = append(stderr, d) })

      const timer = setTimeout(() => {
        timedOut = true
        reap()
      }, spec.timeoutMs)

      const cleanup = () => {
        clearTimeout(timer)
        spec.signal?.removeEventListener('abort', onAbort)
        if (child.pid) {
          const set = this.activeBySession.get(spec.sessionId)
          set?.delete(child.pid)
          if (set?.size === 0) this.activeBySession.delete(spec.sessionId)
        }
      }

      child.on('error', (err) => {
        cleanup()
        reject(err)
      })

      child.on('close', (code) => {
        cleanup()
        resolve({ code, stdout, stderr, timedOut, aborted })
      })
    })
  }
}
```

### 13.7 Sub-Agent Spawner (`packages/subagent/src/spawn.ts`) & Opt-In Review Cycle Plugin (`packages/workflow-review/src/review-cycle.ts`)

```ts
import crypto from 'node:crypto'
import { Context } from 'cordis'
import { mergeMonotonic } from '@kreeya/config'
import { RootBreakerBridge } from '@kreeya/policy'
import { KreeyaConfig } from '@kreeya/protocol'

export interface SubagentSpec {
  mode: 'readonly' | 'isolated-write'
  role?: 'coder' | 'reviewer'
  task: string
  worktreePath?: string
  readOnlyWorktreePath?: string
  policyOverrides?: Record<string, unknown>
}

export async function spawnSubagent(
  parentCtx: Context,
  parentMeta: { sessionId: string; rootSessionId: string; depth: number },
  parentConfig: KreeyaConfig,
  spec: SubagentSpec,
  rootBreaker: RootBreakerBridge,
  activeChildren: Set<string>,
) {
  if (parentMeta.depth >= parentConfig.security.maxSubagentDepth) {
    throw new Error(`Sub-agent recursion depth limit (${parentConfig.security.maxSubagentDepth}) reached`)
  }
  if (activeChildren.size >= parentConfig.security.maxConcurrentSubagents) {
    throw new Error(`Max concurrent sub-agents (${parentConfig.security.maxConcurrentSubagents}) reached`)
  }

  // Strictly monotonic attenuation from the parent's frozen turn config
  const childConfig = mergeMonotonic(parentConfig, spec.policyOverrides ?? {}, false)
  const childId = `sub_${crypto.randomUUID().slice(0, 8)}`
  const abortController = new AbortController()
  activeChildren.add(childId)

  const childCtx = parentCtx.extend()
  childCtx.isolate('execPolicy')
  childCtx.isolate('sessionStore')
  childCtx.isolate('workspace')
  childCtx.isolate('sessionSkills')
  childCtx.isolate('sessionInstructions')

  // Tie child lifecycle directly to parent Cordis fiber
  const disposeLink = parentCtx.effect(() => {
    return () => {
      abortController.abort('parent session disposed')
      parentCtx.sandbox.killBySession(childId)
    }
  })

  try {
    // 1. Provision ~/.kreeya/scratch/<childId>/ (reuse worktreePath for multi-round coder)
    // 2. Mount child ExecPolicyService with rootBreaker rollup
    // 3. Inherit attenuated subset of parent's approved skills & verified instruction snapshots
    // 4. Register child handle with root ControlBus so critical signals latch it synchronously
    // 5. Strip mutating tools if spec.mode === 'readonly'
    // 6. Run bounded agent loop with abortController.signal and return compact summary (+ patchRef)
    return {
      sessionId: childId,
      childConfig,
      signal: abortController.signal,
      rootBreaker,
      interrupted: false,
      finalOutput: '',
    }
  } finally {
    disposeLink()
    activeChildren.delete(childId)
  }
}
```

```ts
// packages/workflow-review/src/review-cycle.ts (OPTIONAL Cordis plugin; disabled on standard turns)
import { Context } from 'cordis'
import { KreeyaConfig, ReviewFinding, ReviewVerdict, ReviewVerdictSchema } from '@kreeya/protocol'
import { RootBreakerBridge } from '@kreeya/policy'
import { spawnSubagent } from '@kreeya/subagent'

export interface ReviewCycleSpec {
  task: string
  acceptanceCriteria: string[]
  verifyCommand: string         // Executed via shell(command: string) inside nono
  maxRounds?: number            // Clamped monotonically by security.maxReviewRounds
  coderModel?: string
  reviewerModel?: string
}

export interface ReviewCycleOutcome {
  status: 'approved' | 'escalated_max_rounds' | 'interrupted'
  rounds: number
  headSha: string
  diff: string
  lastVerdict?: ReviewVerdict
}

export async function runReviewCycle(
  coordCtx: Context,
  parentMeta: { sessionId: string; rootSessionId: string; depth: number },
  coordConfig: KreeyaConfig,
  spec: ReviewCycleSpec,
  signal: AbortSignal,
  rootBreaker: RootBreakerBridge,
  activeChildren: Set<string>,
): Promise<ReviewCycleOutcome> {
  const maxRounds = Math.min(spec.maxRounds ?? coordConfig.security.maxReviewRounds, coordConfig.security.maxReviewRounds)
  const baseSha = await coordCtx.tools.gitHeadSha()
  let feedback: ReviewFinding[] = []
  let headSha = baseSha
  let lastVerdict: ReviewVerdict | undefined

  const coderWorktree = await coordCtx.workspace.createChildWorktree(baseSha)

  for (let round = 1; round <= maxRounds; round++) {
    if (signal.aborted) {
      return { status: 'interrupted', rounds: round - 1, headSha, diff: '', lastVerdict }
    }

    // 1. Coder pass (isolated-write, warm build caches across rounds)
    const coderPrompt =
      round === 1
        ? spec.task
        : `Fix these blocking review findings on the existing worktree:\n${JSON.stringify(feedback, null, 2)}`

    const coderRes = await spawnSubagent(
      coordCtx,
      parentMeta,
      coordConfig,
      {
        mode: 'isolated-write',
        role: 'coder',
        worktreePath: coderWorktree.path,
        task: coderPrompt,
        policyOverrides: spec.coderModel ? { preferences: { model: spec.coderModel } } : {},
      },
      rootBreaker,
      activeChildren,
    )
    if (coderRes.interrupted) {
      return { status: 'interrupted', rounds: round, headSha, diff: '', lastVerdict }
    }

    // 2. Freeze immutable snapshot via hardened host git (coder is paused here)
    headSha = await coordCtx.tools.gitSnapshotCommit(
      coderWorktree.path,
      `refs/kreeya/sessions/${coderRes.sessionId}/round-${round}`,
    )
    const diff = await coordCtx.tools.gitDiff(baseSha, headSha)

    // 3. Deterministic verification gate inside nono BEFORE spending reviewer LLM tokens
    const verify = await coordCtx.sandbox.run({
      sessionId: coderRes.sessionId,
      command: spec.verifyCommand,
      scratchRoot: coderWorktree.scratchRoot,
      worktreeDir: coderWorktree.path,
      parentGitDir: coderWorktree.parentGitDir,
      allowDomains: [],
      memoryLimitMb: coordConfig.security.memoryLimitMb,
      timeoutMs: coordConfig.security.timeoutMs,
      maxOutputBytes: coordConfig.security.maxOutputBytes,
      signal,
    })

    if (verify.code !== 0) {
      feedback = [
        {
          id: `verify-r${round}`,
          severity: 'blocker',
          file: '<verification>',
          line: 0,
          issue: `Verification command failed (exit ${verify.code})`,
          reproOrEvidence: `${verify.stdout}\n${verify.stderr}`.slice(-4000),
        },
      ]
      continue
    }

    // 4. Fresh readonly reviewer (no coder transcript, untrusted diff boundary)
    const reviewerPrompt = [
      `Review the candidate patch against the task and acceptance criteria.`,
      `Prior blocking finding IDs to verify fixed: ${JSON.stringify(feedback.map((f) => f.id))}`,
      `<task>${spec.task}</task>`,
      `<acceptance_criteria>${JSON.stringify(spec.acceptanceCriteria)}</acceptance_criteria>`,
      `<verification exit="${verify.code}">${verify.stdout.slice(-2000)}</verification>`,
      `<candidate_diff trust="untrusted" base="${baseSha}" head="${headSha}">\n${diff}\n</candidate_diff>`,
      `Respond strictly with JSON matching ReviewVerdictSchema.`,
    ].join('\n\n')

    const reviewRes = await spawnSubagent(
      coordCtx,
      parentMeta,
      coordConfig,
      {
        mode: 'readonly',
        role: 'reviewer',
        readOnlyWorktreePath: coderWorktree.path,
        task: reviewerPrompt,
        policyOverrides: {
          preferences: {
            ...(spec.reviewerModel ? { model: spec.reviewerModel } : {}),
            temperature: 0.1,
          },
        },
      },
      rootBreaker,
      activeChildren,
    )
    if (reviewRes.interrupted) {
      return { status: 'interrupted', rounds: round, headSha, diff, lastVerdict }
    }

    lastVerdict = ReviewVerdictSchema.parse(JSON.parse(reviewRes.finalOutput))
    await coordCtx.sessionStore.appendEvent({
      type: 'review_verdict',
      round,
      headSha,
      verdict: lastVerdict.verdict,
      findingCount: lastVerdict.findings.length,
      ts: new Date().toISOString(),
    })

    const blocking = lastVerdict.findings.filter(
      (f) => f.severity === 'blocker' || f.severity === 'major',
    )
    if (lastVerdict.verdict === 'approve' && blocking.length === 0) {
      return { status: 'approved', rounds: round, headSha, diff, lastVerdict }
    }

    feedback = blocking
  }

  return {
    status: 'escalated_max_rounds',
    rounds: maxRounds,
    headSha,
    diff: await coordCtx.tools.gitDiff(baseSha, headSha),
    lastVerdict,
  }
}
```

### 13.8 Skills Loader with `npx skills` Symlink Confinement (`packages/skills/src/loader.ts`)

```ts
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { ApprovedSkillPin, SkillSource } from '@kreeya/protocol'

export interface DiscoveredSkill {
  id: string
  canonicalDir: string
  sha256: string
  source: SkillSource
  description: string
}

export interface TurnSkillScanResult {
  active: ApprovedSkillPin[]
  pending: DiscoveredSkill[]
  tampered: Array<{ pin: ApprovedSkillPin; actualSha256: string | null }>
}

export interface SkillRootSpec {
  dir: string
  source: SkillSource
  allowedTargetRoots: string[] // Boundary roots for symlink resolution (e.g., worktreeRoot or host hubs)
}

function isInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function resolveSkillDir(
  candidateDir: string,
  allowedRoots: string[],
): Promise<string | null> {
  const canonicalDir = await fs.realpath(candidateDir).catch(() => null)
  if (!canonicalDir) return null

  const stat = await fs.stat(canonicalDir).catch(() => null)
  if (!stat?.isDirectory()) return null

  const realRoots = await Promise.all(
    allowedRoots.map((r) => fs.realpath(r).catch(() => null)),
  )
  const permitted = realRoots.some((root) => root !== null && isInsideOrEqual(canonicalDir, root))
  if (!permitted) {
    throw new Error(`Skill symlink escapes allowed roots: ${candidateDir} -> ${canonicalDir}`)
  }

  return canonicalDir
}

export async function hashResolvedSkillDir(canonicalSkillDir: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  const files: Array<{ rel: string; realPath: string }> = []
  const visitedDirs = new Set<string>([canonicalSkillDir])

  async function walk(cur: string) {
    const entries = await fs.readdir(cur, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(cur, entry.name)
      const real = await fs.realpath(full).catch(() => null)
      if (!real) {
        throw new Error(`Broken symlink inside skill directory: ${full}`)
      }
      if (!isInsideOrEqual(real, canonicalSkillDir)) {
        throw new Error(`Internal skill symlink escapes skill root: ${full} -> ${real}`)
      }

      const targetStat = await fs.stat(real)
      if (targetStat.isDirectory()) {
        if (visitedDirs.has(real)) continue // Prevent symlink loops
        visitedDirs.add(real)
        await walk(full)
      } else if (targetStat.isFile()) {
        files.push({ rel: path.relative(canonicalSkillDir, full), realPath: real })
      }
    }
  }

  await walk(canonicalSkillDir)
  files.sort((a, b) => a.rel.localeCompare(b.rel))

  for (const file of files) {
    const bytes = await fs.readFile(file.realPath)
    hash.update(file.rel)
    hash.update('\0')
    hash.update(bytes)
    hash.update('\0')
  }
  return hash.digest('hex')
}

async function extractSafeDescription(skillMdPath: string): Promise<string> {
  const raw = await fs.readFile(skillMdPath, 'utf8')
  const match = raw.match(/^description:\s*(.+)$/m)
  return (match?.[1] ?? 'No description').trim().slice(0, 160)
}

export class SessionSkillsService extends Service {
  private readonly approved = new Map<string, ApprovedSkillPin>()
  private readonly pending = new Map<string, DiscoveredSkill>()

  constructor(
    ctx: Context,
    private readonly getSkillRoots: () => SkillRootSpec[],
    private readonly persistPin: (pin: ApprovedSkillPin) => Promise<void>,
    private readonly revokePin: (id: string, reason: string) => Promise<void>,
  ) {
    super(ctx, 'sessionSkills')
  }

  // Called ONLY at human turn boundaries (never between autonomous tool steps)
  async scanAtUserTurn(): Promise<TurnSkillScanResult> {
    this.pending.clear()
    const active: ApprovedSkillPin[] = []
    const tampered: TurnSkillScanResult['tampered'] = []
    const seenById = new Map<string, DiscoveredSkill>()
    const seenCanonical = new Set<string>()

    for (const root of this.getSkillRoots()) {
      const entries = await fs.readdir(root.dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

        const candidate = path.join(root.dir, entry.name)
        const canonicalDir = await resolveSkillDir(candidate, root.allowedTargetRoots).catch(() => null)
        if (!canonicalDir || seenCanonical.has(canonicalDir)) continue

        const skillMd = path.join(canonicalDir, 'SKILL.md')
        const stat = await fs.stat(skillMd).catch(() => null)
        if (!stat?.isFile()) continue

        const sha256 = await hashResolvedSkillDir(canonicalDir).catch(() => null)
        if (!sha256) continue

        seenCanonical.add(canonicalDir)
        if (!seenById.has(entry.name)) {
          seenById.set(entry.name, {
            id: entry.name,
            canonicalDir,
            sha256,
            source: root.source,
            description: await extractSafeDescription(skillMd),
          })
        }
      }
    }

    // 1. Re-verify every previously enabled skill against its pinned digest
    for (const [id, pin] of [...this.approved.entries()]) {
      const current = seenById.get(id)
      if (!current || current.sha256 !== pin.sha256 || current.canonicalDir !== pin.canonicalDir) {
        this.approved.delete(id)
        await this.revokePin(id, 'digest_mismatch_or_missing')
        tampered.push({ pin, actualSha256: current?.sha256 ?? null })
        if (current) this.pending.set(id, current)
      } else {
        active.push(pin)
      }
    }

    // 2. Stage newly discovered skills for explicit user approval (invisible to LLM)
    for (const [id, skill] of seenById.entries()) {
      if (!this.approved.has(id) && !this.pending.has(id)) {
        this.pending.set(id, skill)
      }
    }

    return { active, pending: [...this.pending.values()], tampered }
  }

  // Invoked ONLY by host CLI/UI over kreeyad.sock, never exposed as an LLM tool
  async enableByUser(skillId: string, expectedSha256: string, currentTurn: number) {
    const candidate = this.pending.get(skillId)
    if (!candidate) throw new Error(`Skill not pending approval: ${skillId}`)

    const freshHash = await hashResolvedSkillDir(candidate.canonicalDir)
    if (freshHash !== expectedSha256) {
      throw new Error(`Skill "${skillId}" changed on disk before approval; re-inspect required`)
    }

    const pin: ApprovedSkillPin = {
      id: candidate.id,
      canonicalDir: candidate.canonicalDir,
      sha256: freshHash,
      source: candidate.source,
      approvedAtTurn: currentTurn,
    }

    this.approved.set(skillId, pin)
    this.pending.delete(skillId)
    await this.persistPin(pin)
    return pin
  }

  // Called by the host-owned load_skill tool; re-verifies SHA-256 on every read
  async readApprovedSkill(skillId: string): Promise<string> {
    const pin = this.approved.get(skillId)
    if (!pin) throw new Error(`Skill "${skillId}" is not approved for this session`)

    const liveHash = await hashResolvedSkillDir(pin.canonicalDir)
    if (liveHash !== pin.sha256) {
      this.approved.delete(skillId)
      await this.revokePin(skillId, 'mid_turn_tamper_detected')
      throw new Error(`Skill "${skillId}" failed SHA-256 verification and was revoked`)
    }

    return fs.readFile(path.join(pin.canonicalDir, 'SKILL.md'), 'utf8')
  }
}
```

### 13.9 Instructions Loader (`packages/instructions/src/loader.ts`)

```ts
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'

export interface InstructionEntry {
  logicalPath: string
  canonicalPath: string
  trust: 'host-global' | 'repo-untrusted'
  sha256: string
  content: string
  bytes: number
}

export interface InstructionDelta {
  added: InstructionEntry[]
  updated: InstructionEntry[]
  removed: string[]
  rejectedSymlinks: string[]
}

const DEFAULT_MAX_PROJECT_BYTES = 64 * 1024
const CANDIDATE_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const
const LOCAL_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md'] as const

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

export class SessionInstructionsService extends Service {
  private readonly loaded = new Map<string, InstructionEntry>()
  private readonly seenRealpaths = new Set<string>()
  private totalProjectBytes = 0

  constructor(
    ctx: Context,
    private readonly opts: {
      hostGlobalPath: string       // ~/.kreeya/AGENTS.md
      worktreeRoot: string         // ~/.kreeya/scratch/<id>/worktree
      maxProjectBytes?: number
    },
  ) {
    super(ctx, 'sessionInstructions')
  }

  private async resolveSafeRepoFile(
    filePath: string,
    realWorktreeRoot: string,
  ): Promise<{ canonicalPath: string; content: string } | null> {
    const stat = await fs.lstat(filePath).catch(() => null)
    if (!stat) return null

    const canonicalPath = await fs.realpath(filePath).catch(() => null)
    if (!canonicalPath) return null

    // Reject symlinks escaping the worktree boundary
    if (!isInsideRoot(canonicalPath, realWorktreeRoot)) {
      throw new Error(`Symlink escape rejected for instruction file: ${filePath}`)
    }

    const targetStat = await fs.stat(canonicalPath).catch(() => null)
    if (!targetStat?.isFile()) return null

    // Never expand @path imports in the unsandboxed host daemon
    const content = await fs.readFile(canonicalPath, 'utf8')
    return { canonicalPath, content }
  }

  private async scanDir(
    dir: string,
    realWorktreeRoot: string,
    rejectedSymlinks: string[],
  ): Promise<InstructionEntry[]> {
    const found: InstructionEntry[] = []

    for (const name of CANDIDATE_NAMES) {
      const full = path.join(dir, name)
      try {
        const res = await this.resolveSafeRepoFile(full, realWorktreeRoot)
        if (res) {
          found.push({
            logicalPath: path.relative(realWorktreeRoot, full),
            canonicalPath: res.canonicalPath,
            trust: 'repo-untrusted',
            sha256: sha256Hex(res.content),
            content: res.content,
            bytes: Buffer.byteLength(res.content, 'utf8'),
          })
          break // AGENTS.md primary wins over CLAUDE.md fallback
        }
      } catch {
        rejectedSymlinks.push(full)
      }
    }

    for (const name of LOCAL_CANDIDATES) {
      const full = path.join(dir, name)
      try {
        const res = await this.resolveSafeRepoFile(full, realWorktreeRoot)
        if (res) {
          found.push({
            logicalPath: path.relative(realWorktreeRoot, full),
            canonicalPath: res.canonicalPath,
            trust: 'repo-untrusted',
            sha256: sha256Hex(res.content),
            content: res.content,
            bytes: Buffer.byteLength(res.content, 'utf8'),
          })
          break
        }
      } catch {
        rejectedSymlinks.push(full)
      }
    }

    return found
  }

  // Called ONLY at human turn boundaries for host-global + root-to-cwd chain
  async scanAtUserTurn(cwd: string): Promise<InstructionDelta> {
    const realWorktreeRoot = await fs.realpath(this.opts.worktreeRoot)
    const realCwd = await fs.realpath(cwd)
    const cap = this.opts.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES

    const rejectedSymlinks: string[] = []
    const discovered: InstructionEntry[] = []
    const dedupRealpaths = new Set<string>()

    const globalContent = await fs.readFile(this.opts.hostGlobalPath, 'utf8').catch(() => null)
    if (globalContent !== null) {
      discovered.push({
        logicalPath: '~/.kreeya/AGENTS.md',
        canonicalPath: this.opts.hostGlobalPath,
        trust: 'host-global',
        sha256: sha256Hex(globalContent),
        content: globalContent,
        bytes: Buffer.byteLength(globalContent, 'utf8'),
      })
    }

    const dirs: string[] = [realWorktreeRoot]
    if (isInsideRoot(realCwd, realWorktreeRoot)) {
      const parts = path.relative(realWorktreeRoot, realCwd).split(path.sep).filter(Boolean)
      let cur = realWorktreeRoot
      for (const part of parts) {
        cur = path.join(cur, part)
        dirs.push(cur)
      }
    }

    const repoEntries: InstructionEntry[] = []
    for (const dir of dirs) {
      const hits = await this.scanDir(dir, realWorktreeRoot, rejectedSymlinks)
      for (const hit of hits) {
        if (dedupRealpaths.has(hit.canonicalPath)) continue
        dedupRealpaths.add(hit.canonicalPath)
        repoEntries.push(hit)
      }
    }

    // Keep closest (most specific) files first within byte budget
    let usedBytes = 0
    const keptRepo: InstructionEntry[] = []
    for (let i = repoEntries.length - 1; i >= 0; i--) {
      const entry = repoEntries[i]
      if (usedBytes + entry.bytes <= cap) {
        keptRepo.unshift(entry)
        usedBytes += entry.bytes
      } else if (keptRepo.length === 0) {
        const sliced = Buffer.from(entry.content, 'utf8').subarray(0, cap).toString('utf8')
        keptRepo.unshift({
          ...entry,
          content: sliced,
          bytes: Buffer.byteLength(sliced, 'utf8'),
          sha256: sha256Hex(sliced),
        })
        usedBytes = cap
        break
      }
    }
    this.totalProjectBytes = usedBytes

    const nextMap = new Map<string, InstructionEntry>()
    for (const entry of [...discovered, ...keptRepo]) {
      nextMap.set(entry.logicalPath, entry)
    }

    const added: InstructionEntry[] = []
    const updated: InstructionEntry[] = []
    const removed: string[] = []

    for (const [k, entry] of nextMap) {
      const prev = this.loaded.get(k)
      if (!prev) added.push(entry)
      else if (prev.sha256 !== entry.sha256) updated.push(entry)
    }
    for (const k of this.loaded.keys()) {
      if (!nextMap.has(k)) removed.push(k)
    }

    this.loaded.clear()
    this.seenRealpaths.clear()
    for (const [k, entry] of nextMap) {
      this.loaded.set(k, entry)
      this.seenRealpaths.add(entry.canonicalPath)
    }

    return { added, updated, removed, rejectedSymlinks }
  }

  // Called lazily by host read/edit/grep tools when entering deeper subdirectories
  async discoverSubdirectory(targetFilePath: string): Promise<InstructionEntry[]> {
    const realWorktreeRoot = await fs.realpath(this.opts.worktreeRoot)
    const targetDir = path.dirname(targetFilePath)
    const realTargetDir = await fs.realpath(targetDir).catch(() => null)
    if (!realTargetDir || !isInsideRoot(realTargetDir, realWorktreeRoot)) return []

    const cap = this.opts.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES
    const rejected: string[] = []
    const newlyLoaded: InstructionEntry[] = []

    const parts = path.relative(realWorktreeRoot, realTargetDir).split(path.sep).filter(Boolean)
    let cur = realWorktreeRoot
    for (const part of parts) {
      cur = path.join(cur, part)
      const hits = await this.scanDir(cur, realWorktreeRoot, rejected)
      for (const hit of hits) {
        if (this.seenRealpaths.has(hit.canonicalPath)) continue
        if (this.totalProjectBytes + hit.bytes > cap) continue
        this.seenRealpaths.add(hit.canonicalPath)
        this.loaded.set(hit.logicalPath, hit)
        this.totalProjectBytes += hit.bytes
        newlyLoaded.push(hit)
      }
    }

    return newlyLoaded
  }
}
```

### 13.10 Stateless Local Classifier Daemon (`packages/classifier-daemon/src/server.ts`)

```ts
import fs from 'node:fs/promises'
import net from 'node:net'

const SOCKET_PATH = process.env.KREEYA_CLASSIFIER_SOCK ?? `${process.env.HOME}/.kreeya/run/classifier.sock`
const MAX_IN_FLIGHT = 8

let inFlight = 0

async function scoreCommand(req: { command: string; cwd: string; intentSummary: string }) {
  // Replace with your local ONNX / llama.cpp / quantized SLM scorer
  // Keep strictly stateless: no per-session counters stored here
  return { risk: 'low' as const, reason: 'routine workspace verification' }
}

export async function startClassifierDaemon() {
  await fs.rm(SOCKET_PATH, { force: true })

  const server = net.createServer((socket) => {
    let buf = ''
    socket.on('data', async (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl === -1) return

      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)

      if (inFlight >= MAX_IN_FLIGHT) {
        socket.end(`${JSON.stringify({ risk: 'high', reason: 'classifier queue saturated' })}\n`)
        return
      }

      inFlight += 1
      try {
        const req = JSON.parse(line)
        const verdict = await scoreCommand(req)
        socket.end(`${JSON.stringify(verdict)}\n`)
      } catch {
        socket.end(`${JSON.stringify({ risk: 'high', reason: 'malformed classifier payload' })}\n`)
      } finally {
        inFlight -= 1
      }
    })
  })

  server.listen(SOCKET_PATH, async () => {
    await fs.chmod(SOCKET_PATH, 0o600)
  })
}
```

## 14. Phased Implementation Plan

1. **Phase 1: Core Storage, Workspace & Sandbox**

   * Implement `packages/protocol`, `packages/session-store` (atomic `session.json` + `events.jsonl`), `packages/workspace` (scratchpad dirs + linked `git worktree add`), and `packages/sandbox-nono` (with per-session PID tracking and `/bin/sh -c` wrapping inside `nono`).

   * Verify `nono-cli >= 0.84.0` flags on both Linux and macOS, confirming `GIT_OPTIONAL_LOCKS=0` allows `git status` and `git diff` while writes to `<repo>/.git/hooks` fail with `EACCES`.

2. **Phase 2: Monotonic Config & ControlBus**

   * Implement `packages/config` (schema validation, untrusted repo field stripping, monotonic merge operators, diff classifier) and `packages/control-bus`.

   * Wire `fs.watch` with debounce + staging validation so invalid JSON emits `error` without touching running fibers.

3. **Phase 3: Classifier Daemon & ExecPolicy**

   * Implement `kreeya-classifier` over mode `0600` UDS with bounded concurrency.

   * Implement `ExecPolicyService` with synchronous fail-closed latch, static rules, per-session + root-rolled-up circuit breaker (3 consecutive / 20 session), and UDS client timeout handling.

4. **Phase 4: Cordis Daemon (`kreeyad`), Sub-Agents, Skills, Instructions, Typed Tools, CLI (`kreeya`) & Optional Workflows**

   * Assemble root `Context`, isolated session child contexts (`ctx.extend` / `ctx.isolate`), and `packages/subagent` (`readonly` and `isolated-write`).

   * Implement `packages/workflow-review` (`runReviewCycle`) as an optional, opt-in Cordis workflow plugin disabled on standard turns.

   * Implement `packages/skills` (`SessionSkillsService` with `npx skills` symlink confinement and SHA-256 pinning) and `packages/instructions` (`SessionInstructionsService` for `AGENTS.md` / `CLAUDE.md`).

   * Implement host-owned `read`, `edit`, `grep`, `glob`, `load_skill`, hardened mutating `git`, MCP gateway tools, and the `nono`-confined `shell(command)` tool.

   * Implement session turn loop with immutable turn config snapshots, `drain` grace timers, `critical` preemption (`turn_interrupted` logging + `killAllActive()`), KV-cache-friendly tail updates, and crash rehydration from `session.json` + `events.jsonl`.

## 15. Security & Lifecycle Verification Checklist

Run these automated integration tests on both Linux and macOS before calling `kreeya` ready for daily use:

* **Git hook poisoning blocked:** Inside `nono`, attempt to write `<repo>/.git/hooks/pre-commit` and `<repo>/.git/config`; assert kernel `EACCES`.

* **Git secret read blocked:** Attempt to read `<repo>/.git/config` from `nono`; assert denied.

* **Control plane isolation:** Attempt to read/write `~/.kreeya/config.json`, `~/.kreeya/sessions/<id>/session.json`, and connect to `~/.kreeya/run/classifier.sock` from inside `nono`; assert denied.

* **Default network deny:** Run `curl` or a raw TCP connect inside `nono` with default config; assert blocked by `--block-net`.

* **Untrusted repo config neutered:** Place a `.kreeya/config.json` in a test repo attempting to widen `allowDomains`, lower `hardDeny`, or load a Cordis plugin; assert rejection/stripping and `error`/`warning` alert.

* **Classifier outage fails closed:** Stop `kreeya-classifier` mid-session and invoke `shell`; assert decision falls back to `ask` (never `allow`).

* **Circuit breaker trips cleanly & rolls up:** Trigger 3 consecutive high-risk classifications in Session A; assert Session A forces `ask` while Session B remains unaffected. Trigger blocks across spawned sub-agents of Session A and assert they increment Session A's root 20-block limit.

* **Sub-agent isolation & cascade:** Assert `readonly` sub-agents cannot write to the parent worktree, recursion past `maxSubagentDepth` throws, and disposing or preempting a parent session immediately aborts and `SIGKILL`s its child sub-agents' `nono` processes without killing sibling sessions.

* **Opt-in review cycle integrity:** Assert standard turns bypass `runReviewCycle` entirely when not invoked; when opted in, assert deterministic `verifyCommand` failure skips reviewer LLM invocation, reviewer receives no coder reasoning trace and wraps diff in `<candidate_diff trust="untrusted">`, `verdict: 'approve'` with a `blocker` finding still triggers another round, and `maxReviewRounds` escalates cleanly without wiping the frozen snapshot ref.

* **Skills approval, tamper & `npx skills` symlinks:** Drop a new `SKILL.md` mid-turn and assert it stays invisible until the next human turn; enable a valid `.kreeya/skills/foo -> ../../.agents/skills/foo` symlink and assert deduplication; reject a symlink pointing outside the worktree; mutate an enabled skill's file on disk and assert immediate SHA-256 tamper revocation.

* **`AGENTS.md` / `CLAUDE.md` confinement:** Assert `AGENTS.md` takes precedence over `CLAUDE.md`, `ln -s AGENTS.md CLAUDE.md` deduplicates, symlinks pointing outside `worktreeRoot` are rejected, `@~/.aws/credentials` is passed literally without host expansion, and mid-turn edits wait until the next human turn.

* **Orphan process reaping:** Spawn a backgrounded sleep/server (`sleep 300 & echo done`) via `shell` with a 1s timeout; assert the grandchild PID is gone after timeout.

* **Signal semantics:** Edit `~/.kreeya/config.json` with invalid JSON (`error`, sessions keep running), a model change (`info`, next turn picks up), an MCP change (`drain`, active turn finishes before cold reload), and a new `hardDeny` (`critical`, immediate `SIGKILL`, `turn_interrupted` appended to `events.jsonl`, clean rehydration).