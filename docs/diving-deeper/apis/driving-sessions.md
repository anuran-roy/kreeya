# Driving sessions

## Intent

Everything outside `kreeyad` drives sessions through its Unix socket, and everything inside a session reacts to config changes through `ControlBus`. This page covers both ends: the IPC client a TUI or script uses, and the registration a session makes to receive control signals. The design is in [Structuring the OpenTUI client](../design/structuring-the-opentui-client.md) and [Merging configuration and propagating control signals](../design/merging-config-and-propagating-control-signals.md).

## Sending IPC requests (`KreeyaIpcClient`)

```ts
const client = new KreeyaIpcClient()
const session = await client.createSession(process.cwd())
const turn = await client.sendPrompt(session.sessionId, '!git status --short')
```

## Receiving push events (`attach`)

`attach(sessionId, onPush)` opens a long-lived connection and resolves with `{ initialSync, detach }`. `initialSync` is the session's `ui_state_sync` frame. Every later frame reaches `onPush` as a `DaemonPushEvent`, validated with `DaemonPushEventSchema`. Call `detach()` to close the connection.

```ts
const { initialSync, detach } = await client.attach(session.sessionId, (ev) => {
  if (ev.event === 'tool_call') console.log(ev.ts, ev.tool, ev.target ?? '')
})
```

The full event list is in [Protocol and Config](../../reference/protocol-and-config.md).

## Registering a session with `ControlBus`

```ts
const unregister = rootCtx.controlBus.register(sessionCtx, {
  sessionId,
  latchClosedSync(reason) {
    policy.latchClosedSync(reason)
  },
  async onSignal(signal) {
    await handleControlSignal(signal)
  },
})
```

Registration binds to `sessionCtx.effect()`, removing the handle automatically when the session fiber disposes.
