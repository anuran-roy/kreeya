# kreeya Developer Documentation

`kreeya` separates plugin lifecycle (`kreeyad` on Cordis), command risk triage (`kreeya-classifier`), and kernel-enforced shell confinement (`nono`) into three OS process roles connected over mode `0600` Unix domain sockets.

## Audience

- **Primary:** TypeScript engineers building on, extending, or operating `kreeya`.
- **Secondary:** Security engineers auditing sandbox boundaries and contributors adding Cordis plugins, tools, or OpenTUI views.

## Documentation Map

### Getting Started

- [Getting Started](./getting-started.md) — Bootstrapping `kreeya`, running the daemons, connecting a model provider, executing a confined shell command, approving a skill, launching the OpenTUI client, and working with multiple session tabs.
- [Developer Workflow: Coding Harness vs. Kreeya](./developer-workflow.md) — Side-by-side comparison of a mainstream coding harness and Kreeya: worktrees vs. in-place edits, read-only-by-default trust, the `nono` sandbox, host-owned git, sub-agent isolation, and the `/diff` → `/apply` → `/push` lifecycle.

### Benchmarks

- [Benchmarks](./benchmarks.md) — DeepSWE results for Kreeya against OpenCode with the sandbox at full strength: solve rate, method, the toolchain fix, and the time and cost trade-offs.

### Troubleshooting

- [Troubleshooting](./troubleshooting/README.md) — Symptom, cause, and fix for sandbox blocks, model and credential errors, and trust or headless refusals.

### Diving Deeper

Diving Deeper has three parts. Pages that span all three stay at the top.

- [Tracing kreeya's trust boundaries](./diving-deeper/tracing-trust-boundaries.md) — the security model in one page, linking every layer below.

**Design choices behind the architecture** (`diving-deeper/design/`)

- [Confining shell commands with nono](./diving-deeper/design/confining-shell-commands-with-nono.md)
- [Gating commands with ExecPolicy and the safety classifier](./diving-deeper/design/gating-commands-with-exec-policy-and-classifier.md)
- [Merging configuration and propagating control signals](./diving-deeper/design/merging-config-and-propagating-control-signals.md)
- [Isolating skills and project instructions](./diving-deeper/design/isolating-skills-and-project-instructions.md)
- [Spawning sub-agents and running review cycles](./diving-deeper/design/spawning-subagents-and-running-review-cycles.md)
- [Passing reasoning back across tool rounds](./diving-deeper/design/passing-reasoning-back-across-tool-rounds.md)
- [Structuring the OpenTUI client](./diving-deeper/design/structuring-the-opentui-client.md) (includes per-tab session state and the approval key guard)

**Understanding the APIs** (`diving-deeper/apis/`)

- [Running sandboxed commands](./diving-deeper/apis/running-sandboxed-commands.md) — `ExecPolicyService`, `buildNonoArgs`, `NonoCliSandbox`
- [Driving sessions](./diving-deeper/apis/driving-sessions.md) — `KreeyaIpcClient`, `attach` push events, `ControlBus` registration
- [Managing skills and instructions](./diving-deeper/apis/managing-skills-and-instructions.md) — `SessionSkillsService`, `SessionInstructionsService`
- [Spawning sub-agents and review cycles](./diving-deeper/apis/spawning-subagents-and-review-cycles.md) — `spawnSubagent`, `ReviewWorkflowService`
- [Streaming LLM requests](./diving-deeper/apis/streaming-llm-requests.md) — adapter events and request building

**Extending Kreeya** (`diving-deeper/extending/`)

- [Adding slash commands and UI toggles](./diving-deeper/extending/adding-slash-commands-and-ui-toggles.md)
- [Loading Cordis plugins](./diving-deeper/extending/loading-cordis-plugins.md)
- [Replacing the classifier backend](./diving-deeper/extending/replacing-the-classifier-backend.md)

### Reference

- [Protocol and Config (`@kreeya/protocol`, `@kreeya/config`)](./reference/protocol-and-config.md)
- [ControlBus, Session Store, and Workspace (`@kreeya/control-bus`, `@kreeya/session-store`, `@kreeya/workspace`)](./reference/control-bus-and-storage.md)
- [Policy, Classifier Daemon, and Sandbox (`@kreeya/policy`, `@kreeya/classifier-daemon`, `@kreeya/sandbox-nono`)](./reference/policy-classifier-and-sandbox.md)
- [Skills, Instructions, and Tools (`@kreeya/skills`, `@kreeya/instructions`, `@kreeya/tools`)](./reference/skills-instructions-and-tools.md)
- [Sub-Agent, Review Workflow, Daemon, and CLI (`@kreeya/subagent`, `@kreeya/workflow-review`, `@kreeya/daemon`, `@kreeya/cli`)](./reference/subagent-workflow-daemon-and-cli.md) — includes the full CLI flag list, slash-command table, and tab shortcuts.
