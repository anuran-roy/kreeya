# Streaming LLM requests

## Intent

Every provider adapter turns Kreeya's canonical messages into the provider's request and turns the provider's stream back into canonical events. This page follows one tool round through that path, with reasoning as the example because it crosses every step. The reasoning design is in [Passing reasoning back across tool rounds](../design/passing-reasoning-back-across-tool-rounds.md).

## Capturing reasoning in adapters

Each adapter's `stream()` yields `thinking_delta` events while reasoning streams in, then one `thinking_complete` event carrying `text`, `opaqueSignature`, and `reasoningDetails`. The daemon displays the deltas and records only the complete event.

## Building the next request

The turn loop in `packages/daemon/src/session.ts` collects each round's `thinking_complete` events, builds the assistant message from them plus the round's text and tool calls, and appends the tool results. Each adapter's request builder runs the history through `sanitizeMessagesForProvider` for its target provider before translating it.

## Testing passback

`test/usability/reasoning-passback.test.ts` covers the round trip: reasoning is captured per adapter, sent back on the next round, persisted to `events.jsonl`, and replayed after a daemon restart. It also covers dropping orphaned thinking and loading legacy events.
