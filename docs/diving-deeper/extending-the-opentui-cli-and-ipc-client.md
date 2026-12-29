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
  - `tabBar` (`BoxRenderable`, height `1`, `visible: tabs.count > 1`) → one-line session tab strip rendered by `TuiTabsController.renderBar()`
  - `transcriptBox` (`ScrollBoxRenderable`, `flexGrow: 1`, `stickyScroll: true`) → streaming `MarkdownRenderable`, interleaved thinking blocks, and `DiffRenderable` entries
  - `subagentInspectBox` (`BoxRenderable`, `flexGrow: 1`, hidden by default) → read-only live sub-agent progress view (`SubagentInspectController`)
  - `loaderBar` / `suggestBox` → inline turn spinner and `/command` + `@file` auto-suggest popup
  - `inputBox` (`BoxRenderable`, height `3`) → `promptInput` (`InputRenderable`, hidden during sub-agent inspection)
  - `footerBar` (`BoxRenderable`, height `1`) → active model, toggleable token/USD counter, and keybinding hints
  - Overlays stacked by `zIndex`: `settingsModalBox` (`100`), `approvalModalBox` (`110`), `questionModalBox` (`115`), `modelPickerBox` / `sessionsModalBox` / `agentsModalBox` (`120`), `apiKeyModalBox` (`130`), and `tooSmallOverlay` (`200`).

### Routing all keyboard input to the frontmost z-index layer

Except for global `Ctrl+C` (which copies active text selection or exits cleanly), every keypress and `InputRenderableEvents.ENTER` submission routes through `resolveFrontmostLayer(layers)` in `packages/cli/src/tui/layout.ts`. Only the single visible component with the largest `zIndex` receives keyboard events, preventing `Esc`, `Enter`, or navigation keys from leaking into lower overlays, the prompt box, or an active turn.

### Isolating per-tab session state

One TUI window can host up to `MAX_TUI_TABS` (`9`) root sessions as tabs. `TuiTabsController<T>` in `packages/cli/src/tui/tui-tabs.ts` is a pure state machine with no renderer dependency. It is generic, so `tui.ts` keeps each tab's runtime state on the same live record (`TuiTabRuntime`): its session, transcript, draft, `busy` flag, prompt queue, `attach` connection, pending approvals and questions, usage, skill lists, workspace files, and an `epoch` counter.

- **The tab transcript is the only source of truth.** Every rendered entry (text, `thinking`, `diff`, and `tool_result`) is stored as a `TuiTabSnapshot`. `showActiveTab()` rebuilds the transcript pane from it in one synchronous step, so another tab's content never flashes on screen. It also restores the tab's draft, loader, and modals. Sub-agent views (`/agents`, inspect) always belong to the tab being left and are closed when you switch.
- **Each tab has its own `attach` connection.** Push frames are routed to the tab that owns the connection, whether or not it is on screen. Each tab tracks its own busy state, queue, and pending approvals and questions. The tab bar marks busy tabs with `⋯` and tabs waiting on the user with `!`.
- **`epoch` drops late async replies.** Closing a tab, or swapping its session with `/new` or `/resume`, increments `tab.epoch`. Async callbacks capture `{ tab, epoch }` and do nothing unless `tabs.has(tab) && tab.epoch === epoch`. Settings → Approve follows this rule too. The approval is bound to the tab where you clicked it, not to `appState`, which follows whichever tab is on screen when the reply arrives.
- **Sibling sessions reuse the launch branch.** `launchKreeyaTui` captures `opts.session.baseBranch` once at startup. `Ctrl+T` and `/new` pass it to `createSession`, so every session in the window starts from the same `--branch`, which is also kept across `--resume`.
- **Closing a tab is fail-closed.** `closeActiveTab()` detaches the tab's connection and clears its queue. It also sends `interrupt_turn` if the tab is busy, responds `deny-once` to every pending approval, and cancels every pending question. Closing the last tab is refused.

### Declaring slash commands and UI toggles once

A slash command used to be listed in five places: the daemon's handler registry, CLI dispatch, `/help`, auto-suggest, and the rules for which lines `/export` skips and the transcript echoes. These lists drifted. Now `SLASH_COMMANDS` in `packages/protocol/src/slash-commands.ts` is the one list, and each entry says where the command runs (`daemon` or `client`), whether it is `controlOnly` (no model turn, left out of `/export`), and whether the TUI echoes it. `/help`, auto-suggest, and `isControlOnlySlashCommand` all read from it.

On/off UI preferences work the same way. Each entry in `UI_TOGGLES` (`packages/protocol/src/ui-preferences.ts`) names a boolean in `UiPreferencesSchema`, a Settings → Appearance label, and an optional slash name. From that one entry Kreeya derives the Settings row, the `/<slash> [on|off|toggle]` command, its daemon handler, its `/help` line, and its auto-suggest choices. `test/usability/architecture-invariants.test.ts` fails if any of those fall out of step.

### Rebuilding the transcript from the event log

The daemon, not the TUI, owns what the transcript shows. `transcriptFromEvents` in `packages/protocol/src/transcript.ts` turns a session's `events.jsonl` into `TranscriptEntry` records (`user`, `assistant`, `thinking`, `tool_call`, `tool_result`, `diff`), each stamped with the daemon's ISO-8601 time. Resume, the TUI, and `/export` all use those records, so a resumed session shows the same entries and `[HH:MM:SS]` stamps as the live one. A live tool call reaches the TUI as a `tool_call` push event carrying the same `ts` that was written to the log. `formatClockTime` renders local time for both the TUI and `/export`.

