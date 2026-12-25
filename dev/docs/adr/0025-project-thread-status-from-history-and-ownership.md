# ADR-0025: Project thread status from history and ownership

**Date:** 2026-12-05

**Status:** Accepted. [ADR-0114](0114-scope-thread-authority-to-the-local-server.md) supersedes the per-thread file protocol.

**Issue:** [#61](https://github.com/equipe-tech/harness/issues/61)

## Context

The server and CLI run threads in separate processes. The sidebar and thread detail must agree on a thread's status, including a paused run that a different process resumes. The server can retain a paused run and its thread lock after the agent loop stops.

## Decision

The list and detail call the same projection. The list searches backward to the latest run and decodes only its lifecycle events. An unreadable run or activity file affects only its own thread. Neither view stores a status. The first matching row wins.

| Saved history | Live run owner | Status |
| --- | --- | --- |
| Open run with a pending question | Any | `Waiting` |
| Open run without a pending question | Present | `Running` |
| Open run without a pending question | Absent | `Failed` |
| Closed run whose latest end records a failure | Irrelevant | `Failed` until later input is accepted |
| Latest run ended successfully at a sequence above the read sequence | Irrelevant | `Done` |
| No open run, otherwise, including cancellation or input that was never accepted | Irrelevant | `Idle` |

The catalog owns each thread's read sequence. `MarkThreadRead` clamps the acknowledgment to the thread's latest saved sequence before advancing the read sequence. The browser acknowledges only the thread it shows. The CLI acknowledges a run's end after printing it. The migration follows [ADR-0024](0024-record-event-times-and-run-pauses.md): read the schema first, enter a write transaction only when behind, and recheck under the lock.

Execution still uses the per-thread lock from [ADR-0022](0022-share-sqlite-file-locking.md). While executing, a runner also holds an exclusive transaction on a separate activity file beside that lock. A read-only SQLite query on the activity file detects the transaction. The activity file uses an in-memory journal so a crash cannot leave a hot journal that a read-only connection cannot recover. SQLite releases the lock if the process exits. A retained runtime holds only the thread lock, and a pending question needs neither lock.

## Alternatives considered

- **Try to acquire the thread lock to detect a runner.** A successful probe can make a real runner receive `Busy`. A retained runtime also holds this lock without executing.
- **Record the process ID or persist status.** A process can exit without clearing its claim, and process IDs can be reused. A persisted status also duplicates facts in the history.

## Consequences

The server can report a run interrupted by process exit without inventing a saved pause. Activity files stay in place, but their existence alone never means a run is live. The list skips activity probes for pending questions and closed runs. For an open run without a pending question, the list refreshes the saved run between two activity probes. The detail brackets its history read with activity probes. Either live result keeps the snapshot running unless the saved history shows a pending question or a run end. Event times remain `null` when the history did not record them.

Earlier CLI versions do not publish activity. Upgrade the CLI and server together to report live runs across processes.

## Later clarification

2026-12-05: If neither probe confirms activity and a probe fails, ownership is unknown. An open run without a pending question shows `Failed` and keeps its recorded failure, if any. Otherwise the detail reports `RunActivityUnavailable`, not `RunInterrupted`. The saved conversation remains available.

2026-12-15: `thread_events` remains the sole authoritative record of thread status and activity. To avoid decoding per-thread lifecycle JSON on every workspace list read, the event store maintains a derived `thread_workspace_state` table through SQLite triggers (rebuilt from `thread_events` during migration) that caches settled `Done` and `Idle` summaries and derived titles. Any active, unsettled, failed, paused, waiting, or non-clean thread - and any database without the full projection table and triggers - falls back to reading `thread_events` lifecycle history and probing live activity, while preserving catalog metadata and list membership from the initial snapshot. Thread detail continues to project directly from `thread_events` and live activity probes.
