# Passing reasoning back across tool rounds

## Intent

A reasoning model plans in its thinking, calls a tool, and expects to see that plan again when the tool result comes back. Drop the thinking from the history and the model re-plans from scratch every round. Some providers go further and reject the request: Anthropic and Bedrock require signed thinking blocks on assistant turns that used tools, and Gemini requires the `thoughtSignature` on function calls. Kreeya captures each provider's reasoning, keeps it attached to the assistant message across tool and continuation rounds, and writes it to the session log so a resumed session replays the same history.

In one 10-task DeepSWE check with a reasoning model, the build before passback solved 4 tasks and hit 4 timeouts. The build with it solved 7 with no timeouts. Ten tasks is a small sample, so treat this as a signal, not a measurement.

## Design decisions

### Storing reasoning in one canonical block

Every adapter reduces its provider's reasoning to a `thinking` content block on the assistant message:

- `text`: the readable reasoning, shown in the transcript.
- `opaqueSignature`: the Anthropic or Bedrock thinking signature, or Gemini's thought signature.
- `reasoningDetails`: OpenRouter's structured `reasoning_details` array, kept verbatim.
- `originProvider`: the provider that produced it.

Tool calls carry their own `thoughtSignature` when Gemini attaches one. One shape means the daemon never branches on provider when it builds history.

### Reassembling streamed reasoning details

OpenRouter streams `reasoning_details` in fragments, and a signature can arrive split across chunks. The OpenAI-compatible adapter merges fragments by their index key and concatenates the signature pieces, then emits one complete entry per key. Sending back half a signature fails validation, so the complete reasoning is emitted once, after the stream ends.

### Sending reasoning back in each provider's format

On the way out, each adapter rebuilds the provider's native form:

| API | Sent back as |
|---|---|
| OpenAI-compatible (OpenRouter, DeepSeek, Qwen, Kimi, GLM, ...) | `reasoning_content` text and `reasoning_details` on the assistant message |
| Native `api.openai.com` | Nothing. It rejects both fields. |
| Anthropic Messages | `{ type: 'thinking', thinking, signature }`, only when a signature exists |
| Bedrock Converse | `reasoningContent.reasoningText` with its signature |
| Gemini | `thought: true` parts with `thoughtSignature`, and the signature on function calls |

Unsigned thinking is dropped for Anthropic and Bedrock, because both reject thinking blocks they didn't sign.

### Keeping reasoning across tool and continuation rounds

A turn can take several model rounds: tool calls, then a continuation after the output cap. Each round's thinking blocks, with their signatures and `reasoningDetails`, go onto the assistant message for that round before the tool results. A round that produced only thinking and no text still gets an assistant message, so the next request carries its plan.

### Replaying reasoning after a restart

`assistant_thinking` events in `events.jsonl` store the full block: text, `opaqueSignature`, `reasoningDetails`, provider, and model. `tool_call` events store the `thoughtSignature`. `reconstructHistoryFromEvents` rebuilds the same assistant messages after `--resume` or a daemon restart. Thinking left behind by a crashed round, with no assistant message after it, is dropped, and events written before these fields existed still replay as plain text.

### Stripping signatures when the model changes

Signatures are only valid for the provider that issued them. When you switch models mid-session, `sanitizeMessagesForProvider` keeps reasoning from other providers as plain text, drops its signatures and `reasoningDetails`, and removes `thoughtSignature` from their tool calls. The new provider sees the earlier reasoning without receiving a signature it would reject with a 400.

## API walkthrough

### Capturing reasoning in adapters

Each adapter's `stream()` yields `thinking_delta` events while reasoning streams in, then one `thinking_complete` event carrying `text`, `opaqueSignature`, and `reasoningDetails`. The daemon displays the deltas and records only the complete event.

### Building the next request

The turn loop in `packages/daemon/src/session.ts` collects each round's `thinking_complete` events, builds the assistant message from them plus the round's text and tool calls, and appends the tool results. Each adapter's request builder runs the history through `sanitizeMessagesForProvider` for its target provider before translating it.

### Testing passback

`test/usability/reasoning-passback.test.ts` covers the round trip: reasoning is captured per adapter, sent back on the next round, persisted to `events.jsonl`, and replayed after a daemon restart. It also covers dropping orphaned thinking and loading legacy events.
