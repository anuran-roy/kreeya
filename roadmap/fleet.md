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

- [ ] Agent detection.
- [ ] Model listing for each agent.
- [ ] Selection prompt for agents and models.
- [ ] Sandboxed worktree for each agent, with a prompt that tells it so.
- [ ] Reuse the subagent view for progress and results.
- [ ] A way to compare and merge the results.

## Open questions

- How do we list models for agents that have no command for it?
- Do all agents get the same task, or is the task split between them?
- How is each external agent's cost and token use reported?
