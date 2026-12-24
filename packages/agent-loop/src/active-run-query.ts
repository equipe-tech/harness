import { lifecycleIndex } from './open-task-runs.ts'
import { insertedLifecycle } from './thread-event-filters.ts'

export const activeRunSql = `
  SELECT 1 FROM (
    SELECT payload FROM thread_events AS NEW INDEXED BY ${lifecycleIndex}
    WHERE thread_id = ?1 AND ${insertedLifecycle}
      AND CASE WHEN json_valid(payload) THEN
        json_extract(payload, '$._tag') IN ('InputAccepted', 'RunCancelled', 'RunEnded')
          OR json_extract(payload, '$.runId') IS NOT ?2
      ELSE 1 END
    ORDER BY sequence DESC LIMIT 1
  )
  WHERE json_extract(payload, '$._tag') = 'InputAccepted'
    AND json_extract(payload, '$.runId') = ?2
`
