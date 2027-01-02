# ADR-0163: Show the changes of each run

**Date:** 2027-01-02

**Status:** Accepted

## Context

Changes shows the whole difference between a checkout and its base. A user who reads a thread cannot tell which run changed which file. The history records tool calls, but a command can change any file without naming it, so the calls do not answer the question.

T3 Code solves this with hidden Git commits around each turn. Its capture code already covers split indexes, sparse checkouts, LFS, submodules, hooks, ignored folders and interrupted processes.

## Decision

Harness saves the files of a checkout at the start and at the end of each run as hidden Git commits, and shows their difference below the run. The capture code is a port of T3 Code at `4f198a3`.

1. Snapshots are commits under `refs/harness/checkpoints/<thread digest>/ordinal/`. They hold tracked and untracked files, without ignored ones. Capture uses its own index and object folder, and never changes the index, HEAD, branches, stash, files or reflogs of the user. It runs no hooks.
2. The start snapshot is taken beside the first model request. Only the first tool call waits for it, for at most five seconds. A run that calls no tool never waits.
3. If that snapshot fails or misses its budget, the end snapshot of the previous run is the start. Without one, the run shows nothing. The stored row records which start was used.
4. The end snapshot is taken in the background after the run ended, stopped, failed or paused. A failure is logged and never changes the run.
5. The table `run_changes` holds the start, the state and the compared commits of each run. No event enters the history.
6. The detail of a thread carries an optional revision of its changes. A client that knows the revision reads the rows with `GetRunChanges` and the diff with `GetRunFiles`.
7. Commits that the run only fetched, and the files that only a branch switch changed, do not count as its changes.
8. A thread keeps its snapshots until it is deleted. A startup pass repeats a deletion that did not finish.

## Differences from T3 Code

- **Fresh start.** T3 Code starts a turn from the end of the previous one, because its providers run their own tools and a snapshot would delay them. Edits made between two turns then count for the next. Harness owns the tools, so it can hold the first call alone.
- **Rows beside the history.** T3 Code stores checkpoints as events. Here older clients and servers read the same database, and an event after the end of a run would change what follows that run.
- **One repository per thread.** T3 Code also tracks the repositories that a thread touched inside its folder. A Harness thread has one checkout and no such record. Its submodules are included.
- **A row in the timeline.** T3 Code lists the turns inside its diff panel. Harness shows a row below the run and opens the diff in the Changes tab, with the same view and line comments.
- **Read-only threads save nothing**, because they cannot change files.

## Alternatives considered

- **Derive the changes from tool calls.** It misses every file that a command changes.
- **Copy the changed files outside Git.** It needs a second store, a second diff and its own rules for ignored files.
- **Use the worktree snapshots of ADR-0055.** They record a worktree before its removal and do not separate runs.

## Consequences

Two threads that work in one checkout at the same time both show an edit made while both ran. The user sees the same file in both runs.

A folder without Git, a run from before this feature and a folder that holds several repositories show no row. A run with more than 256 MB of new data shows a note instead of a diff.

Snapshots keep objects in the repository of the user until the thread is deleted. A mirror push sends every ref, including these.

The stored commits are enough to restore files to an earlier run. Nothing does so yet.

## References

- [Lifecycle](../../../apps/server/src/run-snapshots.ts), [capture](../../../apps/server/src/run-snapshot-capture.ts) and [stored rows](../../../apps/server/src/run-snapshot-store.ts)
- [Start gate](../../../packages/agent-loop/src/run-start-gate.ts)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96/apps/server/src/checkpointing) (MIT)
