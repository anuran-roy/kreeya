# Extending the OpenTUI CLI and IPC client

## Intent

The `kreeya` CLI is a thin client over `~/.kreeya/run/kreeyad.sock` (mode `0600`). It owns zero session state on disk; it renders session telemetry, dispatches slash commands, submits user-only skill approvals, and drives interactive sessions with `@opentui/core`.

## Design decisions

### Keeping the client decoupled over newline-delimited JSON IPC

`KreeyaIpcClient` connects to `kreeyad.sock` and exchanges single-line JSON payloads validated against `IpcRequestSchema` and `IpcResponseSchema` in `@kreeya/protocol`. On the server side, `KreeyaDaemon` serializes requests per socket connection via a promise chain so pipelined chunks never race on the read buffer.

### Structuring the OpenTUI layout tree

`launchKreeyaTui` in `packages/cli/src/tui.ts` uses `@opentui/core` imperative renderables arranged with Yoga Flexbox:

- `rootContainer` (`BoxRenderable`, `flexDirection: 'column'`, `100% × 100%`)
  - `headerBox` (`BoxRenderable`, height `3`) → `headerText` (`TextRenderable`)
  - `mainRow` (`BoxRenderable`, `flexDirection: 'row'`, `flexGrow: 1`)
    - `transcriptBox` (`ScrollBoxRenderable`, `flexGrow: 1`) → appended `TextRenderable` entries
    - `sidebarBox` (`BoxRenderable`, width `34`) → `sidebarText` (`TextRenderable`)
  - `inputBox` (`BoxRenderable`, height `3`) → `promptInput` (`InputRenderable`)

Pure formatting helpers (`formatHeaderSummary`, `formatSidebarContent`) and command dispatch (`dispatchCliInput`) live outside the renderer loop so they can be unit-tested and reused in headless `--prompt` invocations without initializing a TTY.

### Cleaning up native terminal resources and embedded daemons

`@opentui/core` allocates a Zig rendering context. Calling `renderer.destroy()` on `/quit` restores terminal state, while `SIGINT`/`SIGTERM` handlers in `packages/cli/src/bin.ts` stop any embedded `KreeyaDaemon` and remove its socket file before exiting.

## API walkthrough

### Sending IPC requests (`KreeyaIpcClient`)

```ts
const client = new KreeyaIpcClient()
const session = await client.createSession(process.cwd())
const turn = await client.sendPrompt(session.sessionId, '!git status --short')
```

### Adding a slash command (`dispatchCliInput`)

Add a branch in `packages/cli/src/commands.ts` returning `CommandExecutionResult` (`{ output, shouldExit?, state?, pendingSkills?, activeSkills? }`). `launchKreeyaTui` merges any returned `state`, `activeSkills`, or `pendingSkills` into `TuiAppState` and refreshes the header and sidebar immediately.
