# ADR-0092: Persist thread search cursors

**Date:** 2026-12-21

**Status:** Accepted. The amendment of 2026-12-24 replaces item 5 and the ranking of local searches in items 4 and 6.

**Supersedes:** Items 3 and 4 of [ADR-0079](0079-index-thread-history-on-demand.md).

## Context

A search for one filename should survive a restart without replaying every message and tool outcome. Many threads never need ranked search. A frequent word can match almost every message. Reading and indexing all those hits for each new query can cost more than scanning the thread. Sharing a ranking table between independent threads would let unrelated text affect results.

## Decision

Build a disposable, contentless SQLite FTS5 index when a ranked search needs it. Use that index to locate candidate sequences. Read the evidence from the event log and rank it within the permitted thread.

1. The [log projection](../../../packages/agent-loop/src/thread-log.ts) recognizes accepted human input, answers, assistant text and tool receipts. It excludes continuations and recall echoes. Sequence and time intervals are inclusive. A file filter and an operation must match the same declared file. A related event must be visible and belong to the same run. English and Portuguese wording can locate a possible correction, decision or reason. These hints apply only to human and assistant text.
2. The [index builder](../../../packages/agent-loop/src/search-cursor.ts) reads up to 512 new events at a time. It resolves delayed input acceptances and tool metadata across page boundaries. A transaction publishes positions, receipt links, filter values, checksums, postings and the last covered sequence together. A competing publication changes the cursor and forces a fresh read. A plain append only extends the index on the next ranked lookup.
3. The cursor binds the thread, format, history revision, schema, sequence and record count. A replacement, deletion, missing posting count or inconsistent candidate invalidates the projection. The reader can rebuild it or fall back to a bounded log read. No cursor changes an event, a run checkpoint or a compaction boundary.
4. The [reader](../../../packages/agent-loop/src/saved-search.ts) constructs a literal OR expression of up to 16 words. A scope term reduces the posting list. A separate exact thread predicate and the access check determine which records can be read. Counts cover the filtered sources before the text match. A search normally reopens the candidate events and checks their projected text and metadata against their stored checksums. The ranking corpus consists of those eligible matches.
5. For an unfiltered local lookup with over 256 matches, rank the entire bounded thread when it fits and has no shortened tool previews. Retain only the sequence, time, label and text needed for ranking under the current cursor. Each reuse requires a matching cursor in a new read transaction. Changing a filter or sharing a thread cannot reuse that projection.
6. The [ranker](../../../packages/agent-loop/src/thread-log-index.ts) uses BM25 and newer sequences first on ties. It shares the 16 MiB SQLite page budget across at most 64 thread tables. Retained text totals at most 8,388,608 UTF-16 code units. Whole-thread projections retain at most 65,536 records in aggregate. An individual projection still allows 16,384 records. The [reader](../../../packages/agent-loop/src/saved-thread-log.ts) checks its 32 MiB payload and 49,152 row budgets before decoding. Retained outputs have a [separate expansion budget](0091-retain-tool-output-with-its-event.md). A listing without a search reads previews and expands nothing. Matches above the text budget ask for a narrower interval and leave the index in place.

## Alternatives considered

- **Update every search index on append.** This makes the normal write path pay for unread indexes.
- **Use global term statistics.** Other threads would influence the order of a thread's hits.
- **Store another copy of each message for snippets.** That would increase disk use and put another copy of sensitive text on the deletion path.

## Consequences

The first ranked search adds CPU, database pages and WAL traffic. Later selective lookups read fewer events. Whole-thread and candidate-only ranking can produce different orders. SQLite retains searchable tokens and filter metadata even with contentless FTS. Protect the index like the underlying database. The [schema](../../../packages/agent-loop/src/search-schema.ts) removes postings with their records and invalidates state on edits and deletion. An ordinary count or recent listing needs no index build.

## Amendment on 2026-12-24

A broad search in a long thread decoded every match on the server's main thread. It failed when the matches exceeded the text budget. The first index stored which columns contain a word, without how often. SQLite's `bm25` then gives every row the same score, so that index could not rank.

1. The index stores word positions. Each record keeps its word and character counts, and the cursor records whether the thread has shortened tool previews. The format change discards earlier indexes when the database opens. The next ranked lookup in a thread rebuilds its index.
2. For a search without a thread reference, the [ranking query](../../../packages/agent-loop/src/saved-ranking.ts) runs in the database worker. It applies the BM25 formula of FTS5 with the record count, average length and word frequency of one thread. The built-in `bm25` on the shared table would mix in other threads. Newer sequences still come first on ties.
3. The statistics keep their earlier scope. A search over 256 matches with no filter uses the whole thread when it has no shortened previews and fits the text and record budgets. A word that SQLite splits into several tokens uses every record the filters select, within the same budgets. Other searches use the matches.
4. The reader loads only the returned events and their receipt links. It compares each one with its stored locator and checksum before building the excerpt. A mismatch discards the index and rebuilds it. So does an event that lacks the words its saved entry claims. A lookup tries three times and then reads the log. A damaged record outside the returned events is found when a search returns it.
5. A referenced thread keeps the earlier path. Its permitted text can omit attachment names and mentions that the index contains, so its matches are resolved, reduced to the permitted text and ranked in memory. A record whose permitted text no longer matches is dropped first, so hidden text cannot change the order, the excerpts or whether more results exist. A search with a word of several tokens reads the permitted log instead of the index. The eligibility counts of other full-access searches still come from the indexed records. They include a message whose only content is an attachment, although its name stays hidden.
6. Ranking queries on one database run one at a time. A ranking query can occupy a reader for more than a second, and the server has two. Another ranked search waits before it takes a reader, so thread reads keep the other one. The limit delays a search and never changes its result.
7. The excerpt tables of one thread can hold several result pages, within the limits of the original item 6. A page is reused only when its text is identical.
8. The FTS5 `snippet` function rescans every use of the search words for each use, so its time grows with their square. A returned record with over 512 uses never reaches it whole. The same applies when uses times characters pass 200 million, because `snippet` also scans sentence starts. The [count](../../../packages/agent-loop/src/word-uses.ts) stops at the limit: first over the whole index, and only if that passes, over each returned record alone. It counts the first term of each word, so it can be too high but never too low. The count writes nothing to the size-limited index: its term table is temporary, and the search words are split in a database that lasts one search. A record over a limit is split into [passages](../../../packages/agent-loop/src/dense-excerpt.ts) of one fixed size, and `snippet` only ever sees a passage with the text around it: at most 396 characters. The excerpt therefore fits the 400-character preview uncut. Passages are ordered by the number of search words they hold. Of the first four, the excerpt that shows the most words wins, so a later passage with the same words closer together can be missed. A match must also hold in the text around its passage without the partial words at both edges, and at most 64 passages are tried. Words are searched by their first 32 letters, after any leading marks. If no passage holds a match, one second pass shortens long gaps between words. If that finds nothing, the excerpt is the start of the record. Such an excerpt shows text from the record but can differ from the one `snippet` would pick in the whole text.

Positions make the index larger and let a reader reconstruct normalized text from it. It remains subject to secure deletion with its records. Reading the positions of a word visits the entries of all indexed threads, so a common word costs more as more threads are searched.
