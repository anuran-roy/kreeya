# Getting Started

This guide takes you from a fresh clone to running `kreeya`, executing a kernel-confined shell command, approving a skill, and opening the OpenTUI interface.

## Bootstrapping your workstation

`kreeya` targets Linux and macOS. It requires `git`, `pnpm`, `bun` (for the `@opentui/core` terminal renderer), and `nono` (for kernel-enforced shell sandboxing).

Run the repository bootstrap script to install workspace dependencies, create `~/.kreeya/` with mode `0700`, write a default `~/.kreeya/config.json` in `shadow` classifier mode, and symlink `kreeya`, `kreeyad`, and `kreeya-classifier` onto your `PATH`:

```bash
./bootstrap.sh
which kreeya
```

If `~/.local/bin` is not yet on your `PATH`, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile and open a new terminal.

## Connecting the safety classifier and control daemon

`kreeya` keeps control plane state, risk triage, and shell execution in separate OS processes. Both `kreeya` (embedded daemon mode) and `kreeyad` probe `rootServices.classifierSocket` (default `~/.kreeya/run/classifier.sock`) on startup. When no external classifier answers `{"op":"health"}` and `classifierMode` is not `"off"`, the daemon starts the built-in `HeuristicRiskScorer` on that socket and closes it on shutdown.

To run a local `llama-server` guard model instead of the built-in heuristic scorer, export `KREEYA_CLASSIFIER_URL` and `KREEYA_CLASSIFIER_MODEL` before launching `kreeya` or a standalone `kreeya-classifier`:

```bash
KREEYA_CLASSIFIER_URL=http://127.0.0.1:8787 \
KREEYA_CLASSIFIER_MODEL=local-guard \
KREEYA_CLASSIFIER_API_KEY="$TOKEN" \
kreeya-classifier
```

When a standalone `kreeya-classifier` or any custom UDS service already listens on `classifier.sock`, `kreeyad` detects the live health check and routes triage requests to it without starting the built-in scorer.

To run persistent background daemons in separate terminals:

```bash
# Terminal 1: standalone safety classifier on ~/.kreeya/run/classifier.sock
kreeya-classifier

# Terminal 2: Cordis control plane on ~/.kreeya/run/kreeyad.sock
kreeyad
```

If `kreeyad` is not running when you invoke `kreeya`, the CLI starts an embedded daemon (including the built-in classifier) and cleans up both sockets on exit.

## Launching the OpenTUI client

Inside any git repository, start the interactive OpenTUI client:

```bash
kreeya
```

`kreeya` creates a root session under `~/.kreeya/sessions/<session-id>/` and provisions a linked git worktree under `~/.kreeya/scratch/<session-id>/worktree/`. The OpenTUI layout splits into three regions:

- **Header bar:** Displays the session ID, active config generation, turn count, circuit breaker counts, skill counts, and session status.
- **Transcript pane:** Streams prompts, responses, policy decisions, and skill/instruction updates.
- **Harness state sidebar:** Shows the active `nono` boundary, breaker counters, approved skills, and pending skills waiting for human review.

For one-shot scripting or CI verification, pass `--prompt`:

```bash
kreeya --prompt "/status"
```

## Running a confined shell command

Prefix a line with `!` in the prompt bar to send a command through the 5-stage `ExecPolicyService` gate and `NonoCliSandbox`:

```text
!git status --short
```

Because `bootstrap.sh` defaults `rootServices.classifierMode` to `"shadow"`, `ExecPolicyService` queries `kreeya-classifier`, writes the verdict and latency to `~/.kreeya/sessions/<session-id>/events.jsonl`, and returns an `ask` decision so you can audit false positives before switching to `"enforce"`.

When `classifierMode` is `"enforce"` and the classifier returns `low` risk, `NonoCliSandbox` runs `nono run --allow <scratchRoot> --read <parentGitDir> --block-net -- /usr/bin/env HOME=<scratchRoot> /bin/sh -c <command>` with `GIT_OPTIONAL_LOCKS=0`.

## Approving a repository skill

Skills discovered inside `.agents/skills/` or `.kreeya/skills/` never enter the model prompt until a human approves them over `kreeyad.sock`.

1. Scan for skills at a turn boundary:
   ```text
   /skills refresh
   ```
2. Inspect the listed `sha256` prefix and provenance source (`host-global`, `repo-locked`, `repo-committed`).
3. Approve the skill by ID:
   ```text
   /approve <skill-id>
   ```

`kreeyad` re-hashes the entire canonical skill directory before storing the pin in `session.json` and appending a `skill_enabled` event to `events.jsonl`. If any file inside the skill directory changes later, `SessionSkillsService` revokes the skill on the next read.

## Running the verification suite

Run TypeScript typechecking and the full Vitest suite (unit, real `nono` confinement, classifier evaluation, and lifecycle tests):

```bash
pnpm typecheck
pnpm test
```
