# Reference: ControlBus, Session Store, and Workspace

## `@kreeya/control-bus`

Exports `ControlBus` and `dispatchCascade` (`packages/control-bus/src/bus.ts`).

### Types

- **`ControlSignal`**:
  - `{ level: 'critical'; generation: number; reason: string; killInFlight: boolean }`
  - `{ level: 'drain'; generation: number; reason: string; graceMs: number }`
  - `{ level: 'info'; generation: number; reason: string }`
  - `{ level: 'error' | 'warning'; reason: string }`
- **`SessionControlHandle`**: `{ sessionId: string; latchClosedSync(reason: string): void; onSignal(signal: ControlSignal): Promise<void> }`

### `ControlBus` (Cordis Service `'controlBus'`)

- `new ControlBus(ctx)`
- `registeredSessionIds: string[]`
- `register(sessionCtx: Context, handle: SessionControlHandle): Disposable` — Registers `handle` for the lifetime of `sessionCtx` via `sessionCtx.effect()`.
- `broadcast(signal: ControlSignal): Promise<void>` — Emits `'control/alert'` for `error`/`warning`. On `critical`, calls `latchClosedSync(signal.reason)` synchronously on every registered session before awaiting `onSignal(signal)`.

### `dispatchCascade(ctx, event, ...args)`

Thin wrapper around Cordis `ctx[Context.events].cascade` (falling back to `ctx.waterfall`) to isolate Cordis 3→4 API drift.

---

## `@kreeya/session-store`

Exports `SessionStore` and `rehydrateAllSessions` (`packages/session-store/src/store.ts`).

### `SessionStore` (Cordis Service `'sessionStore'`)

- `new SessionStore(ctx, sessionDir)`
- `init(initial: SessionState): Promise<void>` — Creates `sessionDir` (mode `0700`) and writes `session.json` atomically.
- `writeStateAtomic(state: SessionState): Promise<void>` — Writes `session.json.tmp.<pid>.<ts>`, calls `fsync`, and atomically renames over `session.json` (mode `0600`).
- `readState(): Promise<SessionState | null>` — Reads and validates `session.json` against `SessionStateSchema`.
- `appendEvent(event: SessionEvent): Promise<void>` — Appends a single JSON line to `events.jsonl` (mode `0600`).
- `readEvents(): Promise<SessionEvent[]>` — Parses all lines in `events.jsonl`.

### `rehydrateAllSessions(sessionsRoot: string)`

Scans `sessionsRoot` and returns `Array<{ state: SessionState; events: SessionEvent[] }>`, skipping corrupt directories.

---

## `@kreeya/workspace`

Exports `WorkspaceService`, `runHardenedGit`, `runHardenedWorktreeGit`, and `HARDENED_GIT_FLAGS` (`packages/workspace/src/workspace.ts`).

### Constants & Functions

- **`HARDENED_GIT_FLAGS`**: `['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.ext.allow=never']`
- **`runHardenedGit(cwd, args, env?)`**: Runs `git` via `execFile` with `HARDENED_GIT_FLAGS` and `GIT_CONFIG_NOSYSTEM=1`.
- **`runHardenedWorktreeGit(worktreeGitDir, worktreePath, args, env?)`**: Pins host-side git to `--git-dir <worktreeGitDir> --work-tree <worktreePath>` outside the model-writable worktree so tampering with `.git` or `.gitattributes` inside the worktree cannot redirect git config or clean/smudge filters.

### `WorkspaceService` (Cordis Service `'workspace'`)

- `static provision(ctx, { kreeyaHome, sessionId, repoRoot, mode, baseRef?, existingWorktreePath? }): Promise<WorkspaceService>` — Creates `~/.kreeya/scratch/<sessionId>/{tmp,cache}` (mode `0700`), adds a detached linked git worktree for `root` and `isolated-write` modes, and resolves `worktreeGitDir` and `baseSha`.
- `paths: SessionWorkspacePaths` — `{ sessionId, repoRoot, parentGitDir, worktreeGitDir, baseSha, scratchRoot, worktreePath, tmpDir, cacheDir, readOnly }`.
- `createChildWorktree(baseRef?): Promise<ChildWorktreeHandle>` — Creates an isolated linked worktree (capturing dirty edits via `git stash create` when needed) with a `cleanup()` callback.
- `cleanup(): Promise<void>` — Removes the linked worktree and scratchpad directory.
