import { basename } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option, Schedule, Schema, Stream } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { ThreadExecution } from './thread-execution.ts'
import { projectTimeline } from './timeline.ts'

const ThreadRow = Schema.Struct({
  id: ThreadId,
  cwd: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
  lastRunEvent: Schema.NullOr(Schema.String),
})

const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  data: Schema.fromJsonString(ThreadEventData),
})

export class WorkspaceReader extends Context.Service<
  WorkspaceReader,
  {
    readonly GetWorkspace: () => Effect.Effect<Workspace, WorkspaceError>
    readonly GetThread: (request: {
      readonly id: ThreadId
    }) => Effect.Effect<ThreadDetail, WorkspaceError>
    readonly revision: (id: ThreadId) => Effect.Effect<number, WorkspaceError>
  }
>()('@harness/server/WorkspaceReader') {}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const emptyWorkspace = WorkspaceReader.of({
  GetWorkspace: () => Effect.succeed({ threads: [], preview: false }),
  GetThread: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
  revision: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
})

const toSummary = (row: typeof ThreadRow.Type): ThreadSummary => ({
  id: row.id,
  project: row.cwd,
  projectName: basename(row.cwd) || row.cwd,
  provider: row.model.startsWith('claude-') ? 'Claude' : 'Codex',
  title: row.title?.trim().split('\n', 1)[0]?.slice(0, 120) || 'Untitled thread',
  status: row.lastRunEvent === 'InputAccepted' ? 'Open' : 'Done',
})

const makeReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const tables =
    yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events')`

  if (tables.length < 2) {
    return emptyWorkspace
  }

  const summaryFields = sql`
    t.id, t.cwd, t.model, t.thinking,
    (SELECT json_extract(e.payload, '$.text') FROM thread_events e
      WHERE e.thread_id = t.id AND json_extract(e.payload, '$._tag') = 'InputQueued'
      ORDER BY e.sequence LIMIT 1) AS title,
    (SELECT json_extract(e.payload, '$._tag') FROM thread_events e
      WHERE e.thread_id = t.id AND json_extract(e.payload, '$._tag') IN ('InputAccepted', 'RunEnded', 'RunCancelled')
      ORDER BY e.sequence DESC LIMIT 1) AS lastRunEvent
  `

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadRow,
    execute: () => sql`SELECT ${summaryFields} FROM threads t ORDER BY t.cwd, t.id`,
  })

  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: ThreadRow,
    execute: (id) => sql`SELECT ${summaryFields} FROM threads t WHERE t.id = ${id}`,
  })

  const events = SqlSchema.findAll({
    Request: ThreadId,
    Result: EventRow,
    execute: (id) =>
      sql`SELECT sequence, payload AS data FROM thread_events WHERE thread_id = ${id} ORDER BY sequence`,
  })

  return {
    GetWorkspace: () =>
      list(undefined).pipe(
        Effect.map((rows) => ({ threads: rows.map(toSummary), preview: false })),
        Effect.mapError(unavailable),
      ),
    GetThread: ({ id }) =>
      Effect.gen(function* () {
        const row = yield* find(id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(row)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const history = yield* events(id).pipe(Effect.mapError(unavailable))

        return {
          ...toSummary(row.value),
          model: row.value.model,
          thinking: row.value.thinking,
          timeline: projectTimeline(history.map(({ sequence, data }) => ({ ...data, sequence }))),
        }
      }),
  } satisfies Omit<WorkspaceReader['Service'], 'revision'>
})

export const localWorkspace = (filename: string) => {
  const sqlite = SqliteClient.layer({ filename, readonly: true, busyTimeout: '250 millis' })

  const read = <A>(
    use: (reader: Omit<WorkspaceReader['Service'], 'revision'>) => Effect.Effect<A, WorkspaceError>,
  ) =>
    Effect.gen(function* () {
      const exists = yield* Effect.tryPromise(() => Bun.file(filename).exists()).pipe(
        Effect.mapError(unavailable),
      )

      if (!exists) {
        return yield* use(emptyWorkspace)
      }

      return yield* makeReader.pipe(
        Effect.flatMap(use),
        Effect.provide(sqlite),
        Effect.mapError((error) => (error._tag === 'WorkspaceError' ? error : unavailable())),
      )
    })

  const revision = (id: ThreadId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const select = SqlSchema.findOne({
        Request: ThreadId,
        Result: Schema.Struct({ sequence: Schema.Natural }),
        execute: (threadId) =>
          sql`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM thread_events WHERE thread_id = ${threadId}`,
      })

      const row = yield* select(id)

      return row.sequence
    }).pipe(Effect.provide(sqlite), Effect.mapError(unavailable))

  return Layer.succeed(WorkspaceReader, {
    revision,
    GetWorkspace: () => read((reader) => reader.GetWorkspace()),
    GetThread: (request) => read((reader) => reader.GetThread(request)),
  })
}

export const workspaceHandlers = WorkspaceRpc.toLayer(
  Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const execution = yield* ThreadExecution

    const get = (id: ThreadId) =>
      reader.GetThread({ id }).pipe(
        Effect.map((thread): ThreadDetail => {
          const state = execution.status(id)

          if (state === undefined) {
            return thread
          }

          return {
            ...thread,
            execution: state,
            status: state === 'Running' ? 'Running' : thread.status,
          }
        }),
      )

    const watch = (id: ThreadId) => {
      const update = reader
        .revision(id)
        .pipe(Effect.map((sequence) => [sequence, execution.status(id)] as const))

      return Stream.fromEffectSchedule(update, Schedule.spaced('250 millis')).pipe(
        Stream.changesWith(
          ([left, previous], [right, current]) => left === right && previous === current,
        ),
        Stream.mapEffect(() => get(id)),
      )
    }

    return {
      GetWorkspace: () => reader.GetWorkspace(),
      GetThread: ({ id }) => get(id),
      SubmitThreadInput: execution.submit,
      WatchThread: ({ id }) => watch(id),
    }
  }),
)
