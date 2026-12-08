import { basename, dirname, join, resolve } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { modelToolDefinitions } from '@harness/agent-loop/code-mode-tools'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { closeLostCommandSessions } from '@harness/tools/command-session-closure'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { workToolsLayer } from '@harness/tools/work-tools'
import { Context, Data, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { observeRun } from './run-observation.ts'
import { migrateThreadArchives, storedThreadArchives } from './thread-archives.ts'
import type { ThreadArchives } from './thread-archives.ts'
import { ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadDeletions } from './thread-deletions.ts'
import type { ThreadDeletions } from './thread-deletions.ts'
import { markSavedThreadRead } from './thread-read-sequence.ts'
import { storedThreadSettings } from './thread-settings.ts'
import type { ThreadSettingsOpenRun } from './thread-settings.ts'

const StoredThread = Schema.Struct({
  cwd: Schema.NonEmptyString,
  systemPrompt: Schema.String,
  ...ThreadSettings.fields,
  account: Schema.NullOr(Schema.NonEmptyString),
})

export type StoredThread = typeof StoredThread.Type

const SavedThread = Schema.Struct({
  ...StoredThread.fields,
  coordinator: Schema.NullOr(ThreadId),
  project: Schema.NullOr(Schema.NonEmptyString),
  archivedAt: Schema.NullOr(Schema.Natural),
})

export type SavedThread = typeof SavedThread.Type

const onUpdateError = (cause: unknown) => new ThreadCatalogError({ operation: 'update', cause })

type SettingsError = Effect.Error<ReturnType<ReturnType<typeof storedThreadSettings>['update']>>

const onSettingsError = (cause: SettingsError) =>
  cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause)

export class ThreadCatalog extends Context.Service<
  ThreadCatalog,
  {
    readonly create: (
      thread: Omit<StoredThread, 'account'> & {
        readonly account?: string | undefined
        readonly project?: string | undefined
        readonly origin?: InputId | undefined
      },
    ) => Effect.Effect<ThreadId, ThreadCatalogError>
    readonly prepareWorker: (
      id: ThreadId,
      coordinator: ThreadId,
      settings?: ThreadSettings,
    ) => Effect.Effect<void, ThreadCatalogError>
    readonly createdBy: (
      origin: InputId,
    ) => Effect.Effect<Option.Option<ThreadId>, ThreadCatalogError>
    readonly addProject: (path: string) => Effect.Effect<void, ThreadCatalogError>
    readonly projects: Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly worktrees: (
      project: string,
    ) => Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly markRead: (
      id: ThreadId,
      sequence: number,
    ) => Effect.Effect<boolean, ThreadCatalogError>
    readonly find: (id: ThreadId) => Effect.Effect<Option.Option<SavedThread>, ThreadCatalogError>
    readonly ensureSettingsEditable: (
      id: ThreadId,
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly updateSettings: (
      id: ThreadId,
      settings: ThreadSettings & { readonly account?: string | null | undefined },
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly archives: ThreadArchives
    readonly deletions: ThreadDeletions
  }
>()('@harness/thread-runtime/ThreadCatalog') {}

const findStoredThread = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedThread,
    execute: (id) => sql`
    SELECT cwd, system_prompt AS systemPrompt, model, thinking, speed, account, coordinator,
      project, archived_at AS archivedAt
    FROM threads WHERE id = ${id}
  `,
  })

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id)
  }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))

const OpenWorker = Schema.Struct({ worker: ThreadId, coordinator: ThreadId })

