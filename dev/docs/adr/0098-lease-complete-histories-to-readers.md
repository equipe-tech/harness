# ADR-0098: Lease complete histories to readers

**Date:** 2026-12-22

**Status:** Accepted

## Context

After a compaction, a run needs a reduced view of its thread. The history cache also kept every settled event before the cut while the 67,108,864 code unit budget had space. An active thread without readers therefore retained its whole history, and the heap grew with every turn.

Thread details, cancellation, completion delivery and recall of some events still need the complete history. Reading it from SQLite for each of them would move the cost from memory to repeated full loads.

## Decision

Keep the settled prefix of a compacted thread only while something reads the complete history.

1. A thread subscription holds the prefix until the last subscriber leaves. Any complete read or single detail read holds it for five minutes.
2. Without a holder, the next run read drops the prefix. The reduced view, its archive index and the run checkpoint stay.
3. The first detail read after a release loads the history once and attaches the prefix to the resident view. The prefix can include events that the run did not read yet. If the prefix does not fit, a subscription can keep it as a detail history.
4. The attached prefix uses the event objects of the reduced view. Run reads and detail reads of new events reuse the objects that the other already decoded, except compressed replies.
5. A run read that started before the attachment keeps the prefix. When a run view expires, a subscription keeps the complete view as a detail history for five minutes after its last read.

The budget, the eviction order and the checks of revision and schema do not change.

## Alternatives considered

- **Lower the budget.** Several active threads would evict each other's reduced views, and one long thread could still fill the smaller budget.
- **Drop the prefix at every cut.** Each cut would force a watched thread to load and project its full history again.
- **Compress the prefix.** A watched thread would decompress it for each change, or keep both forms.

## Consequences

The memory of an active thread without readers follows its reduced view. Opening a long active thread after a release costs one full load. A background completion or recall more than five minutes after the last complete read can cost the same.

A watched thread keeps its complete history in memory, as before.

## References

- [Complete history readers](../../../packages/agent-loop/src/complete-history-readers.ts), [retention](../../../packages/agent-loop/src/history-retention.ts) and [history cache](../../../packages/agent-loop/src/thread-history-cache.ts)
- [Retention tests](../../../packages/agent-loop/src/run-history.test.ts)
- [Checkpoint the run history index](0081-checkpoint-the-run-history-index.md)
