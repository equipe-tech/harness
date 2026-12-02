# ADR-0013: Compact the history in phases

**Date:** 2026-12-02

**Status:** Proposed

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) makes compaction part of the agent loop, and [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) forbids provider compaction.
pi compacts in the foreground between model requests, after a run, and after a context overflow error.
Codex checks the context size at more points of a run:

- Before the run, and with the previous model when a thread switches to a model with a smaller context window.
- Between two model requests, when the run still has work and the token limit is reached.
- After the run, against a separate percentage threshold.
- In the background, where a summary prepared ahead replaces the foreground one at the next boundary.

A Codex summary keeps the recent user messages up to a token budget, so the user's requests survive in their own words.
[ADR-0012](0012-run-the-agent-loop-item-by-item.md) commits each closed item, so a compaction also has to be an item.

## Decision

The agent loop compacts the history at fixed points of a run with a tool-free summary request, as Codex does.

1. **Before a run.** If the history and the new input exceed the threshold, the loop compacts before it records the input. On failure, it still records the input.
2. **Model switch.** If the next model has a smaller context window, the loop compacts with the previous model first.
3. **Between model requests.** If the run continues and the token count reaches the threshold, the loop compacts before the next request.
4. **Context overflow.** If a provider rejects a request for its size, the loop compacts once and repeats the request once. A second overflow fails the run.
5. **After a run.** If no input waits and the history exceeds the post-run threshold, the loop compacts. A failure there keeps the final answer and reports a warning.
6. The thresholds derive from each model's context window. A percentage of that window is configurable.
7. A summary request uses the thread's model, sends no tools, and runs no tool calls.
8. The compacted context holds the summary and the most recent user messages up to a token budget. A cut never separates a tool call from its result.
9. The compacted context also keeps, unchanged, every call whose handle is still live, such as a running cell or command session, with its running result. They stay until their work ends, so the model can still `wait` on them.
10. A compaction is a summary item that the loop appends through [ADR-0006](0006-commit-orchestration-state-before-side-effects.md). It never rewrites stored items: older items stay in the thread for clients, and model requests start at the latest compaction item.
11. A compaction retires the provider session, as [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) requires.
12. Interrupt input that arrives during a compaction waits for it to finish. A cancel discards the summary and leaves the history unchanged.

Background compaction is a later step. The compaction item records the last item that it summarizes, so a summary prepared ahead can be checked against the history before the loop appends it.

## Invariants

- A failed or cancelled compaction leaves the history unchanged.
- Input never disappears because of a compaction.
- A model request never carries a tool call without its result after a cut.
- A live handle stays in the model context until its work ends.

## Alternatives considered

- **Compact only in the foreground, as in pi.** It covers the main limits but has no place for a summary prepared ahead in the background.
- **Provider compaction, such as the Codex remote compaction.** [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) keeps the history provider-neutral, so one provider cannot own its summary.
- **Truncate the oldest items.** It loses decisions and requests without a record of what was lost.

## Consequences

A long run keeps working past the context limit without help from the user.
Each compaction costs a model request and invalidates the provider cache.
The summary prompt, the user message budget, and the default percentages are tuning choices for the implementation pull request.

## References

- [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- Codex compaction points: `run_pre_sampling_compact` and `run_auto_compact` in [`codex-rs/core/src/session/turn.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/session/turn.rs).
- Codex compacted history: [`codex-rs/core/src/compact.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/compact.rs).
- Codex background compaction: [`codex-rs/core/src/session/async_compaction.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/session/async_compaction.rs).
- pi compaction: [`packages/coding-agent/src/core/compaction` at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/src/core/compaction).
