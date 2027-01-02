# ADR-0166: Schedule messages in a side table and send them through the normal input path

**Date:** 2027-01-02

**Status:** Accepted

## Context

A user wants to write a message now and have a thread receive it later, once or on a recurring schedule. A schedule must survive a restart, must not repeat a message after a crash, and must not release a backlog after the machine slept. A recurring schedule also spends quota while nobody watches.

T3 Code already has this feature as scheduled tasks. Its scheduler handles missed times, daylight saving changes, time zone changes and a clock that steps back. We port those rules.

## Decision

The server stores each schedule in the `scheduled_messages` table and sends each occurrence as ordinary user input with an input ID derived from the schedule and its time.

1. A schedule is a single time, a local time on chosen weekdays, or an interval of at least one minute. Daily times use the time zone of the server. An empty list of weekdays means every day.
2. The server checks for due schedules every five seconds. It moves the next time before it sends, so a check never takes the same time twice.
3. Before it submits, the server saves the delivery with its text, mentions and input ID. After a crash it looks for the input receipt. With a receipt, the message was sent. Without one, the delivery returns to waiting, and the same input ID makes a repeat harmless.
4. After downtime, a daily message is sent up to ten minutes late and is otherwise reported as missed. An interval sends one message for all the times it missed. A one-time message is sent late.
5. A thread with an open run, an open question or a usage limit holds at most one waiting message per schedule. Later times join it. The append checks for an open run again, so a scheduled message never steers a run or answers a question.
6. A message that cannot be sent fails once, with its reason, and the schedule continues. A schedule whose thread is gone turns off. Deleting the thread deletes its schedules through a trigger.
7. Pausing and changing the time discard a waiting message. Editing only the text keeps the next time. Send now also works on a paused schedule.
8. Each change names one field group, so a stale client cannot undo a pause by editing the text. The last write to the same field wins. A removed schedule stays removed.
9. Only the user creates schedules. Agents have no tool for it.

## Invariants

- One schedule and one time produce at most one input.
- A schedule has at most one waiting message.
- No event type is added. The history holds ordinary input.

## Alternatives considered

- **Extend the quota resume job.** It continues one paused run and holds one row per thread. It has no message and no recurrence.
- **Queue the message during a run.** The reference queues one message in the busy thread and skips later times until the thread takes it. Our input path steers an open run instead of queueing behind it, so the schedule holds the message.
- **Let agents create schedules, as the reference does.** A model could then start future runs without supervision.
- **Turn a schedule off after repeated failures.** The reference does not. A usage limit already holds the message, so failures do not spend quota in a loop.

## Consequences

Scheduled messages run only while the server runs. The composer, a pill above it and the Scheduled page in Settings show what is active and when it sends next.

Images cannot be scheduled. The reference sends none. Uploads stay in storage, so a later change can add them.

An older server answers the new requests with an unknown request error, and the page asks for an update. An older client never sends them, and sees the sent messages as ordinary input.

## References

- [`schedule-recurrence.ts`](../../../apps/server/src/schedule-recurrence.ts), [`scheduled-message-delivery.ts`](../../../apps/server/src/scheduled-message-delivery.ts) and [`scheduled-messages.ts`](../../../apps/server/src/scheduled-messages.ts) own the behavior.
- [T3 Code `scheduledTasks` at `4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96/apps/server/src/scheduledTasks) (MIT), the source of the recurrence rules.
