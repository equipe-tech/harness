# ADR-0130: Send one-way notices between threads

**Date:** 2026-12-28

**Status:** Accepted

**Amends:** the steering rules of [ADR-0012](0012-run-the-agent-loop-item-by-item.md), the yield of a cell in [ADR-0020](0020-run-cells-in-quickjs-workers.md), the resume rule of [ADR-0102](0102-stop-workers-and-resume-on-each-reply.md), the delivery rules of [ADR-0107](0107-coordinate-independent-threads-through-requests.md), the runs that receive coordination tools in [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md), and the consequences and item 6 of [ADR-0129](0129-wake-the-sender-of-a-thread-request.md)

## Context

The user asked one thread to have a coordinating thread tell every other thread to hold its heavy tests, because one phase had priority on the machine. Two gaps stopped this.

- A message to a thread that is working starts a run only after the current run ends. That is too late to hold a test that the thread is about to start.
- A run that another thread's request started has no coordination tools, so the coordinating thread could not pass the message on.

A request is also the wrong tool for a message that needs no answer. It takes one of the eight open requests, wakes the recipient, and wakes the sender again.

## Decision

A notice is a short text that one thread leaves for others. It is not input. It starts no run, has no outcome and wakes nobody.

### The tool

1. `send_notice({threads, text})` sends one text to 1 to 32 threads. The text has at most 2,000 characters, counted as the model reads it, so a line break or a quotation mark counts as two. A run can make at most eight calls. A refusal says what to do instead.
2. The result has one status for each thread: `queued`, `full`, `archived`, `unavailable` or `failed`. It says that queued means saved, not read. A thread holds at most 32 unread notices. A further one is not saved and gets `full`, which the server does not retry. The check runs under the same lock as the write. A repeated call for a saved notice still gets `queued`. A full backlog has fewer than 100,000 characters, which fits next to other context in the smallest supported window of 200,000 tokens.
3. A run that may coordinate has the tool. A run that the request of another thread started, or that continues such a run, gets only `send_notice`, `tools.threads` and `tools.thread_status`. Workers get none. The server checks this for every call, not only in the catalog. A run counts as continuing a requested run only if its Continue or background follow-up holds the optional field `InputQueued.mayNotify`. Only the server writes it, when every run that the input continues has exactly this scope. Without it, and without `mayCoordinate`, the run has no thread tools, because an unknown origin means no.
4. The access rules of a message apply: the switch is on, and the recipient is another coordinator thread of the project that is neither archived nor read-only.

### The events

5. `ThreadNoticeQueued` saves a notice in the history of the recipient. `ThreadNoticeRead` records that a run put it in a model request. The read event repeats the sender, the text and the time, so the note does not depend on an earlier event.
6. The notice ID is a hash of the sending thread, run, tool call and recipient. A repeated call finds the saved event and adds nothing.
7. The live owner of the recipient writes the event. Without an owner, the server writes it under the ownership of the recipient, as a cancellation does. The server handles one recipient at a time and never holds the locks of two threads. A recipient that is building a model request counts as busy. The server tries a busy recipient six times, 250 ms apart, and then reports `failed` for that thread only.

### When the model reads it

8. The loop records all unread notices as read when it builds a request, right after it accepts the input. A retry after a context overflow leaves them for the request after it. A notice therefore reaches the model in the next request of the open run, or in the first request of the next run.
9. A notice sets its own signal on the current step. It never sets the interrupt signal, which would cut the stream and cancel staged `ask` and `delegate` calls.
   - A streaming response continues to its end.
   - A cell yields when all of its running calls wait for a command. The command goes on. A patch or another call that works finishes first. A call that waits for the lock of such a command has not started, so it does not delay the yield.
   - The loop checks the signal again just before it calls the provider. If a notice arrived after the request was built, the loop builds the request again. The new request keeps the accepted input and the recovery state of the one that it replaces.
10. A run parked on workers continues to read a notice. Its workers go on, as after the reply of one worker.
11. A final response ends the run. A notice never extends a run, so the answer to a request stays the real one.
12. An idle thread, a thread that waits for the user, and a thread that waits for a command, a watch or an outcome are not woken. The next run or continuation reads the notice.
13. While collaboration between threads is off, no run reads a notice. Unread notices stay saved with the time they were sent, and a run reads them after the switch is on again. The transaction that records them as read checks the switch, so no change can fall between the check and the read. A parked run makes no request for notices that it cannot read. A notice that a run already read stays in its context, like a request that a run already accepted.

### The text

