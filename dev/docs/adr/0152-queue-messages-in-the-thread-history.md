# ADR-0152: Queue messages in the thread history

**Date:** 2027-01-01

**Status:** Proposed

## Context

A message sent while an agent works always used the `Interrupt` delivery. It stopped the response and joined the run. A user who wanted to line up the next request had to wait for the run to end.

The event contract already had `FollowUp`, which waits for the run to end, and `InputWithdrawn`. Only the server used them, for background completions and the messages of other threads. Nothing let a client list, edit, reorder or remove an input that waits.

T3 Code solves this with queued runs that have their own commands, and has handled the races between a queue and a run for longer. This decision ports its rules. Harness has no record for a run that has not started, so the storage differs.

## Decision

1. A client can send a message with `delivery: 'FollowUp'`. If a run is open, or other messages still wait to be delivered, the loop saves the input with a `queue` place. Such an input is a queued message. Without an open run or a waiting message, the input starts a run as usual.
2. The thread history owns the queue. A place has the `item`, which names the message for its whole life, the `version`, which changes with each edit, and the `position`, which orders the queue.
3. `ChangeQueuedMessage` edits, moves, removes or sends one message. An edit, a move and a send append the new input and withdraw the previous one in the same batch, with `replacedBy`. A removal only withdraws it. No event is rewritten.
4. The loop checks each change behind the gate that also accepts input, or under thread ownership when nothing runs. The result is `Changed`, `Gone`, `Edited` or `QuestionOpen`. A repeated change ID returns `Changed` without a second write.
5. Each queued message gets its own run. An `Interrupt` that waits goes first. Queued messages keep their manual order, and a background completion and the first queued message go by the time each was first requested. The messages of other threads keep their own rules.
6. A cancelled or failed run holds the queue. The next message of the user, or Send now, releases it. A message of another thread does not. A run that reached its output limit does not hold the queue, because an input that waited there already started a new run.
7. An open question does not stop the user from editing, moving or removing queued messages on the server. The browser disables Edit, because the question takes the place of the composer. A queued message never answers a question.
8. After a restart, the server starts queues that are at most an hour old, have no open run and are not on hold.
9. The default stays Interrupt. A browser preference changes it, and Command or Control with Enter does the opposite once.
10. The edit of a queued message lives in the browser. The composer keeps the draft that the edit displaced and returns it on save or cancel. If the message leaves the queue during a changed edit, the edit moves to the composer when the draft was empty and is discarded with a notice otherwise. While a save is in flight, its result decides.

## Contract

The change adds optional fields and one RPC, and no new event or timeline tag. An older client ignores the fields and shows a queued message as it shows any waiting message, so no request header is needed. `queueHeld` in the thread detail tells a browser that the server has a queue. Without it, the browser always interrupts. Workers have no `queueHeld` and refuse the RPC.

## Alternatives considered

- **A queue table.** It would need its own ordering with the run start, and a crash between both writes could lose or repeat a message.
- **A queued run record, as in the reference.** A Harness run starts when it accepts an input. A run without an input would change recovery, status and compaction.
- **A rewritten event.** Readers, cursors and resident history depend on an append-only history.
- **The last edit wins, as in the reference.** Two windows could then replace each other's text without notice. The version check costs one comparison.

## Consequences

Each move can append a pair of events for every message whose position changes. Positions have gaps, so a move normally changes one message.

The browser does not save an open edit. A reload restores the displaced draft and leaves the queued message as it was.

## References

- [Queue order and hold](../../../packages/agent-loop/src/queued-messages.ts), [queue changes](../../../packages/agent-loop/src/queue-changes.ts) and their tests.
- [Server handler](../../../apps/server/src/queue-changes.ts) and [restart](../../../apps/server/src/waiting-queues.ts).
- [Browser edit](../../../apps/web/src/workspace/queue-edit.ts) and [queue control](../../../apps/web/src/workspace/components/QueuedMessages.ts).
- [ADR-0133](0133-continue-interrupted-runs-when-the-server-starts.md) for the age limit at a restart.
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) (MIT).
