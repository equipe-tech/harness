import { readSavedAttachment } from '@harness/agent-loop/attachment-store'
import { receiptEvent } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { StoredThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import { attachmentRejection } from './thread-attachments.ts'

const SentAttachment = Schema.Struct({ id: ThreadId, attachmentId: AttachmentId })

export const readSentAttachment = (
  sql: SqlClient.SqlClient,
  filename: string,
  receiptIndex: boolean,
) => {
  const events = receiptIndex
    ? sql`thread_events INDEXED BY thread_events_input_receipt`
    : sql`thread_events`

  const payload = sql`CASE WHEN json_valid(payload) THEN payload END`

  const reference = SqlSchema.findOneOption({
    Request: SentAttachment,
    Result: Schema.Struct({ event: Schema.fromJsonString(StoredThreadEventData) }),
    execute: ({ id, attachmentId }) => sql`
      SELECT payload AS event
      FROM ${events}
      WHERE thread_id = ${id} AND ${receiptEvent(sql)} AND json_extract(${payload}, '$._tag') = 'InputQueued'
        AND EXISTS (
          SELECT 1 FROM json_each(${payload}, '$.attachments') a
          WHERE CASE WHEN a.type = 'object' THEN json_extract(a.value, '$.id') END = ${attachmentId}
        )
      ORDER BY sequence LIMIT 1
    `,
  })

  return (request: typeof SentAttachment.Type) =>
    Effect.gen(function* () {
      const found = yield* reference(request).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
      )

      const event = Option.getOrUndefined(found)?.event

      const sent =
        event?._tag === 'InputQueued'
          ? event.attachments.find(({ id }) => id === request.attachmentId)
          : undefined

      if (sent === undefined) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      const bytes = yield* readSavedAttachment(filename, sent).pipe(
        Effect.mapError(attachmentRejection),
      )

      return { attachment: sent, bytes }
    })
}
