# ADR-0058: Bind deletion to reviewed work

**Date:** 2026-12-11

**Status:** Accepted

## Context

Two checkouts can both have uncommitted changes even though every changed file differs. Counting workers cannot show that a worker finished another run. Git removal and catalog deletion cannot share a transaction, and a pending removal can outlive the server.

## Decision

The server treats a deletion confirmation as permission for one revision of the thread histories and one inspected checkout. This amends the confirmation and recovery checks of [ADR-0038](0038-delete-threads-permanently.md).

1. The report carries a required opaque revision. It covers the coordinator, worker IDs, latest event sequence of each member and planned discard. A preview names up to five changed paths and counts the rest. The preview does not limit what the revision covers.
2. The server computes the report again under the worktree lock. The catalog compares membership and event sequences again inside the deletion transaction. A mismatch before commit returns `DeletionChanged` without deleting history.
3. A removable checkout has a digest of the real directory identity, branch, HEAD, Git index, status, losses and contents or link targets of changed paths. Harness checks file state and Git again after reading changed files. It does not follow a changed symlink to hash its target.
4. The catalog saves the checkout digest with the pending discard. Both immediate removal and startup recovery inspect again. After the catalog commit, changed or unverifiable work stays on disk. A missing path or an older pending record without a digest never authorizes removal of an existing checkout.
5. A thread using a subdirectory or a project nested under the checkout also holds it. Archive and deletion keep checkouts with submodules or index flags that can conceal changes. As in [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md), ignored files do not count as changes.

## Alternatives considered

- **Compare file names and timestamps.** A file can change in place without changing its size or recorded timestamp.
- **Store a full copy.** Keeping a backup retains data the user requested to delete and needs another retention policy.

## Consequences

The browser and server must agree on the revision field. A stale client cannot authorize deletion without one. The schema migration leaves earlier discard revisions null. Above 4,096 changed paths or 128 MiB of changed files, Harness keeps the checkout rather than doing unbounded content reads. Git and external writers do not share the server lock. A write after the final check can still race removal.

## References

- [Worktree snapshot](../../../apps/server/src/worktree-snapshot.ts)
- [Thread deletion](../../../apps/server/src/thread-deletion.ts)
- [Catalog transaction](../../../packages/thread-runtime/src/thread-deletions.ts)
