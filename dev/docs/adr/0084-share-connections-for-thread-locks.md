# ADR-0084: Share connections for thread locks

**Date:** 2026-12-20

**Status:** Superseded by [ADR-0087](0087-size-thread-lock-groups-at-runtime.md)

## Context

Each active thread holds an ownership lock and publishes activity in a second file. Both can outlive a long provider request. A dedicated SQLite connection for every file keeps two connection heaps per active thread. Initializing an empty ownership file can also create a rollback journal. Existing processes must still coordinate on the same files.

## Decision

The execution service owns separate groups for ownership and activity. Each group attaches up to eight files to an in-memory SQLite connection. These connections perform no application reads or writes. The database handle stays private to the lock implementation.

1. Attach a file under an internal slot name. Only a file in the default delete journal mode is eligible.
2. Set the file's journal to memory and its locking mode to exclusive. Begin an immediate transaction for ownership or an exclusive transaction for activity. Roll back the empty transaction. SQLite's exclusive locking mode keeps the acquired file lock after the transaction ends.
3. Check the file's lock state before running the caller. Ownership requires a reserved lock that permits readers. Activity requires an exclusive lock that blocks readers. If the driver cannot confirm the state, stop grouping new files for that mode. A failed attempt releases its slot and uses the dedicated acquisition path with the existing timeout and error mapping.
4. Detach the file on success, failure or interruption. A failed detach retires the group from new acquisitions. The last release closes the connection. Process exit releases all remaining file locks.

Standalone callers, credential updates, server ownership and file mutations keep dedicated connections. A caller that receives a database handle must be able to access only its own database.

## Alternatives considered

- **A shared transaction for all threads.** Releasing one owner would release every other owner.
- **A process-local map.** Other processes could open a running thread. A status reader could miss live work.
- **A connection per file.** This remains the fallback when the SQLite driver or file cannot use grouped reservations.

## Consequences

Each active file still needs an operating system handle. Connection overhead grows with the number of groups. Different completion orders can leave partially occupied groups. A failed detach can keep a file locked until the group's other owners finish. The service never removes lock files or changes the persistent schema.

## References

- [Shared lock contract](0022-share-sqlite-file-locking.md)
- [SQLite locking mode](https://sqlite.org/pragma.html#pragma_locking_mode)
- [SQLite file control operations](https://www.sqlite.org/c3ref/c_fcntl_begin_atomic_write.html)
- [File reservations](../../../packages/sqlite-file-lock/src/file-reservations.ts)
- [Contention and journal tests](../../../packages/sqlite-file-lock/src/file-reservations.test.ts)
- [Cross-process activity tests](../../../packages/thread-runtime/src/thread-lock.test.ts)
