# Gating commands with ExecPolicy and the safety classifier

## Intent

Every `shell()` invocation passes four policy checks in `ExecPolicyService`, then runs confined in a `NonoCliSandbox` child. Counting that confined run, the gate has five stages. Static rules and the circuit breaker enforce hard boundaries; the stateless `kreeya-classifier` daemon triages ambiguous commands inside those boundaries.

## Design decisions

### Separating stateless inference from per-session state

`kreeya-classifier` holds zero per-session counters. Circuit breaker counters (`consecutiveBlocks`, `sessionBlocks`) live inside each session's isolated `ExecPolicyService` and persist in `session.json`. One noisy session cannot trip another session's breaker, and restarting `kreeyad` restores the prior block counts instead of resetting them to zero.

### Scoring commands with the `sandboxEnvelope`

Because `nono` enforces `--block-net` and read-only parent `.git` at the kernel level, `ExecPolicyService` sends `{ command, cwd, intentSummary, sandboxEnvelope, role }` over `classifier.sock`. The scorer sees `scratchRoot`, `readOnlyPaths`, `denyPaths`, `allowDomains`, and `netBlocked`, allowing it to flag egress commands when `allowDomains` is non-empty and focus on destructive or obfuscated local operations when network access is blocked.

### Failing closed on size, confidence, and outages

Attackers pad malicious commands with comments to hide payloads past naive truncation limits, or supply a benign `intentSummary` to launder a dangerous command. `RiskScorer` implementations reject any command exceeding `MAX_COMMAND_CHARS` (8,000 characters) straight to `high` risk without truncating, treat `intentSummary` as untrusted data, and upgrade any `low` verdict with `confidence < 0.7` to `high` on the host side.

The daemon enforces an internal inference timeout (`1_800ms`) shorter than `ExecPolicyService`'s UDS timeout (`2_500ms`) so slow backends return a structured fail-closed verdict before the socket aborts.

### Gating mutating tools on fail-closed `/trust`

Before the user runs `/trust` in a repository, `defaultTurnHandler` and `buildLlmToolsForSession` default `isRepoTrusted` fail-closed (`=== true`, missing means untrusted). In untrusted workspaces, `write_file`, `edit_file`, `git_commit`, `run_shell`, and `apply_subagent_changes` are omitted from the model's tool definitions, direct `!cmd` shell requests return `[untrusted-workspace]`, and `spawn_subagent` downgrades to `readonly` with `isRepoTrusted` propagated into every child runner.

### Routing `policy:ask` approvals to the root TUI

When `ExecPolicyService` returns `ask` (in `shadow` mode, on `askCheckpoints`, or on `high` classifier verdicts in `enforce` mode), `defaultTurnHandler` requests human approval through `ApprovalBrokerService`. Both root and sub-agent shell calls pass `rootSessionId` so approval modals always appear on the user's attached TUI instead of stalling on an unattached child session ID.

### Tightening built-in heuristic rules

`HeuristicRiskScorer` treats recursive deletion of any target (`rm -rf <path>`) as `destructive_local` (`high` risk) and flags inline code execution (`python -c`, `node -e`, `ruby -e`, `perl -e`) as `obfuscated_exec` (`high` risk) alongside network egress, privilege escalation, and credential-path access.

### Auto-starting the built-in classifier

Requiring users to launch a second daemon before running `kreeya` causes every shell call to fail closed with `ENOENT` on first run. When `KreeyaDaemon` starts with `autoStartClassifier: true` (the default in both `kreeyad` and the embedded CLI daemon), it probes `rootServices.classifierSocket` with `{"op":"health"}`. If an external classifier responds, `kreeyad` attaches to it and leaves its lifecycle untouched. If no listener exists and `classifierMode` is not `'off'`, `kreeyad` starts `startClassifierDaemon()` in-process with `HeuristicRiskScorer` (or `LlamaServerScorer` when `KREEYA_CLASSIFIER_URL` is set) and closes it on daemon shutdown.

### Rolling out with `classifierMode`

`rootServices.classifierMode` accepts `'off'`, `'shadow'`, or `'enforce'`. Because it lives under `rootServices`, untrusted repository configs cannot weaken it. In `shadow` mode, `ExecPolicyService` calls `kreeya-classifier`, logs `{ command, risk, category, confidence, reason, latencyMs, modelId }` to `events.jsonl`, and still returns `ask`. Switch modes at runtime with `/classifier <status|off|shadow|enforce>` or in Settings (`Ctrl+,` → `3:Security`).

## Related

- [Running sandboxed commands (APIs)](../apis/running-sandboxed-commands.md)
- [Replacing the classifier backend](../extending/replacing-the-classifier-backend.md)
- [Confining shell commands with nono](./confining-shell-commands-with-nono.md)
