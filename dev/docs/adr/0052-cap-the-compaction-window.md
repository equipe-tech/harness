# ADR-0052: Cap the compaction window at 250,000 tokens

**Date:** 2026-12-10

**Status:** Accepted

## Context

[ADR-0013](0013-compact-the-history-without-a-model-request.md) item 3 sets the compaction trigger and the retained tail as fractions of the model's context window: 80% and 50%.
Claude models declare a window of 1,000,000 tokens, so a Claude thread compacts only at 800,000 tokens.

The thread history of the local database on 2026-12-10 held 1,255 Claude Opus responses in 30 threads. The median prompt was 169,000 tokens, the 90th percentile 307,000, and the largest 373,000. No thread reached the trigger, so no Claude thread ever compacted.

Every response sends the whole prompt again. A cached prompt still costs a cache read on every response, and those reads were 208 million of the 214 million prompt tokens. A compaction itself makes no model request, so its cost is one cache write of the shorter prompt.

## Decision

The loop measures compaction against a compaction window: the model's context window, capped at 250,000 tokens.

1. `compactionWindow` in [`history-compaction.ts`](../../../packages/agent-loop/src/history-compaction.ts) returns the smaller of the model's context window and 250,000.
2. The trigger, the retained tail, and the summary budget of ADR-0013 items 3, 6, and 11 use the compaction window instead of the context window. The trigger is 200,000 tokens and the retained tail is 125,000 tokens for any model with a window of 250,000 tokens or more.
3. The context meter of a thread shows the estimate as a percentage of the compaction window, so 80% on the meter means that the next request compacts.
4. The weight of the default of four characters per token in the estimate stays 5% of the model's context window.

## Alternatives considered

- **Keep 80% of each model's window.** Claude threads keep growing to 800,000 tokens, and each response pays to read the whole prompt again.
- **A lower trigger fraction of the full window.** At 20% of 1,000,000 tokens, the Codex window of 272,000 tokens would compact at 54,000 tokens. One cap keeps both providers near the same size.
- **A cap per model.** No measurement shows that one model works better with a longer history, and one constant is one decision to revisit.

## Consequences

A Claude thread compacts once its context passes about 200,000 tokens, and later requests carry about 125,000 tokens plus the summary. The model recovers older events with `recall`, as before.

Codex models drop from a window of 272,000 to 250,000 tokens, so they compact at 200,000 instead of 217,600 tokens.

The summary budget of a Claude thread falls from 2% of 1,000,000 tokens to 2% of 250,000 tokens.

## References

- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines the compaction.
- [`workspace-meters.ts`](../../../apps/server/src/workspace-meters.ts) computes the context meter.
