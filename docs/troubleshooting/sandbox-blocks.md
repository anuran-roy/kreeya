# Sandbox blocks

Every `run_shell` and `!command` runs inside `nono`. These entries cover failures the sandbox causes on purpose, and how to tell them apart from project bugs. For why the sandbox is shaped this way, read [Confining shell commands with nono](../diving-deeper/design/confining-shell-commands-with-nono.md).

## Permission denied outside the worktree

**Symptom.** A command fails with `Permission denied` or `Operation not permitted` on a path outside the session worktree, such as a compiler under `/usr/local` or a cache under `~`.

**Cause.** The sandbox allows writes only in the worktree and the per-session scratch `HOME`. In a trusted repository it also grants read and execute access to the toolchains on the daemon's `PATH`, their caches, and `/usr/include`. Anything else is invisible.

**Fix.**

- Run `/trust` if the repository is untrusted. Toolchain access needs a trusted workspace.
- Make sure `kreeyad` (or `kreeya`, in embedded mode) starts with the toolchain on its `PATH`. Detection reads the daemon's `PATH`, not the shell's.
- Add other read-only folders to `security.allowRead` in `~/.kreeya/config.json`:

  ```json
  { "security": { "allowRead": ["/opt/zig", "~/sdk/flutter"] } }
  ```

Toolchain folders stay read-only. Commands that install into them, such as `rustup toolchain install` or `go install` into `GOROOT`, fail by design. Run those on the host.

## Writes to /tmp fail

**Symptom.** A script or test fails writing to `/tmp/...`.

**Cause.** The `nono` profile denies `/tmp`, so one session can't read another's temporary files.

**Fix.** Use `$TMPDIR`, which the sandbox points at the session scratch directory. Most tools honour it already.

## Network requests fail

**Symptom.** `curl`, `git fetch`, or a package manager times out or reports a refused connection. `go mod download` fails even though npm and pip work.

**Cause.** The sandbox allows only the domains in `security.allowDomains`. The default list covers npm, Yarn, PyPI, and crates.io. It doesn't include `proxy.golang.org`, `sum.golang.org`, GitHub, or any API.

**Fix.** Add the domains the project needs:

```json
{ "security": { "allowDomains": ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org"] } }
```

The list replaces the default, so repeat the registries you still want. Allowed domains are tunnelled with CONNECT and no HTTP method filtering, so every domain you add can receive uploads as well as serve downloads. Set `allowDomains: []` to block the network entirely.

## [sandbox:skills] Refused to run

**Symptom.** Every shell command fails with `[sandbox:skills] Refused to run: … is reachable in …`.

**Cause.** A `.kreeya/skills` or `.agents/skills` directory appeared inside the worktree, and the sandbox can't hide it on every OS. Skills must be read through `load_skill`, so the sandbox stops all commands rather than expose them.

**Fix.** Run `/undo` to remove the directory the turn created, or delete it from the worktree.

## nono:MISSING in the status strip

**Symptom.** The status strip shows `nono:MISSING`, and shell commands fail.

**Cause.** The daemon can't find the `nono` sandbox on its `PATH`, or it found the unrelated `nono-cli` npm package.

**Fix.** Install `nono` 0.74.0 or newer from [nono.sh](https://nono.sh) — on **Linux**: `curl -fsSL https://nono.sh/install.sh | sh`; on **macOS**: `brew install nono` (or `curl -fsSL https://nono.sh/install.sh | sh`) — then rerun `./bootstrap.sh`. Bootstrap checks for the right binary and prints install steps for your OS when it finds the wrong one.

## mem:watchdog or mem:unsupported in the status strip

**Symptom.** The status strip shows `mem:watchdog` (or `mem:unsupported`).

**Cause.** Kernel-enforced memory caps (`nono --memory`) require Linux cgroup v2 with a delegated memory subtree. macOS (Seatbelt) and Linux containers without cgroup v2 delegation do not support `nono --memory`, and `ulimit`/`rlimit` cannot safely replace it (`RLIMIT_RSS` is ignored by XNU and modern Linux, `RLIMIT_DATA` misses `mmap()`, and `RLIMIT_AS` crashes Node/V8 and Go). Kreeya therefore falls back to a host-side RSS watchdog (`mem:watchdog`) that polls aggregate process-tree RSS every 250 ms and kills the process group with `SIGKILL` if it exceeds `security.memoryLimitMb`. `mem:unsupported` appears only if neither cgroup v2 nor `ps` is available.

**Fix.** None needed for local use—`mem:watchdog` actively enforces `security.memoryLimitMb` (as a soft polling cap alongside wall-clock timeouts, output byte caps, and process-group reaping). On a Linux host that needs hard kernel-level cgroup enforcement, enable cgroup v2 memory delegation for your user.
