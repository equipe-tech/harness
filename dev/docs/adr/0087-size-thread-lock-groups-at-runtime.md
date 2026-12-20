# ADR-0087: Size thread lock groups at runtime

**Date:** 2026-12-20

**Status:** Accepted

## Context

[ADR-0084](0084-share-connections-for-thread-locks.md) capped each connection at eight thread lock files. SQLite builds and connections can have different attachment limits. A lower limit can send every subsequent reservation to a dedicated connection while a full group is still in use. A higher limit leaves room to share the connection heap among more owners.

## Decision

The execution service learns the group capacity separately for thread ownership and activity. It sets exclusive locking mode once on each private in-memory connection before attaching files.

1. If an occupied connection rejects `ATTACH` with `SQLITE_ERROR`, retry once on a fresh connection. Record the previous occupancy as an upper bound only if that reservation succeeds. Never retry a busy transaction through this path.
2. Only files in delete journal mode qualify. Use a memory journal and roll back the empty transaction. Verify a reserved lock for ownership or an exclusive lock for activity before running the caller. If verification fails, disable grouping for that mode.
3. Keep the dedicated acquisition path and its timeout for ineligible files, contention and failed attempts. Callers that need a database handle keep dedicated connections.
4. Detach each file on release, including failure and interruption. Retire a group if detach fails. Close the connection when its last owner leaves.

## Alternatives considered

- A fixed limit assumes the same SQLite configuration everywhere.
- Keeping inactive files open saves repeated opens but consumes file descriptors after a run ends.

## Consequences

The first full group can incur one rejected attachment per mode. Existing locks remain in place while a new group starts. A group with a failed detach can hold the file until its remaining owners leave. Process exit releases all locks. The files and their cross-process protocol stay compatible with earlier versions.

## References

- [SQLite 3.51.0 attachment limits](https://www.sqlite.org/limits.html#max_attached)
- [SQLite 3.51.0 locking mode](https://sqlite.org/pragma.html#pragma_locking_mode)
- [File reservations](../../../packages/sqlite-file-lock/src/file-reservations.ts)
- [Group release tests](../../../packages/sqlite-file-lock/src/file-reservations.test.ts)
- [Process ownership tests](../../../packages/thread-runtime/src/thread-lock.test.ts)
