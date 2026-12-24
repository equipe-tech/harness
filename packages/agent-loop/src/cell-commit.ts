import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { CellWrites, mergeCellValues } from './cell-values.ts'
import type { CellValues } from './cell-values.ts'
import { eventTagCases } from './thread-event-filters.ts'

export type CellEnd = Extract<ThreadEventData, { _tag: 'CellEnded' }>

export type CellCompletion = CellEnd & { readonly status: 'Completed' }

export const CellCommit = Schema.TaggedStruct('Commit', {
  writes: CellWrites,
  stop: Schema.instanceOf(SharedArrayBuffer).check(
    Schema.makeFilter((buffer) => buffer.byteLength === Int32Array.BYTES_PER_ELEMENT),
  ),
})

export const cellLifecycle = `
  CASE WHEN json_valid(payload) THEN
    CASE json_extract(payload, '$._tag') ${eventTagCases(['CellStarted', 'CellEnded', 'RunCancelled', 'RunEnded'])} ELSE 0 END
  END
`

export const cellLifecycleSql = `
  SELECT json_extract(payload, '$._tag') AS tag FROM thread_events INDEXED BY thread_events_cell_lifecycle_by_tag
  WHERE thread_id = ? AND ${cellLifecycle}
    AND json_extract(payload, '$.runId') = ?
    AND COALESCE(json_extract(payload, '$.cellId'), '') IN ('', ?)
`

export const updateCellValuesSql = `
  INSERT INTO thread_cell_values (thread_id, entries) VALUES (?, ?)
  ON CONFLICT(thread_id) DO UPDATE SET entries = excluded.entries
  RETURNING thread_id
`

export const cellRunState = (events: ReadonlyArray<{ readonly tag: string }>) => {
  if (
    !events.some(({ tag }) => tag === 'CellStarted') ||
    events.some(({ tag }) => tag === 'CellEnded')
  ) {
    return 'Inactive'
  }

  return events.some(({ tag }) => tag === 'RunCancelled' || tag === 'RunEnded')
    ? 'Stopped'
    : 'Active'
}

export const planCellCommit = (
  completion: CellCompletion,
  state: 'Active' | 'Stopped',
  current: CellValues,
  writes: CellWrites,
  stop: SharedArrayBuffer,
) => {
  const merged = writes.length === 0 ? current : mergeCellValues(current, writes)

  if (state === 'Stopped' || Atomics.load(new Int32Array(stop), 0) !== 0) {
    const { checkpoint: _discard, ...cancelled } = completion

    return { event: { ...cancelled, status: 'Interrupted' as const } }
  }

  if (!merged) {
    return { event: { ...completion, status: 'Failed' as const } }
  }

  return writes.length === 0
    ? { event: completion }
    : { event: completion, entries: JSON.stringify(merged) }
}
