# ADR-0085: Confirm local run activity

**Date:** 2026-12-20

**Status:** Accepted. [ADR-0114](0114-scope-thread-authority-to-the-local-server.md) supersedes the per-thread file protocol.

## Context

A workspace can contain many open runs. For each one, a status reader can open an activity file twice and repeat a lifecycle query even when its own execution service holds that file. A run can also end without a database write. A workspace revision alone cannot establish ownership.

## Decision

Use the local execution service as positive evidence of activity while it holds the thread's activity lock. Keep the saved history and the activity files authoritative under [ADR-0025](0025-project-thread-status-from-history-and-ownership.md).

1. Scope running thread IDs and an ownership revision to one open server database. Register a thread inside its activity lock. Remove it on success, failure or interruption before releasing the lock. Advance the revision on entry and exit.
2. Capture local owners before the batched lifecycle read. Check activity again for open runs after the read. A missing local entry requires the existing file probe. For other owners, keep the second lifecycle read between probes. Saved run ends and pending questions take precedence.
3. Reuse an active list only for the same reader snapshot with a covered revision and journal checkpoint. Require no pending starts, uninterrupted ownership and a confirmed local running summary for every active row. Keep polling active lists.
4. Include the connection's SQLite data version in the worker stamp for active snapshots. Compare it before and after reading and on each reuse. An external write invalidates the stamp even if it restores both logical counters.

## Alternatives considered

- **Use the pathname as the owner.** Another server can open the same database with a separate execution lifetime.
- **Share active summaries across readers.** Data versions only have meaning on the connection that read them. Equal catalog rows cannot establish that the underlying lifecycle stayed the same.

## Consequences

Unrelated writes can cause extra work. A change to any local owner invalidates the running list. The [projection cache](../../../apps/server/src/workspace-projection-cache.ts) applies the same size and entry limits to settled and running lists. The server retains no additional lock and does not persist a new status.

## References

- [Lock lifetime](0087-size-thread-lock-groups-at-runtime.md)
- [SQLite 3.51.0 data version](https://sqlite.org/pragma.html#pragma_data_version)
- [Server activity tests](../../../apps/server/src/workspace-activity.test.ts)
- [Projection reuse tests](../../../apps/server/src/workspace-projection-cache.test.ts)

## Notes

- 2026-12-24: [ADR-0111](0111-read-only-the-changed-workspace-rows.md) lets a new list reuse the summary of a single unchanged row. The rules for reusing a complete running list still apply.