### Scanning skills only at human turn boundaries

`loadTabMetadata(tab, scanSkills)` passes `scanSkills` to `listSkills(sessionId, refresh)`. Only three things set it to `true`: launching, opening a new tab, and `/new`/`/resume`. Each is a human turn boundary for a session that isn't running. Even then, the scan is skipped while the tab is busy. Switching tabs never rescans and only reads the daemon's cached lists. A background tab may be mid-turn, and scanning then could surface a `SKILL.md` the agent wrote during that turn (see [Isolating skills and project instructions](./isolating-skills-and-project-instructions.md)).

### Guarding approval dialogs against stray keystrokes

An approval can pop up while you are typing, or when you switch to a tab that is waiting on one. `ApprovalInputGuard` prevents prompt keystrokes from turning into an approval decision. Call `markShown(approvalId)` whenever the visible approval changes. `accepts('letter')` rejects `y`/`s`/`n` for `APPROVAL_INPUT_GUARD_MS` (`400` ms) after that, while `accepts('escape')` always honours `Esc`, which is a fail-closed deny.

### Mapping tab shortcuts

`matchTabShortcut(key)` maps an OpenTUI key event (Alt shows up as `meta`/`option`) to a `TabShortcutAction`:

- `Ctrl+T` → `new`
- `Alt+W` → `close` (`Ctrl+W` is left to the prompt's delete-word-backward)
- `Alt+N`/`Alt+]` and `Alt+P`/`Alt+[` → `cycle`
- `Ctrl+Tab`/`Ctrl+Shift+Tab` → `cycle`, where the terminal reports it
- `Alt+1..9` → `select`

### Inspecting sub-agents (`/agents`) and copying text

`/agents` opens `AgentsModalController` even while a parent turn is busy (it bypasses prompt queueing). Selecting a sub-agent hides `inputBox` (disabling all typing) and renders `SubagentInspectController` with live `subagent_delta` and `subagent_update` push frames. `Esc` or `Backspace` always returns to the main (parent) session view without affecting the sub-agent, which keeps running in the background. While the sub-agent is running, `x` sends `interrupt_subagent`. Pressing `d` in the `/agents` list sends `cleanup_subagent` to delete a finished sub-agent's retained worktree.

Mouse text selection triggers `copyToClipboard` in `packages/cli/src/tui/clipboard.ts`, writing both an OSC 52 terminal escape sequence and the native OS clipboard (`pbcopy`, `wl-copy`, `xclip`, or `xsel`). Pure formatting and controller modules (`layout.ts`, `tui-tabs.ts`, `settings-modal.ts`, `model-picker-modal.ts`, `sessions-modal.ts`, `agents-modal.ts`, `question-modal.ts`, `api-key-modal.ts`, `commands.ts`) live outside the renderer loop for headless unit testing.

### Cleaning up native terminal resources and embedded daemons

`@opentui/core` allocates a Zig rendering context. Calling `renderer.destroy()` on `/quit` restores terminal state. Before that, the shutdown path detaches every tab's connection and clears its queue. On launch, `saveTerminalTitle()` pushes the user's terminal title (XTWINOPS `CSI 22;0 t`). While the renderer is running, the title is set to `kreeya` via OSC 0, using `renderer.setTerminalTitle()` so the sequence doesn't interleave with frame output. `restoreTerminalTitle()` pops the saved title only after the alternate screen has been torn down. Meanwhile, `SIGINT`/`SIGTERM` handlers in `packages/cli/src/bin.ts` stop any embedded `KreeyaDaemon` and remove its socket file before exiting.

## API walkthrough

### Sending IPC requests (`KreeyaIpcClient`)

```ts
const client = new KreeyaIpcClient()
const session = await client.createSession(process.cwd())
const turn = await client.sendPrompt(session.sessionId, '!git status --short')
```

### Adding a slash command (`dispatchCliInput`)

Start with an entry in `SLASH_COMMANDS`. That alone adds the command to `/help` and auto-suggest and sets its echo and `/export` behaviour. Then add the handler where the entry says it runs:

- **`daemon`:** register it in `KreeyaDaemon`'s command registry (`reg('<name>', async (args, session) => ...)` in `packages/daemon/src/daemon.ts`), returning `{ kind: 'control', output }` for host-only commands.
- **`client`:** add a branch in `dispatchCliInput` (`packages/cli/src/commands.ts`) returning `CommandExecutionResult` (`{ output, shouldExit?, state?, pendingSkills?, activeSkills? }`). `launchKreeyaTui` merges any returned `state`, `activeSkills`, or `pendingSkills` into `TuiAppState` and refreshes the header and sidebar immediately.

For a new on/off preference, add the boolean to `UiPreferencesSchema` and an entry to `UI_TOGGLES` instead. The command, handler, and Settings row come from that entry.

Commands that need the raw terminal, like `/edit`, are intercepted in the TUI's `promptInput` ENTER handler before `dispatchCliInput` runs. `/edit` calls `renderer.suspend()`, runs `editInExternalEditor()` from `packages/cli/src/tui/external-editor.ts` (temp file mode `0600`, editor resolved like git: `$VISUAL` then `$EDITOR`), then calls `renderer.resume()` and submits the edited text through the normal prompt path. `dispatchCliInput` only returns a "TUI only" message for `/edit`.
