# ADR-0108: Complete and snooze threads without archiving them

**Date:** 2026-12-24

**Status:** Accepted

**Related:** [Thread groups and Inbox](https://github.com/equipe-tech/harness/pull/302)

## Context

A successful run can leave more work for the user. Reading its result clears the unread mark, not the work. Conversely, a user may want to put a finished thread aside but keep its checkout, or hide a running thread until it needs attention. [Archive](0037-archive-threads-and-reclaim-their-worktrees.md) refuses open runs and can remove the checkout.

Input, questions and failures can arrive while a browser is disconnected. A delayed action must not hide a new request or reverse a newer decision, even when the thread looks the same again.

## Decision

Store the lifecycle of each coordinator in the thread catalog. Let the server restore visibility on new work and apply optional completion rules without starting a run or archiving a thread.

### State and lifetime

The [catalog](../../../packages/thread-runtime/src/thread-catalog-schema.ts) stores the current lifecycle, not a history of decisions. A missing value means `Active` with a null revision. Each write sets a fresh revision and timestamp, including a return to `Active` or a change to the thread's automatic completion preference.

| Action | Result | Conditions |
| --- | --- | --- |
| Complete | `Completed` with reason `Manual`, `Inactivity` or `Merged` | Not already completed. No unfinished work. |
| Reopen | `Active`, or the previous snooze on Undo | Completed only. An expired snooze returns to active. |
| Snooze or reschedule | `Snoozed` with a future deadline or none, and a choice to wake on success | Neither completed nor waiting for an answer. Running and paused runs can be snoozed. |
| Wake | `Active` | Snoozed only. |
| Never auto-complete or Use project settings | Same state with the new preference | The preference survives completion, snooze, reopen and wake. |

Lifecycle changes do not change history, the read sequence, pin, group, permissions, workers or checkout. They neither stop nor resume execution. Archive takes precedence and suspends deadline processing. Archiving a reviewed completion uses `ArchiveCompletedThread`, which archives only at the reviewed revision. It is a separate RPC because an older server ignores an unknown payload field and would archive unconditionally. That server rejects the unknown request instead, nothing is archived, and the browser asks the user to update the server. Unarchive preserves the lifecycle and original deadline. An overdue snooze can then expire. There is no automatic archive, deletion or retention period for completed threads.

### Write contract

`ChangeThreadLifecycle` targets one writable, unarchived coordinator. It excludes workers, pending starts and removed projects. The [runtime](../../../packages/thread-runtime/src/thread-lifecycle.ts) checks the observed lifecycle revision and last event sequence together in the write transaction. Stale observations return `Busy`. Snooze, Wake and preference changes may cross up to 128 intervening events with the same lifecycle revision, all recognized progress in the same run. New input is not progress.

The [completion check](../../../packages/thread-runtime/src/thread-completion.ts) refuses an open coordinator run, including a question or pause, an open worker run or task, queued input in the family, an outstanding thread request on either side, or an undelivered follow-up owed to the sender. Completion does not settle this work.

- **User.** A user can explicitly complete even a pinned or snoozed thread or one with an unread result or a terminal failure. This does not acknowledge the result.
- **Agent.** Only a user-initiated coordinator run can use the [coordination tools](0107-coordinate-independent-threads-through-requests.md). The only lifecycle actions in `tools.organize_thread` are `complete` and `reopen`. Both require the observed sequence and revision, including an explicit null revision. The transaction rechecks coordination, management permission and contact with another eligible coordinator in the same project. Agent completion counts as manual but refuses pinned or snoozed threads, unread results and failures. These tools cannot snooze, wake, mark read or edit completion rules.
- **Server rules.** Automatic completion protects the same results, pins and snoozes and requires the additional checks below. The per-thread opt-out applies to rules, not explicit actions.

### Returning to active

A [SQLite trigger](../../../packages/agent-loop/src/thread-lifecycle-events.ts) returns an unarchived completed or snoozed coordinator to active in the transaction that queues or accepts input, asks or answers a question, pauses a run or records a failed run end. A successful run end wakes a snooze only if requested. Progress and cancellation alone do not wake it. An indefinite snooze omits only the deadline.

The server reconciles deadlines even without a browser. It also [checks for interruptions](../../../apps/server/src/interrupted-snoozes.ts) because loss of a live run owner need not append an event. It takes the thread lock and rechecks ownership and the saved run before waking, so a continuation that already holds the lock keeps the snooze. A parked wait or a pause that predates the snooze is not a new failure. Neither is an interruption that predates it: when no live owner holds an open, unparked run, Snooze stores the last event sequence as `interruptedSequence`. The check then ignores that interruption until the same run records a later event. A snooze saved without the field keeps the earlier behavior and wakes.

### Automatic completion

[Rules](../../../apps/server/src/completion-policy-settings.ts) are off by default. The server stores them in workspace settings, globally or by project path. A project inherits the global policy or replaces it in full. An explicit all-off override differs from inheritance. Project revisions include the global revision. Preview and Save reject drafts based on a superseded revision.

The [server](../../../apps/server/src/completion-policy.ts) considers only active, unpinned coordinators that have not opted out. The latest run must have ended successfully and the user must have acknowledged that result. Two rules can trigger completion:

1. **Inactivity.** Count 1 to 3,650 whole 24-hour days from the latest thread activity, lifecycle write or catalog touch. Acknowledging a new terminal event, unpinning or unarchiving touches the thread. Repeated reads do not.
2. **Merge.** Use GitHub's `mergedAt` for a manually linked pull request, not an automatic branch match, observation time or `updatedAt`. The merge must follow the last recorded user input or answer and the last lifecycle write. Input from another agent does not count, so a thread without user input has only the lifecycle bound. A user input without a recorded time holds this rule. A catalog touch at or after the merge disqualifies it if either the merge or the last thread activity predates that touch by at least 24 hours. Reopening always disqualifies the old merge and restarts inactivity.

Both rules respect all undismissed links. An open or draft pull request, an inconsistent or unavailable observation, or a close without merge blocks automatic completion. A manually linked, closed pull request can produce a suggestion in preview only. Missing merge time cannot establish a merge, but does not by itself prevent inactivity completion. When a saved merge rule needs that time, a sweep can request a targeted read through the [pull request synchronizer](0105-track-pull-requests-beside-the-thread-history.md). Preview never requests that read.

The server checks for live work, uncommitted events, running or stopping background commands and pending command exits. It [inspects the idle checkout](../../../apps/server/src/completion-policy-checkout.ts) and requires agreement with the pull request service. A failed branch check, repository hold or pending merge blocks completion.

A Git checkout must be on a branch with no reported changes, including untracked files and submodule changes. The inspection disables every clean filter configured for the repository or its submodules, because Git would otherwise run that command to compare a file. A filter that cannot be disabled holds the candidate. Local commits unreachable from remote-tracking refs block completion unless the remote ref is gone and a matching merged head accounts for the exact tip. A plain project directory can qualify without Git if it has no links.

The write rechecks the policy revision and values, candidate, saved links and observations, and runtime and pull request readiness. These checks do not lock external Git writers or GitHub. They use local refs and the synchronizer's observations, not a fresh remote query for every decision.

## Alternatives considered

- **Reuse the read mark or run status.** Neither distinguishes a read result that still needs work from a thread the user has finished.
- **Archive on completion.** This can reclaim a worktree and cannot defer attention to running work.
- **Keep timers in the browser.** A closed tab would miss deadlines and separate clients could disagree about a wake.

## Consequences

Completed and snoozed threads remain available to search and authorized contact. The server must reconcile saved state after downtime. Preview estimates the effect of a draft, not a set of writes to replay. Saving or disabling a rule never reverses earlier completions. Reopen and Wake are new decisions, not a rollback of intervening work.

An older build ignores the lifecycle. Completed and snoozed threads reappear among the active ones, deadlines stop and rules no longer run, but the saved state and rules stay in the database and apply again after an upgrade. The [downgrade runbook](../runbooks/downgrade-before-thread-lifecycle.md) covers the preparation.

## References

- [Lifecycle and policy RPCs](../../../packages/contracts/src/thread-lifecycle.ts)
- [Completion candidates and decision rules](../../../apps/server/src/completion-policy-facts.ts)
- [Coordination operations](../../../apps/server/src/coordination-operations.ts)
- [Browser review and reversal](../../../apps/web/src/workspace/lifecycle-actions.ts)

## Notes

- 2026-12-25: [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md) replaces project overrides, preview and suggestions with one set of global completion rules, and the management grant with the global collaboration switch.
- 2026-12-27: [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) extends the coordination tools from runs that the user started to the runs that their own work wakes. An open request still refuses completion. A thread that will still wake for an outcome cannot be completed. An outcome that is [held back](0129-wake-the-sender-of-a-thread-request.md#the-wake) no longer refuses completion. A paused run is still open and refuses it as before.
