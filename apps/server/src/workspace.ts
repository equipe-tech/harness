import { basename } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { quotaTableExists, readQuota } from '@harness/agent-loop/quota-ledger'
import { projectThreadStatus, runLifecycleTags } from '@harness/agent-loop/thread-status'
import { latestThreadAccount } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { Quota } from '@harness/contracts/provider-quota'
import { RecordedAt, ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError, WorkspaceLiveRpc, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type {
  NewChat,
  ThreadDetail,
  ThreadSummary,
  Workspace,
} from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  threadRunIsLive,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Equal, Layer, Option, Schedule, Schema, Stream } from 'effect'
import type { FileSystem } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { readCheckout } from './git-checkout.ts'
import { machineName, ProjectFolders } from './project-folders.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { projectTimeline } from './timeline.ts'
import { contextPercent, metersFor, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

const ThreadRow = Schema.Struct({
  id: ThreadId,
  cwd: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
  readSequence: Schema.Natural,
})

const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  data: Schema.fromJsonString(ThreadEventData),
})

const SavedThread = Schema.Struct({
  ...ThreadRow.fields,
  speed: Schema.NonEmptyString,
  systemPrompt: Schema.NullOr(Schema.String),
  toolMode: Schema.NullOr(Schema.Literals(['code', 'direct'])),
  coordinator: Schema.NullOr(ThreadId),
})

const ActivityRow = Schema.Struct({
  ...ThreadRow.fields,
  lastActivityAt: RecordedAt,
  lifecycle: Schema.String,
})

const decodeLifecycle = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(EventRow)))

const SavedRevision = Schema.Struct({
  sequence: Schema.Natural,
  readSequence: Schema.Natural,
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  speed: Schema.NullOr(Schema.String),
})

type ThreadRevision = typeof SavedRevision.Type & {
  readonly live: boolean | null
  readonly quota: Quota | undefined
}

type WorkspaceSnapshots<R = never> = {
  readonly GetWorkspace: () => Effect.Effect<Workspace, WorkspaceError, R>
  readonly GetThread: (request: {
    readonly id: ThreadId
  }) => Effect.Effect<ThreadDetail, WorkspaceError, R>
  readonly revision: (id: ThreadId) => Effect.Effect<ThreadRevision, WorkspaceError, R>
  readonly GetQuotas: () => Effect.Effect<NewChat['quotas'], WorkspaceError, R>
}

