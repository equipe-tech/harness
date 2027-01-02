# ADR-0156: Search messages from the event log

**Date:** 2027-01-02

**Status:** Accepted

## Context

The command palette matched only the title, project and group of a thread. Users also look for text inside a conversation. T3 Code already solves this, so its search at [`4f198a3`](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) is the reference for matching, ranking, excerpts and limits.

T3 Code keeps one row per message and updates its search index on every message write. Harness has no message table. The event log holds the text, and the recall index of [ADR-0092](0092-persist-thread-search-cursors.md) covers only threads that someone searched. That ADR rejects an index that every append updates.

## Decision

Read the text from the event log with the filters that recall uses, and port the matching rules of T3 Code. No search writes to the database.

1. The [search](../../../packages/agent-loop/src/message-search.ts) reads accepted user messages and assistant text, newest thread first. One statement covers at most 8,192 event positions, so a reader is never held for the whole search. The server runs one search at a time at task priority, and a browser that changes its text cancels the previous one.
2. A [SQL filter](../../../packages/agent-loop/src/message-filter.ts) drops messages that cannot match. The [matcher](../../../packages/agent-loop/src/message-match.ts) then decides and grades each one. Query text only ever reaches SQL as a bound value.
3. The limits follow the reference: 200 characters of query, words of at least three characters or two in Chinese, Japanese and Korean, 2,000 candidates, 10,000 for a quoted phrase, and 50 threads in a reply. One thread can use at most 100 candidates, or all of them for a phrase.
4. Completed and snoozed threads take part. Archived threads, side chats, workers, removed projects and tool output do not, as in the reference.
5. A user message returns the sequence of its acceptance, because the timeline places it there.
6. The palette lists messages after every other group. Existing results keep their order. A thread that the title already matches appears again only for the exact phrase.
7. Opening a match [reveals its entry](../../../apps/web/src/workspace/message-reveal.ts), including one that is not mounted, sits in a collapsed run or lies in the folded part of a long message. A scroll, a key or a click by the user ends the reveal.
8. A server without the request returns no messages, and the palette keeps its title search.

## Alternatives considered

- **Search the recall index.** It misses every thread that nobody searched. Building it for all threads first would write for minutes on a large database. Its tokens also match whole words only, while the reference finds parts of words.
- **Add a second index as T3 Code does.** Every append would pay for it, and it would keep another copy of the text on the deletion path. ADR-0092 rejected both.

## Consequences

Search needs no migration, no backfill and no extra disk space, and a deleted event leaves the results at once. In return, a search for a rare word reads all messages and its time grows with the history. Common words stop at the candidate limit. If this becomes too slow, a message index needs a new decision that weighs the cost of each append.

Code that removes events from search must also apply to the filters in [`log-event-selection.ts`](../../../packages/agent-loop/src/log-event-selection.ts) or to this search.
