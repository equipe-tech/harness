# ADR-0053: Cap the compaction window at 500,000 tokens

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
2. The trigger, the retained tail, and the summary budget of ADR-0013 items 3, 6, and 11 use the compaction window instead of the context window. For a model with a window of 500,000 tokens or more, the trigger is 400,000 tokens and the retained tail of a triggered compaction is 250,000 tokens. After a context overflow, the retained tail stays half of the smaller of the estimate and the compaction window, as ADR-0013 item 11 states. The tail always keeps the last response, so it can exceed that size.
3. The context meter of a thread shows a rounded estimate from the stored history as a percentage of the compaction window. The trigger sits at 80% of that window. The loop checks the unrounded estimate of the planned request against the trigger and compacts only when a cut reduces the context.
4. The weight of the default of four characters per token in the estimate stays 5% of the model's context window.

## Alternatives considered

- **Keep 80% of each model's window.** Claude threads keep growing to 800,000 tokens, and each response pays to read the whole prompt again.
- **Cap at 250,000 tokens.** Most long Claude threads would compact at 200,000 tokens and lose detail to the summary in ordinary work, and Codex would compact earlier than its own window requires.
- **A cap per model.** No measurement shows that one model works better with a longer history, and one constant is one decision to revisit.

## Consequences

A thread on a model with a window of 500,000 tokens or more, such as Claude Opus, Claude Sonnet, or GPT-6.2 Sol, compacts once its context passes about 400,000 tokens, and later requests carry about 250,000 tokens plus the summary. The model recovers older events with `recall`, as before.

Models with a window below 500,000 tokens, such as GPT-6.2 Astra at 272,000 tokens and Claude Haiku at 200,000 tokens, keep the thresholds of ADR-0013. Haiku compacts at 160,000 tokens.

The summary budget starts from 2% of the compaction window in characters, bounded between 1,000 and 32,000 characters and by the size of the history that the summary replaces. At 3.2 characters per token or more, both a 1,000,000-token and a 500,000-token window reach the 32,000-character maximum, so the cap changes the budget only for a thread with denser tokens.

## References

- [ADR-0013](0013-compact-the-history-without-a-model-request.md) defines the compaction.
- [`workspace-meters.ts`](../../../apps/server/src/workspace-meters.ts) computes the context meter.

2026-12-21 - [ADR-0094](0094-include-approved-notes-in-model-requests.md) extends the estimate in item 3 to include the approved notes that the next request would carry. It keeps the window, trigger and retained tail unchanged.
