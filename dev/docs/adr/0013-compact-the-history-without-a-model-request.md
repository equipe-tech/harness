# ADR-0013: Compact the history without a model request

**Date:** 2026-12-04

**Status:** Accepted. [ADR-0057](0057-recover-from-committed-response-decisions.md) retains answered questions from the compacting run. [ADR-0094](0094-include-approved-notes-in-model-requests.md) amends items 2, 9 and 11 for approved notes. [ADR-0095](0095-isolate-experimental-context-policies.md) amends item 6 on excerpt selection.

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) makes compaction part of the agent loop, and [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) forbids provider compaction.
The thread keeps every stored event, so a compaction changes only what a model request carries.
Each model declares a context window, and the loop sends the whole history on every request.

An earlier draft of this ADR chose a tool-free summary request at five points of a run, as Codex does.
Three references changed that choice.

- **Tardigrade** writes its compaction as events over an immutable log and projects the model context from them. It measures the context with the last usage that the provider reported, plus an estimate for later messages. It cuts only between complete tool exchanges and keeps a tail sized as a fraction of the context window. Its summary is a model request. A failed request fails the turn, and each compaction summarizes the previous summary again.
- **`@nothingrotf/compact`** compiles a summary without a model request. It keeps bounded excerpts by category, links each excerpt to its source entry, merges its stored excerpts across compactions, and gives the model a recall tool. Its evaluation covers six synthetic histories of about 11,000 characters. The compiled summary and a model-assisted summary scored the same there, so it does not show how the two compare on long histories.
- **"The bitter lesson for agent memory"** reports that an agent with search over its own event log matches or beats specialized memory systems on five benchmarks. Those benchmarks ask questions about a stored history. They do not measure an agent that continues a task after a compaction.

A summary request costs a model request and invalidates the provider cache. It can also fail, exceed the context window itself, and overlap with input or a cancel.
A compiled summary has none of those paths, but it keeps what happened better than why it happened.

## Decision

The agent loop compacts the history before a model request, without a model request of its own.
A compaction is one event that holds a compiled summary and the position where the model context now starts. The model recovers older events with a recall tool.

