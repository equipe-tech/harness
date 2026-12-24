# ADR-0106: Admit a reply under the thread lock

**Date:** 2026-12-24

**Status:** Proposed

## Context

A reply used to read the thread and its receipt, decide, and then wait for the thread lock. Under the lock the attempt read the thread again, because an archive, a settings change or another process could have committed in between. On an idle thread both reads return the same rows, and the reply pays for two rounds with a reader worker before its first event.

## Decision

A reply on an idle thread takes its turn and the thread lock first. It asks one reader for everything in one request, decides, and hands the lock and the rows to the attempt. Every other case keeps the earlier path.

### The common path

1. The reply takes one of the 64 submission permits.
2. It claims the thread without waiting. A [claim](../../../apps/server/src/thread-claims.ts) is the only [owner turn](../../../apps/server/src/owner-turns.ts) of the thread in this process and its lock file.
3. One [admission request](../../../packages/agent-loop/src/thread-admission-query.ts) reads, in one read transaction, the schema coverage, the saved thread, the receipt of the input and the events after the cached history. When the server needs them, it also reads the first accepted input of an untitled thread and the quota schedule.
4. Meanwhile the server inspects the directory that it remembers for the thread.
5. The server decides from these rows. A worker thread, a changed request or a missing thread is refused. A finished input returns its receipt.
6. Otherwise the attempt starts with the claim, the rows and the inspection. It does not read the thread row again, and its first history read uses the admitted events once. A command such as cancel discards them first.

### The earlier path

The server reads the thread and the receipt without the lock, decides, waits for the turn and the lock, and reads again under it. This path serves:

- A database without the server's workers.
- A thread that has an attempt, a held pause or another owner turn in this server.
- A moment without an idle reader. The reply then waits for a reader without holding the lock.
- A lock file that does not exist yet, belongs to another holder or cannot use a [retained connection](0103-retain-lock-connections.md).
- An event schema that is not verified or changed before the read. The claim ends first, and opening the store repairs the schema.
- An archived thread. The claim ends, the server restores the thread, and the reply starts again.
- Input that is not a client reply: the first input of a new thread, worker calls, background results and a continuation with another model.

### Releasing the claim

| Exit | Release |
| --- | --- |
| Refusal, replay, read failure, archived thread or fallback | When the decision ends |
| The client leaves during the read | After the reader replies |
| The same or another input started in this server during the read | Before the reply joins that attempt or answers `Busy` |
| The attempt starts | When the attempt ends, including a held pause |
| The server closes before the attempt runs | When its fiber ends |
| The process dies | By the operating system |

A release runs once. A second call cannot free the lock or the turn of the next owner. After the handover the client can leave without stopping the run.

### Order against other work

A claim that is still deciding does not answer `Busy` to other lock requests in the same server. They wait for the decision. If an attempt starts, they find the lock busy. Otherwise they take it.

- **Archive and settings** take the thread lock. Each commits before the claim, and the read sees it, or waits for the decision.
- **Project removal** takes no thread lock and is refused while a run is open. After every reply that starts a run, the server lists the project again if it was removed before that.
- **Quota schedules.** The read answers whether a schedule exists. If this server has begun to save one for the thread, the attempt reads the schedules again. A thread with an attempt refuses a new schedule.
- **Other processes** use the same lock file. A writer that ignores the lock is detected by the cursor of [ADR-0105](0105-stage-run-events-between-barriers.md).

### The directory

The inspection resolves the real path and checks that it is a directory. It starts early because it does not depend on the rows and can overlap the read. The server remembers the directories of the 128 threads that ran most recently.

The early result counts only if the saved thread still names that directory. Otherwise the server inspects the saved one. If a branch switch began or ended since the inspection started, the server resolves the path and checks it again. It then reserves the checkout against switches. The attempt waits for this check before it writes an event. If the preparation of the attempt also fails, the result of this check is reported first.

## Invariants

- The rows that decide a claimed reply are read under the lock that its run keeps.
- A reply claims a thread only when a reader is idle, and it never waits for the turn or the lock of a claim.
- Every claim ends with its decision or with its attempt.
- An early inspection never replaces the check of the saved directory.

## Alternatives considered

- **Keep the first read and skip the second.** An archive or a settings change between them would be lost.
- **Wait for the lock before the only read.** A reply that only needs its receipt would wait for the run that owns the thread.
- **Claim while the readers are busy.** The lock would be held for the length of the queue, and archive and settings would wait with it.
- **Trust the remembered directory.** The thread can move, and the directory can disappear between runs.

## Consequences

A reply on an idle thread usually sends one read request before its first event. A replay also holds the lock for a moment, so another process can see the thread as busy.

There are two paths to the same decision. Both use the same rules, and the tests cover the fallbacks.

## References

- [Submission](../../../apps/server/src/thread-submission.ts), [admission](../../../apps/server/src/thread-admission.ts) and [execution](../../../apps/server/src/thread-execution.ts)
- [Grouped admission reads](../../../packages/agent-loop/src/queued-thread-admission.ts) and [the admitted events](../../../packages/agent-loop/src/thread-admission.ts)
- [Thread locks](../../../packages/thread-runtime/src/thread-locks.ts)
- [Checkout access](../../../apps/server/src/checkout-access.ts), [remembered directories](../../../apps/server/src/recent-directories.ts) and [thread environment](../../../apps/server/src/thread-environment.ts)
- Tests of [claims](../../../apps/server/src/thread-claims.test.ts), [turns](../../../apps/server/src/owner-turns.test.ts), [admission](../../../apps/server/src/thread-admission.test.ts) and [directories](../../../apps/server/src/checkout-access.test.ts)
