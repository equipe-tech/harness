# ADR-0029: Share patch locks across processes

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [#21](https://github.com/equipe-tech/harness/issues/21)

## Context

`FileMutationLocks` serialized patches with semaphores in process memory. The server shares one instance among its threads, but each CLI invocation builds its own.
Two processes could therefore patch the same file at the same time. If the first patch failed after the second one committed, rollback restored the first patch's saved bytes. The second patch reported success, and its change was gone.
[ADR-0003](0003-run-agents-through-one-local-server.md) gives execution to one server, but the CLI still runs threads in its own process.

## Decision

Every Harness process that shares a thread database takes patch locks through the same SQLite lock files.

1. `FileMutationLocks.layerDirectory` maps each lock key to one of 64 stripes. The stripe is the first byte of the key's SHA-256 digest modulo 64.
2. Each stripe is one lock file, `patch-locks/<stripe>.lock`, beside the canonical database path. The file has no tables.
3. A patch takes its stripes in ascending order and holds them through planning, commit, and rollback.
4. A process that finds a stripe busy retries every 25 ms. After 30 seconds, the lock fails with `FileMutationLockError` and the reason `Timeout`. A lock file that cannot be opened fails with the reason `Failed`. `apply_patch` reports both to the model as a failed tool call.
5. Each stripe also serializes callers within one process, so the composition needs no separate semaphores. `FileMutationLocks.layer` keeps the in-memory locks for a caller that runs in one process.

## Invariants

- Two patches whose lock keys share a path or a file identity never overlap, in any processes that use the same lock directory.
- A process that exits releases its stripes, including after `SIGKILL`.
- The stripe count and the hash are part of the contract between processes. A change to either requires a new directory name.

## Alternatives considered

- **Move CLI execution to the server.** ADR-0003 already decides this, and it removes the second process. It is a larger change, and patches stay exposed until it lands.
- **One lock file per key.** Every patched path would leave a file, and [ADR-0022](0022-share-sqlite-file-locking.md) explains why a lock file cannot be removed safely.
- **One lock file for all patches.** A stalled commit would block every patch on the machine.
- **Compare the file with the patch's own write before rollback.** The check narrows the window but cannot make the check and the restore atomic. It also does not stop two writes that pass their checks together.
- **An OS advisory lock on each target file.** Bun exposes no `flock` or `fcntl` lock, so this needs a foreign function call for each platform.

## Consequences

Two unrelated patches wait for each other when their keys map to the same stripe. A patch opens at most 64 lock files and closes them when no patch in the process uses them.
Lock files stay in place after release. Processes that use different databases do not coordinate.
Commands, reads, and processes outside Harness still take no lock, as [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md) states. Rollback can still overwrite a change from such a writer.
An earlier Harness version does not take these locks. Restart the CLI and the server together after an upgrade.

## References

- [ADR-0017](0017-serialize-chatgpt-credential-changes-across-processes.md) and [ADR-0022](0022-share-sqlite-file-locking.md).
- [File mutation locks](../../../packages/tools/src/file-mutation-locks.ts) and the [cross-process test](../../../packages/tools/src/apply-patch-processes.test.ts).
- [Work tool services](../../../packages/thread-runtime/src/thread-runtime.ts).
