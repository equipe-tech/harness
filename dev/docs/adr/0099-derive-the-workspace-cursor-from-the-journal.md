# ADR-0099: Derive the workspace cursor from the change journal

**Date:** 2026-12-22

**Status:** Accepted

## Context

Every saved event updates the workspace state of its thread, because the list shows the time of the last activity. Triggers then recorded that one change three times: a journal row, the last sequence in a singleton and a workspace counter in another singleton. SQLite writes whole pages, so each commit wrote one page per table. Once the journal was full, each commit also rewrote its oldest page to remove one row.

The journal row already carries the sequence. The workspace counter had the same sources as the journal and changed at the same time.

## Decision

The [change journal](../../../packages/agent-loop/src/workspace-change-journal.ts) owns the workspace sequence and the version of the workspace projection.

1. The cursor joins the stored epoch with the highest sequence in the journal. An ordinary change writes only a journal row.
2. The [workspace stamp](../../../packages/agent-loop/src/projection-revisions.ts) uses the schema version, epoch and sequence. The task counter stays separate because its sources differ.
3. The journal removes expired rows when the sequence reaches a multiple of 256. Between removals it can hold up to 4,351 rows. Replay still accepts at most 4,096 changes.
4. Removing the newest row or moving any row to another sequence changes the epoch. A reused sequence therefore never matches an earlier cursor.

## Invariants

- The journal row commits or rolls back with the source change, including changes from external connections.
- A missing row, a foreign epoch or incomplete trigger coverage requires a full snapshot.
- Event commits, their receipts and the SQLite `synchronous` setting do not change.

## Rollout

The first open by the server replaces the journal, removes the workspace counter triggers and starts a new epoch in one transaction. Connected clients then receive one full snapshot. Events and the workspace state are not rewritten.

An older version finds unknown journal definitions when it opens the database. It rebuilds its own journal and counter triggers with a new epoch. The unused `workspace` column stays in `thread_projection_revisions` because that version writes it. Upgrading again repeats the migration.

## Alternatives considered

- **Batch or delay event commits.** A receipt could precede durable storage.
- **Skip the journal row when a thread changes twice in a row.** The sequence would not advance and a reader could miss the second change.
- **Stop storing the last activity in the workspace state.** This removes one more page per commit. Every list read would look up the last event of each thread, and lifecycle projection would need another source for the last sequence.
- **Merge both singletons into one row.** This still writes one redundant page per commit.

## Consequences

An ordinary source change no longer updates either singleton. It still updates the workspace state and adds a journal row. The number of pages in a commit depends on its events, page splits and the removal of expired rows. That removal is a small burst every 256 changes.

The [regression test](../../../packages/agent-loop/src/workspace-change-journal.test.ts) covers one case: four commits of one small event each, with a full journal and no removal of expired rows. Together they write 12 WAL frames.

2026-12-24: Each source now has one trigger for updates that keep its key and another for updates that change it. The single trigger wrote the previous key with `INSERT ... SELECT`, and SQLite opened a temporary table for it on every event. The journal rows and their order do not change. The first open replaces the triggers and starts a new epoch, as in the rollout above. An older version leaves the extra trigger in place, so a change of key can add repeated rows to its journal.
