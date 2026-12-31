# Token efficiency and swappable compaction

[Back to roadmap](README.md) · Tracking issue: [#41](https://github.com/anuran-roy/kreeya/issues/41)

## Today

The daemon auto-compacts a turn once its context passes 150k tokens and keeps the last 3 rounds verbatim.

## Goals

- [ ] Make compaction a swappable substrate: an interface the daemon calls, with the current summariser as the default implementation.
- [ ] Try other strategies behind it, for example trimming old tool output first, or retrieving from a store instead of summarising.
- [ ] Cut token use elsewhere: smaller tool outputs, prompt caching where providers support it, shorter system prompts.
- [ ] Measure each change with the benchmarks in `bench/` (tokens per task and pass rate).

## Open questions

- Should the substrate be chosen per session, per model, or globally?
- What's the threshold for "better": fewer tokens at the same pass rate?
