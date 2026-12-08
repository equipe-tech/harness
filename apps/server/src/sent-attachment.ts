import { readSavedAttachment } from '@harness/agent-loop/attachment-store'
import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import { attachmentRejection } from './thread-attachments.ts'

const SentAttachment = Schema.Struct({ id: ThreadId, attachmentId: AttachmentId })

export const readSentAttachment = (sql: SqlClient.SqlClient, filename: string) => {
  const payload = sql`CASE WHEN json_valid(e.payload) THEN e.payload END`

  const reference = SqlSchema.findOneOption({
    Request: SentAttachment,
    Result: Schema.Struct({ attachment: Schema.fromJsonString(InputAttachment) }),
    execute: ({ id, attachmentId }) => sql`
      SELECT a.value AS attachment
      FROM thread_events e, json_each(${payload}, '$.attachments') a
      WHERE e.thread_id = ${id} AND json_extract(${payload}, '$._tag') = 'InputQueued'
        AND CASE WHEN a.type = 'object' THEN json_extract(a.value, '$.id') END = ${attachmentId}
      ORDER BY e.sequence LIMIT 1
    `,
  })

  return (request: typeof SentAttachment.Type) =>
    Effect.gen(function* () {
      const found = yield* reference(request).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
      )

      if (Option.isNone(found)) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      const { attachment } = found.value

      const bytes = yield* readSavedAttachment(filename, attachment).pipe(
        Effect.mapError(attachmentRejection),
      )

      return { attachment, bytes }
    })
}
