# ADR-0115: Repeat the live Claude prefix when a new process imports the history

**Date:** 2026-12-25

**Status:** Accepted

**Amends:** The 2026-12-10 note of [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) on the cache cost of an import.

## Context

[ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md) makes provider sessions disposable, so the Claude provider often imports the committed history into a new CLI process. It does so after a worker reply, after an answer to a question, after a retry, and when the pool evicts an idle process.

The CLI attaches context of its own to the prompt that launches a process: a reminder with the account email, and the date. An import holds the earlier prompts, so the CLI attached both to the last prompt instead. The first message of the import then differed from the first message of the live process, and nothing after the system prompt came from the cache.

The local history from 2026-12-06 to 2026-12-25 held 13,459 Claude responses with 2,850 million prompt tokens and a 95.8% cache share. Within the one-hour cache lifetime, new processes on the same model rewrote about 35.5 million tokens that were already cached, 30% of all cache writes. A request after a worker reply missed the cache in 50 of 53 cases.

On Claude Code 2.1.358 against the live API, an import before this decision read only the system prompt and tools from the cache. An import that repeated the reminder and left out the date read the whole previous prompt except its last two tokens, and it kept the earlier thinking.

## Decision

An import repeats the messages that the replaced process sent.

1. The provider launches the CLI with `CLAUDE_CODE_DISABLE_CURRENT_DATE`. The system prompt of a new thread states the date on which the thread started, for every provider. A worker states its own start date after the prompt of its coordinator.
2. The session pool records, for each thread, the account and the history length of every process launch. It keeps the 128 most recently launched threads in memory. A record applies only to the same account and to a history that extends the recorded one, so a compaction or an edit clears it.
3. When an import reaches a response that followed a recorded launch, [`account-reminder.ts`](../../../packages/provider-claude/src/account-reminder.ts) adds the reminder to the prompt before that response, in the position and form that the CLI uses. The CLI still adds the reminder to the new last prompt. The provider first asks the new process for its account, and leaves the reminder out if the email differs.
4. A run note, with or without a user message, continues a live process. Before, only an approved memory note did.

## Alternatives considered

- **Resume the transcript of the CLI.** T3 Code resumes sessions this way. The CLI would own the exact bytes, but a second copy of each conversation would live outside the thread history, and an interrupted tool call would leave entries that the history does not have.
- **Turn the reminder off.** Claude Code 2.1.358 offers no setting for it. An empty `CLAUDE_CODE_USER_EMAIL` and `CLAUDE_CODE_DISABLE_ATTACHMENTS` did not remove it.
- **Keep the process during every wait.** It would cover worker replies and questions, but not retries, evictions, or a request that another process continues. [ADR-0023](0023-park-runs-for-user-questions.md) releases the process on purpose.
- **Store the launches in the thread history.** They would survive a server restart, at the cost of a provider detail in every history.

## Consequences

Replacing a process within the cache lifetime costs a cache read instead of a cache write of the whole prompt, as long as the pool still holds the launch record of the thread and the record applies.
The pool drops the record of a thread after 128 other threads launch a process. The next import of that thread rewrites the cache, even without a restart or a compaction.
The provider repeats text that belongs to the CLI. If a CLI version changes that text, imports rewrite the cache again but stay correct. The import parity probe detects the change.
A server restart forgets the launches, so the first import of each thread after it rewrites the cache.
A thread created before this decision no longer states the date to Claude. The model can still read it with a command.
A compaction still rewrites the retained tail, which [ADR-0053](0053-cap-the-compaction-window.md) sizes.

## References

- [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) and [ADR-0056](0056-resume-the-coordinator-on-worker-questions.md) release the coordinator while a worker runs.
- [Import parity probe](../../../packages/provider-claude/scripts/import-parity-probe.ts) and [reminder tests](../../../packages/provider-claude/src/account-reminder.test.ts).
- T3 Code session resume: [`ClaudeAdapter.ts` at `94429af8`](https://github.com/pingdotgg/t3code/blob/94429af8/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts).
