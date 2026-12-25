# ADR-0022: Share SQLite file locking

**Date:** 2026-12-05

**Status:** Accepted. [ADR-0114](0114-scope-thread-authority-to-the-local-server.md) supersedes the per-thread file protocol.

**Issue:** [#21](https://github.com/equipe-tech/harness/issues/21)

## Context

Thread execution and ChatGPT credential changes both need to exclude callers in other processes. Thread execution used the Codex credential lock even though it never reads the sign-out count.

## Decision

`packages/sqlite-file-lock` owns transaction acquisition, retry, release, and lock errors. It defines no application tables. The Codex provider owns the sign-out count and credential error mapping. The thread runtime owns per-thread lock paths and thread error mapping.

## Alternatives considered

- **Keep the lock in the Codex provider.** Thread execution would still depend on a provider for a provider-independent guarantee.
- **Put the lock in the thread runtime.** The Codex provider would depend on thread execution, which already composes the provider.

## Consequences

Fresh thread lock files have no tables. Existing lock files stay in place and need no migration. SQLite releases the lock on transaction end or process exit. Removing the file can let one process lock its replacement while another process still holds the original file open.

## References

- [ADR-0017](0017-serialize-chatgpt-credential-changes-across-processes.md) defines the credential lock contract.
- [SQLite file lock](../../../packages/sqlite-file-lock/src/sqlite-file-lock.ts).
