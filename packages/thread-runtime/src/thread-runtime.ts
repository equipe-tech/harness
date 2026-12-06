import { basename, dirname, join, resolve } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ResponseId, RunId } from '@harness/contracts/ids'
import type { ModelUsage, ThreadEvent } from '@harness/contracts/thread-event'
import { claudeLayer } from '@harness/provider-claude/provider-claude'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { workToolsLayer } from '@harness/tools/work-tools'
import {
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import type { Scope } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

const ThreadSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
  toolMode: Schema.Literals(['code', 'direct']),
})

export type ThreadSettings = typeof ThreadSettings.Type

export type NewThreadSettings = Omit<typeof ModelSettings.Service, 'systemPrompt' | 'toolMode'> &
  Pick<ThreadSettings, 'toolMode'>

export const newThreadDefaults: NewThreadSettings = {
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  toolMode: 'code',
}

const StoredThread = Schema.Struct({
  cwd: Schema.NonEmptyString,
  systemPrompt: Schema.String,
  ...ThreadSettings.fields,
})

export type StoredThread = typeof StoredThread.Type

class ThreadCatalogError extends Data.TaggedError('ThreadCatalogError')<{
  readonly operation: 'open' | 'create' | 'find' | 'update'
  readonly cause: unknown
}> {}

export class ThreadCatalog extends Context.Service<
  ThreadCatalog,
  {
    readonly create: (
      thread: StoredThread & {
        readonly project?: string | undefined
        readonly origin?: InputId | undefined
      },
    ) => Effect.Effect<ThreadId, ThreadCatalogError>
    readonly createdBy: (
      origin: InputId,
    ) => Effect.Effect<Option.Option<ThreadId>, ThreadCatalogError>
    readonly addProject: (path: string) => Effect.Effect<void, ThreadCatalogError>
    readonly projects: Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly worktrees: (
      project: string,
    ) => Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly exists: (id: ThreadId) => Effect.Effect<boolean, ThreadCatalogError>
    readonly markRead: (
      id: ThreadId,
      sequence: number,
    ) => Effect.Effect<boolean, ThreadCatalogError>
    readonly find: (id: ThreadId) => Effect.Effect<Option.Option<StoredThread>, ThreadCatalogError>
    readonly updateSettings: (
      id: ThreadId,
      settings: ThreadSettings,
    ) => Effect.Effect<void, ThreadCatalogError>
  }
>()('@harness/thread-runtime/ThreadCatalog') {}

const findStoredThread = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOneOption({
    Request: ThreadId,
    Result: StoredThread,
    execute: (id) => sql`
    SELECT cwd, system_prompt AS systemPrompt, model, thinking, speed, tool_mode AS toolMode
    FROM threads WHERE id = ${id}
  `,
  })

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id)
  }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))

const makeThreadCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const schemaReady = sql`
    SELECT 1
    WHERE (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('project', 'origin_input', 'read_sequence')) = 3
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'projects')
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'threads_origin_input')
  `.pipe(Effect.map((rows) => rows.length > 0))

  if (!(yield* schemaReady)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (yield* schemaReady) {
          return
        }

        yield* sql`
          CREATE TABLE IF NOT EXISTS threads (
            id TEXT PRIMARY KEY NOT NULL,
            cwd TEXT NOT NULL,
            system_prompt TEXT NOT NULL,
            model TEXT NOT NULL,
            thinking TEXT NOT NULL,
            speed TEXT NOT NULL,
            tool_mode TEXT NOT NULL
          ) WITHOUT ROWID
        `

        yield* sql`CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`

        const columns = yield* sql<{
          readonly name: string
        }>`SELECT name FROM pragma_table_info('threads')`

        const named = (name: string) => columns.some((column) => column.name === name)

        if (!named('project')) {
          yield* sql`ALTER TABLE threads ADD COLUMN project TEXT`
        }

        if (!named('origin_input')) {
          yield* sql`ALTER TABLE threads ADD COLUMN origin_input TEXT`
        }

        if (!named('read_sequence')) {
          yield* sql`ALTER TABLE threads ADD COLUMN read_sequence INTEGER NOT NULL DEFAULT 0`
        }

        yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS threads_origin_input ON threads (origin_input)`
      }),
    )
  }

  const insert = SqlSchema.void({
    Request: Schema.Struct({
      id: ThreadId,
      ...StoredThread.fields,
      project: Schema.NullOr(Schema.String),
      origin: Schema.NullOr(InputId),
    }),
    execute: ({ id, cwd, systemPrompt, model, thinking, speed, toolMode, project, origin }) => sql`
      INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, tool_mode, project, origin_input)
      VALUES (${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${toolMode}, ${project}, ${origin})
    `,
  })

  const byOrigin = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (origin) => sql`SELECT id FROM threads WHERE origin_input = ${origin}`,
  })

  const find = findStoredThread(sql)

  const update = SqlSchema.void({
    Request: Schema.Struct({ id: ThreadId, ...ThreadSettings.fields }),
    execute: ({ id, model, thinking, speed, toolMode }) => sql`
      UPDATE threads SET model = ${model}, thinking = ${thinking}, speed = ${speed},
        tool_mode = ${toolMode} WHERE id = ${id}
    `,
  })

  return ThreadCatalog.of({
    create: ({ project, origin, ...thread }) => {
      const id = ThreadId.make(crypto.randomUUID())

      return insert({ id, ...thread, project: project ?? null, origin: origin ?? null }).pipe(
        Effect.as(id),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      )
    },
    createdBy: (origin) =>
      byOrigin(origin).pipe(
        Effect.map(Option.map(({ id }) => id)),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    projects: sql<{ readonly path: string }>`
      SELECT path FROM projects UNION SELECT COALESCE(project, cwd) FROM threads ORDER BY 1
    `.pipe(
      Effect.map((rows) => rows.map(({ path }) => path)),
      Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
    ),
    worktrees: (project) =>
      sql<{ readonly cwd: string }>`
        SELECT cwd FROM threads WHERE project = ${project} AND cwd <> ${project}
        GROUP BY cwd ORDER BY cwd
      `.pipe(
        Effect.map((rows) => rows.map(({ cwd }) => cwd)),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    addProject: (path) =>
      sql`INSERT INTO projects (path) VALUES (${path}) ON CONFLICT DO NOTHING`.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      ),
    exists: (id) =>
      sql`SELECT 1 FROM threads WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    markRead: (id, sequence) =>
      Effect.gen(function* () {
        const eventTable = yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`
        const lastEvent = sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = ${id})`
        const latest = eventTable.length === 0 ? sql`0` : lastEvent

        return (
          (yield* sql`UPDATE threads SET read_sequence = MAX(read_sequence, MIN(${sequence}, ${latest})) WHERE id = ${id} RETURNING id`)
            .length > 0
        )
      }).pipe(Effect.mapError((cause) => new ThreadCatalogError({ operation: 'update', cause }))),
    find: (id) =>
      find(id).pipe(
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    updateSettings: (id, settings) =>
      update({ id, ...settings }).pipe(
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'update', cause })),
      ),
  })
})

export const threadCatalogLayer = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = dirname(filename)

      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

      yield* fs.chmod(directory, 0o700)

      return Layer.effect(ThreadCatalog, makeThreadCatalog).pipe(
        Layer.provide(SqliteClient.layer({ filename })),
      )
    }),
  ).pipe(
    Layer.provide(BunServices.layer),
    Layer.catch((error) =>
      Layer.effect(ThreadCatalog, new ThreadCatalogError({ operation: 'open', cause: error })),
    ),
  )

class ThreadLockError extends Data.TaggedError('ThreadLockError')<{
  readonly threadId: ThreadId
  readonly reason: 'Busy' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Busy'
      ? `Thread ${this.threadId} is already open in another harness process.`
      : `Could not lock thread ${this.threadId}.`
  }
}

const canonicalDatabase = (filename: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.realPath(filename).pipe(
      Effect.catch(() =>
        fs
          .realPath(dirname(filename))
          .pipe(Effect.map((directory) => join(directory, basename(filename)))),
      ),
      Effect.orElseSucceed(() => resolve(filename)),
    )
  })

const threadLockPath = (filename: string, threadId: ThreadId) => {
  const key = new Bun.CryptoHasher('sha256').update(threadId).digest('hex')

  return canonicalDatabase(filename).pipe(
    Effect.map((database) => join(dirname(database), 'thread-locks', `${key}.lock`)),
  )
}

const underThreadLock = <A, E, R>(
  threadId: ThreadId,
  run: Effect.Effect<A, E, R>,
  lock: Layer.Layer<SqliteFileLock, never, FileSystem.FileSystem>,
  timeoutReason: ThreadLockError['reason'],
) =>
  Effect.gen(function* () {
    const fileLock = yield* SqliteFileLock

    const result = yield* fileLock
      .exclusive(() => Effect.result(run))
      .pipe(
        Effect.mapError(
          ({ reason }) =>
            new ThreadLockError({
              threadId,
              reason: reason === 'Timeout' ? timeoutReason : 'Unavailable',
            }),
        ),
      )

    return yield* Effect.fromResult(result)
  }).pipe(Effect.provide(lock))

export const withThreadLock = <A, E, R>(
  filename: string,
  threadId: ThreadId,
  run: Effect.Effect<A, E, R>,
) =>
  underThreadLock(
    threadId,
    run,
    Layer.unwrap(
      threadLockPath(filename, threadId).pipe(Effect.map((path) => SqliteFileLock.layer(path, 0))),
    ),
    'Busy',
  )

