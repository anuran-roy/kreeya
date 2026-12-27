# Confining shell commands with nono

## Intent

`kreeya` splits tool execution into two paths. Routine workspace reads, edits, searches, and mutating git commands run inside `kreeyad` as typed host tools bounded to the session worktree. Open-ended build, test, and lint commands run through a single `shell(command)` tool confined inside an ephemeral `nono` child process.

## Design decisions

### Keeping `kreeyad` outside the sandbox

`nono` applies Landlock/seccomp (Linux) or Seatbelt (macOS) irreversibly to the calling process. Applying it to `kreeyad` would block LLM API calls, plugin reloads, and writes to `~/.kreeya/sessions/`. Each `shell()` call therefore spawns a detached `nono run` child process while `kreeyad` stays on the host.

### Mounting parent `.git` read-only with `GIT_OPTIONAL_LOCKS=0`

A linked git worktree stores a `.git` file pointing back to `<repo>/.git/worktrees/<name>`. Granting write access to `<repo>/.git` lets a sandboxed process overwrite `.git/hooks/pre-commit` or `.git/config` and gain host execution the next time `git` runs outside the sandbox.

`NonoCliSandbox` mounts `<repo>/.git` read-only (`--read <parentGitDir>`) and injects `GIT_OPTIONAL_LOCKS=0` so `git status`, `git diff`, and `git log` succeed without creating `index.lock`.

### Pinning host-side git and blocking git control file writes

A model with `write_file` access inside a worktree could otherwise overwrite `.git` (redirecting `gitdir:` to a crafted config with a malicious `filter.*.clean`) and `.gitattributes`, triggering host-side code execution when `kreeyad` runs `git add -A` for checkpoints or commits.

`kreeya` closes this path in two independent layers:

- **Tool write guard:** `SessionToolsService` rejects writes and edits targeting `.git`, `.git/*`, `.gitattributes`, and `.gitmodules` before touching disk.
- **Pinned host git:** `WorkspaceService.provision` records the immutable `worktreeGitDir` (under `<parentGitDir>/worktrees/<id>`, outside the model-writable worktree) and starting `baseSha`. Host git calls (`CheckpointManager`, `SessionToolsService`, `/apply`, and `apply_subagent_changes`) execute via `runHardenedWorktreeGit(worktreeGitDir, worktreePath, args)` with `--git-dir <worktreeGitDir> --work-tree <worktreePath>`, `-c core.hooksPath=/dev/null`, `-c core.fsmonitor=false`, `-c core.attributesFile=/dev/null`, `-c protocol.ext.allow=never`, and `GIT_CONFIG_NOSYSTEM=1`.

### Applying worktree changes without losing main-branch commits

`/apply` diffs the session worktree against its starting `baseSha` instead of the main repository's current `HEAD`, so commits made on the main branch mid-session are never reverted. It checks untracked collisions first (refusing to overwrite differing files in `repoRoot`), skips already-applied patches idempotently via `git apply --reverse --check`, and applies tracked changes with `git apply --3way --whitespace=nowarn`.

### Isolating `$HOME` without colliding with `nono` state

Setting `HOME=<scratchRoot>` on the `nono` binary itself causes `nono` to check `$HOME/.local/state/nono`, which overlaps `--allow <scratchRoot>` and fails initialization. `NonoCliSandbox` keeps the host `HOME` for the `nono` launcher and passes `/usr/bin/env HOME=<scratchRoot> /bin/sh -c <command>` inside the sandbox so shell parsing, expansion, and `$HOME` redirection all occur inside kernel confinement.

### Blocking outbound network and reaping process trees

`nono` permits outbound network access unless `--block-net` is passed. `buildNonoArgs` adds `--block-net` whenever `allowDomains` is empty and omits `--allow-cwd` when `readOnlyWorktree` is true. Every child spawns with `detached: true` in its own process group so timeouts, `AbortSignal`, and `killBySession(sessionId)` reap detached grandchildren via `process.kill(-pid, 'SIGKILL')`.

## API walkthrough

### Building sandbox arguments (`buildNonoArgs`)

`buildNonoArgs(spec, { isLinux, supportsDenyFlag })` translates a `NonoShellSpec` into an `argv` array. On Linux it appends `--memory <memoryLimitMb>M` for cgroup v2 memory enforcement. On macOS it relies on the host supervisor's timeout, output byte cap, and `-pid` reaping.

### Executing and reaping commands (`NonoCliSandbox`)

`NonoCliSandbox` registers as the `sandbox` Cordis service on the root context and tracks active child PIDs in `activeBySession`:

```ts
const result = await ctx.sandbox.run({
  sessionId: 'sess_1234',
  command: 'pnpm test',
  scratchRoot: ws.paths.scratchRoot,
  worktreeDir: ws.paths.worktreePath,
  parentGitDir: ws.paths.parentGitDir,
  allowDomains: [],
  memoryLimitMb: 2048,
  timeoutMs: 60_000,
  maxOutputBytes: 128 * 1024,
})
```

Call `killBySession(sessionId)` to terminate a single session's sandboxed processes during `critical` preemption or sub-agent disposal, or `killAllActive()` during daemon shutdown.