1. **One check point.** Before each model request, the loop estimates the size of the model context. At or above the trigger, it compacts before it builds the request. This point covers the start of a run, the requests inside a run, and a switch to a model with a smaller context window.
2. **Estimate.** The loop takes the usage of the last response that the same model completed since the latest compaction. A usage without input tokens does not count, because a provider reports zeros for a response that it did not measure. The loop rebuilds that request from the events before the response, with the response itself. Its characters and that usage give the characters per token of the thread. The loop weighs this ratio against a default of four characters per token, which counts as 5% of the context window. A small request therefore does not set the ratio. The loop adds the difference between the current request and that request at that ratio, so a later entry adds to the estimate and a released held entry subtracts from it. Without such a response, it estimates every entry, the system prompt, and the tool definitions at the default.
3. **Thresholds.** The trigger and the retained tail are fractions of the model's context window. They start at 80% and 50%.
4. **Cut.** A cut falls between two complete entries. An entry is a user message, a run note, or a model response with all its tool results. The tail always keeps the last model response and every entry after it. The loop takes the earliest cut whose tail fits the retained size, at the ratio of the estimate. If no tail fits, or if the summary of that cut does not reduce the context, it takes the latest cut. When the latest compaction holds input that a new run no longer holds, the cut of that compaction is also a candidate, because applying it for the new run releases that input.
5. **Held entries.** Two kinds of entry before the cut stay in the model context unchanged, between the summary and the tail. A response that started a cell stays until the model collects the result of the cell, so the model can still `wait` on it. The model collects the result when the call that started the cell or a `wait` on the cell completes after the cell ended. A call that fails, such as a `wait` with invalid arguments, collects nothing. The response also leaves when its run ends. A restart loses every cell that the model did not collect, so recovery records each one as interrupted by the restart, which also releases its response. The user input that the compacting run accepted stays, so the request in progress keeps its full text. Held entries count against the retained size.
6. **Summary.** The loop compiles the summary from the entries before the cut. It keeps excerpts of user requests, assistant text, and run notes, and it lists file operations. It names each tool call that the model made by its tool and its status. The arguments and the output of a call stay in the log, so text from tools reaches a model request only inside a tool call or a tool result. A call that left a yielded cell also names the cell. The calls of a cell appear only through the call that started the cell. Each excerpt carries the sequence of its source event. Each category has a maximum number of excerpts, and the summary has a character budget that derives from the context window. The budget never exceeds the size of the entries that the summary replaces.
7. **Stored excerpts.** The compaction event stores its excerpts as data. The next compaction merges new excerpts into them. It never summarizes a summary.
8. **File operations.** A tool can declare the files that a call reads or changes. The summary records the latest read and the latest change of each file from calls that completed, including the calls of a cell. The normal form of the path identifies the file, and the summary writes it as a one-line quoted value. Other tools appear only as result excerpts.
9. **Event.** A compaction is a `HistoryCompacted` event that the loop appends like every other event. It never rewrites stored events. A model request starts at the latest compaction: the summary, the held entries, and the tail.
10. **No partial state.** The loop compiles and commits a compaction while it holds the thread. Input that arrives meanwhile is queued after it, and a cancel sees the history either before or after it. A summary that does not reduce the context commits nothing.
11. **Context overflow.** A provider reports a request that it rejects for its size as `ContextOverflow`. When the failed response produced no text and no item, the loop compacts once, whatever its estimate says, and repeats the request once. A failed response with output fails the run, so the model never answers twice. When the estimate is below the context window, the retained tail is half of the estimate. The plan includes the interrupt input that the repeated request accepts. If no cut exists, the run fails and interrupt input stays queued. If the second request also overflows, the run fails.
12. **Provider session.** A compaction changes the start of the history, so the provider session no longer holds a prefix of it. [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) item 3 then retires the session.
13. **Recall.** The `recall` tool searches the events of the calling thread by keyword and returns excerpts with their sequences. It also returns the text of one event by sequence, in slices. The summary and the search both leave out the result of a `recall` call. They also leave out each result of `exec` or `wait` that observed a cell after the cell called `recall`. A later call in the cell never hides an earlier result. Recall also returns the calls of a cell and their results, including results that the cell did not print. The model made those calls, and its tools already read the same files with the permissions of the Harness process.

Compaction after a run, compaction in the background, and a summary that a model writes are not part of this decision.
Command sessions are not kept in the model context like running cells, because the event log does not record when a session ends. A session ID stays in the log, and recall returns it with the result of its call.

## Invariants

- A compaction never changes or removes a stored event.
- A model request never carries a tool call without its result, or a tool result without its call.
- The last model response and every entry after it stay in the tail, so input that no model request has carried yet is never summarized.
- A response that started a cell stays in the model context until the model collects the result of the cell or its run ends.
- The user input that the compacting run accepted stays in the model context until a later run compacts.
- A summary never carries the output of a tool call.
- Every excerpt in a summary names an event of the same thread that recall can return.

## Contract

| Event | Committed when |
| --- | --- |
| `ResponseEnded` | A provider reports the end of a response, with the model and its usage |
| `HistoryCompacted` | The context reaches the trigger, or the provider reported a context overflow, before the next model request |

`ProviderError` gains the reason `ContextOverflow`.

## Alternatives considered

