# ADR-0117: Keep background waits in the database

**Date:** 2026-12-25

**Status:** Accepted

**Amends:** [ADR-0109](0109-tell-agents-how-to-wait-and-report.md) and the note for a lost session in [ADR-0030](0030-record-command-session-closure-in-thread-history.md)

## Context

A coordinator starts a command with `completion: "resume"` and ends its turn. Three things then go wrong.

- The run ended successfully, so the thread becomes Done. The user gets a finished alert and an unread result while the work is still going on.
- The command dies with the server. The history records the loss only when another run starts, and its note names a session ID. Nothing continues the agent.
- A command that finished while the thread could not continue keeps its pending follow-up in memory. A restart forgets it.

A shell command is also a poor way to wait for a deploy or an endpoint over hours, because no process survives a restart.

## Decision

The `background_waits` table holds one row for each thing that will continue a coordinator. The row owns three facts: the thread waits, what it waits for, and whether the follow-up was accepted. History stays the record of what happened.

### The wait

1. A trigger adds the row in the transaction that records `CommandSessionOpened` for a `resume` command. `notify` and `silent` commands never get a row, so a development server does not hold a thread.
2. The row becomes ready when its originating run ends successfully. If that run fails or is cancelled, the row is deleted, because it can never continue the thread.
3. The follow-up input claims the row, and accepting or withdrawing that input deletes it. Reading the result of a finished command also deletes its row, so a restart does not report it again. Harness withdraws a follow-up that cannot start, for example because the checkout is gone. The wait therefore has no gap in which the thread looks finished, and a follow-up that was saved but never submitted is found again after a restart.
4. Archive and deletion remove the rows of the thread.

### The status

