import { basename } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-projections'
import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { WorkspaceError, WorkspaceLiveRpc, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option, Schedule, Schema, Stream } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { readCheckout } from './git-checkout.ts'
import { machineName, ProjectFolders } from './project-folders.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { projectTimeline } from './timeline.ts'

const ThreadRow = Schema.Struct({
  id: ThreadId,
  cwd: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
})

const ThreadSummaryRow = Schema.Struct({
  ...ThreadRow.fields,
  lastRunEvent: Schema.NullOr(Schema.String),
})

const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  data: Schema.fromJsonString(ThreadEventData),
})

const ThreadRevision = Schema.Struct({
  sequence: Schema.Natural,
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
})

type ThreadRevision = typeof ThreadRevision.Type

export class WorkspaceReader extends Context.Service<
  WorkspaceReader,
  {
    readonly GetWorkspace: () => Effect.Effect<Workspace, WorkspaceError>
    readonly GetThread: (request: {
      readonly id: ThreadId
    }) => Effect.Effect<ThreadDetail, WorkspaceError>
    readonly revision: (id: ThreadId) => Effect.Effect<ThreadRevision, WorkspaceError>
  }
>()('@harness/server/WorkspaceReader') {}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const emptyWorkspace = WorkspaceReader.of({
  GetWorkspace: () => Effect.succeed({ threads: [], preview: false }),
  GetThread: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
  revision: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
})

const toSummary = (row: typeof ThreadRow.Type, status: ThreadSummary['status']): ThreadSummary => ({
  id: row.id,
  project: row.project,
  projectName: basename(row.project) || row.project,
  provider: row.model.startsWith('claude-') ? 'Claude' : 'Codex',
  title: row.title?.trim().split('\n', 1)[0]?.slice(0, 120) || 'Untitled thread',
  status,
})

const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events')
    UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`.pipe(
    Effect.map((rows) => ({
      threads: rows.some(({ name }) => name === 'threads'),
      events: rows.some(({ name }) => name === 'thread_events'),
      projects: rows.some(({ name }) => name === 'threads.project'),
      recordedAt: rows.some(({ name }) => name === 'thread_events.recorded_at'),
    })),
  )

const makeReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const tables = yield* savedTables(sql)

  if (!tables.threads) {
    return emptyWorkspace
  }

  const project = tables.projects ? sql`COALESCE(t.project, t.cwd)` : sql`t.cwd`

  const summaryFields = tables.events
    ? sql`
    t.id, t.cwd, ${project} AS project, t.model, t.thinking,
    (SELECT json_extract(q.payload, '$.text') FROM thread_events q
      WHERE q.thread_id = t.id AND json_extract(q.payload, '$._tag') = 'InputQueued'
        AND EXISTS (SELECT 1 FROM thread_events a
          WHERE a.thread_id = t.id AND json_extract(a.payload, '$._tag') = 'InputAccepted'
            AND json_extract(a.payload, '$.inputId') = json_extract(q.payload, '$.inputId'))
      ORDER BY q.sequence LIMIT 1) AS title
  `
    : sql`t.id, t.cwd, ${project} AS project, t.model, t.thinking, NULL AS title`

  const lastRunEvent = tables.events
    ? sql`(SELECT json_extract(e.payload, '$._tag') FROM thread_events e
      WHERE e.thread_id = t.id AND json_extract(e.payload, '$._tag') IN ('InputAccepted', 'RunEnded', 'RunCancelled')
      ORDER BY e.sequence DESC LIMIT 1)`
    : sql`NULL`

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadSummaryRow,
    execute: () => sql`SELECT ${summaryFields}, ${lastRunEvent} AS lastRunEvent
      FROM threads t ORDER BY ${project}, t.id`,
  })

  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: ThreadRow,
    execute: (id) => sql`SELECT ${summaryFields} FROM threads t WHERE t.id = ${id}`,
  })

  const recordedAt = tables.recordedAt ? sql`recorded_at` : sql`NULL`

  const events = SqlSchema.findAll({
    Request: ThreadId,
    Result: EventRow,
    execute: (id) => sql`
      SELECT sequence, ${recordedAt} AS recordedAt, payload AS data
      FROM thread_events WHERE thread_id = ${id} ORDER BY sequence
    `,
  })

  return {
    GetWorkspace: () =>
      list(undefined).pipe(
        Effect.map((rows) => ({
          threads: rows.map((row) =>
            toSummary(row, row.lastRunEvent === 'InputAccepted' ? 'Open' : 'Done'),
          ),
          preview: false,
        })),
        Effect.mapError(unavailable),
      ),
    GetThread: ({ id }) =>
      Effect.gen(function* () {
        const row = yield* find(id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(row)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const history = tables.events ? yield* events(id).pipe(Effect.mapError(unavailable)) : []

        const { branch } = yield* readCheckout(row.value.cwd).pipe(
          Effect.provide(BunFileSystem.layer),
        )

        const saved = history.map(({ sequence, recordedAt, data }) => ({
          ...data,
          sequence,
          recordedAt,
        }))

        const { runId, failure } = projectThreadRun(saved)

        const base: ThreadDetail = {
          ...toSummary(row.value, runId === undefined ? 'Done' : 'Open'),
          ...(projectPendingQuestion(saved) && { status: 'Waiting' }),
          host: machineName(),
          model: row.value.model,
          thinking: row.value.thinking,
          timeline: projectTimeline(saved),
        }

        const withRun = runId === undefined ? base : { ...base, runId }
        const detail = branch === null ? withRun : { ...withRun, branch }

        return failure === undefined ? detail : { ...detail, execution: 'Failed' }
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
      const exists = yield* Effect.tryPromise(() => Bun.file(filename).exists())

      if (!exists) {
        return { sequence: 0, model: null, thinking: null }
      }

      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const tables = yield* savedTables(sql)

        const sequence = tables.events
          ? sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = ${id})`
          : sql`0`

        const settings = tables.threads
          ? sql`(SELECT model FROM threads WHERE id = ${id}) AS model,
              (SELECT thinking FROM threads WHERE id = ${id}) AS thinking`
          : sql`NULL AS model, NULL AS thinking`

        const select = SqlSchema.findOne({
          Request: Schema.Void,
          Result: ThreadRevision,
          execute: () => sql`SELECT ${sequence} AS sequence, ${settings}`,
        })

        return yield* select(undefined)
      }).pipe(Effect.provide(sqlite))
    }).pipe(Effect.mapError(unavailable))

  return Layer.succeed(WorkspaceReader, {
    revision,
    GetWorkspace: () => read((reader) => reader.GetWorkspace()),
    GetThread: (request) => read((reader) => reader.GetThread(request)),
  })
}

