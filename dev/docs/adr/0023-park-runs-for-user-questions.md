# ADR-0023: Park runs for user questions

**Date:** 2026-12-05

**Status:** Accepted

**Issue:** [#61](https://github.com/equipe-tech/harness/issues/61)

## Context

A model sometimes needs an answer from the user before it can continue a run. The user can read or answer from the CLI or browser, even after the original process exits.

## Decision

Park the run in thread history and release its execution resources. The next input submitted while a question is pending answers that question.

1. `ask` is available to the model in direct mode and beside `exec` and `wait` in code mode. A cell cannot call `ask`.
2. At the end of a response, the loop records `QuestionAsked` with the run ID, tool call ID, question, and options. Sibling tools finish normally. The first valid `ask` wins. Another valid `ask` in the response gets a tool error.
3. `run` returns without ending the run. It releases the cell slots and the provider session, including any Claude MCP handoff. The caller releases the thread lock.
4. `submit` commits `QuestionAnswered` and the tool result in the same transaction. The answer event is the receipt for the input ID. A retry returns the same receipt. If the answer and its tool result are still the latest events, the server also tries to continue the run under the thread lock. The answer reaches the model as the result of the original tool call, not a new user message. The CLI and the browser use their existing input paths.
5. Recovery leaves the pending call alone. Compaction runs before a model request, and no request opens while a question is pending. After the answer, the usual cut keeps the last response and its tool result. Cancel commits a `Cancelled` tool result and ends the run in one transaction.

## Alternative considered

Keep the original process and thread lock until the answer arrives. A restart would lose the wait, a second process would receive `Busy` when it tried to answer, and Claude could hold an MCP request open indefinitely.

## Consequences

The thread history is the only owner of a pending question. Claude resumes by importing structured history into a new process. It does not park a question if the installed CLI lacks structured import or if retiring the CLI reports a billing restriction. A paused run records a failure under [ADR-0024](0024-record-event-times-and-run-pauses.md); waiting for an answer is not a failure.

## References

- [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) makes provider sessions disposable.
- [ADR-0012](0012-run-the-agent-loop-item-by-item.md) defines the normal tool and input lifecycle.
- [ADR-0014](0014-work-through-code-mode.md) distinguishes model-facing tools from nested tool calls.

2026-12-07: Under [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md), the question of a worker returns to its coordinator. The coordinator answers through the same input path with `message_worker`, or asks the user with its own `ask`.

2026-12-07: [ADR-0035](0035-ask-the-user-a-form-of-typed-questions.md) replaces the single question and options of item 2 with a form of up to four typed questions. One input still answers the whole form.