export const readOpenWorkers = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const ready = yield* sql`
      SELECT 1
      WHERE EXISTS (SELECT 1 FROM pragma_table_info('threads') WHERE name = 'coordinator')
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_events')
    `

    if (ready.length === 0) {
      return []
    }

    const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`

    return yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: OpenWorker,
      execute: () => sql`
        SELECT t.id AS worker, t.coordinator FROM threads t
        WHERE t.coordinator IS NOT NULL AND ((
          SELECT ${tag} FROM thread_events
          WHERE thread_id = t.id AND ${tag} IN ${sql.in(runLifecycleTags)}
          ORDER BY sequence DESC LIMIT 1
        ) NOT IN ('RunEnded', 'RunCancelled', 'RunPaused') OR (
          SELECT ${tag} FROM thread_events
          WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1
        ) = 'InputQueued')
        ORDER BY t.id
      `,
    })()
  }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))

const makeThreadCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const schemaReady = sql`
    SELECT 1
    WHERE (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('project', 'origin_input', 'read_sequence', 'coordinator', 'account', 'archived_at')) = 6
      AND NOT EXISTS (SELECT 1 FROM pragma_table_info('threads') WHERE name = 'tool_mode')
      AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'reclaimed_worktrees', 'discarded_worktrees')) = 3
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
            speed TEXT NOT NULL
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

        if (!named('coordinator')) {
          yield* sql`ALTER TABLE threads ADD COLUMN coordinator TEXT`
        }

        if (!named('account')) {
          yield* sql`ALTER TABLE threads ADD COLUMN account TEXT`
        }

        yield* migrateThreadArchives(sql, named('archived_at'))

        if (named('tool_mode')) {
          yield* sql`ALTER TABLE threads DROP COLUMN tool_mode`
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
    execute: ({ id, cwd, systemPrompt, model, thinking, speed, account, project, origin }) => sql`
      INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project, origin_input)
      VALUES (${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${account}, ${project}, ${origin})
    `,
  })

  const byOrigin = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (origin) => sql`SELECT id FROM threads WHERE origin_input = ${origin}`,
  })

  const find = findStoredThread(sql)

  const settings = storedThreadSettings(sql)

  return ThreadCatalog.of({
    create: ({ project, origin, account, ...thread }) => {
      const id = ThreadId.make(crypto.randomUUID())

      return insert({
        id,
        ...thread,
        account: account ?? null,
        project: project ?? null,
        origin: origin ?? null,
      }).pipe(
        Effect.as(id),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      )
    },
    prepareWorker: (id, coordinator, settings) =>
      sql`
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project, coordinator)
        SELECT ${id}, cwd, system_prompt, COALESCE(${settings?.model ?? null}, model),
          COALESCE(${settings?.thinking ?? null}, thinking),
          COALESCE(${settings?.speed ?? null}, speed), account, project, ${coordinator}
        FROM threads WHERE id = ${coordinator}
        ON CONFLICT (id) DO NOTHING
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      ),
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
          AND cwd NOT IN (SELECT path FROM reclaimed_worktrees)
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
    markRead: (id, sequence) =>
      markSavedThreadRead(sql, id, sequence).pipe(Effect.mapError(onUpdateError)),
    find: (id) =>
      find(id).pipe(
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    ensureSettingsEditable: (id) =>
      settings.ensureEditable(id).pipe(Effect.mapError(onSettingsError)),
    updateSettings: (id, next) => settings.update(id, next).pipe(Effect.mapError(onSettingsError)),
    archives: storedThreadArchives(sql),
    deletions: storedThreadDeletions(sql),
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

export const canonicalDatabase = (filename: string) =>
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

const patchLocks = (filename: string) =>
  Layer.unwrap(
    canonicalDatabase(filename).pipe(
      Effect.map((database) =>
        FileMutationLocks.layerDirectory(join(dirname(database), 'patch-locks')),
      ),
    ),
  )

export const workToolServices = (filename: string) =>
  Layer.mergeAll(patchLocks(filename), CommandSessions.layer).pipe(Layer.provide(BunServices.layer))

const workTools = workToolsLayer.pipe(Layer.provide(BunServices.layer))

export const runtimeToolDefinitions = (filename: string, models: ReadonlyArray<ModelCapability>) =>
  Effect.map(ToolRegistry, ({ definitions }) => ({
    coordinator: modelToolDefinitions(definitions, models),
    worker: modelToolDefinitions(definitions),
  })).pipe(
    Effect.provide(workTools),
    Effect.provide([ThreadStore.sqlite(filename), workToolServices(filename)]),
  )

export const runtimeConfiguration = (
  thread: Omit<typeof ModelSettings.Service, 'preferredAccount'> & {
    readonly account?: string | null | undefined
  },
): typeof ModelSettings.Service => ({
  model: thread.model,
  thinking: thread.thinking,
  speed: thread.speed,
  systemPrompt: thread.systemPrompt,
  ...(typeof thread.account === 'string' && { preferredAccount: thread.account }),
})

const closeLostSessionsBeforeRun = Layer.effect(
  AgentLoop,
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const services = yield* Effect.context<ThreadStore | CommandSessions>()

    return AgentLoop.of({
      ...loop,
      run: (threadId) =>
        closeLostCommandSessions(threadId).pipe(
          Effect.provide(services),
          Effect.andThen(loop.run(threadId)),
        ),
    })
  }),
)

export const harnessRuntimeLayer = (
  filename: string,
  cwd: string,
  configuration: typeof ModelSettings.Service,
) =>
  closeLostSessionsBeforeRun.pipe(
    Layer.provide(AgentLoop.layer),
    Layer.provide([
      workTools,
      AttachmentStore.sqlite(filename).pipe(Layer.provide(BunServices.layer)),
      QuotaLedger.sqlite(filename).pipe(
        Layer.catch(() =>
          QuotaLedger.discard.pipe(Layer.tap(() => Effect.logWarning('Quota ledger unavailable.'))),
        ),
      ),
      Layer.succeed(ModelSettings, configuration),
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
    ]),
    Layer.provideMerge(observeRun.pipe(Layer.provide(ThreadStore.sqlite(filename)))),
  )
