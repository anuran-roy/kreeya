# `/fleet`

[Back to roadmap](README.md) · Tracking issue: [#43](https://github.com/anuran-roy/kreeya/issues/43)

## Idea

A `/fleet` command that finds other AI coding agents installed on the user's machine and uses several of them on a task at once, each in a sandboxed worktree.

Agents to detect include Antigravity (`agy`), Kreeya itself, Claude Code, Codex and opencode.

## Flow

1. Detect which supported agents are installed.
2. Fetch the models each agent can use.
3. Ask the user which agents and models to use for the task.
4. Give each agent its own sandboxed worktree, and prompt it so it knows it's working there.
5. Show progress in the same view Kreeya uses for subagents.

## Goals

- [x] Agent detection.
- [x] Model listing for each agent.
- [x] Selection prompt for agents and models.
- [x] Sandboxed worktree for each agent, with a prompt that tells it so.
- [x] Reuse the subagent view for progress and results.
- [x] A way to compare and merge the results.

## Implementation notes

- `@kreeya/fleet` owns agent definitions, PATH detection, model probing, prompt building,
  stream parsing, and sandbox read/env helpers.
- `/fleet <task>` detects installed agents, asks which agents (multi-select) and which model
  each should use (single-select, with `Other…` for a custom model), then starts one
  isolated-write subagent per agent. `--agents a,b --models a=m,b=m` skips the prompts.
- External agents run inside the same nono sandbox as Kreeya's shell, with their own
  provisioned worktree, a prompt that names the worktree and forbids leaving it, and only
  the provider API domains/credentials they need. Kreeya itself runs through the internal
  subagent runtime.
- Fleet members are ordinary subagent records, so `/agents` shows live progress and the
  read-only inspect view streams their output. `/fleet compare`, `/fleet diff <member>`,
  `/fleet merge <member> [--cleanup]`, and `/fleet cleanup [<member>] [--force]` compare and
  merge results.

## Security notes

- External agents are opt-in and require a trusted repo. On an untrusted repo `/fleet` refuses
  external agents (or skips them when Kreeya is also selected) and points at `/trust`.
- Before launching external agents, `/fleet` asks for explicit confirmation that they bypass
  Kreeya's per-command `ExecPolicy` classifier and receive provider credentials inside their
  sandbox. Any provider API domains not already in `security.allowDomains` are listed in that
  confirmation and only added for that fleet run after the user agrees.
- External agent runs use `security.fleetTimeoutMs` (capped at 30 minutes) and
  `security.maxOutputBytes` (never widened), and the sandbox still enforces `nono` plus the
  isolated worktree.
- Kreeya members keep the full 5-stage `ExecPolicy` gate, classifier, and root breaker rollup.

## Decisions on open questions

- **Models for agents with no listing command:** probe `<agent> models` when available and
  fall back to a small built-in catalog per agent. Kreeya uses its own registered model
  catalog. The selection prompt marks live vs fallback models.
- **Same task or split:** every selected agent gets the same task so results are directly
  comparable. Splitting a task is left to the user's prompt (e.g. asking each agent to focus
  on a different area).
- **Cost and token reporting:** Kreeya members report exact usage from their child session.
  External agents report usage when their CLI emits JSON (`claude` stream-json, `codex
  --json`) or parseable text; otherwise the comparison shows `usage: not reported`.
