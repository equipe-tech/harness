# ADR-0024: Record event times and run pauses

**Date:** 2026-12-05

**Status:** Accepted. [ADR-0057](0057-recover-from-committed-response-decisions.md) adds a failed run end for output limits.

**Issue:** [#61](https://github.com/equipe-tech/harness/issues/61)

## Context

The browser needs to show when work happened and whether a run stopped on an error. The server kept the failure in memory, so it could not recover it after a restart or see it when the CLI ran the thread.

## Decision

The thread store saves the Effect clock's epoch milliseconds when it appends an event. The agent loop records why a run stops before it returns an error. The thread history owns both facts.

1. `ThreadEvent.recordedAt` is a number or `null`. The `recorded_at` column stays `NULL` for old rows. The store checks for the column before taking a write lock. If the column is absent, the store checks again and migrates in one write transaction so concurrent openers see one migration.
2. `RunPaused` records the run ID, the provider error reason or `ThreadStoreFailed`, and a display message. The event does not contain raw causes or Claude CLI result text. If the store cannot record the pause, the loop reports the recording failure and preserves the original error.
3. A billing restriction or account change ends the run. `RunEnded` records the same reason and display message in an optional `failure` field. A successful end or an older event has no such field.
4. One projection reads the latest run boundary. A pause or a failed end yields a failure notice. Accepting later input clears either notice. Cancelling a run or ending it without a failure also clears a pause. Live execution in this server takes precedence. The five-minute hold of the runtime, cells, and thread lock applies only to open runs and stays independent of the projection.

## Alternatives considered

- **Keep status in memory or write a separate status record.** The first loses errors across processes and restarts. The second duplicates information and can diverge from the thread history.
- **Assign dates to old rows at migration time.** Neither the migration time nor the row's sequence identifies when the event occurred.

## Consequences

An open run without a recorded pause is still valid. A process that exits without returning a typed error leaves no new pause, and this decision does not infer a failure from that absence. A failed end does not produce a pause or leave a run that the user can resume.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) gives the thread history ownership of the conversation.
- [ADR-0021](0021-retry-transient-model-request-failures.md) separates retry, run end, and failure with the run still open.
- [#56](https://github.com/equipe-tech/harness/issues/56) documents a race when a schema check and write ran outside one transaction.
