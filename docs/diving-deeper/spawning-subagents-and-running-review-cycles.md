# Spawning sub-agents and running review cycles

## Intent

Sub-agents run as isolated Cordis child contexts mounted beneath a parent session inside `kreeyad`. Standard turns stay single-agent and unopinionated; multi-round coder/reviewer loops live in the opt-in `@kreeya/workflow-review` Cordis plugin.

## Design decisions

### Separating `readonly` and `isolated-write` workspaces

Two concurrent sessions never write to the same worktree directory. `spawnSubagent` enforces two explicit modes:

- **`readonly`:** Mounts the parent worktree read-only (`readOnlyWorktree: true`, omitting `--allow-cwd` in `nono`) and strips `edit`, `writeFile`, `gitSnapshotCommit`, and `gitCommit` from `SessionToolsService`.
- **`isolated-write`:** Provisions a dedicated linked git worktree under `~/.kreeya/scratch/<child-id>/worktree/`. `spawnSubagent` retains the child worktree by default (`keepWorktree = true`) until explicitly signaled via `cleanupSignal`, a `shouldCleanupWorktree` policy hook, `cleanup_subagent`, `apply_subagent_changes({ cleanupAfterApply: true })`, or parent session `close()`.

### Supporting multi-turn delegation, model overrides, and change merging

The main agent interacts with sub-agents through four LLM tools exposed in `packages/daemon/src/session.ts`:

- **`spawn_subagent`:** Accepts `{ task, mode?, role?, model? }`. When `model` is omitted, the child inherits `parentConfig.preferences.model`. When `model` is set, the child runs on that model while keeping monotonic security attenuation intact. On completion, the tool returns `{ sessionId, mode, role, model, worktreePath, baseSha, changedFiles, untrackedFiles, diff, patchPath, interrupted, finalOutput }`.
- **`message_subagent`:** Accepts `{ subagentId, message }` and resumes the existing sub-agent inside its retained worktree (`existingSessionId`, `baseSha`) with its accumulated `CanonicalMessage[]` history. Follow-up deltas stream into the same `/agents` entry.
- **`apply_subagent_changes`:** Accepts `{ subagentId, cleanupAfterApply? }` (gated on `/trust`) and merges the child's tracked diff (`git apply --3way`, idempotent via `--reverse --check`) and non-conflicting untracked files into the parent session's worktree while blocking `.git*` control files. Setting `cleanupAfterApply: true` deletes the child worktree after a conflict-free apply.
- **`cleanup_subagent`:** Accepts `{ subagentId }` (gated on `/trust`) and explicitly aborts the child's `cleanupSignal` to remove its retained worktree once finished.

`ManagedSession.create` rehydrates prior `subagent_spawn` and `subagent_complete` events from `events.jsonl` on `--resume` — recovering `worktreeGitDir`, `baseSha`, and cleanup hooks for any surviving `isolated-write` worktrees on disk — so `/agents`, `apply_subagent_changes`, and `cleanup_subagent` keep working across restarts. `ManagedSession.runTurn` also strips TUI-only `> tool \`...\`` status lines (`stripToolNoticeLines`) when rebuilding assistant history from `events.jsonl` so models never learn to mimic tool calls as plain text.

### Propagating `/trust` and routing approvals to the root session

Every child runner receives the parent's `isRepoTrusted` flag explicitly (fail-closed `=== true`), preventing untrusted repositories from bypassing `/trust` by spawning a `readonly` sub-agent. Child `run_shell` approvals and `ask_user` elicitations target `rootSessionId` so they surface in the user's attached TUI without hanging.

### Bounding recursion, concurrency, and root circuit breakers

`spawnSubagent` checks `parentMeta.depth < maxSubagentDepth` (default `1`) and `activeChildren.size < maxConcurrentSubagents` (default `3`), and narrows child config via `mergeMonotonic(parentConfig, spec.policyOverrides, false)`.

Each sub-agent maintains its own `consecutiveBlocks` counter while rolling every high-risk block up to the root session's `sessionBlocks` via `RootBreakerBridge`. Spawning fresh sub-agents cannot reset the root 20-block limit. Binding `parentCtx.effect()` to `abortController.abort()` and `sandbox.killBySession(childId)` ensures disposing or preempting a parent immediately terminates its children.

### Enforcing five rules in the opt-in review cycle

`runReviewCycle` in `@kreeya/workflow-review` executes only when explicitly requested (via `/cycle` or `run_cycle` IPC):

1. **Untrusted diff framing:** The reviewer receives `{ task, acceptanceCriteria, baseSha, headSha, diff, verificationOutput }` with the diff wrapped in `<candidate_diff trust="untrusted">` and zero coder reasoning trace.
2. **Immutable snapshot before review:** Hardened host git commits the coder's tree to `refs/kreeya/sessions/<coder-id>/round-<n>` before launching the reviewer.
3. **Deterministic gate before reviewer tokens:** `verifyCommand` runs inside `nono` first. Non-zero exit bounces the truncated log directly back to the coder as a `blocker` finding without invoking the reviewer.
4. **Severity gating:** Even if the reviewer returns `verdict: 'approve'`, any `blocker` or `major` finding triggers another coder round.
5. **Warm coder, fresh reviewer:** Round 2+ reuses the coder's worktree to preserve incremental build caches while spawning a fresh `readonly` reviewer with `temperature: 0.1`. Reaching `maxReviewRounds` escalates with `status: 'escalated_max_rounds'` while preserving the frozen git snapshot refs.

## API walkthrough

### Spawning a child session (`spawnSubagent`)

```ts
const res = await spawnSubagent(
  parentCtx,
  { sessionId: parentId, rootSessionId: rootId, depth: 0 },
  frozenParentConfig,
  { mode: 'readonly', role: 'reviewer', task: 'Audit auth changes' },
  rootPolicy.createRootBreakerBridge(),
  activeChildren,
  { kreeyaHome, repoRoot, runner },
)
```

### Invoking the opt-in workflow (`ReviewWorkflowService`)

Register `new ReviewWorkflowService(rootCtx, defaultRunners)` on the daemon root context and call `session.runReviewCycle(spec)` (or send `{ op: 'run_cycle', ... }` over `kreeyad.sock`).
