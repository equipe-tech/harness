# ADR-0027: Share thread settings updates

**Date:** 2026-12-06

**Status:** Accepted

**Issue:** [Harness #61](https://github.com/equipe-tech/harness/issues/61)

## Context

The thread composer needs to change the model and thinking level of an existing thread. The CLI already lets a user change thread settings before a run. The CLI and server run threads in separate processes.

## Decision

The thread catalog owns the settings update rule. The CLI and server take the same per-thread lock, load the current settings, and validate the requested selection against the provider catalog. The update writes only if the settings differ and the saved history has no open run. A waiting question or a recorded pause leaves the run open even after the process releases the lock.

`UpdateThreadSettings` sets the model, thinking level, and speed together. It preserves the saved tool mode. The RPC returns `OpenRun` when saved history shows an open run and `Busy` when the lock is held but the history shows no open run. The RPC names unsupported values with `InvalidModel`, `InvalidThinking`, or `InvalidSpeed`.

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
