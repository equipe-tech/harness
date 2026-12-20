# ADR-0082: Group waiting event appends

**Date:** 2026-12-20

**Status:** Accepted

## Context

Concurrent runs append small batches to independent threads. A single SQLite writer already orders these batches. Acquiring it separately for each waiting batch adds worker messages and commits while other runs wait.

## Decision

1. Start checkout on the first append. Until it acquires the writer, accept up to 16 distinct threads in arrival order. Close the group on another append to a member thread or an intervening SQL checkout. Never delay a free writer to collect work.
2. The server database scope owns checkout. An interrupted caller leaves the group before dispatch. The last departure cancels checkout. After dispatch an interrupted caller waits for settlement. Sample each caller's clock at dispatch.
3. The worker validates each batch before entering the transaction. In a shared transaction each valid batch gets a savepoint. A failed statement rolls back that batch while the transaction remains usable. A transaction failure denies every receipt.
4. Return receipts and publish the existing history and task hints for successful members only after commit. If the worker loses the reply, report uncertainty to the group without replaying any writes.

## Alternatives considered

- **Separate commits in one message.** This removes repeated messages but retains a write transaction for every caller.
- **Wait for more appends on a timer.** A single interactive request would pay the wait even on an idle server.

## Consequences

Readers can see several threads advance in one snapshot. A transaction-wide failure affects all participants. The limit bounds the number of participants, while each caller keeps its existing batch size. The direct SQLite driver outside the server and the persisted event format stay unchanged.

## References

- [Writer checkout](../../../packages/agent-loop/src/queued-database-append.ts)
- [Worker transaction](../../../packages/agent-loop/src/database-worker-append.ts)
- [Ordering, isolation and interruption tests](../../../packages/agent-loop/src/queued-database-append.test.ts)