const threadViews = Effect.gen(function* () {
  const reader = yield* WorkspaceReader
  const execution = yield* ThreadExecution

  const get = (id: ThreadId, state = execution.status(id)) =>
    reader.GetThread({ id }).pipe(
      Effect.map((thread): ThreadDetail => {
        if (state === undefined) {
          return thread
        }

        return {
          ...thread,
          execution: state,
          status: state,
        }
      }),
    )

  const watch = (id: ThreadId) => {
    const update = reader
      .revision(id)
      .pipe(Effect.map((revision) => ({ revision, state: execution.status(id) })))

    return Stream.fromEffectSchedule(update, Schedule.spaced('250 millis')).pipe(
      Stream.changesWith(
        (left, right) =>
          left.state === right.state &&
          left.revision.sequence === right.revision.sequence &&
          left.revision.model === right.revision.model &&
          left.revision.thinking === right.revision.thinking,
      ),
      Stream.mapEffect(({ state }) => get(id, state)),
    )
  }

  return { reader, execution, get, watch }
})

export const workspaceHandlers = Layer.mergeAll(
  WorkspaceRpc.toLayer(
    Effect.gen(function* () {
      const { reader, execution, get } = yield* threadViews
      const folders = yield* ProjectFolders
      const creation = yield* ThreadCreation

      return {
        GetWorkspace: () =>
          reader.GetWorkspace().pipe(
            Effect.map((workspace) => ({
              ...workspace,
              threads: workspace.threads.map((thread) =>
                execution.status(thread.id) === 'Running'
                  ? { ...thread, status: 'Running' as const }
                  : thread,
              ),
            })),
          ),
        GetThread: ({ id }) => get(id),
        SubmitThreadInput: execution.submit,
        CancelThreadRun: ({ id, runId }) => execution.cancel(id, runId),
        GetNewChat: () => folders.newChat,
        BrowseFolders: ({ path }) => folders.browse(path),
        AddProject: ({ path }) => folders.add(path),
        GetProjectCheckout: ({ project }) => folders.checkout(project),
        CreateThread: creation.create,
      }
    }),
  ),
  WorkspaceLiveRpc.toLayer(
    Effect.map(threadViews, ({ watch }) => ({ WatchThread: ({ id }) => watch(id) })),
  ),
)
