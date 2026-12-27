# Extending the OpenTUI CLI and IPC client

## Intent

The `kreeya` CLI is a thin client over `~/.kreeya/run/kreeyad.sock` (mode `0600`). It owns zero session state on disk; it renders session telemetry, dispatches slash commands, submits user-only skill approvals, and drives interactive sessions with `@opentui/core`.

## Design decisions

### Keeping the client decoupled over newline-delimited JSON IPC

`KreeyaIpcClient` connects to `kreeyad.sock` and exchanges single-line JSON payloads validated against `IpcRequestSchema` and `IpcResponseSchema` in `@kreeya/protocol`. On the server side, `KreeyaDaemon` serializes requests per socket connection via a promise chain so pipelined chunks never race on the read buffer.

### Structuring the OpenTUI layout tree and z-index layers

`launchKreeyaTui` in `packages/cli/src/tui.ts` uses `@opentui/core` imperative renderables arranged with Yoga Flexbox:

- `rootContainer` (`BoxRenderable`, `flexDirection: 'column'`, `100% × 100%`)
  - `topBar` (`BoxRenderable`, height `1`) → responsive session, sandbox, classifier, and busy status
  - `transcriptBox` (`ScrollBoxRenderable`, `flexGrow: 1`, `stickyScroll: true`) → streaming `MarkdownRenderable`, interleaved thinking blocks, and `DiffRenderable` entries
  - `subagentInspectBox` (`BoxRenderable`, `flexGrow: 1`, hidden by default) → read-only live sub-agent progress view (`SubagentInspectController`)
  - `loaderBar` / `suggestBox` → inline turn spinner and `/command` + `@file` auto-suggest popup
  - `inputBox` (`BoxRenderable`, height `3`) → `promptInput` (`InputRenderable`, hidden during sub-agent inspection)
  - `footerBar` (`BoxRenderable`, height `1`) → active model, toggleable token/USD counter, and keybinding hints
  - Overlays stacked by `zIndex`: `settingsModalBox` (`100`), `approvalModalBox` (`110`), `questionModalBox` (`115`), `modelPickerBox` / `sessionsModalBox` / `agentsModalBox` (`120`), `apiKeyModalBox` (`130`), and `tooSmallOverlay` (`200`).

### Routing all keyboard input to the frontmost z-index layer

Except for global `Ctrl+C` (which copies active text selection or exits cleanly), every keypress and `InputRenderableEvents.ENTER` submission routes through `resolveFrontmostLayer(layers)` in `packages/cli/src/tui/layout.ts`. Only the single visible component with the largest `zIndex` receives keyboard events, preventing `Esc`, `Enter`, or navigation keys from leaking into lower overlays, the prompt box, or an active turn.

### Inspecting sub-agents (`/agents`) and copying text

`/agents` opens `AgentsModalController` even while a parent turn is busy (it bypasses prompt queueing). Selecting a sub-agent hides `inputBox` (disabling all typing) and renders `SubagentInspectController` with live `subagent_delta` and `subagent_update` push frames. While the sub-agent is running, `Esc` sends `interrupt_subagent`; once stopped or completed, `Esc` returns to the main session. Pressing `d` in the `/agents` list sends `cleanup_subagent` to delete a finished sub-agent's retained worktree.

Mouse text selection triggers `copyToClipboard` in `packages/cli/src/tui/clipboard.ts`, writing both an OSC 52 terminal escape sequence and the native OS clipboard (`pbcopy`, `wl-copy`, `xclip`, or `xsel`). Pure formatting and controller modules (`layout.ts`, `settings-modal.ts`, `model-picker-modal.ts`, `sessions-modal.ts`, `agents-modal.ts`, `question-modal.ts`, `api-key-modal.ts`, `commands.ts`) live outside the renderer loop for headless unit testing.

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
