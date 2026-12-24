# ADR-0103: Retain lock connections between holds

**Date:** 2026-12-24

**Status:** Proposed

**Amends:** Item 4 of [ADR-0087](0087-size-thread-lock-groups-at-runtime.md) and its rejection of open inactive files.

## Context

Every attempt takes two file locks, one for thread ownership and one for activity. [ADR-0087](0087-size-thread-lock-groups-at-runtime.md) attaches the file for each hold, detaches it on release and closes the connection when its last owner leaves. A server that runs one thread at a time therefore opens and closes a connection for each lock in each turn, on the main thread. Each hold also resolves the database path again.

ADR-0087 rejected keeping inactive files open because each one uses a file descriptor after its run ends. The reason holds for an unbounded set. Most turns reuse a few recent threads.

An idle file in a shared connection is not safe. `BEGIN IMMEDIATE` and `BEGIN EXCLUSIVE` lock every attached file, so a new hold would also lock the idle ones.

An idle connection is not safe next to another connection to the same file in the same process. When another process holds the file, the second connection fails and closes. The next `BEGIN` on the idle connection then reports success but places its lock on the descriptor number that was just closed. If another file has taken that number, SQLite locks that file. SQLite still reports the expected lock state. This happens on macOS with SQLite 3.51.0.

## Decision

1. The execution service keeps up to 16 connections for ownership and 16 for activity. Each connection opens one lock file. When all of them are held, a new hold uses the groups of ADR-0087, then a dedicated connection.
2. A hold is an open transaction, `BEGIN IMMEDIATE` for ownership or `BEGIN EXCLUSIVE` for activity, with the journal in memory. It writes nothing. A release rolls the transaction back.
3. After a release, SQLite must report that the file is unlocked and still at its path. Otherwise the service closes the connection.
4. Before a reuse, SQLite must report that the file is still at its path. After `BEGIN`, it must report the exact lock state of the mode. Another process that switched the idle file to WAL changes that state. If either check fails, the service closes the connection and opens the path again under the rules of ADR-0087.
5. No other connection in the process opens or closes the file of an idle connection. A status probe, a dedicated lock, a group and another set of retained connections first close the idle connection of that path. A dedicated lock does so again before it closes its own connection, because the file may have become idle while the lock waited.
6. When the limit is reached, the service closes the connection that has been idle the longest. When the execution service stops, it closes all idle connections. A lock still held then is released normally and its connection closes.
7. The execution service resolves the lock directory once, when it starts. Standalone callers resolve it for each hold.

## Invariants

- An idle connection holds no lock. Another process, including an earlier version of Harness, can take either mode.
- A hold never starts on a file that was deleted or replaced before the path check.
- No other connection in the process opens or closes a lock file while an idle connection to it exists.
- The number of idle descriptors does not depend on the number of threads.
- A process exit releases every lock and leaves no journal on disk.

## Alternatives considered

- **Keep idle files attached to the groups.** A new hold would lock them, or fail because another process owns one of them.
- **Hold through exclusive locking mode.** The groups need it because a release must not end the other holds. A connection with one file does not. SQLite applies `PRAGMA locking_mode` when it compiles the statement, so a cached statement does not change the mode. A release also needs an extra read of the file.
- **Retain only ownership files.** Today only activity files take the exclusive lock that breaks an idle connection. Item 5 keeps their reuse and does not depend on which mode is safe.
- **Trust the release.** A pending statement can keep a lock after a rollback. The state check costs no system call.
- **Resolve the lock directory for each hold.** If a symlink in the path changed while the server ran, new holds would use another directory than the running threads, while the open database stayed the same.

## Consequences

The service can keep 32 more descriptors and connections open while it runs. Each idle connection keeps its page cache. A server that rotates through more than 16 threads opens a connection for each hold, as before. A status probe closes the idle activity connection of its thread, so the next run of that thread opens the file again.

With a SQLite build that cannot report whether a file moved, each release closes the connection.

A file replaced between the path check and `BEGIN` can still be locked at its old location. A fresh open has the same window. The service never removes lock files. The files and the protocol between processes do not change.

## References

- [Shared lock contract](0022-share-sqlite-file-locking.md)
- [SQLite transactions](https://sqlite.org/lang_transaction.html) and [locking mode](https://sqlite.org/pragma.html#pragma_locking_mode)
- [SQLite file control operations](https://www.sqlite.org/c3ref/c_fcntl_begin_atomic_write.html)
- [Retained locks](../../../packages/sqlite-file-lock/src/retained-locks.ts) and [their tests](../../../packages/sqlite-file-lock/src/retained-locks.test.ts)
- [Tests with a second connection to an idle file](../../../packages/sqlite-file-lock/src/idle-connections.test.ts)
- [Thread lock tests](../../../packages/thread-runtime/src/thread-lock.test.ts)
