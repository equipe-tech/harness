# ADR-0027: Share thread settings updates

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [Harness #61](https://github.com/equipe-tech/harness/issues/61)

## Context

The thread composer needs to change the model and thinking level of an existing thread. The CLI already lets a user change thread settings before a run. The CLI and server run threads in separate processes.

## Decision

The thread catalog owns the settings update rule. It reads the saved settings and checks for an open run in the same transaction as a change. A missing event table means the thread has no history. The CLI and server hold the same per-thread lock for changes. The CLI saves a change after the run runtime initializes and before the run starts.

`UpdateThreadSettings` sets the model, thinking level, and speed together. It preserves the saved tool mode. Sending the saved selection succeeds without taking the thread lock or writing, even during an open run.

A different selection returns `OpenRun` if a run is open, whether or not a process holds the lock. A waiting question or a recorded pause leaves the run open even after the process releases the lock. If no run is open but the lock is held, the RPC returns `Busy`. Otherwise it validates the selection against the provider catalog and names unsupported values with `InvalidModel`, `InvalidThinking`, or `InvalidSpeed`.

## Alternatives considered

- **Check only for a live run.** A waiting or paused run can have no live owner and still needs the settings with which it started.
- **Store pending settings.** Applying settings after a run ends adds a second saved selection and a separate write path. Users can change the settings after the run closes.

## Consequences

The thread database needs no schema change. A later process loads the same saved settings. A speed-only change refreshes `WatchThread` without appending an event. `GetNewChat` continues to supply the shared model choices rather than including them in every thread snapshot.

## References

- [ADR-0022](0022-share-sqlite-file-locking.md)
- [ADR-0025](0025-project-thread-status-from-history-and-ownership.md)
- [Thread catalog](../../../packages/thread-runtime/src/thread-runtime.ts)
- [Workspace RPC contract](../../../packages/contracts/src/workspace-rpc.ts)
