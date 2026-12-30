# Benchmarks: a confined agent that still solves the task

Kreeya runs every shell command inside a `nono` sandbox. The kernel lets that command write only to the session worktree and a scratch home. Network access is limited to an allowlist, and a policy gate checks each command before it runs. A fair question is what all that costs. Does an agent this tightly confined still fix real bugs?

We tested it. On DeepSWE, Kreeya solved **74.6%** of 339 trials. OpenCode, given the same model and limits but no sandbox of its own, solved **75.5%**. The difference is well inside the margin of error, so the two are level. Security did not cost Kreeya its solve rate.

## Results at a glance

| Agent | Solved | Solve rate | 95% CI (Wilson) |
|---|---|---|---|
| **Kreeya**, every command in `nono` | 253 / 339 | **74.6%** | 69.7–79.0% |
| OpenCode, no command sandbox | 256 / 339 | **75.5%** | 70.7–79.8% |

The confidence intervals overlap almost completely. The gap is three trials out of 339.

### By language

DeepSWE's 113 tasks span five languages. Each task ran 3 times per agent.

| Language | Tasks | Trials | Kreeya solved | Kreeya rate | OpenCode solved | OpenCode rate | Difference |
|---|---|---|---|---|---|---|---|
| Go | 34 | 102 | 87 | 85.3% | 87 | 85.3% | tie |
| Python | 34 | 102 | 72 | 70.6% | 75 | 73.5% | −2.9 pts |
| TypeScript | 35 | 105 | 68 | 64.8% | 73 | 69.5% | −4.8 pts |
| JavaScript | 5 | 15 | 14 | 93.3% | 14 | 93.3% | tie |
| Rust | 5 | 15 | 12 | 80.0% | 7 | 46.7% | +33.3 pts |
| **All** | **113** | **339** | **253** | **74.6%** | **256** | **75.5%** | −0.9 pts |

Kreeya ties on Go and JavaScript, leads on Rust, and trails a little on Python and TypeScript. JavaScript and Rust have only 5 tasks each, so treat their rates as rough.

## How the test was run

Both agents got identical conditions:

- **Benchmark:** DeepSWE 1.1, all 113 tasks, 3 attempts each (339 trials per agent). The tasks are real bug fixes and features in open-source Go, Python, TypeScript, JavaScript and Rust projects.
- **Harness:** Harbor 0.31.0. Each trial runs in the task's own Docker image.
- **Model:** `deepseek/deepseek-v4.1-flash-1214` through OpenRouter, the same for both agents.
- **Limits:** 90 minutes per agent run and 30 minutes for the grader, the same for both.
- **Network:** both agents could reach only the model API (`openrouter.ai`).
- **Grading:** the task's own hidden tests, run by the same grader. A trial counts as solved only when every required test passes, so partial fixes score 0.
- **Kreeya version:** commit `cf880f6`, with the sandbox at full strength (Landlock confinement, the network allowlist, and the exec-policy gate). Nothing was disabled for the benchmark.
- **OpenCode:** Harbor's built-in OpenCode agent with its default settings.

No task was tuned for. We didn't read task solutions or tests. Failures count as they are, including timeouts.

## What made the difference: a sandbox that lets toolchains run

An earlier run of Kreeya solved only **38.9%** (132 / 339). The cause was not the model. The sandbox was too strict about toolchains. It denied `go`, `gofmt` and `cargo`, which live outside the worktree, so Kreeya couldn't build or test Go and Rust code. Instead it spent model calls probing `Permission denied` errors.

The fix kept the security boundary where it was:

- **Installed toolchains on `PATH` are granted read and execute access, never write.** Kreeya finds them by resolving symlinks on `PATH` and by checking the standard toolchain homes (`GOROOT`, the Go module cache, `CARGO_HOME`, `RUSTUP_HOME`). The agent can run `go test` but cannot change the Go install. These grants apply only in a workspace the user has marked as trusted.
- **Writes still go only to the worktree and the scratch home.** Build caches and `TMPDIR` point to scratch.
- **The model is told the sandbox rules.** The system prompt says where writes are allowed and which domains are reachable. A `Permission denied` outside the worktree therefore reads as a sandbox boundary to work around, not as a bug to investigate.

That change alone nearly doubled the solve rate, from 38.9% to 74.6%. Security wasn't what held Kreeya back. A sandbox that didn't understand toolchains was. See [Confining shell commands with nono](./diving-deeper/design/confining-shell-commands-with-nono.md) for how the grants work.

## The trade-offs

Kreeya matches OpenCode on the result. It isn't as fast or as cheap yet.

| | Kreeya | OpenCode |
|---|---|---|
| Median time per trial | 689 s | 403 s |
| 90th-percentile time | 2,410 s | 865 s |
| Cost per solved task | ≈ $0.12 | ≈ $0.09 |
| Cost per trial | ≈ $0.09 | ≈ $0.07 |
| Median input tokens per trial | 5.8 M | 2.9 M |
| Agent timeouts | 16 | 0 |

Costs count failed trials too. Kreeya's figure is its own billed cost. OpenCode's is estimated from its token counts at the same prices.

Where the extra time and money go:

- **Commands that hang.** Most of Kreeya's 16 timeouts were a single command that never returned, such as a test suite or `npm install` waiting on a child process. The agent then sat idle until the 90-minute limit. A tighter per-command timeout that kills the whole process group would recover these.
- **More context per trial.** Kreeya sends about twice the input tokens. Nearly all of it is cached (97.7%), but the cache saves time, not money, on this provider.

Neither is a cost of the sandbox. Both are known, fixable harness issues, and they are next on the list.

## Read the numbers fairly

- **One model, one benchmark.** These results are for one fast, inexpensive model on DeepSWE. A stronger model or another benchmark may rank the agents differently.
- **Timeouts count as failures for both agents.** Kreeya had 3 grader timeouts and OpenCode had 1. A grader that runs past 30 minutes usually means the submitted solution hangs, so these count as failures, not as harness errors.
- **A separate rerun is not mixed in.** We reran Kreeya's failed tasks after improving the benchmark adapter's logging, and it solved 16 of 33. That rerun was a diagnostic, so its results are not added to the score above.
