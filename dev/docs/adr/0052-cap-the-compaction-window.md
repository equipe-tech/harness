# ADR-0052: Cap the compaction window at 500,000 tokens

**Date:** 2026-12-10

**Status:** Accepted

## Context

[ADR-0013](0013-compact-the-history-without-a-model-request.md) item 3 sets the compaction trigger and the retained tail as fractions of the model's context window: 80% and 50%.
Claude models declare a window of 1,000,000 tokens, so a Claude thread compacts only at 800,000 tokens.

The thread history of the local database on 2026-12-10 held 1,255 Claude Opus responses in 30 threads. The median prompt was 169,000 tokens, the 90th percentile 307,000, and the largest 373,000. No Claude thread reached the trigger. The only two compactions came from switching a thread of about 350,000 tokens from Opus to a Codex model with a window of 272,000 tokens.

Every response sends the whole prompt again. A cached prompt still costs a cache read on every response, and those reads were 208 million of the 214 million prompt tokens. A compaction itself makes no model request, so its cost is one cache write of the shorter prompt. A compaction also replaces older turns with a summary, so a low trigger costs the model detail in ordinary threads.

## Decision

The loop measures compaction against a compaction window: the model's context window, capped at 500,000 tokens.

1. `compactionWindow` in [`history-compaction.ts`](../../../packages/agent-loop/src/history-compaction.ts) returns the smaller of the model's context window and 500,000.
2. The trigger, the retained tail, and the summary budget of ADR-0013 items 3, 6, and 11 use the compaction window instead of the context window. A model with a window of 500,000 tokens or more compacts at 400,000 tokens and keeps a tail of 250,000 tokens.
3. The context meter of a thread shows the estimate as a percentage of the compaction window, so 80% on the meter means that the next request compacts.
4. The weight of the default of four characters per token in the estimate stays 5% of the model's context window.

## Alternatives considered

- **Keep 80% of each model's window.** Claude threads keep growing to 800,000 tokens, and each response pays to read the whole prompt again.
- **Cap at 250,000 tokens.** Most long Claude threads would compact at 200,000 tokens and lose detail to the summary in ordinary work, and Codex would compact earlier than its own window requires.
- **A cap per model.** No measurement shows that one model works better with a longer history, and one constant is one decision to revisit.

## Consequences

A Claude thread compacts once its context passes about 400,000 tokens, and later requests carry about 250,000 tokens plus the summary. The model recovers older events with `recall`, as before.

Models with a window below 500,000 tokens, such as Codex at 272,000 and Haiku at 200,000, keep the thresholds of ADR-0013.

The summary budget of a Claude thread falls from 2% of 1,000,000 tokens to 2% of 500,000 tokens.

## References

- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines the compaction.
- [`workspace-meters.ts`](../../../apps/server/src/workspace-meters.ts) computes the context meter.
