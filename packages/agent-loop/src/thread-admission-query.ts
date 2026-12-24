import type { Database } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Schema } from 'effect'

import { serializeSqlError } from './database-protocol.ts'
import type {
  SavedThreadRow,
  ThreadAdmissionRead,
  ThreadAdmissionResult,
  ThreadAdmissionRows,
} from './database-protocol.ts'
import { readSchemaVersion } from './database-schema-version.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { latestWorkspaceChange } from './workspace-change-journal.ts'

const coverageSql = `
  SELECT epoch, ${latestWorkspaceChange} AS sequence FROM workspace_change_cursor
  WHERE singleton = 1 AND sources = ?1 AND schema_cookie = ?2
`

export const savedThreadSql = `
  SELECT cwd, system_prompt AS systemPrompt, model, thinking, speed, account, coordinator,
    project, archived_at AS archivedAt
  FROM threads WHERE id = ?1
`

const receiptSql = `
  SELECT sequence, json_extract(payload, '$._tag') AS tag
  FROM thread_events INDEXED BY thread_events_input_receipt
  WHERE thread_id = ?1
    AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('InputQueued', 'QuestionAnswered') END
    AND json_extract(payload, '$.inputId') = json_extract(?2, '$')
  ORDER BY sequence LIMIT 1
`

const settledReceiptSql = `
  SELECT sequence, payload, output_zstd, recorded_at AS recordedAt FROM thread_events
  WHERE thread_id = ?1 AND sequence IN (?2, CASE ?3
    WHEN 'QuestionAnswered' THEN (
      SELECT ?2 + 1 WHERE ?2 + 1 = (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ?1)
    )
    ELSE (
      SELECT sequence FROM thread_events
      WHERE thread_id = ?1 AND sequence > ?2
        AND json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
        AND json_extract(payload, '$.inputId') = json_extract(?4, '$')
      ORDER BY sequence LIMIT 1
    )
  END) ORDER BY sequence
`

const historyTail = (schema: string) => `
  SELECT sequence, recorded_at AS recordedAt,
    CASE WHEN sequence > ?1 THEN payload END AS payload,
    CASE WHEN sequence > ?1 THEN output_zstd END AS output_zstd,
    COALESCE(
      (SELECT revision FROM thread_history_revisions WHERE thread_id = ?2), 0
    ) AS revision,
    ${schema} AS schema
  FROM thread_events WHERE thread_id = ?2 AND sequence >= ?1
  ORDER BY sequence
`

export const historyTailSql = historyTail('(SELECT schema_version FROM pragma_schema_version)')

const admittedTailSql = historyTail('?3')

const untitledSql = `
  SELECT COALESCE((
    SELECT sequence FROM thread_events WHERE thread_id = ?1
      AND json_extract(CASE WHEN json_valid(payload) THEN payload END, '$._tag') = 'InputAccepted'
    ORDER BY sequence LIMIT 1
  ), 0) AS firstAccepted
  FROM threads WHERE id = ?1 AND title IS NULL AND coordinator IS NULL
`

const scheduledSql = 'SELECT 1 FROM thread_quota_resumes WHERE thread_id = ?1'

const isCheckpoint = Schema.is(WorkspaceCheckpoint)

const savedReceipt = (db: Database, threadId: ThreadId, inputId: string) => {
  const receipt = db
    .query<{ readonly sequence: number; readonly tag: string }, [string, string]>(receiptSql)
    .get(threadId, inputId)

  return receipt
    ? db
        .query<SavedRow, [string, number, string, string]>(settledReceiptSql)
        .all(threadId, receipt.sequence, receipt.tag, inputId)
    : []
}

const readRows = (
  db: Database,
  { sources, schema, threadId, receipt, after, titles, quota }: ThreadAdmissionRead,
): ThreadAdmissionRows | undefined => {
  if (
    readSchemaVersion(db) !== schema ||
    !isCheckpoint(db.query(coverageSql).get(sources, schema))
  ) {
    return undefined
  }

  const untitled = titles
    ? db.query<{ readonly firstAccepted: number }, [string]>(untitledSql).get(threadId)
    : undefined

  return {
    thread: db.query<SavedThreadRow, [string]>(savedThreadSql).get(threadId) ?? undefined,
    receipt: receipt === undefined ? [] : savedReceipt(db, threadId, receipt),
    tail:
      after === undefined
        ? undefined
        : db
            .query<SavedRow, [number, string, number]>(admittedTailSql)
            .all(after, threadId, schema),
    untitledFrom: untitled && untitled.firstAccepted,
    scheduled: quota === true && db.query(scheduledSql).get(threadId) !== null,
  }
}

export const readThreadAdmission = (
  db: Database,
  request: ThreadAdmissionRead,
): ThreadAdmissionResult => {
  db.query('BEGIN').run()

  try {
    const rows = readRows(db, request)

    return rows ? { _tag: 'Admitted', rows } : { _tag: 'Stale' }
  } catch (error) {
    return { _tag: 'Rejected', error: serializeSqlError(error, 'execute') }
  } finally {
    if (db.inTransaction) {
      db.query('COMMIT').run()
    }
  }
}
