import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { referencesInRun } from '@harness/agent-loop/thread-recall'
import { readSavedHistory } from '@harness/agent-loop/thread-store'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Layer, Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const unavailable = () =>
  new ToolFailure({ message: 'Referenced thread is unavailable for this request.' })

const referenceEvents = (caller: ThreadId, run: RunId, source: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const history = readSavedHistory(sql)

    const allowed = sql`
      SELECT 1 FROM threads c
      JOIN threads t ON t.id = ${source} AND t.coordinator IS NULL AND t.id <> c.id
        AND COALESCE(t.project, t.cwd) = COALESCE(c.project, c.cwd)
      LEFT JOIN projects p ON p.path = COALESCE(c.project, c.cwd)
      WHERE c.id = ${caller} AND c.coordinator IS NULL AND p.removed_at IS NULL
    `

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (
          !(yield* allowed).length ||
          !referencesInRun(yield* history(caller, 'User'), run, source)
        ) {
          return yield* unavailable()
        }

        const events = yield* history(source, 'User')

        return events.map((event) =>
          event._tag === 'InputQueued' ? { ...event, attachments: [], mentions: [] } : event,
        )
      }),
    )
  })

export const threadReferences = (filename: string) =>
  Layer.succeed(ThreadReferences, (caller, run, source) =>
    referenceEvents(caller, run, source).pipe(
      Effect.provide(threadDatabaseReader(filename)),
      Effect.mapError(unavailable),
    ),
  )
