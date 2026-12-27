# Reference: Sub-Agent, Review Workflow, Daemon, and CLI

## `@kreeya/subagent`

Exports `spawnSubagent` (`packages/subagent/src/spawn.ts`).

### `spawnSubagent(parentCtx, parentMeta, parentConfig, spec, rootBreaker, activeChildren, opts?)`

- Accepts `spec: { mode, role?, task, model?, worktreePath?, readOnlyWorktreePath?, policyOverrides? }`. When `spec.model` is set, overrides `childConfig.preferences.model` while preserving monotonic security attenuation.
- Accepts `opts: { kreeyaHome, repoRoot, existingSessionId?, keepWorktree?, cleanupSignal?, shouldCleanupWorktree?, baseSha?, runner?, onSpawn?, onComplete? }`.
- Enforces `maxSubagentDepth` and `maxConcurrentSubagents`.
- Creates an isolated Cordis child context (`execPolicy`, `sessionStore`, `workspace`, `sessionSkills`, `sessionInstructions`, `tools`).
- Mounts `ExecPolicyService` with `rootBreaker` rollup and `sandboxEnvelope`.
- Strips mutating tools when `spec.mode === 'readonly'`.
- Registers with `ControlBus` and binds parent `ctx.effect()` to abort and reap child PIDs.
- Captures `worktreePath`, `worktreeGitDir`, `baseSha`, `changedFiles`, `untrackedFiles`, `diff`, and `patchPath` via `runHardenedWorktreeGit`. Retains `isolated-write` worktrees by default (`keepWorktree !== false`) until `cleanupSignal` aborts, `shouldCleanupWorktree(info)` returns `true`, or `cleanupWorktree()` is awaited.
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

Exports `KreeyaDaemon`, `ManagedSession`, `defaultTurnHandler`, `resolveOrSynthesizeModelSpec`, and `stripToolNoticeLines` (`packages/daemon/src/daemon.ts`, `packages/daemon/src/session.ts`, `packages/daemon/src/bin.ts`).

### `KreeyaDaemon`

- `new KreeyaDaemon({ kreeyaHome?, socketPath?, repoRoot?, enableReviewWorkflow?, reviewRunners?, turnHandler?, watchConfig?, nonoBin?, autoStartClassifier? })`
- `start(): Promise<void>` — Loads config, optionally auto-starts the built-in classifier, watches `~/.kreeya/config.json`, rehydrates non-closed root sessions from `session.json`, and binds mode `0600` UDS at `kreeyad.sock`.
- `reloadConfig(repoRoot?): Promise<ConfigReloadResult>` — Stages config reload and broadcasts `ControlBus` signals.
- `createSession(repoRoot, sessionId?): Promise<ManagedSession>`
- `resumeSession(sessionId, repoRoot?): Promise<{ session, transcript, tamperedSkills }>`
- `getSession(sessionId): ManagedSession | undefined`
- `stop(): Promise<void>` — Stops watcher, kills active sandbox PIDs, closes UDS server, and removes `kreeyad.sock`.

### `ManagedSession`

- `getState(): SessionState`
- `runTurn(prompt, opts?): Promise<SessionTurnResponse>` — Freezes turn config snapshot, rebuilds history from the latest `compaction_created` boundary (stripping `> tool \`...\`` UI notices via `stripToolNoticeLines`), evaluates fail-closed `isRepoTrusted`, scans turn-boundary skills and instructions, executes `turnHandler` with LLM tools (`read_file`, `glob_files`, `grep_files`, `load_skill`, `git_status`, `git_diff`, `ask_user`, `spawn_subagent`, `message_subagent`, plus trusted-only `write_file`, `edit_file`, `git_commit`, `run_shell`, `apply_subagent_changes`, `cleanup_subagent`), and persists `session.json` + `events.jsonl`.
- `listSubagents(): SubagentSummary[]` / `getSubagent(subagentId)` / `interruptSubagent(subagentId, reason?)` / `applySubagentChanges(subagentId, opts?)` / `cleanupSubagent(subagentId)`
- `interrupt(reason?)` / `runShell(command, intentSummary, approvedByUser?)`
- `listSkills(refresh?)` / `enableSkill(skillId, expectedSha256)`
- `runReviewCycle(spec, runners?)`
- `close(): Promise<void>` — Cleans up retained sub-agent worktrees and the parent worktree.

---

## `@kreeya/cli`

Exports `KreeyaIpcClient`, `dispatchCliInput`, `launchKreeyaTui`, `AgentsModalController`, `SubagentInspectController`, `SessionsModalController`, `SettingsModalController`, `cycleMaxToolCalls`, `ModelPickerController`, `QuestionModalController`, `ApiKeyModalController`, `AutoSuggestEngine`, `copyToClipboard`, `resolveFrontmostLayer`, `resolveFrontmostEscLayer`, `parseCliArgs`, and `runCli` (`packages/cli/src/`).

### `KreeyaIpcClient`

- `new KreeyaIpcClient(socketPath?)`
- Methods: `ping()`, `createSession(repoRoot, sessionId?)`, `listSessions()`, `listSavedSessions(opts?)`, `getSession(sessionId)`, `resumeSession(sessionId, repoRoot?)`, `sendPrompt(sessionId, prompt, timeoutMs?)`, `interruptTurn(sessionId, reason?)`, `listSubagents(sessionId)`, `getSubagent(sessionId, subagentId)`, `interruptSubagent(sessionId, subagentId, reason?)`, `cleanupSubagent(sessionId, subagentId)`, `runShell(...)`, `listSkills(sessionId, refresh?)`, `listFiles(sessionId, pattern?)`, `enableSkill(sessionId, skillId, expectedSha256)`, `runCycle(params)`, `reloadConfig()`, `configPatch(scope, patch, repoRoot?)`, `authStatus()`, `setAuth(provider, token)`, `listModels(provider?, refresh?)`, `slash(sessionId, raw)`, `respondApproval(approvalId, decision)`, `respondQuestion(params)`, `listHistory(opts?)`, `searchHistory(query, limit?)`, `attach(sessionId, onPush)`, `closeSession(sessionId)`, `shutdown()`.

### CLI Flags (`kreeya`)

- `--repo <path>`: Target git repository (default `process.cwd()`).
- `--socket <path>`: Override `kreeyad.sock` path.
- `--session <id>`: Attach to an existing session.
- `-r, --resume <id>`: Resume a saved session by ID.
- `-p, --prompt <text>`: Run one prompt or slash command headlessly and exit.
- `--embedded`: Force an in-process `KreeyaDaemon` for the invocation.
