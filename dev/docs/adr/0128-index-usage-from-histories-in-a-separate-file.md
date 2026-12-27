# ADR-0128: Index usage from histories in a separate file

**Date:** 2026-12-27

**Status:** Accepted

## Context

The Usage page showed only the quota windows of each account. The user also wants tokens and estimated cost by day, provider, model and project, for all work on the machine.

The thread history already records the tokens of every response. Claude Code and Codex keep their own transcripts under the home directory. Harness starts Claude without session persistence and calls Codex models directly, so its responses never appear in those transcripts. Reading every history on each page view would take many seconds.

## Decision

`UsageHistory` in the server keeps a derived index in `threads.sqlite.usage`, next to the thread database.

1. A page view starts one refresh when the last one is older than 15 seconds, and waits up to one second for it. A longer refresh continues in the background while the page shows its progress.
2. The refresh reads thread events after the last indexed sequence and transcript bytes after the last indexed offset. Each batch commits its records together with its position. Before it continues a transcript, the server hashes the bytes that it already read. If they changed, it reads the transcript again from its start.
3. A record keeps the time, session, project, model, speed and token counts of one response. It never keeps text from a conversation.
4. The browser sends the start of each period slot, so days follow its time zone.
5. Cost is an estimate at public API prices. The server downloads the LiteLLM price list at most once a day after a page view, and keeps the last list when a download fails. A model without a public price has no cost. The download runs beside the indexing, so tokens never wait for it.

## Invariants

- One response counts once, also after a repeated line, a resumed session, an archived transcript or a forked Codex session.
- Only the user can read or change the index file. The server refuses a link or a file with wider access.
- A report that starts during a refresh says that indexing continues, and reads one consistent state of the index.
- The server only reads transcripts. It never changes or deletes one.
- Deleting the index loses nothing that the histories still hold.
- The price request carries no usage data.

## Alternatives considered

- **Tables in the thread database.** Indexing would compete with the writer of running threads, and a derived index does not belong in its schema or its backups.
- **Read the histories on each view.** It repeats seconds of work for the same answer.
- **Prices in the source code.** They become wrong between releases.

## Consequences

The first view after an upgrade reads all histories and can take a while.

The thread history does not record the speed of each response. The index uses the speed of the thread when it reads the response, so a later speed change can misprice older responses that were not indexed yet.

Usage of a deleted thread or transcript stays in the index.

A subscription does not charge the estimated cost.

## References

- [ADR-0026](0026-project-meters-from-quota-observations-and-history.md) for quota windows.
- [Usage history](../../../apps/server/src/usage-history.ts) and its [tests](../../../apps/server/src/usage-history.test.ts).
- [LiteLLM price list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (MIT), read at run time.