- **A summary request, as in Codex, pi, and Tardigrade.** It keeps reasons and next steps in the model's words. It also adds a model request, a failure path, and waiting rules for input and cancel. It stays open as a later stage on top of the compiled summary.
- **Recall without compaction.** The model must know what it forgot before it can search for it. The current request and the recent work have to stay in the context.
- **Compact at five points of a run, as in the earlier draft.** A compaction without a model request is cheap, so one point before each request covers the same limits.
- **Provider compaction, such as the Codex remote compaction.** [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) keeps the history provider-neutral, so one provider cannot own its summary.
- **Excerpts of tool output in the summary, as in `@nothingrotf/compact`.** Both providers send the summary in the user role. The text of a file or a command would then reach the model as user text. The model reads an old result through recall, which returns it as a tool result.
- **Truncate the oldest items.** It loses decisions and requests without a record of what was lost.
- **Full-text search and SQL over the event log, as in Tardigrade.** They suit long histories better than a keyword scan. Tools already run with the permissions of the Harness process, so a model can query the database file itself. A scan of one thread needs no index and no query limits.

## Consequences

A long run keeps working past the context limit without a second model request and without a new provider failure path.
Each compaction invalidates the provider cache, and the next request sends the retained context uncached.
The compiled summary is lossy. It cuts assistant text to a short excerpt, so reasons and next steps survive mainly in the retained tail and through recall.
The summary names old tool calls without their output, so the model needs recall to read an old result.
A run whose input exceeds the retained size keeps only its last response in the tail.
The trigger, the tail, the excerpt limits, and the character budget are tuning choices in the owning module.
A model stage for the summary needs an evaluation on long histories with several compactions first.
The Claude provider recognizes an overflow by the error text of the CLI. That text needs a check against the real CLI.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- Tardigrade compaction: [`packages/agent/src/atoms/compact.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/agent/src/atoms/compact.ts) and [`packages/agent/src/atoms/durable/compaction.ts`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/agent/src/atoms/durable/compaction.ts) at `12818f8`.
- Tardigrade log library: [`packages/libraries/src/log/index.ts` at `12818f8`](https://github.com/clavia-labs/tardigrade/blob/12818f854456f8d00d406990b37f30985796261e/packages/libraries/src/log/index.ts).
- `@nothingrotf/compact`: [`packages/compact` at `a50ff8f`](https://github.com/nothingrotf/pi-extensions/tree/a50ff8fbe6c2b043c2bfcb91113a9307e16a86cb/packages/compact), with its evaluation in [`evaluation/README.md`](https://github.com/nothingrotf/pi-extensions/blob/a50ff8fbe6c2b043c2bfcb91113a9307e16a86cb/packages/compact/evaluation/README.md).
- [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory), 2026-12-02, with its runners in [`clavia-labs/agent-memory-benchmarks` at `69d7a69`](https://github.com/clavia-labs/agent-memory-benchmarks/tree/69d7a69018ba955dbdb06103ea4edf31445393f8).
- Codex compaction points: `run_pre_sampling_compact` and `run_auto_compact` in [`codex-rs/core/src/session/turn.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/session/turn.rs).
- pi compaction: [`packages/coding-agent/src/core/compaction` at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/src/core/compaction).

2026-12-10: [ADR-0053](0053-cap-the-compaction-window.md) amends items 3, 6, and 11. The trigger, the retained tail, and the summary budget use the compaction window, the context window capped at 500,000 tokens.

2026-12-18 - The [recall tool](../../../packages/tools/src/recall.ts) also accepts an inclusive range of sequences. It applies the visibility rules in item 13 and returns a cursor for the next slice of text.

2026-12-21 - [ADR-0091](0091-retain-tool-output-with-its-event.md) keeps the bytes behind shortened tool results available to explicit recall. [ADR-0092](0092-persist-thread-search-cursors.md) adds persistent search positions and [ADR-0093](0093-scope-memory-to-the-project.md) defines project permissions. [ADR-0094](0094-include-approved-notes-in-model-requests.md) lets an enabled project include approved notes even before a cut. Count them in the request and meter, omit them on the overflow retry and keep them out of stored history. A citation never inserts the event it references.

2026-12-21 - [ADR-0095](0095-isolate-experimental-context-policies.md) prioritizes sourced corrections, decisions and reasons within the existing summary. The 80% trigger and 50% retained target remain active. Adaptive triggering and automatic reinsertion of historical messages remain disabled.
