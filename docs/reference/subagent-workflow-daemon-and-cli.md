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

Exports `KreeyaDaemon`, `ManagedSession`, `defaultTurnHandler`, `resolveOrSynthesizeModelSpec`, `stripToolNoticeLines`, `pruneEmptySessionsOnDisk`, `loadConfiguredPlugins`, `SessionAutoNamingPlugin`, and `EmptySessionAutoPrunePlugin` (`packages/daemon/src/daemon.ts`, `packages/daemon/src/session.ts`, `packages/daemon/src/usability/`, `packages/daemon/src/bin.ts`).

### `pruneEmptySessionsOnDisk(opts?)`

- `opts: { kreeyaHome?, dryRun?, excludeSessionIds? }` → `Promise<PruneEmptySessionsResult>`.
- Removes saved sessions that have `0` turns and `0` recorded events, together with their scratch worktrees, and prunes stale git worktree metadata in repos that still exist. Sessions in `excludeSessionIds` or with `status === 'running'` are skipped. Backs `kreeya prune [--dry-run]` and `/sessions prune [--dry-run]`.

### Built-in lifecycle plugins

`KreeyaDaemon` mounts two Cordis plugins on `rootCtx` (`packages/daemon/src/usability/session-lifecycle-plugins.ts`). They communicate through typed events: `session/turn-completed`, `session/renamed`, `session/client-detached`, and `daemon/stopping`.

- **`SessionAutoNamingPlugin`** (`session-auto-naming`): After a root session's second completed turn, if it has no name yet, the plugin asks the active LLM for a 3–6 word title, using up to six opening user/assistant lines. This is best-effort: it times out after 15 s, retries at most once, and is aborted if the plugin is disposed. The title is capped at 60 characters and stored with `session.setName()`.
- **`EmptySessionAutoPrunePlugin`** (`empty-session-auto-prune`): On `session/client-detached`, it closes and removes an empty session, but only if the session is not running, has no attached clients, and has no pending approval or question. On `daemon/stopping`, it removes every empty session without those checks.

### `loadConfiguredPlugins(rootCtx, config, opts?)`

