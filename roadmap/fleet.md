# Fleet

## What it should do

`/fleet` runs several Kreeya instances on the same task at once, each with a different model, so the user can compare the results and merge the best one.

The flow:

1. Ask which Kreeya models to use for the task.
2. Give each model its own sandboxed worktree, and prompt it so it knows it's working there.
3. Show progress in the same view Kreeya uses for subagents.
4. Let the user compare and merge the results.

## Goals

- [x] Model selection for the fleet.
- [x] Sandboxed worktree for each Kreeya instance, with a prompt that tells it so.
- [x] Reuse the subagent view for progress and results.
- [x] A way to compare and merge the results.

## Implementation notes

- `/fleet <task>` lists the registered Kreeya models, asks which models should join the fleet
  (multi-select, with `Other…` for a custom model id), then starts one isolated-write
  subagent per model. `--models m1,m2` skips the prompt.
- Every fleet member is a normal Kreeya subagent running through the existing 5-stage
  `ExecPolicy` gate, classifier, and root breaker rollup. API keys stay host-only in
  `~/.kreeya/auth.json`; the sandbox keeps its normal `allowDomains` / `nono` policy.
- Fleet members are ordinary subagent records, so `/agents` shows live progress and the
  read-only inspect view streams their output. `/fleet compare`, `/fleet diff <member>`,
  `/fleet merge <member> [--cleanup]`, and `/fleet cleanup [<member>] [--force]` compare and
  merge results.
- `/fleet models` lists the available Kreeya models and marks the current one.
- A fleet is capped at 12 members; larger selections are refused before any worktree is created.
- Drain and close abort in-flight fleet members and wait (bounded by the drain grace period) for
  their worker loops to settle, so no fleet child keeps spawning after the session stops.
- Token usage and cost come from each child session's `usage_recorded` events, so the
  comparison shows exact numbers.

## Decisions on open questions

- **Models:** use Kreeya's registered model catalog (the same list as `/models`), with the
  current model first. No external agent binaries or model scraping.
- **Same task or split:** every selected model gets the same task so results are directly
  comparable. Splitting a task is left to the user's prompt.
- **Cost and token reporting:** exact usage from each child session, shown in `/fleet compare`
  and the subagent inspect footer.