While a coordinator has a ready row and its [deciding run](0129-wake-the-sender-of-a-thread-request.md#the-wake) ended successfully, the thread status is `Running`, without a run ID and with `waitingFor`, the names of the waits. `Waiting` keeps its meaning of a question for the user. If the deciding run failed, was cancelled or is paused, the thread keeps the status of its latest run. It also stays `Failed` while input that an account change left queued waits for newer input, which includes the follow-up itself, or while a billing stop left a message of the user queued.

The thread has no open run. It holds no lock, accepts input, and allows every change that is allowed between runs. The alert and the unread result appear when the last row goes away. Rules and other agents cannot complete a waiting thread. The user can.

### After a restart

The server reads the rows when it starts. It applies the same rules to a thread when a checkout repair closes its commands.

- A lost command of an eligible coordinator queues one follow-up. The run that accepts it records the closure first, with a note that names the command, says that it was lost, and leaves the choice to run it again to the agent. Harness never runs it again by itself.
- A finished command whose follow-up was still pending is reported with its saved outcome.
- A saved follow-up that was not accepted is submitted again with the same input ID.

The usual rules apply. The originating run and the deciding run must have ended successfully. A question, a pause or queued input defers the follow-up. An archived thread gets none. A lost `notify` command adds a note with its name to the next run and wakes nobody. A lost `silent` command adds no note.

### The external wait

`watch` is a tool for coordinators. `start` saves a row and returns, `list` shows the watches of the thread, `output` returns the last check, and `cancel` deletes the row and interrupts a running check. The row carries a tagged `kind`. This decision ships only `check`, a short command that the server runs in the checkout until it succeeds.

| Result of one check | Meaning |
| --- | --- |
| Exit 0 | The condition holds. The watch succeeds |
| Exit 100 | The condition can never hold. The watch fails |
| Exit 126 or 127, no start, no checkout, or 60 seconds without an exit | The check is broken. The next one waits twice as long. The fifth in a row fails the watch |
| Any other exit | Not yet |

A watch requires a timeout of up to seven days. The interval is 10 seconds to one hour, and one minute by default. A thread has up to eight watches. The outcome takes the same path as the exit of a `resume` command, including its closure event and its follow-up. The outcome is saved on the row before delivery, so a restart cannot lose or repeat it. The follow-up note carries the result and the exit code but never the output, because external text must not arrive with the authority of a user message. The agent reads it through `output`. The last check starts at the deadline at the latest and may use its full 60 seconds, and its success counts. A condition that holds is more useful to the agent than a timeout. A restart continues each watch from its row with its original deadline. A check that is not successful yet writes nothing, so the count of broken checks starts again after a restart.

## Invariants

- One row causes at most one accepted follow-up.
- A process that ran a `resume` command never starts again without a new tool call.
- A check never takes the run lock, thread ownership or a database transaction while it runs.
- A check runs only in the checkout that the thread would accept for a run. A missing or replaced one counts as a broken check and ends the watch. It never causes a run that fails and repeats.

## Alternatives considered

- **Project the wait from history on each read.** The sidebar reads one indexed row for each settled thread. A wait would add a scan of the command events, and a queued follow-up could not be told apart from an abandoned one.
- **Keep the waits in server memory.** The workspace cursor and the cached rows rest on the database alone. A second source would need its own invalidation, and a restart would lose the reason to continue.
- **Keep the run open.** An open run blocks settings, archive and input, and it changes what a paused run means.
- **Recover every open command in old histories.** An upgrade would wake threads that were abandoned months ago. Only commands that start after the upgrade get a row.
- **Add a flag to `background_command`.** A command is a process with a log. A watch is a row that the server checks.
- **Keep the machine awake for a wait.** A watch can last a week. [ADR-0043](0043-hold-a-sleep-inhibitor-while-executions-run.md) stays limited to executions.

## Consequences

A thread that waits stays out of the Inbox and shows its reason in the sidebar. A machine that sleeps pauses its commands and checks. A deadline that passes during sleep ends the watch at the next check.

A check runs with the permissions of the server and beside other work in the checkout. Harness cannot prove that it is read-only. The tool text asks for it.

The outcome of a [thread request](0107-coordinate-independent-threads-through-requests.md) is still the first stop of its run. A recipient that ends its run to wait reports that answer.

An older build ignores the table. It shows the thread as Done and checks no watch, and it can delete the row of a lost command. If it archives a thread, this build drops the waits of that thread at its next start. The events use existing shapes with optional fields, so it can open the histories. The next open by this build continues from the rows.

A pull request kind needs its own decision about which state ends the watch.

## References

- [`background-waits.ts`](../../../packages/agent-loop/src/background-waits.ts), [`background-completions.ts`](../../../apps/server/src/background-completions.ts) and [`thread-watches.ts`](../../../apps/server/src/thread-watches.ts)
- [Recovery and status tests](../../../apps/server/src/background-waits.test.ts) and [watch tests](../../../apps/server/src/thread-watches.test.ts)
- Design references, without copied code: T3 Code at [`d6e549bf`](https://github.com/pingdotgg/t3code/blob/d6e549bf57fb933d6e63f26f59e8d1a106d47e3e/apps/server/src/orchestration-v2/RestartBackgroundNote.ts) for the restart note, and Eta at [`9b4202b7`](https://github.com/0xfe-project/eta/blob/9b4202b7ebdde8a1bd5d337567f26567c8c0ad8b/apps/eta/src/watches/scheduler.ts) for rows that survive restarts, ends that only one finisher wins, and failures that back off. Both use the MIT license.

## Notes

- 2026-12-25: [ADR-0118](0118-close-a-request-when-its-work-ends.md) changes the consequence for thread requests. A recipient that ends its run to wait keeps the request open. The `stop` action of the agent deletes the row of its command at once.
- 2026-12-27: [ADR-0122](0122-keep-the-machine-awake-for-background-waits.md) keeps the machine awake while a wait can continue its thread.
- 2026-12-27: [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) splits the follow-up of several waits by authority. One follow-up holds only work of runs that may coordinate, or only work of runs that may not. After a restart, a woken run therefore does not close a lost command whose own follow-up is still owed. The `request_waits` table holds the open thread requests of a sender, and both tables supply `waitingFor`.
- 2026-12-28: A background wait follows the deciding run in item 4 of [ADR-0129](0129-wake-the-sender-of-a-thread-request.md) instead of the latest run. Before, a request run that failed or that its sender cancelled made Harness delete the row when the command or watch ended, and nothing continued the thread. Unlike an outcome, a wait is still dropped when it ends after a stop by the user or after a failure of the thread's own run. An account change follows [ADR-0018](0018-bind-each-run-to-its-provider-account.md). A follow-up that was queued before the change stays queued until any input is queued after it. A follow-up that is not queued yet starts a run on the new account when the command or watch ends, but only if no earlier input is still queued. Otherwise it waits behind that input.
