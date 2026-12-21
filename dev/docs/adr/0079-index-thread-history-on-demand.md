# ADR-0079: Index thread history on demand

**Date:** 2026-12-19

**Status:** Accepted in part. Items 3 and 4 superseded by [ADR-0092](0092-persist-thread-search-cursors.md). Item 5 superseded by [ADR-0093](0093-scope-memory-to-the-project.md).

**Amends:** Items 6 and 13 of [ADR-0013](0013-compact-the-history-without-a-model-request.md).

## Context

A compacted request may omit a decision, a subsequent correction or the tool result that supports it. The event log keeps the sources. A keyword scan ranks distinct matches equally and has to visit the full history on every lookup. A project can have independent conversations in several worktrees. A search across all of them would mix decisions and expose unrelated messages.

## Decision

Keep stored events authoritative. Let the model look up a topic, search a filtered log or open a source event. Give a run access to another thread through an explicit user reference.

1. The [summary compiler](../../../packages/agent-loop/src/history-summary.ts) can reserve up to a quarter of its existing budget for requests about frequently consulted topics. It considers the last 32 completed recall calls since the prior cut boundary. It selects at most three literal topics used in two or more distinct runs, ordered by run count and then recency. Within the portion being compacted it groups the latest matching human input with up to two following human messages, as in a topic lookup. A group receives priority only when all its members are available as new request excerpts and fit together. When space is tight, the summary can preview neighboring excerpts at 160 or 80 characters with an omission marker. It preserves the direct match, the stored excerpts and the original events. Each cut recomputes this preference. A later match replaces the previous candidate. A shared excerpt consumes space once. A direct match can replace its shorter preview when the added text fits. The first request takes precedence when it fits.
2. [Topic retrieval](../../../packages/agent-loop/src/topic-recall.ts) interleaves matching human messages and tool results by source sequence. Two following human messages can carry corrections without repeating the name. The overview identifies neighbors and clipped text. The caller can open a full event or follow the cursor through an omitted interval in full pages at the same history boundary. Every page marks neighboring messages.
3. The [log projection](../../../packages/agent-loop/src/thread-log.ts) selects human input, assistant text or tool results by source and inclusive sequence bounds. Without search terms it returns counts and recent excerpts. With terms it uses SQLite FTS5 with BM25 ranking and a more recent sequence first on ties. Model input supplies literal words and typed filters. The implementation owns all SQL. The [saved log reader](../../../packages/agent-loop/src/saved-thread-log.ts) applies source and sequence filters in SQLite for filtered local logs and all referenced logs. It allows 16,384 candidate events and 49,152 rows in total, including later input acceptances and earlier tool calls needed to interpret those events. SQLite checks the cumulative 32 MiB payload limit before returning each batch for decoding. The caller can narrow the range if either limit is exceeded.
4. The [server database](../../../packages/agent-loop/src/thread-database.ts) owns one lazy in-memory SQLite connection for search. Each thread has its own FTS table, term statistics and ordered row texts. Only ranked lookups acquire the connection permit. An unchanged prefix permits an append. Any other change replaces the table. The [index](../../../packages/agent-loop/src/thread-log-index.ts) evicts the least recently used projections above 64 threads or 8,388,608 UTF-16 code units in total. An individual projection also has a limit of 16,384 records. SQLite has a separate 16 MiB page budget. If another table occupies needed pages, retry once on a fresh connection. A projection that cannot fit requires a narrower range or a different search.
5. The web client copies a reference as `[[thread:ID]]`. The [runtime](../../../packages/thread-runtime/src/thread-references.ts) checks the accepted human message in the calling run, checks the project of both threads and reads the source in one transaction. The model receives lookup instructions on the referencing message only for that run. Only distinct coordinator threads in the same project qualify. Removed projects do not qualify. A missing, unauthorized or unavailable reference produces the same error. Only accepted human text and answers enter the referenced log. Check the reference again for every search and every event read.

## Alternatives considered

- **Index every event on write.** This adds persistent storage and write work even for threads that never use ranked search.
- **Let the model write SQL.** The typed interface limits the visible sources and keeps storage details out of tool requests.
- **Publish a shared summary across projects.** Independent runs can disagree. Each lookup needs an explicit scope and attributable evidence.

## Consequences

The first ranked search builds its projection. Other requests can reuse it until a conflicting projection, eviction or restart. The page budget bounds SQLite storage only. The process also holds event history, projection text and temporary results.

The reference expires with the run. Evidence already returned can remain in the calling thread and reach its provider. This restriction applies to recall. Local tools retain the operating system permissions described in [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md).

## Amendment on 2026-12-21

[ADR-0092](0092-persist-thread-search-cursors.md) keeps on-demand indexing and thread-local ranking. It persists search positions and postings across restarts, expands the typed filters and bounds reuse of broad local projections. The original events continue to supply the excerpts.

[ADR-0093](0093-scope-memory-to-the-project.md) preserves explicit references as the private default. It excludes archived sources and adds revocable project history access, a separate worker permission and user-approved notes.

## References

- [Tardigrade log library](https://github.com/clavia-labs/tardigrade/blob/593ca911a6e5f136e07e0fd1237e6898dcbfd7d2/packages/libraries/src/log/index.ts)
- [Clavia memory benchmark runners](https://github.com/clavia-labs/agent-memory-benchmarks/tree/69d7a69018ba955dbdb06103ea4edf31445393f8)

2026-12-21 - [ADR-0095](0095-isolate-experimental-context-policies.md) adds correction and decision wording to the priorities in item 1. A search signal never saves a note. The user approves notes through [memory settings](0093-scope-memory-to-the-project.md).
