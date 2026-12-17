# ADR-0072: Recover reads without repeating effects

**Date:** 2026-12-16

**Status:** Accepted

## Context

An interrupted cell can leave a mixture of completed calls and uncertain changes. A start event proves intent, not that an operation ran or that it did not run. Even a failed call can have changed external state. A second execution of the original script could run a command twice. A successful read that the cell had not printed can still be useful.

## Decision

Keep the restart rule of [ADR-0014](0014-work-through-code-mode.md). Never restart a lost script automatically. Let the model request a bounded report with `wait`, then explicitly process the completed reads in a separate, isolated cell.

1. Use only the current thread's events for the current run. Identify a nested call by the interrupted cell ID and tool call ID. Match start and end lines and reject incomplete, duplicate or inconsistent receipts. An ended cell whose output was never collected keeps its recorded terminal status. Losing the output does not roll back a successful commit. Persist `CellOutputLost` for an ended but uncollected cell, not a second `CellEnded`. Its status tells the model what committed. The timeline keeps that execution status and shows historical scripts as separate steps. The direct tool result records `cellDelivery` as yielded or collected. The journal order alone cannot tell these apart if a cell ends during a spill. Old events remain readable.
2. Report nested names, lines, outcome statuses and result sequences. Mark calls without a known final outcome as uncertain. Do not include their arguments or content. The model can inspect the relevant history with `recall` and check external state with live tools before deciding what to do.
3. A new `wait` with the interrupted `cell_id` and a JavaScript `replay_code` field can consume successful, transportable `read`, `search` and `files` results still present in the registry. Match names and JSON arguments in recorded start order, not completion order. A mismatch, extra read or unused receipt fails the cell. A missing or ambiguous source fails closed.
4. Historical execution has no live dispatch function and no `store` or `load`. It consumes no new nested tool calls. The ordinary cell limits and observation budgets still apply. `CellStarted.replayOf` identifies the source. Every observation labels the data historical. Recovery cannot chain through a historical cell.

## Alternatives considered

- **Replay arbitrary scripts.** Time, randomness, outstanding promises and external effects do not follow from the tool log. This design reuses recorded data, not the JavaScript execution.
- **Suspend workers or switch runtimes for snapshots.** A snapshot of the JavaScript VM alone cannot restore a pending host call or establish whether an external change happened. A live yield still owns its worker under [ADR-0020](0020-run-cells-in-quickjs-workers.md). A terminal result releases that slot before collection.
- **Automatically reconcile commands or edits.** Commands have no common idempotency key. Repeating an edit against a different checkout can destroy newer work. Keep reconciliation explicit and operation-specific.

## Consequences

The agent can compute over known past results without rereading a changed file. These results are not evidence of the current state. The script must explicitly print or return any data the model needs. The wait schema names the option. Detailed instructions are sent only when a matching interrupted cell has eligible reads. Keeping historical source out of `exec` ensures that malformed recovery input cannot fall back to live dispatch.

## References

- [Receipt projection](../../../packages/agent-loop/src/cell-recovery.ts)
- [Live calls and receipt playback](../../../packages/agent-loop/src/cell-playback.ts)
- [Process crash regression](../../../packages/agent-loop/src/agent-loop-code-mode.test.ts)
- [Commit cell values with success](0071-commit-cell-values-with-success.md)
