# Gating commands with ExecPolicy and the safety classifier

## Intent

Every `shell()` invocation passes through five sequential checks before `NonoCliSandbox` spawns a process. Static rules and the circuit breaker enforce hard boundaries; the stateless `kreeya-classifier` daemon triages ambiguous commands inside those boundaries.

## Design decisions

### Separating stateless inference from per-session state

`kreeya-classifier` holds zero per-session counters. Circuit breaker counters (`consecutiveBlocks`, `sessionBlocks`) live inside each session's isolated `ExecPolicyService` and persist in `session.json`. One noisy session cannot trip another session's breaker, and restarting `kreeyad` restores the prior block counts instead of resetting them to zero.

### Scoring commands with the `sandboxEnvelope`

Because `nono` enforces `--block-net` and read-only parent `.git` at the kernel level, `ExecPolicyService` sends `{ command, cwd, intentSummary, sandboxEnvelope, role }` over `classifier.sock`. The scorer sees `scratchRoot`, `readOnlyPaths`, `denyPaths`, `allowDomains`, and `netBlocked`, allowing it to flag egress commands when `allowDomains` is non-empty and focus on destructive or obfuscated local operations when network access is blocked.

### Failing closed on size, confidence, and outages

Attackers pad malicious commands with comments to hide payloads past naive truncation limits, or supply a benign `intentSummary` to launder a dangerous command. `RiskScorer` implementations reject any command exceeding `MAX_COMMAND_CHARS` (8,000 characters) straight to `high` risk without truncating, treat `intentSummary` as untrusted data, and upgrade any `low` verdict with `confidence < 0.7` to `high` on the host side.

The daemon enforces an internal inference timeout (`1_800ms`) shorter than `ExecPolicyService`'s UDS timeout (`2_500ms`) so slow backends return a structured fail-closed verdict before the socket aborts.

### Rolling out with `classifierMode`

`rootServices.classifierMode` accepts `'off'`, `'shadow'`, or `'enforce'`. Because it lives under `rootServices`, untrusted repository configs cannot weaken it. In `shadow` mode, `ExecPolicyService` calls `kreeya-classifier`, logs `{ command, risk, category, confidence, reason, latencyMs, modelId }` to `events.jsonl`, and still returns `ask`.

## API walkthrough

### Evaluating a shell request (`ExecPolicyService`)

`ExecPolicyService.evaluate(req)` executes four stages in order:

1. **Synchronous gate:** Returns `deny` if `latchClosedSync(reason)` has closed the gate.
2. **Static rules:** Matches `security.hardDeny` (`deny`) and `security.askCheckpoints` (`ask`).
3. **Circuit breaker:** Returns `ask` if `consecutiveBlocks >= maxConsecutiveBlocks` (default 3) or root `sessionBlocks >= maxSessionBlocks` (default 20).
4. **Classifier UDS call:** Queries `classifier.sock` and respects `classifierMode`.

### Wiring a custom inference backend (`RiskScorer`)

Implement `RiskScorer` (`modelId`, `warmup()`, `score(req, signal)`, `health()`) and pass it to `startClassifierDaemon({ riskScorer })`. `LlamaServerScorer` targets any OpenAI-compatible `llama-server` `/v1/chat/completions` endpoint with strict `json_schema` output; `HeuristicRiskScorer` provides a zero-dependency local fallback.
