# Adding slash commands and UI toggles

## Intent

Slash commands and on/off UI preferences are declared once and derived everywhere else, so adding one is a small, checked change. Why the catalogs exist is in [Structuring the OpenTUI client](../design/structuring-the-opentui-client.md#declaring-slash-commands-and-ui-toggles-once).

## Adding a slash command

Start with an entry in `SLASH_COMMANDS`. That alone adds the command to `/help` and auto-suggest and sets its echo and `/export` behaviour. Then add the handler where the entry says it runs:

- **`daemon`:** register it in `KreeyaDaemon`'s command registry (`reg('<name>', async (args, session) => ...)` in `packages/daemon/src/daemon.ts`), returning `{ kind: 'control', output }` for host-only commands.
- **`client`:** add a branch in `dispatchCliInput` (`packages/cli/src/commands.ts`) returning `CommandExecutionResult` (`{ output, shouldExit?, state?, pendingSkills?, activeSkills? }`). `launchKreeyaTui` merges any returned `state`, `activeSkills`, or `pendingSkills` into `TuiAppState` and refreshes the header and sidebar immediately.

For a new on/off preference, add the boolean to `UiPreferencesSchema` and an entry to `UI_TOGGLES` instead. The command, handler, and Settings row come from that entry.

Commands that need the raw terminal, like `/edit`, are intercepted in the TUI's `promptInput` ENTER handler before `dispatchCliInput` runs. `/edit` calls `renderer.suspend()`, runs `editInExternalEditor()` from `packages/cli/src/tui/external-editor.ts` (temp file mode `0600`, editor resolved like git: `$VISUAL` then `$EDITOR`), then calls `renderer.resume()` and submits the edited text through the normal prompt path. `dispatchCliInput` only returns a "TUI only" message for `/edit`.

## Checking the result

`test/usability/architecture-invariants.test.ts` fails when a catalog entry has no `/help` line, no auto-suggest entry, or no Settings row. Run it after adding a command or toggle:

```bash
pnpm vitest run test/usability/architecture-invariants.test.ts
```
