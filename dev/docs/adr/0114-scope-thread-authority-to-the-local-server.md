# ADR-0114: Scope thread authority to the local server

**Date:** 2026-12-25

**Status:** Accepted

## Context

[ADR-0003](0003-run-agents-through-one-local-server.md) gives one local server control of each canonical database. The CLI, browser and desktop send work to that server. Separately, the server acquired two SQLite files for each executing thread. Those files duplicated coordination inside the server and could make unrelated databases in one directory contend for an equal thread ID.

A thread can have an owner without a live run. A coordinator can retain its runtime after a provider failure, and a settings edit needs exclusion without publishing work. A saved open run can also outlive its server.

## Decision

Create one [thread authority](../../../packages/thread-runtime/src/thread-authority.ts) inside the [local server's](../../../apps/server/src/local-server.ts) existing database ownership scope. Pass that instance to execution, workspace readers, coordination, lifecycle and maintenance. Do not discover it by pathname or create a fallback for a missing service.

1. Acquire ownership by thread ID before preparing a runtime or making an exclusive change. Contention, including reentry, fails immediately with `Busy`. Archive, deletion and checkout repair acquire the coordinator and affected workers without waiting for another owner. Failure unwinds the acquired subset.
2. Only the fiber holding the current lease can bracket a run. Track live IDs and advance a revision on entry and exit, including failure and interruption. Readers never acquire ownership. Keep the history projection of [ADR-0025](0025-project-thread-status-from-history-and-ownership.md) and the revision and reader checks of [ADR-0085](0085-confirm-local-run-activity.md), replacing file probes with this activity state.
3. Keep attempts, receipt joins, per-thread owner turns and cancellation routing in [execution](../../../apps/server/src/thread-execution.ts). A paused coordinator retains the lease and runtime for up to five minutes without publishing activity. A resumed attempt uses that same lease. A worker releases on pause. A parked question needs no owner.
4. Route cancellation through the current loop or acquire ownership for saved-history cancellation. Deliver requests through the recipient's normal attempt path. Never wait for a recipient while holding a second ownership lease. Background delivery releases its lease after the durable write and before submitting the follow-up.
5. Close execution and its scoped fibers before releasing database ownership. Closing the authority refuses new work and interrupts outstanding owners. A fresh server starts with no live IDs or leases. Recover only from committed events, not from the presence or absence of old files.

## Supported writers

- The running server is the only supported executor and online application writer for its database. Foreground, service and desktop launches must all acquire the same `.server-owner` next to the canonical path. This cooperative lock protects participating servers, not arbitrary SQLite connections, hard-link aliases or replacement of an open file.
- Online maintenance and recovery run inside that server. The catalog, loop, request reconciler and background jobs keep their existing transactions, conditional writes and authorization checks. Request progress and outcomes use the request gate; they do not start a second run or require a nested claim on the sender. Metadata such as read acknowledgments can still change during execution.
- Standalone stores, fixtures, evaluations and benchmarks use private databases or disposable copies. They cannot coordinate live execution with a server. For offline changes, stop the server and prevent another start until the writer closes. Use the RPC surface for online changes. Read-only diagnostics do not establish liveness.

## Alternatives considered

- **Retain or pool per-thread SQLite locks.** This keeps a second cross-process protocol and file lifecycle for callers that must already share a server.
- **Use a process-wide registry or mutex.** Registry entries can outlive a database. Serializing unrelated threads would also block progress across owners.
- **Persist ownership or infer it from open events.** Neither proves that the process survived or distinguishes a retained pause from execution.

## Consequences

This supersedes [ADR-0087](0087-size-thread-lock-groups-at-runtime.md) and the per-thread file rules of [ADR-0022](0022-share-sqlite-file-locking.md), ADR-0025 and ADR-0085. Existing thread lock files are ignored, not deleted. There is no schema migration. Stop the previous server before changing versions. Older standalone runners do not participate and must not run alongside the server.

The server, service mutation, credential and patch locks remain cross-process. Checkout reservations and run-level tool locks retain their own scopes. Neither ownership nor activity is a receipt: input IDs, append ordering, recovery and commit barriers remain unchanged.

## References

- [Ownership, interruption and handoff tests](../../../packages/thread-runtime/src/thread-authority.test.ts)
- [Pause and resume](../../../apps/server/src/thread-execution-paused-run.test.ts)
- [Run recovery](0012-run-the-agent-loop-item-by-item.md), [append settlement](0082-group-waiting-event-appends.md) and [thread requests](0107-coordinate-independent-threads-through-requests.md)