Loads user Cordis plugins listed in `rootServices.plugins` (`packages/daemon/src/usability/plugin-loader.ts`). `KreeyaDaemon.start()` calls it once, after the initial config load. Each rejected plugin is reported as a `control/alert` `warning`. The function returns `{ loaded, rejected, disposeAll() }`, and `disposeAll()` disposes the plugin forks in LIFO order. See [Loading user Cordis plugins](../diving-deeper/merging-config-and-propagating-control-signals.md#loading-user-cordis-plugins-rootservicesplugins) for the allowlist rules.

### `KreeyaDaemon`

- `new KreeyaDaemon({ kreeyaHome?, socketPath?, repoRoot?, enableReviewWorkflow?, reviewRunners?, turnHandler?, watchConfig?, nonoBin?, autoStartClassifier? })`
- `start(): Promise<void>` — Loads config, optionally auto-starts the built-in classifier, watches `~/.kreeya/config.json`, rehydrates non-closed root sessions from `session.json`, and binds mode `0600` UDS at `kreeyad.sock`.
- `reloadConfig(repoRoot?): Promise<ConfigReloadResult>` — Stages config reload and broadcasts `ControlBus` signals.
- `createSession(repoRoot, sessionId?, branch?, opts?): Promise<ManagedSession>` — Provisions a root session on branch `kreeya/<session-id>` (optionally based on `branch`), with optional transient `ephemeralTrust` and `autoApproveInSandbox`.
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

Exports `KreeyaIpcClient`, `dispatchCliInput`, `launchKreeyaTui`, `AgentsModalController`, `SubagentInspectController`, `SessionsModalController`, `SettingsModalController`, `cycleMaxToolCalls`, `ModelPickerController`, `QuestionModalController`, `ApiKeyModalController`, `AutoSuggestEngine`, `copyToClipboard`, `resolveFrontmostLayer`, `resolveFrontmostEscLayer`, `parseCliArgs`, `runCli`, and the session-tab helpers from `tui/tui-tabs.ts` (`packages/cli/src/`).

### Session tabs (`tui/tui-tabs.ts`)

- **`TuiTabsController<T extends TuiTabData>`** — `new TuiTabsController(initial, { maxTabs? })`. Members: `count`, `active`, `activeIdx`, `canAdd`, `maxTabs`, `list()`, `at(i)`, `indexOf(id)`, `has(tab)`, `setActiveIndex(i)`, `add(tab, currentDraft?)`, `close(index?)` (returns `{ removed, active }`, or `null` when only the last tab is left), `cycle(±1)`, `selectByNumber(n)`, `setDraft()`, `setSession()`, `appendTranscript()`, `clearTranscript()`, and `renderBar({ width, activeIndex, busyIndices?, attentionIndices?, hint? })`. The tab bar always keeps the active tab visible and shows hidden tabs as `+N`.
- **`TuiTabData`** — `{ id, session, transcript: TuiTabSnapshot[], draft, label? }`. **`TuiTabSnapshot`** is a union of text (`system`/`user`/`assistant`/`error`), `thinking`, `diff`, and `tool_result` entries.
- **`matchTabShortcut(key): TabShortcutAction | null`** — Returns `{ kind: 'new' | 'close' }`, `{ kind: 'cycle', delta }`, or `{ kind: 'select', index }`.
- **`ApprovalInputGuard`** — `markShown(approvalId | null)` and `accepts('letter' | 'escape')`.
- Constants: `MAX_TUI_TABS` (`9`), `APPROVAL_INPUT_GUARD_MS` (`400`), `TUI_TAB_SHORTCUT_HINT`, `KREEYA_TERMINAL_TITLE`, `KREEYA_TITLE_OSC`, `TERMINAL_TITLE_PUSH`, `TERMINAL_TITLE_POP`.
- Terminal title: `setTerminalTitle()`, `saveTerminalTitle()`, and `restoreTerminalTitle()`. These do nothing on non-TTY streams.

### `KreeyaIpcClient`

- `new KreeyaIpcClient(socketPath?)`
- Methods: `ping()`, `createSession(repoRoot, sessionId?, branch?, opts?)`, `listSessions()`, `listSavedSessions(opts?)`, `getSession(sessionId)`, `resumeSession(sessionId, repoRoot?)`, `sendPrompt(sessionId, prompt, timeoutMs?)`, `interruptTurn(sessionId, reason?)`, `listSubagents(sessionId)`, `getSubagent(sessionId, subagentId)`, `interruptSubagent(sessionId, subagentId, reason?)`, `cleanupSubagent(sessionId, subagentId)`, `runShell(...)`, `listSkills(sessionId, refresh?)`, `listFiles(sessionId, pattern?)`, `enableSkill(sessionId, skillId, expectedSha256)`, `runCycle(params)`, `reloadConfig()`, `configPatch(scope, patch, repoRoot?)`, `authStatus()`, `setAuth(provider, token)`, `listModels(provider?, refresh?)`, `slash(sessionId, raw)`, `respondApproval(approvalId, decision)`, `respondQuestion(params)`, `listHistory(opts?)`, `searchHistory(query, limit?)`, `attach(sessionId, onPush)`, `closeSession(sessionId)`, `shutdown()`.

### Subcommands (`kreeya`)

- `kreeya prune [--dry-run]`: Removes empty sessions (0 turns, 0 events) and their worktrees via `pruneEmptySessionsOnDisk`. With `--dry-run`, it only lists them.

### CLI Flags (`kreeya`)

- `--repo <path>`: Target git repository (default `process.cwd()`).
- `--branch <name>`: Base the session worktree on `<name>` (starts untrusted if different from the checked-out branch; `/trust` is then session-scoped to that base commit).
- `--socket <path>`: Override `kreeyad.sock` path.
- `--session <id>`: Attach to an existing session.
- `-r, --resume <id>`: Resume a saved session by ID.
- `-p, --prompt <text>`: Run one prompt or slash command headlessly and exit (exits non-zero on failure or refusal).
- `--trust`: (`--prompt` only) Trust this repository for this run only without persisting anything to `~/.kreeya/trusted-repos.json`.
- `--yes-in-sandbox`: (`--prompt` only) Skip interactive approval prompts while keeping `nono` confinement and `hardDeny` rules enforced (`/push` and `/approve` stay unavailable).
- `--apply`: (`--prompt` only) Apply worktree changes to the main repository when the turn succeeds (exits non-zero if apply fails).
- `--embedded`: Force an in-process `KreeyaDaemon` for the invocation.
- `--theme <name>`: Override the TUI theme for this window.
- `--no-color`: Disable color output (sets `NO_COLOR=1`; monochrome fallback).
- `-v, --version`: Print the version and exit.
- `-h, --help`: Print usage and exit.

### Slash commands and shortcuts

`HELP_TEXT` in `packages/cli/src/commands.ts` is the canonical list (shown by `/help`).

| Command | Purpose |
|---|---|
| `<prompt>` / `!<command>` | Send a turn / run a shell command through ExecPolicy and the `nono` sandbox |
| `/edit [text]` | Compose a long, multi-line prompt in `$VISUAL`/`$EDITOR` (falls back to `vi`, or `notepad` on Windows); optional text pre-fills the buffer, and saving and quitting sends it. An empty buffer or a non-zero editor exit (e.g. vim `:cq`) discards it. TUI only |
| `/trust` | Trust the current repo (enables edits, commits, shell, and repo config) |
| `/classifier [off\|shadow\|enforce]` | View or switch the shell classifier mode |
| `/login <provider> <api-key>` / `/logout <provider>` | Store or remove a provider API key in `~/.kreeya/auth.json` (plain JSON, mode `0600`) |
| `/settings` (`Ctrl+,`) / `/models` (`Ctrl+M`) / `/model [provider/id]` | Settings dialog, model picker, view or switch the model |
| `/thinking [off\|low\|medium\|high]` | Set the reasoning level |
| `/theme [name\|list]` / `/tokens [on\|off\|toggle]` / `/timestamps [on\|off\|toggle]` | Switch theme live / toggle the token counter / toggle `[HH:MM:SS]` transcript stamps |
| `/status` / `/cost` | Session, config generation, and breaker status / token usage and estimated USD cost |
| `/diff` / `/undo [turns]` / `/compact [focus]` | Worktree diff / revert to a checkpoint / summarize history |
| `/apply` / `/commit [message]` / `/push [--to <branch>]` | Apply to the main repo / commit to the session branch / preview and push (interactive approval). Bare `/push` always asks for the target branch, offering the `--branch` base first, the session branch second, and "Other…" for a custom name; refused headlessly |
| `/sessions [prune [--dry-run]]` / `/new` / `/resume <id>` / `/export [path]` | Sessions dialog or empty-session prune / new session in this tab / resume in this tab / Markdown export with a time-zone header and timestamped entries (control-only commands left out) |
| `/agents` | Inspect or interrupt sub-agents |
| `/skills [refresh]` / `/approve <skill-id>` | List skills (turn-boundary scan) / approve with SHA-256 pin |
| `/cycle <verify> -- <task>` | Run the opt-in coder/reviewer cycle |
| `/reload` / `/redraw` (`Ctrl+L`) / `/help` / `/quit` | Reload config / redraw the terminal / help / exit |

Tab shortcuts: `Ctrl+T` new tab · `Alt+N`/`Alt+P` (or `Ctrl+Tab` where supported) next/previous · `Alt+1..9` jump · `Alt+W` close. Other keys: `Ctrl+O` toggles thinking and full diffs, `Esc` interrupts a turn, and `Ctrl+C` copies the selection or exits.
