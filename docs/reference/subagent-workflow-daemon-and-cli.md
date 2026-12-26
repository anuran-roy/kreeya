# Reference: Sub-Agent, Review Workflow, Daemon, and CLI

## `@kreeya/subagent`

Exports `spawnSubagent` (`packages/subagent/src/spawn.ts`).

### `spawnSubagent(parentCtx, parentMeta, parentConfig, spec, rootBreaker, activeChildren, opts?)`

- Enforces `maxSubagentDepth` and `maxConcurrentSubagents`.
- Computes `childConfig = mergeMonotonic(parentConfig, spec.policyOverrides ?? {}, false)`.
- Creates an isolated Cordis child context (`execPolicy`, `sessionStore`, `workspace`, `sessionSkills`, `sessionInstructions`, `tools`).
- Mounts `ExecPolicyService` with `rootBreaker` rollup and `sandboxEnvelope`.
- Strips mutating tools when `spec.mode === 'readonly'`.
- Registers with `ControlBus` and binds parent `ctx.effect()` to abort and reap child PIDs.
- Persists child state transitions (`running` → `closed` / `interrupted`) in `~/.kreeya/sessions/<child-id>/session.json`.

---

## `@kreeya/workflow-review`

Exports `runReviewCycle` and `ReviewWorkflowService` (`packages/workflow-review/src/review-cycle.ts`).

### `runReviewCycle(coordCtx, parentMeta, coordConfig, spec, signal, rootBreaker, activeChildren, runners)`

Runs up to `Math.min(spec.maxRounds ?? maxReviewRounds, maxReviewRounds)` rounds:
1. Spawns `isolated-write` coder sub-agent on a warm child worktree.
2. Freezes immutable snapshot ref `refs/kreeya/sessions/<coder-id>/round-<n>`.
3. Runs `spec.verifyCommand` inside `nono`; non-zero exit skips reviewer LLM and bounces failure log to coder.
4. Spawns fresh `readonly` reviewer with `<candidate_diff trust="untrusted">` and parses strict `ReviewVerdictSchema`.
5. Returns `approved` only when `verdict === 'approve'` and zero `blocker`/`major` findings exist; otherwise loops or returns `escalated_max_rounds`.

### `ReviewWorkflowService` (Cordis Service `'reviewWorkflow'`)

Optional, opt-in Cordis service mounted on `rootCtx` to expose `run(...)`.

---

## `@kreeya/daemon`

Exports `KreeyaDaemon`, `ManagedSession`, and `defaultTurnHandler` (`packages/daemon/src/daemon.ts`, `packages/daemon/src/session.ts`, `packages/daemon/src/bin.ts`).

### `KreeyaDaemon`

- `new KreeyaDaemon({ kreeyaHome?, socketPath?, repoRoot?, enableReviewWorkflow?, reviewRunners?, turnHandler?, watchConfig?, nonoBin? })`
- `start(): Promise<void>` — Loads config, optionally watches `~/.kreeya/config.json`, rehydrates non-closed root sessions from `session.json`, and binds mode `0600` UDS at `kreeyad.sock`.
- `reloadConfig(repoRoot?): Promise<ConfigReloadResult>` — Stages config reload and broadcasts `ControlBus` signals.
- `createSession(repoRoot, sessionId?): Promise<ManagedSession>`
- `getSession(sessionId): ManagedSession | undefined`
- `stop(): Promise<void>` — Stops watcher, kills active sandbox PIDs, closes UDS server, and removes `kreeyad.sock`.

### `ManagedSession`

- `getState(): SessionState`
- `runTurn(prompt: string): Promise<SessionTurnResponse>` — Freezes turn config snapshot, scans turn-boundary skills and instructions, executes `turnHandler`, and persists `session.json` + `events.jsonl`.
- `runShell(command, intentSummary, approvedByUser?)`
- `listSkills(refresh?)` / `enableSkill(skillId, expectedSha256)`
- `runReviewCycle(spec, runners?)`
- `close(): Promise<void>`

---

## `@kreeya/cli`

Exports `KreeyaIpcClient`, `dispatchCliInput`, `launchKreeyaTui`, `formatHeaderSummary`, `formatSidebarContent`, `parseCliArgs`, and `runCli` (`packages/cli/src/`).

### `KreeyaIpcClient`

- `new KreeyaIpcClient(socketPath?)`
- Methods: `ping()`, `createSession(repoRoot, sessionId?)`, `listSessions()`, `getSession(sessionId)`, `sendPrompt(sessionId, prompt)`, `runShell(sessionId, command, intentSummary?, approvedByUser?)`, `listSkills(sessionId, refresh?)`, `enableSkill(sessionId, skillId, expectedSha256)`, `runCycle(params)`, `reloadConfig()`, `closeSession(sessionId)`, `shutdown()`.

### CLI Flags (`kreeya`)

- `--repo <path>`: Target git repository (default `process.cwd()`).
- `--socket <path>`: Override `kreeyad.sock` path.
- `--session <id>`: Attach to an existing session.
- `-p, --prompt <text>`: Run one prompt or slash command headlessly and exit.
- `--embedded`: Force an in-process `KreeyaDaemon` for the invocation.
