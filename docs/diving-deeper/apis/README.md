# Understanding the APIs

These pages walk through Kreeya's services in the order a request uses them, with short code examples. For every signature and field, see [Reference](../../reference/README.md). For why each service is shaped this way, follow the link at the top of each page to its design page.

| Page | APIs |
|---|---|
| [Driving sessions](./driving-sessions.md) | `KreeyaIpcClient`, `attach` and push events, `ControlBus` registration |
| [Running sandboxed commands](./running-sandboxed-commands.md) | `ExecPolicyService.evaluate`, `buildNonoArgs`, `NonoCliSandbox` |
| [Managing skills and instructions](./managing-skills-and-instructions.md) | `SessionSkillsService`, `SessionInstructionsService` |
| [Spawning sub-agents and review cycles](./spawning-subagents-and-review-cycles.md) | `spawnSubagent`, `ReviewWorkflowService` |
| [Streaming LLM requests](./streaming-llm-requests.md) | Adapter stream events, request building, reasoning passback |

Driving a session from a script or a new client? Start with [Driving sessions](./driving-sessions.md).