const threadActivityPath = (filename: string, threadId: ThreadId) =>
  threadLockPath(filename, threadId).pipe(Effect.map((path) => `${path}.active`))

export const trackThreadRun = <A, E, R>(
  filename: string,
  threadId: ThreadId,
  run: Effect.Effect<A, E, R>,
) =>
  underThreadLock(
    threadId,
    run,
    Layer.unwrap(
      threadActivityPath(filename, threadId).pipe(
        Effect.map((path) => SqliteFileLock.activityLayer(path)),
      ),
    ),
    'Unavailable',
  )

export const threadRunIsLive = (filename: string, threadId: ThreadId) =>
  threadActivityPath(filename, threadId).pipe(
    Effect.flatMap((path) => SqliteFileLock.isActive(path)),
  )

export type RunOutput =
  | {
      readonly _tag: 'TextDelta'
      readonly threadId: ThreadId
      readonly runId: RunId
      readonly responseId: ResponseId
      readonly text: string
    }
  | { readonly _tag: 'EventAppended'; readonly threadId: ThreadId; readonly event: ThreadEvent }

type RunUsage = ModelUsage & { readonly responses: number }

export class RunObservation extends Context.Service<
  RunObservation,
  {
    readonly subscribe: Effect.Effect<PubSub.Subscription<RunOutput>, never, Scope.Scope>
    readonly usage: Effect.Effect<RunUsage>
  }
>()('@harness/thread-runtime/RunObservation') {}

const observeRun = Layer.effectContext(
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const provider = yield* ModelProvider
    const output = yield* Effect.acquireRelease(PubSub.unbounded<RunOutput>(), PubSub.shutdown)
    const appends = yield* Semaphore.make(1)

    const usage = yield* Ref.make<RunUsage>({
      responses: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })

    const publish = (threadId: ThreadId, event: ThreadEvent) =>
      PubSub.publish(output, { _tag: 'EventAppended', threadId, event })

    return Context.make(RunObservation, {
      subscribe: PubSub.subscribe(output),
      usage: Ref.get(usage),
    }).pipe(
      Context.add(ThreadStore, {
        read: store.read,
        append: (threadId, data) =>
          appends.withPermit(
            store.append(threadId, data).pipe(
              Effect.tap((event) => publish(threadId, event)),
              Effect.uninterruptible,
            ),
          ),
        appendBatch: (threadId, events) =>
          appends.withPermit(
            store
              .appendBatch(threadId, events)
              .pipe(
                Effect.tap(Effect.forEach((event) => publish(threadId, event), { discard: true })),
                Effect.uninterruptible,
              ),
          ),
      }),
      Context.add(ModelProvider, {
        ...provider,
        stream: (request) =>
          provider.stream(request).pipe(
            Stream.tap((event) => {
              switch (event._tag) {
                case 'TextDelta':
                  return PubSub.publish(output, {
                    ...event,
                    threadId: request.threadId,
                    runId: request.runId,
                    responseId: request.responseId,
                  }).pipe(Effect.asVoid)
                case 'ResponseEnded':
                  return Ref.update(usage, (total) => ({
                    responses: total.responses + 1,
                    input: total.input + event.usage.input,
                    output: total.output + event.usage.output,
                    cacheRead: total.cacheRead + event.usage.cacheRead,
                    cacheWrite: total.cacheWrite + event.usage.cacheWrite,
                  }))
                default:
                  return Effect.void
              }
            }),
          ),
      }),
    )
  }),
)

export const workToolServices = Layer.mergeAll(FileMutationLocks.layer, CommandSessions.layer).pipe(
  Layer.provide(BunServices.layer),
)

const workTools = workToolsLayer.pipe(Layer.provide(BunServices.layer))

export const liveProviders = (cwd: string) =>
  modelRouterLayer([codexLayerBun, claudeLayer({ cwd }).pipe(Layer.provide(BunServices.layer))])

export const runtimeConfiguration = (
  thread: Pick<StoredThread, 'systemPrompt' | 'toolMode'> &
    Omit<typeof ModelSettings.Service, 'toolMode'>,
): typeof ModelSettings.Service => ({
  model: thread.model,
  thinking: thread.thinking,
  speed: thread.speed,
  systemPrompt: thread.systemPrompt,
  toolMode: thread.toolMode === 'code' ? 'code-mode' : 'direct',
})

export const harnessRuntimeLayer = (
  filename: string,
  cwd: string,
  configuration: typeof ModelSettings.Service,
) =>
  AgentLoop.layer.pipe(
    Layer.provide([
      workTools,
      Layer.succeed(ModelSettings, configuration),
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
    ]),
    Layer.provideMerge(observeRun.pipe(Layer.provide(ThreadStore.sqlite(filename)))),
  )
