# ADR-0101: Read active thread activity from history

**Date:** 2026-12-23

**Status:** Accepted

**Amends:** The workspace activity projection in [ADR-0099](0099-derive-the-workspace-cursor-from-the-journal.md).

## Context

A workspace list already resolves active threads from history. Updating their projected timestamp on every tool event changes a SQLite page that the list does not use. The update also drives the change journal. Removing it outright would hide commits from other connections.

## Decision

Keep the workspace update and its journal trigger in the event transaction. For an active thread, leave the projected sequence and time unchanged on ordinary inserts. SQLite can avoid rewriting the unchanged page. The list uses the recorded time at the greatest event sequence, not the greatest timestamp. Settled threads still need only their projected row.

A lifecycle insert compares its sequence with both the projected boundary and the actual history tail. A late terminal event must not settle a thread across a newer ordinary event. History edits and deletes still force resolution from history.

## Rollout

The [schema migration](../../../packages/agent-loop/src/event-schema.ts) installs versioned partial indexes and replaces the dependent triggers in one transaction. It preserves complete projections and rebuilds incomplete ones. The server starts a new journal epoch when the schema cookie changes. No event payloads or receipts change.

Earlier releases can recreate their own indexes and projections on open. Switch versions between server runs. A database opened by both versions can retain both index sets and compatible older triggers.

## Alternatives considered

- Skip journal entries until a run ends. This would hide intermediate activity and break cursor replay.
- Resolve all activity from history. This would add a lookup for each settled thread.
- Project asynchronously. Readers would need a separate progress cursor and a recovery path.

## Consequences

A client that changes history must use `UPDATE` or `DELETE`. `INSERT OR REPLACE` runs no delete trigger in SQLite and can leave the projections stale. Harness never uses it on `thread_events`.

Only lifecycle processing needs the additional tail check. An active projection is not an activity clock. External commits still advance the journal. Rollbacks publish nothing.

## References

- [Workspace state](../../../packages/agent-loop/src/thread-workspace-state.ts)
- [Active workspace summaries](../../../apps/server/src/workspace-snapshot.ts)
- [Projection tests](../../../packages/agent-loop/src/thread-workspace-state.test.ts)
