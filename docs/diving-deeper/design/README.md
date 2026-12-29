# Design choices behind the architecture

Each page states what a part of Kreeya is for, then explains its design decisions and the reasons behind them. The pages end with links to the matching API and extending pages.

| Page | Covers |
|---|---|
| [Confining shell commands with nono](./confining-shell-commands-with-nono.md) | Why shell commands run in a `nono` child, the read-only git view, scratch `HOME`, toolchain grants, and the network allowlist |
| [Gating commands with ExecPolicy and the safety classifier](./gating-commands-with-exec-policy-and-classifier.md) | The four policy checks before the `nono` run, fail-closed classifier calls, and `shadow` vs `enforce` |
| [Merging configuration and propagating control signals](./merging-config-and-propagating-control-signals.md) | Why config layers can only tighten, where `nearest` writes go, and how `ControlBus` signals reach sessions |
| [Isolating skills and project instructions](./isolating-skills-and-project-instructions.md) | Human-approved skills pinned by SHA-256, and confined `AGENTS.md` / `CLAUDE.md` loading |
| [Spawning sub-agents and running review cycles](./spawning-subagents-and-running-review-cycles.md) | Read-only vs isolated-write children, trust and approval routing, and the opt-in review cycle |
| [Passing reasoning back across tool rounds](./passing-reasoning-back-across-tool-rounds.md) | Keeping model reasoning and signatures across tool rounds, restarts, and model switches |
| [Structuring the OpenTUI client](./structuring-the-opentui-client.md) | The thin client over IPC, layout and key routing, per-tab state, shared command catalogs, and the event-log transcript |

Start with the sandbox and gating pages. Every other layer assumes them.
