# Confining shell commands with nono

## Intent

`kreeya` splits tool execution into two paths. Routine workspace reads, edits, searches, and mutating git commands run inside `kreeyad` as typed host tools bounded to the session worktree. Open-ended build, test, and lint commands run through a single `shell(command)` tool confined inside an ephemeral `nono` child process.

## Design decisions

### Keeping `kreeyad` outside the sandbox

`nono` applies Landlock/seccomp (Linux) or Seatbelt (macOS) irreversibly to the calling process. Applying it to `kreeyad` would block LLM API calls, plugin reloads, and writes to `~/.kreeya/sessions/`. Each `shell()` call therefore spawns a detached `nono run` child process while `kreeyad` stays on the host.

### Hiding `.git/config` via a host-owned read-only git view

A linked git worktree stores a `.git` file pointing back to `<repo>/.git/worktrees/<name>`. Granting write access to `<repo>/.git` lets a sandboxed process poison `.git/hooks/pre-commit` or `.git/config`, and even mounting `<repo>/.git` read-only wholesale would expose credentials or tokens stored in `.git/config`.

`WorkspaceService` builds a host-owned read-only git view (`~/.kreeya/git-views/<session-id>`) outside `scratch/` containing symlinks to `objects`, `refs`, `packed-refs`, and `HEAD`, plus a clean `config` with only `core.repositoryformatversion` and `extensions.*` (no remotes, URLs, or credentials). `NonoCliSandbox` mounts only the git view, `objects`, `refs`, `packed-refs`, `HEAD`, and this session's `worktrees/<name>` read-only, and injects `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, and `GIT_OPTIONAL_LOCKS=0`. `git status`, `git diff`, and `git log` succeed while `.git/config` stays unreadable and all git writes fail.

### Blocking `/tmp`, blocking skill dirs, and enabling `pipefail`

`NonoCliSandbox` generates a host-owned `nono` profile (cleaned up via `ctx.effect()`) that excludes `system_write_macos` and `system_write_linux` so `/tmp` is not writable (redirecting `$TMPDIR` to `scratchRoot/tmp`), and denies `$WORKDIR/.kreeya/skills` and `$WORKDIR/.agents/skills` at the kernel level so `load_skill` is the sole route to approved skills. Every sandboxed shell invocation enables `set -o pipefail 2>/dev/null || true` so failing pipeline stages are never hidden.

### Pinning host-side git and blocking git control file writes

A model with `write_file` access inside a worktree could otherwise overwrite `.git` (redirecting `gitdir:` to a crafted config with a malicious `filter.*.clean`) and `.gitattributes`, triggering host-side code execution when `kreeyad` runs `git add -A` for checkpoints or commits.

`kreeya` closes this path in two independent layers:

- **Tool write guard:** `SessionToolsService` rejects writes and edits targeting `.git`, `.git/*`, `.gitattributes`, and `.gitmodules` before touching disk.
- **Pinned host git:** `WorkspaceService.provision` records the immutable `worktreeGitDir` (under `<parentGitDir>/worktrees/<id>`, outside the model-writable worktree) and starting `baseSha`. Host git calls (`CheckpointManager`, `SessionToolsService`, `/apply`, and `apply_subagent_changes`) execute via `runHardenedWorktreeGit(worktreeGitDir, worktreePath, args)` with `--git-dir <worktreeGitDir> --work-tree <worktreePath>`, `-c core.hooksPath=/dev/null`, `-c core.fsmonitor=false`, `-c core.attributesFile=/dev/null`, `-c protocol.ext.allow=never`, and `GIT_CONFIG_NOSYSTEM=1`.

### Applying worktree changes without losing main-branch commits

`/apply` diffs the session worktree against its starting `baseSha` instead of the main repository's current `HEAD`, so commits made on the main branch mid-session are never reverted. It checks untracked collisions first (refusing to overwrite differing files in `repoRoot`), skips already-applied patches idempotently via `git apply --reverse --check`, and applies tracked changes with `git apply --3way --whitespace=nowarn`.

### Isolating `$HOME` without colliding with `nono` state

Setting `HOME=<scratchRoot>` on the `nono` binary itself causes `nono` to check `$HOME/.local/state/nono`, which overlaps `--allow <scratchRoot>` and fails initialization. `NonoCliSandbox` keeps the host `HOME` for the `nono` launcher and passes `/usr/bin/env HOME=<scratchRoot> /bin/sh -c <command>` inside the sandbox so shell parsing, expansion, and `$HOME` redirection all occur inside kernel confinement. In trusted workspaces, the inner env also sets `RUSTUP_HOME`, `GOMODCACHE`, and `GOROOT` to the real locations. It symlinks `<scratch>/.cargo/{registry,git}` to the host caches, so toolchains find their installs while `HOME` stays the scratch dir.

### Granting trusted workspaces read-only toolchains

A sandbox that can't run `go build` or `cargo check` pushes the model into guessing. In the DeepSWE benchmark, every Go and Rust trial hit `Permission denied` on the toolchain binary, and the model spent turns probing it. `detectLanguageToolchainPaths` scans the daemon's `PATH`, follows symlinks, and adds each toolchain prefix as `--read`. It also adds `RUSTUP_HOME`, `GOMODCACHE`, the Cargo registry and git caches, and `/usr/include`. It never adds `/`, `/usr`, `/usr/local`, or `$HOME` itself, and it never uses `--allow`. `security.allowRead` entries join the same list. The grant applies only when `spec.trustedWorkspace` is true, because an untrusted repository never reaches the shell in the first place. The session's system prompt states these rules, so the model reports a block outside the worktree instead of debugging it.

### Blocking outbound network and reaping process trees

`nono` permits outbound network access unless `--block-net` is passed. `buildNonoArgs` adds `--block-net` whenever `allowDomains` is empty and omits `--allow-cwd` when `readOnlyWorktree` is true. Every child spawns with `detached: true` in its own process group so timeouts, `AbortSignal`, and `killBySession(sessionId)` reap detached grandchildren via `process.kill(-pid, 'SIGKILL')`.

## API walkthrough

### Building sandbox arguments (`buildNonoArgs`)

`buildNonoArgs(spec, { isLinux, supportsMemoryFlag, profilePath })` translates a `NonoShellSpec` into an `argv` array. On Linux it appends `--memory <memoryLimitMb>M` when cgroup v2 memory enforcement is supported. On macOS it relies on the host supervisor's timeout, output byte cap, and `-pid` reaping. Without cgroup v2 memory support, it adds no fallback. `ulimit -v` would crash Node, because V8 reserves more than 2 GiB of address space. `probe.memoryCap` reports `'unsupported'` instead, and the status strip shows `mem:unsupported`.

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
