# Running sandboxed commands

## Intent

A shell request passes two services in order. `ExecPolicyService` decides whether it may run, and `NonoCliSandbox` runs it confined. This page walks the calls in that order. The reasons behind each boundary are in [Confining shell commands with nono](../design/confining-shell-commands-with-nono.md) and [Gating commands with ExecPolicy and the safety classifier](../design/gating-commands-with-exec-policy-and-classifier.md).

## Evaluating a shell request (`ExecPolicyService`)

`ExecPolicyService.evaluate(req)` executes four stages in order:

1. **Synchronous gate:** Returns `deny` if `latchClosedSync(reason)` has closed the gate.
2. **Static rules:** Matches `security.hardDeny` (`deny`) and `security.askCheckpoints` (`ask`).
3. **Circuit breaker:** Returns `ask` if `consecutiveBlocks >= maxConsecutiveBlocks` (default 3) or root `sessionBlocks >= maxSessionBlocks` (default 20).
4. **Classifier UDS call:** Queries `classifier.sock` and respects `classifierMode`.

## Building sandbox arguments (`buildNonoArgs`)

`buildNonoArgs(spec, { isLinux, supportsMemoryFlag, profilePath })` translates a `NonoShellSpec` into an `argv` array. On Linux it appends `--memory <memoryLimitMb>M` when cgroup v2 memory enforcement is supported (`probe.memoryCap === 'cgroup'`). On macOS and Linux containers without cgroup v2 memory delegation, `buildNonoArgs` adds no `ulimit` fallback—`RLIMIT_RSS` is ignored by XNU and modern Linux, `RLIMIT_DATA` misses `mmap()`, and `RLIMIT_AS` (`ulimit -v`) crashes Node/V8 because V8 reserves more than 2 GiB of virtual address space. Instead, `NonoCliSandbox.run()` enforces `memoryLimitMb` via a host-side RSS watchdog (`probe.memoryCap === 'rss-watchdog'`, shown as `mem:watchdog` in the status strip) that polls aggregate resident memory across the process tree and `SIGKILL`s it with `memoryExceeded: true` if it exceeds the cap. If neither cgroup v2 nor `ps` is available, `probe.memoryCap` reports `'unsupported'` (`mem:unsupported`).

## Executing and reaping commands (`NonoCliSandbox`)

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