14. The note is one line. It names the sending thread by its ID, never by a title, and gives the time. The result of `send_notice` also holds only IDs. The timeline of the user shows the title that the browser already has. It says that the notice is not from the user, needs no reply and never authorizes an action that needs approval, and that it can ask the agent to hold, reorder or resume its own work and that of its workers.
15. The note holds the text as one quoted string with every line break escaped, and says that everything between the quotes is the notice. No line of a notice can therefore look like a turn or a note of Harness, also not in a history that Claude imports as labeled text. Harness cuts the text before it quotes it, so every kept part is a complete quoted string and no cut falls inside an escape or a surrogate pair. The marks for missing text, `[excerpt omitted]` and `[notice continues]`, stand outside the quotes. A later part that recall returns, alone, in a range or as a search result, starts with `Part of a notice:`. A search result starts at the beginning of the note or inside the text, never inside the heading. In a compacted history each notice names its sender and time, and the heading of the section holds the rules of item 14 and says that a hold still applies until a later notice lifts it. The limit of recall counts an escape in full. It does not count the label, the quotes and the marks, and a page holds at least one character. The text for older clients is quoted too, inside a code block, so an image or a link in it stays text.
16. The rules are in the tool description, the result and the note, because an existing thread keeps its system prompt. The base prompt adds that an agent follows a notice to hold, reorder or resume its own work unless it contradicts the user. A notice never authorizes an action that needs approval, such as to push, merge, deploy or publish.

## Invariants

- A notice that was reported as queued survives a restart and enters the context of the model once.
- A notice never counts as input. It does not change the authority of a run, take over a request, answer a question, count toward the limit of 32 requests, decide which run holds outcomes back, end a snooze or resume a quota pause. After a change of the provider account it does not count as the new input that releases earlier outcomes and requests.
- An unread notice does not change the status, the unread state or the alert of a thread, and it blocks neither completion nor archive.
- An unread notice survives every compaction in full. Of the read notices before the cut, the summary keeps the newest 16, each with at most 450 encoded characters, in at most half of its budget and after the first request and the requests that the thread often recalls. If they do not fit, the oldest leave first. Other run notes have their own limit. Recall still returns every notice in full.

## Alternatives considered

- **A new origin kind on `InputQueued`.** More than 30 projections and SQL filters read `InputQueued` and `InputAccepted`. Among them are the run authority, request binding, exclusive cancellation, completion, the quota pause and the background wait triggers. Each would need an exception, and a missed one would treat a notice as work. The compiler points to the exhaustive matches that a new tag needs, and every other reader ignores the tag.
- **Deliver a message into the running run.** The run would then hold two requests, and its answer would belong to both.
- **Use the interrupt path of a user message.** It cuts the response and cancels staged calls. A notice is not worth that loss.
- **Let requested runs send requests.** ADR-0129 rejects this, because the request would close with an interim answer.
- **A lease or a queue for the machine in the server.** It would need a definition of heavy work and a way to recover a lease that nobody releases.
- **Keep all 32 read notices in the summary.** At 900 characters each they need about 29,000 characters. The summary of the smallest supported window, 200,000 tokens, has about 16,000. Sixteen notices of 450 characters need about 7,700 and leave half for other work.

## Consequences

Queued does not mean read. An idle thread can start its next run long after a notice, so the note carries the time. A hold needs a second notice that lifts it, and nothing enforces a hold. A hold that is still active can leave the context when 16 newer notices were read before a compaction. A thread with a full backlog does not get that second notice until it has read the first ones.

A run that a cell keeps busy with other work reads the notice only when that work ends or the cell yields by itself.

A notice can cost a working thread one extra model request. A coordinator parked on workers pays one request for each batch of notices.

The event updates the time of the last activity, as the progress of a request does. Rules that complete inactive threads therefore wait longer.

The requested run now has one more tool than an ordinary run without coordination, so the tool list of a thread can change between runs. The provider session then starts again.

A background follow-up can hold work of a requested run and work of a run without any scope, because ADR-0129 separates only work that may coordinate. Such a mixed follow-up has no notice tools. The same applies to a Continue or a follow-up that a build without `mayNotify` saved.

Clients announce notices with their own header, `x-harness-thread-notices: 1`, beside `x-harness-thread-requests: 1`. A new client therefore keeps its request support on an older server. The server gives a client without the new header each notice as attributed text and leaves the new events out of its event stream.

An older build cannot decode a history that holds one of the new events, so that thread does not open. Every other thread works. It ignores `mayNotify` and opens a history that holds only this field. This is the boundary that ADR-0107 set for thread requests, and the [runbook](../runbooks/roll-back-before-thread-requests.md) covers both.

## References

- Events and projection: [`thread-notices.ts`](../../../packages/agent-loop/src/thread-notices.ts) and [`operational-state.ts`](../../../packages/agent-loop/src/operational-state.ts)
- Sending: [`thread-notices.ts`](../../../apps/server/src/thread-notices.ts) and [`thread-cancellation.ts`](../../../apps/server/src/thread-cancellation.ts)
- Tests: [the case of the user](../../../apps/server/src/thread-notices.test.ts), [delivery](../../../apps/server/src/thread-notice-delivery.test.ts), [senders and limits](../../../apps/server/src/thread-notice-senders.test.ts), [continued runs](../../../apps/server/src/thread-notice-lineage.test.ts) and [the loop](../../../packages/agent-loop/src/agent-loop-notices.test.ts)
