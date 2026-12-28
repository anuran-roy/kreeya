# Reference: Policy, Classifier Daemon, and Sandbox

## `@kreeya/policy`

Exports `ExecPolicyService`, `queryClassifierUds`, and `queryClassifierHealthUds` (`packages/policy/src/exec-policy.ts`).

### Functions

- **`queryClassifierUds(socketPath: string, req: ClassifierWireRequest, timeoutMs = 2_500): Promise<ClassifierVerdict>`**
- **`queryClassifierHealthUds(socketPath: string, timeoutMs = 1_500): Promise<ClassifierHealthResult>`**

### `ExecPolicyService` (Cordis Service `'execPolicy'`)

- `new ExecPolicyService(ctx, getTurnConfig, rootBreakerOrOpts?, classifierTimeoutMs = 2_500)`
  `ExecPolicyOptions`: `{ rootBreaker?, initialBreaker?, classifierTimeoutMs?, getSandboxEnvelope?, onClassifierVerdict? }`.
- `isGateOpen: boolean`
- `latchClosedSync(reason: string): void` — Closes the gate synchronously; all subsequent `evaluate()` calls return `deny`.
- `reopenGate(): void`
- `getBreakerState(): { consecutiveBlocks: number; sessionBlocks: number }`
- `createRootBreakerBridge(): RootBreakerBridge` — Returns a bridge allowing child sub-agent policies to roll high-risk blocks up to the root session's `sessionBlocks`.
- `evaluate(req: ShellRequest): Promise<PolicyDecision>` — Runs gate check → `hardDeny` / `askCheckpoints` → 3/20 circuit breaker → `classifierMode` (`off` / `shadow` / `enforce`) + UDS classifier call with `sandboxEnvelope`.

---

## `@kreeya/classifier-daemon`

Exports `startClassifierDaemon`, `LlamaServerScorer`, `HeuristicRiskScorer`, and schemas (`packages/classifier-daemon/src/scorer.ts`, `packages/classifier-daemon/src/server.ts`).

### Schemas & Constants

- **`RiskCategorySchema`**: `'safe_workspace_op' | 'destructive_local' | 'network_exfil' | 'credential_access' | 'obfuscated_exec' | 'persistence_or_hook' | 'sandbox_escape_attempt' | 'uncertain'`.
- **`ClassifierRequestSchema`**: `{ command, cwd, intentSummary?, sandboxEnvelope, role? }`.
- **`ClassifierVerdictSchema`**: `{ risk: 'low' | 'high', category, confidence, reason }`.
- **`MAX_COMMAND_CHARS`**: `8_000`.
- **`MIN_LOW_RISK_CONFIDENCE`**: `0.7`.

### `RiskScorer` Interface & Implementations

- **`RiskScorer`**: `{ readonly modelId: string; warmup(): Promise<void>; score(req, signal): Promise<ClassifierVerdict>; health(): Promise<boolean> }`
- **`LlamaServerScorer(modelId, baseUrl, apiKey?)`**: Calls `/health` and `/v1/chat/completions` with strict `json_schema`, `temperature: 0`, `max_tokens: 128`, rejects commands `> MAX_COMMAND_CHARS`, and upgrades `low` verdicts with `confidence < 0.7` to `high`.
- **`HeuristicRiskScorer(modelId = 'heuristic-guard-v1')`**: Stateless deterministic scorer honoring `MAX_COMMAND_CHARS` and `sandboxEnvelope`; flags recursive deletes (`rm -rf <any-path>`), inline interpreters (`python -c`, `node -e`, `ruby -e`, `perl -e`), obfuscation, credential/control-path access, and network egress as `high` risk.

### `startClassifierDaemon(opts?: ClassifierDaemonOptions)`

Starts a mode `0600` UDS server with `MAX_LINE_BYTES = 32 KiB`, bounded concurrency (`maxInFlight = 8`), internal timeout (`inferTimeoutMs = 1_800ms`), and `{ op: 'health' }` probe support. Returns `{ socketPath, server, close }`.

### Environment Variables & Daemon Auto-Start

- **`KREEYA_CLASSIFIER_SOCK`**: Overrides the classifier UDS path (default `~/.kreeya/run/classifier.sock`).
- **`KREEYA_CLASSIFIER_URL`** (alias `KREEYA_CLASSIFIER_LLAMA_URL`): Base URL of an OpenAI-compatible `llama-server` endpoint. When set, both `kreeya-classifier` and `KreeyaDaemon` auto-start select `LlamaServerScorer` instead of `HeuristicRiskScorer`.
- **`KREEYA_CLASSIFIER_MODEL`**: Model identifier passed to `LlamaServerScorer` (default `'local-guard'`).
- **`KREEYA_CLASSIFIER_API_KEY`**: Optional Bearer token sent to `KREEYA_CLASSIFIER_URL`.
- **`KreeyaDaemonOptions.autoStartClassifier`**: Enabled by `kreeyad` and the embedded CLI daemon. Probes `rootServices.classifierSocket` with `{"op":"health"}` and starts the built-in classifier only when no external listener responds and `classifierMode !== 'off'`.

---

## `@kreeya/sandbox-nono`

Exports `NonoCliSandbox` and `buildNonoArgs` (`packages/sandbox-nono/src/sandbox.ts`).

### `buildNonoArgs(spec: NonoShellSpec, opts: { isLinux: boolean; supportsMemoryFlag?: boolean; profilePath?: string }): string[]`

Constructs `nono run` flags (`--silent`, `--no-diagnostics`, `--profile <profilePath> --workdir <worktreeDir>` denying `/tmp`, `$WORKDIR/.kreeya/skills`, and `$WORKDIR/.agents/skills`, `--allow <scratchRoot>`, selective read-only git mounts for `gitViewDir`, `objects`, `refs`, `packed-refs`, `HEAD`, and `worktrees/<name>`, `--read <worktreeDir>` when `readOnlyWorktree` else `--allow-cwd`, `--allow-domain` or `--block-net`, `--memory` on Linux when supported, and `-- /usr/bin/env HOME=<scratchRoot> /bin/bash -c "set -o pipefail ..."`).

### `NonoCliSandbox` (Cordis Service `'sandbox'`)

- `new NonoCliSandbox(ctx, { nonoBin?, supportsMemoryFlag? })` — Throws on unsupported platforms (non-Linux, non-macOS). Generates and registers cleanup (`ctx.effect()`) for the host-owned `nono` profile.
- `run(spec: NonoShellSpec): Promise<ExecResult>` — Spawns detached process group, enforces `maxOutputBytes`, `timeoutMs`, and `AbortSignal`, and tracks PIDs per `sessionId`.
- `activePidsForSession(sessionId: string): number[]`
- `killBySession(sessionId: string): void` — Sends `SIGKILL` to `-pid` for every active process group in `sessionId`.
- `killAllActive(): void`