export class WorkspaceReader extends Context.Service<
  WorkspaceReader,
  WorkspaceSnapshots & {
    readonly MarkThreadRead: (request: {
      readonly id: ThreadId
      readonly sequence: number
    }) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/WorkspaceReader') {}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const notFound = () => new WorkspaceError({ reason: 'NotFound' })

const emptyRevision: ThreadRevision = {
  sequence: 0,
  readSequence: 0,
  model: null,
  thinking: null,
  speed: null,
  live: false,
  quota: undefined,
}

const emptyWorkspace: WorkspaceSnapshots = {
  GetWorkspace: () => Effect.succeed({ threads: [], preview: false }),
  GetThread: () => Effect.fail(notFound()),
  revision: () => Effect.succeed(emptyRevision),
  GetQuotas: () => Effect.succeed({}),
}

const toSummary = (
  sources: MeterSources,
  row: typeof ThreadRow.Type,
  status: ThreadSummary['status'],
  lastActivityAt: ThreadSummary['lastActivityAt'],
): ThreadSummary => ({
  id: row.id,
  project: row.project,
  projectName: basename(row.project) || row.project,
  provider: modelProvider(sources, row.model),
  title: row.title?.trim().split('\n', 1)[0]?.slice(0, 120) || 'Untitled thread',
  status,
  lastActivityAt,
})

const toEvent = ({ sequence, recordedAt, data }: typeof EventRow.Type): ThreadEvent => ({
  ...data,
  sequence,
  recordedAt,
})

const savedTables = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly name: string
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events')
    UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
    UNION ALL SELECT 'threads.read_sequence' FROM pragma_table_info('threads') WHERE name = 'read_sequence'
    UNION ALL SELECT 'threads.coordinator' FROM pragma_table_info('threads') WHERE name = 'coordinator'
    UNION ALL SELECT 'thread_events.recorded_at' FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`.pipe(
    Effect.map((rows) => ({
      threads: rows.some(({ name }) => name === 'threads'),
      events: rows.some(({ name }) => name === 'thread_events'),
      projects: rows.some(({ name }) => name === 'threads.project'),
      readSequence: rows.some(({ name }) => name === 'threads.read_sequence'),
      coordinator: rows.some(({ name }) => name === 'threads.coordinator'),
      recordedAt: rows.some(({ name }) => name === 'thread_events.recorded_at'),
    })),
  )

const makeReader = Effect.fnUntraced(function* (
  filename: string,
  sources: MeterSources,
  probeActivity: typeof threadRunIsLive,
) {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* savedTables(sql)

  if (!tables.threads) {
    return emptyWorkspace
  }

  const readWindow = readQuota(sql)

  const boundAccount = (id: ThreadId) =>
    sql<{
      readonly account: string | null
    }>`SELECT ${latestThreadAccount(sql, sql`${id}`)} AS account`.pipe(
      Effect.map(([row]) => row?.account),
    )

  const quotaFor = Effect.fnUntraced(
    function* (provider: ThreadSummary['provider'], id?: ThreadId) {
      if (!(yield* quotaTableExists(sql))) {
        return undefined
      }

      if (provider === 'Claude') {
        return yield* readWindow({ provider })
      }

      const bound = id && tables.events ? yield* boundAccount(id) : undefined
      const account = bound ?? (yield* sources.currentCodexAccount)

      return account ? yield* readWindow({ provider, account }) : undefined
    },
    Effect.orElseSucceed(() => undefined),
  )

  const project = tables.projects ? sql`COALESCE(t.project, t.cwd)` : sql`t.cwd`
  const readSequence = tables.readSequence ? sql`t.read_sequence` : sql`0`
  const coordinator = tables.coordinator ? sql`t.coordinator` : sql`NULL`
  const recordedAt = tables.recordedAt ? sql`recorded_at` : sql`NULL`

  const lastSequence = tables.events
    ? sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = t.id)`
    : sql`0`

  const queuedPayload = sql`CASE WHEN json_valid(q.payload) THEN q.payload END`
  const acceptedPayload = sql`CASE WHEN json_valid(a.payload) THEN a.payload END`

  const title = tables.events
    ? sql`
    (SELECT json_extract(${queuedPayload}, '$.text') FROM thread_events q
      WHERE q.thread_id = t.id AND json_extract(${queuedPayload}, '$._tag') = 'InputQueued'
        AND json_type(${queuedPayload}, '$.text') = 'text'
        AND EXISTS (SELECT 1 FROM thread_events a
          WHERE a.thread_id = t.id AND json_extract(${acceptedPayload}, '$._tag') = 'InputAccepted'
            AND json_extract(${acceptedPayload}, '$.inputId') = json_extract(${queuedPayload}, '$.inputId'))
      ORDER BY q.sequence LIMIT 1)
  `
    : sql`NULL`

  const threadFields = sql`
    t.id, t.cwd, ${project} AS project, t.model, t.thinking, ${title} AS title,
    ${readSequence} AS readSequence
  `

  const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`
  const lifecycle = sql`(NOT json_valid(payload) OR ${tag} IN ${sql.in(runLifecycleTags)})`

  const latestLifecycle = sql`
    SELECT sequence FROM thread_events WHERE thread_id = t.id AND ${lifecycle}
    ORDER BY sequence DESC LIMIT 1
  `

  const previousRunEnd = sql`
    SELECT sequence FROM thread_events WHERE thread_id = t.id AND sequence < (${latestLifecycle})
      AND ${tag} IN ('RunEnded', 'RunCancelled')
    ORDER BY sequence DESC LIMIT 1
  `

  const activityFields = tables.events
    ? sql`
    (SELECT CASE WHEN typeof(${recordedAt}) = 'integer' AND ${recordedAt} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
      THEN ${recordedAt} END FROM thread_events WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1) AS lastActivityAt,
    (SELECT json_group_array(json_object('sequence', sequence, 'recordedAt', ${recordedAt}, 'data', payload) ORDER BY sequence)
      FROM thread_events WHERE thread_id = t.id AND sequence > COALESCE((${previousRunEnd}), 0)
        AND ${lifecycle}) AS lifecycle
  `
    : sql`NULL AS lastActivityAt, '[]' AS lifecycle`

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ActivityRow,
    execute: () =>
      sql`SELECT ${threadFields}, ${activityFields} FROM threads t ORDER BY ${project}, t.id`,
  })

  const findActivity = SqlSchema.findOne({
    Request: ThreadId,
    Result: ActivityRow,
    execute: (id) =>
      sql`SELECT ${threadFields}, ${activityFields} FROM threads t WHERE t.id = ${id}`,
  })

  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedThread,
    execute: (id) => sql`SELECT ${threadFields}, t.speed, t.system_prompt AS systemPrompt,
      t.tool_mode AS toolMode, ${coordinator} AS coordinator FROM threads t WHERE t.id = ${id}`,
  })

  const revision = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedRevision,
    execute: (id) =>
      sql`SELECT ${lastSequence} AS sequence, ${readSequence} AS readSequence, t.model, t.thinking,
        t.speed FROM threads t WHERE t.id = ${id}`,
  })

  const events = SqlSchema.findAll({
    Request: ThreadId,
    Result: EventRow,
    execute: (id) => sql`
      SELECT sequence, ${recordedAt} AS recordedAt, payload AS data
      FROM thread_events WHERE thread_id = ${id} ORDER BY sequence
    `,
  })

  const isLive = (id: ThreadId) =>
    probeActivity(filename, id).pipe(Effect.orElseSucceed(() => null))

  const statusOf = Effect.fnUntraced(function* (
    { id, readSequence }: typeof ThreadRow.Type,
    history: ReadonlyArray<ThreadEvent>,
    liveBefore: boolean | null,
  ) {
    const status = projectThreadStatus(history, readSequence, liveBefore)

    if (status.runId === undefined || status.status === 'Waiting') {
      return status
    }

    const liveAfter = yield* isLive(id)

    const live =
      liveBefore || liveAfter || (liveBefore === false && liveAfter === false ? false : null)

    return live === liveBefore ? status : projectThreadStatus(history, readSequence, live)
  })

  const summarize = (row: typeof ActivityRow.Type) =>
    Effect.gen(function* () {
      const history = (yield* decodeLifecycle(row.lifecycle)).map(toEvent)
      const saved = projectThreadStatus(history, row.readSequence, false)

      if (saved.runId === undefined || saved.status === 'Waiting') {
        return toSummary(sources, row, saved.status, row.lastActivityAt)
      }

      const liveBefore = yield* isLive(row.id)
      const current = yield* findActivity(row.id)
      const latest = (yield* decodeLifecycle(current.lifecycle)).map(toEvent)
      const status = yield* statusOf(current, latest, liveBefore)

      return toSummary(sources, current, status.status, current.lastActivityAt)
    }).pipe(Effect.orElseSucceed(() => toSummary(sources, row, 'Failed', row.lastActivityAt)))

  return {
    GetQuotas: () =>
      Effect.gen(function* () {
        const Claude = yield* quotaFor('Claude')
        const Codex = yield* quotaFor('Codex')

        return { ...(Claude && { Claude }), ...(Codex && { Codex }) }
      }),
    GetWorkspace: () =>
      list(undefined).pipe(
        Effect.flatMap((rows) => Effect.forEach(rows, summarize, { concurrency: 8 })),
        Effect.map((threads) => ({ threads, preview: false })),
        Effect.mapError(unavailable),
      ),
    GetThread: ({ id }) =>
      Effect.gen(function* () {
        const result = yield* find(id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(result)) {
          return yield* notFound()
        }

        const row = result.value
        const liveBefore = yield* isLive(id)

        const history = tables.events
          ? (yield* events(id).pipe(Effect.mapError(unavailable))).map(toEvent)
          : []

        const last = history.at(-1)
        const sequence = last?.sequence ?? 0
        const status = yield* statusOf(row, history, liveBefore)
        const { branch } = yield* readCheckout(row.cwd)

        const quota = yield* quotaFor(modelProvider(sources, row.model), id)

        const context = contextPercent(row, history, sources)

        const detail: ThreadDetail = {
          ...toSummary(sources, row, status.status, last?.recordedAt ?? null),
          ...status,
          sequence,
          host: machineName(),
          model: row.model,
          imageInput: sources.models.some(({ id, imageInput }) => id === row.model && imageInput),
          thinking: row.thinking,
          speed: row.speed,
          timeline: projectTimeline(history),
          ...metersFor(context, quota),
        }

        return branch === null ? detail : { ...detail, branch }
      }),
    revision: (id) =>
      revision(id).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(emptyRevision),
            onSome: (saved) =>
              Effect.all({
                live: isLive(id),
                quota: saved.model
                  ? quotaFor(modelProvider(sources, saved.model), id)
                  : Effect.succeed(undefined),
              }).pipe(Effect.map((fields) => ({ ...saved, ...fields }))),
          }),
        ),
        Effect.mapError(unavailable),
      ),
  } satisfies WorkspaceSnapshots<FileSystem.FileSystem>
})

export const localWorkspace = (
  filename: string,
  catalog = threadCatalogLayer(filename),
  sources = noMeterSources,
  probeActivity = threadRunIsLive,
) => {
  const sqlite = SqliteClient.layer({ filename, readonly: true, busyTimeout: '250 millis' })

  const read = <A>(
    use: (
      reader: WorkspaceSnapshots<FileSystem.FileSystem>,
    ) => Effect.Effect<A, WorkspaceError, FileSystem.FileSystem>,
  ) =>
    Effect.gen(function* () {
      const exists = yield* Effect.tryPromise(() => Bun.file(filename).exists()).pipe(
        Effect.mapError(unavailable),
      )

      if (!exists) {
        return yield* use(emptyWorkspace)
      }

      return yield* makeReader(filename, sources, probeActivity).pipe(
        Effect.flatMap(use),
        Effect.provide(sqlite),
        Effect.mapError((error) => (error._tag === 'WorkspaceError' ? error : unavailable())),
      )
    }).pipe(Effect.provide(BunFileSystem.layer))

  return Layer.succeed(WorkspaceReader, {
    GetQuotas: () => read((reader) => reader.GetQuotas()),
    revision: (id) => read((reader) => reader.revision(id)),
    GetWorkspace: () => read((reader) => reader.GetWorkspace()),
    GetThread: (request) => read((reader) => reader.GetThread(request)),
    MarkThreadRead: ({ id, sequence }) =>
      Effect.flatMap(ThreadCatalog, (threads) => threads.markRead(id, sequence)).pipe(
        Effect.provide(catalog),
        Effect.mapError(unavailable),
        Effect.flatMap((found) => (found ? Effect.void : Effect.fail(notFound()))),
      ),
  })
}

export const watchThread = (reader: WorkspaceSnapshots, id: ThreadId) =>
  Stream.fromEffectSchedule(reader.revision(id), Schedule.spaced('250 millis')).pipe(
    Stream.mapAccumEffect(
      (): ThreadRevision | undefined => undefined,
      (emitted, revision: ThreadRevision) =>
        Equal.equals(emitted, revision)
          ? Effect.succeed([emitted, []] as const)
          : Effect.map(
              reader.GetThread({ id }),
              (detail) => [{ ...revision, quota: detail.meters?.quota }, [detail]] as const,
            ),
    ),
  )

export const workspaceHandlers = (live: boolean) =>
  Layer.mergeAll(
    WorkspaceRpc.toLayer(
      Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const execution = yield* ThreadExecution
        const folders = yield* ProjectFolders
        const creation = yield* ThreadCreation

        return {
          GetWorkspace: reader.GetWorkspace,
          GetThread: reader.GetThread,
          MarkThreadRead: live
            ? reader.MarkThreadRead
            : () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
          UpdateThreadSettings: execution.updateSettings,
          UploadAttachment: execution.uploadAttachment,
          GetThreadAttachment: ({ id, attachmentId }) => execution.getAttachment(id, attachmentId),
          SubmitThreadInput: execution.submit,
          CancelThreadRun: ({ id, runId }) => execution.cancel(id, runId),
          GetNewChat: () =>
            Effect.all({
              data: folders.newChat,
              quotas: reader.GetQuotas().pipe(Effect.orElseSucceed(() => ({}))),
            }).pipe(Effect.map(({ data, quotas }) => ({ ...data, quotas }))),
          BrowseFolders: ({ path }) => folders.browse(path),
          AddProject: ({ path }) => folders.add(path),
          GetProjectCheckout: ({ project }) => folders.checkout(project),
          CreateThread: creation.create,
        }
      }),
    ),
    WorkspaceLiveRpc.toLayer(
      Effect.map(WorkspaceReader, (reader) => ({
        WatchThread: ({ id }) => watchThread(reader, id),
      })),
    ),
  )
