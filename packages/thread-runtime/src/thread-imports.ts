import { eventWriter } from '@harness/agent-loop/event-writer'
import { readSavedHistory } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { markSavedThreadRead } from './thread-read-sequence.ts'

export type ImportedEvent = { readonly event: ThreadEventData; readonly at: number }

const ImportedThread = Schema.Struct({
  id: ThreadId,
  origin: InputId,
  cwd: Schema.NonEmptyString,
  project: Schema.NullOr(Schema.NonEmptyString),
  title: Schema.NonEmptyString,
  systemPrompt: Schema.String,
  ...ThreadSettings.fields,
})

export const storedThreadImports = (sql: SqlClient.SqlClient) => {
  const write = eventWriter(sql)
  const read = readSavedHistory(sql)

  const insert = SqlSchema.void({
    Request: ImportedThread,
    execute: ({ id, origin, cwd, project, title, systemPrompt, model, thinking, speed }) => sql`
      INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, project, origin_input, title)
      VALUES (${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${project}, ${origin}, ${title})
    `,
  })

  const writeEvents = Effect.fnUntraced(function* (
    id: ThreadId,
    events: ReadonlyArray<ImportedEvent>,
  ) {
    for (const { event, at } of events) {
      yield* write(id, event, at)
    }

    yield* markSavedThreadRead(sql, id, Number.MAX_SAFE_INTEGER)
  })

  return {
    create: (thread: typeof ImportedThread.Type, events: ReadonlyArray<ImportedEvent>) =>
      sql
        .withTransaction(Effect.andThen(insert(thread), writeEvents(thread.id, events)))
        .pipe(Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause }))),
    extend: (
      id: ThreadId,
      added: (history: ReadonlyArray<ThreadEvent>) => ReadonlyArray<ImportedEvent>,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const events = added(yield* read(id))

            if (events.length > 0) {
              yield* writeEvents(id, events)
            }

            return events.length > 0
          }),
        )
        .pipe(Effect.mapError(onUpdateError)),
  }
}
