# kreeya Developer Documentation

`kreeya` separates plugin lifecycle (`kreeyad` on Cordis), command risk triage (`kreeya-classifier`), and kernel-enforced shell confinement (`nono`) into three OS process roles connected over mode `0600` Unix domain sockets.

## Audience

- **Primary:** TypeScript engineers building on, extending, or operating `kreeya`.
- **Secondary:** Security engineers auditing sandbox boundaries and contributors adding Cordis plugins, tools, or OpenTUI views.

## Documentation Map

### Getting Started

- [Getting Started](./getting-started.md) — Bootstrapping `kreeya`, running the daemons, connecting a model provider, executing a confined shell command, approving a skill, launching the OpenTUI client, and working with multiple session tabs.
- [Developer Workflow: Coding Harness vs. Kreeya](./developer-workflow.md) — Side-by-side comparison of a mainstream coding harness and Kreeya: worktrees vs. in-place edits, read-only-by-default trust, the `nono` sandbox, host-owned git, sub-agent isolation, and the `/diff` → `/apply` → `/push` lifecycle.

### Troubleshooting

- [Troubleshooting](./troubleshooting/README.md) — Symptom, cause, and fix for sandbox blocks, model and credential errors, and trust or headless refusals.

### Diving Deeper

- [Confining shell commands with nono](./diving-deeper/confining-shell-commands-with-nono.md)
- [Gating commands with ExecPolicy and the safety classifier](./diving-deeper/gating-commands-with-exec-policy-and-classifier.md)
- [Merging configuration and propagating control signals](./diving-deeper/merging-config-and-propagating-control-signals.md)
- [Isolating skills and project instructions](./diving-deeper/isolating-skills-and-project-instructions.md)
- [Spawning sub-agents and running review cycles](./diving-deeper/spawning-subagents-and-running-review-cycles.md)
- [Extending the OpenTUI CLI and IPC client](./diving-deeper/extending-the-opentui-cli-and-ipc-client.md) (includes per-tab session state and the approval key guard)
- [Passing reasoning back across tool rounds](./diving-deeper/passing-reasoning-back-across-tool-rounds.md)
- [Tracing kreeya's trust boundaries](./diving-deeper/tracing-trust-boundaries.md) (the security model in one page)

### Reference

- [Protocol and Config (`@kreeya/protocol`, `@kreeya/config`)](./reference/protocol-and-config.md)
- [ControlBus, Session Store, and Workspace (`@kreeya/control-bus`, `@kreeya/session-store`, `@kreeya/workspace`)](./reference/control-bus-and-storage.md)
- [Policy, Classifier Daemon, and Sandbox (`@kreeya/policy`, `@kreeya/classifier-daemon`, `@kreeya/sandbox-nono`)](./reference/policy-classifier-and-sandbox.md)
- [Skills, Instructions, and Tools (`@kreeya/skills`, `@kreeya/instructions`, `@kreeya/tools`)](./reference/skills-instructions-and-tools.md)
- [Sub-Agent, Review Workflow, Daemon, and CLI (`@kreeya/subagent`, `@kreeya/workflow-review`, `@kreeya/daemon`, `@kreeya/cli`)](./reference/subagent-workflow-daemon-and-cli.md) — includes the full CLI flag list, slash-command table, and tab shortcuts.
