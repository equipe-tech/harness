# ADR-0088: Preserve worker answers during command session recovery

**Date:** 2026-12-20

**Status:** Accepted

**Issue:** [Harness PR #267](https://github.com/equipe-tech/harness/pull/267)

**Supersedes:** The pause rule in item 2 of [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) for a failed command session closure after a committed end.

## Context

A worker can save its answer and `End` decision before a restart interrupts the run. Recovery first records lost command sessions under [ADR-0030](0030-record-command-session-closure-in-thread-history.md). If that write fails, treating the resulting pause as a reply would close the task before the coordinator could collect the answer.

## Decision

Keep the worker call pending when a failed command session closure interrupts a committed end. The loop records a visible `RunPaused` with reason `ThreadStoreFailed` and the optional field `pendingEnd` set to `CommandSessionClosure` only when [the saved decision](0057-recover-from-committed-response-decisions.md) for the open run is still `End`.

The server and the coordinator use the [same reply projection](../../../packages/agent-loop/src/task-delegation.ts). Both skip that pause. The server retries the worker on its existing schedule. A successful `RunEnded` delivers the saved text. Cancellation, a failed end or an ordinary pause can still settle the call first.

## Alternatives considered

- Ignoring every storage pause could repeat work that still needs a model request.
- Inferring the cause from open sessions would also match a failed run end while the process holds a session.

## Consequences

The worker can finish without repeating the model request. A persistent closure failure keeps the task pending until recovery or cancellation. Consecutive failures leave one visible pause in history. Existing pauses without the field retain their original meaning. Older coordinators treat a marked pause as a failure.
