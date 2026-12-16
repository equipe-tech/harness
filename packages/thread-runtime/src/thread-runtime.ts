import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import { DirectoryInstructions } from '@harness/agent-loop/directory-instructions'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import {
  canonicalDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'
import { lifecycleEvent, ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { closeLostCommandSessions } from '@harness/tools/command-session-closure'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { makeWorkToolsLayer, workToolsLayer } from '@harness/tools/work-tools'
import { Context, Data, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { observeRun } from './run-observation.ts'
import { storedProjects } from './saved-projects.ts'
import type { ProjectHasFailedStart, SavedProject } from './saved-projects.ts'
import { storedThreadArchives } from './thread-archives.ts'
import type { ThreadArchives } from './thread-archives.ts'
import { storedThreadBranches } from './thread-branches.ts'
import type { AutomaticBranch, ThreadBranches } from './thread-branches.ts'
import { onFindError, onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { migrateThreadCatalog } from './thread-catalog-schema.ts'
import { storedThreadDeletions } from './thread-deletions.ts'
import type { ThreadDeletions } from './thread-deletions.ts'
import { storedThreadOrganization } from './thread-organization.ts'
import type { ThreadOrganization } from './thread-organization.ts'
import { markSavedThreadRead } from './thread-read-sequence.ts'
import { storedThreadSettings } from './thread-settings.ts'
import type { ThreadSettingsOpenRun } from './thread-settings.ts'
import { storedThreadStarts } from './thread-starts.ts'
import { storedWorkspaceSettings } from './workspace-settings.ts'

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

type SettingsError = Effect.Error<ReturnType<ReturnType<typeof storedThreadSettings>['update']>>

const onSettingsError = (cause: SettingsError) =>
  cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause)

export class ThreadCatalog extends Context.Service<
  ThreadCatalog,
  {
    readonly create: (
      thread: Omit<StoredThread, 'account'> & {
        readonly startId?: ThreadId | undefined
        readonly account?: string | undefined
        readonly automaticBranch?: AutomaticBranch | undefined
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
    readonly addProject: (path: string) => Effect.Effect<string | null, ThreadCatalogError>
    readonly projects: Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly savedProjects: Effect.Effect<ReadonlyArray<SavedProject>, ThreadCatalogError>
    readonly renameProject: (path: string, name: string) => Effect.Effect<void, ThreadCatalogError>
    readonly restoreThreadProject: (id: ThreadId) => Effect.Effect<void, ThreadCatalogError>
    readonly removeProject: (
      path: string,
      at: number,
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun | ProjectHasFailedStart>
    readonly defaultFolder: Effect.Effect<Option.Option<string>, ThreadCatalogError>
    readonly saveDefaultFolder: (path: string) => Effect.Effect<void, ThreadCatalogError>
    readonly worktrees: (
      project: string,
    ) => Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly markRead: (
      id: ThreadId,
      sequence: number,
    ) => Effect.Effect<boolean, ThreadCatalogError>
    readonly find: (id: ThreadId) => Effect.Effect<Option.Option<SavedThread>, ThreadCatalogError>
    readonly openRunDirectories: Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly ensureSettingsEditable: (
      id: ThreadId,
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly updateSettings: (
      id: ThreadId,
      settings: ThreadSettings & { readonly account?: string | null | undefined },
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly archives: ThreadArchives
    readonly starts: ReturnType<typeof storedThreadStarts>
    readonly branches: ThreadBranches
    readonly deletions: ThreadDeletions
    readonly organization: ThreadOrganization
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
  }).pipe(Effect.provide(threadDatabaseReader(filename)))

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
          WHERE thread_id = t.id AND ${lifecycleEvent(sql)} AND ${tag} IN ${sql.in(runLifecycleTags)}
          ORDER BY sequence DESC LIMIT 1
        ) NOT IN ('RunEnded', 'RunCancelled', 'RunPaused') OR (
          SELECT ${tag} FROM thread_events
          WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1
        ) = 'InputQueued')
        ORDER BY t.id
      `,
    })()
  }).pipe(Effect.provide(threadDatabaseReader(filename)))

const makeThreadCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* migrateThreadCatalog(sql)

  const insert = SqlSchema.findOne({
    Result: Schema.Struct({ id: ThreadId }),
    Request: Schema.Struct({
      id: ThreadId,
      ...StoredThread.fields,
      project: Schema.NullOr(Schema.String),
      origin: Schema.NullOr(InputId),
    }),
    execute: ({ id, cwd, systemPrompt, model, thinking, speed, account, project, origin }) => sql`
      INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project, origin_input)
      SELECT ${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${account}, ${project}, ${origin}
      WHERE NOT EXISTS (SELECT 1 FROM thread_starts WHERE origin_input = ${origin} AND id <> ${id})
      RETURNING id
    `,
  })

  const byOrigin = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (origin) => sql`SELECT id FROM threads WHERE origin_input = ${origin}`,
  })

  const find = findStoredThread(sql)

  const settings = storedThreadSettings(sql)
  const workspaceSettings = storedWorkspaceSettings(sql)
  const savedProjects = storedProjects(sql)
  const { record, branches } = storedThreadBranches(sql)

  return ThreadCatalog.of({
    starts: storedThreadStarts(sql, savedProjects.list),
    create: ({ startId, project, origin, account, automaticBranch, ...thread }) => {
      const id = startId ?? ThreadId.make(crypto.randomUUID())

      const save = insert({
        id,
        ...thread,
        account: account ?? null,
        project: project ?? null,
        origin: origin ?? null,
      })

      const create =
        automaticBranch === undefined
          ? save
          : sql.withTransaction(
              Effect.andThen(
                save,
                record({
                  ...automaticBranch,
                  path: thread.cwd,
                  project: project ?? thread.cwd,
                  owner: id,
                }),
              ),
            )

      return create.pipe(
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
    projects: savedProjects.list.pipe(Effect.map((rows) => rows.map(({ path }) => path))),
    savedProjects: savedProjects.list,
    renameProject: savedProjects.rename,
    removeProject: savedProjects.remove,
    restoreThreadProject: savedProjects.restoreThreadProject,
    defaultFolder: workspaceSettings.defaultFolder,
    saveDefaultFolder: workspaceSettings.saveDefaultFolder,
    worktrees: (project) =>
      sql<{ readonly cwd: string }>`
        SELECT cwd FROM threads WHERE project = ${project} AND cwd <> ${project}
          AND cwd NOT IN (SELECT path FROM reclaimed_worktrees)
        GROUP BY cwd ORDER BY cwd
      `.pipe(
        Effect.map((rows) => rows.map(({ cwd }) => cwd)),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    addProject: savedProjects.add,
    markRead: (id, sequence) =>
      markSavedThreadRead(sql, id, sequence).pipe(Effect.mapError(onUpdateError)),
    find: (id) =>
      find(id).pipe(
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    openRunDirectories: settings.openRunDirectories.pipe(Effect.mapError(onFindError)),
    ensureSettingsEditable: (id) =>
      settings.ensureEditable(id).pipe(Effect.mapError(onSettingsError)),
    updateSettings: (id, next) => settings.update(id, next).pipe(Effect.mapError(onSettingsError)),
    archives: storedThreadArchives(sql),
    branches,
    deletions: storedThreadDeletions(sql),
    organization: storedThreadOrganization(sql),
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
        Layer.provide(threadDatabaseWriter(filename)),
      )
    }),
  ).pipe(
    Layer.provide(BunServices.layer),
    Layer.catch((error) =>
      Layer.effect(ThreadCatalog, new ThreadCatalogError({ operation: 'open', cause: error })),
    ),
  )

export class ThreadLockError extends Data.TaggedError('ThreadLockError')<{
  readonly threadId: ThreadId
  readonly reason: 'Busy' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Busy'
      ? `Thread ${this.threadId} is already open in another harness process.`
      : `Could not lock thread ${this.threadId}.`
  }
}

export { canonicalDatabase } from '@harness/agent-loop/thread-database'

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

export const workToolServices = (filename: string, commands = CommandSessions.layer) =>
  Layer.mergeAll(patchLocks(filename), commands).pipe(Layer.provide(BunServices.layer))

const workTools = (renameBranch?: Tool) =>
  (renameBranch ? makeWorkToolsLayer(renameBranch) : workToolsLayer).pipe(
    Layer.provide(BunServices.layer),
  )

export const runtimeToolDefinitions = (
  filename: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch?: Tool,
) => {
  const registry = workTools(renameBranch)

  return Effect.map(ToolRegistry, ({ definitions }) => {
    const catalog = codeModeCatalog(definitions, models)

    const worker = renameBranch
      ? codeModeCatalog(definitions.filter(({ name }) => name !== renameBranch.definition.name))
      : catalog

    return {
      coordinator: catalog.coordinator,
      worker: worker.worker,
      loop: AgentLoop.layerWithCatalog((delegates) => (delegates ? catalog : worker)).pipe(
        Layer.provide(registry),
      ),
    }
  }).pipe(
    Effect.provide(registry),
    Effect.provide([ThreadStore.sqlite(filename), workToolServices(filename)]),
  )
}

export type RuntimeLoop = Effect.Success<ReturnType<typeof runtimeToolDefinitions>>['loop']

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

    const services = Context.pick(
      ThreadStore,
      CommandSessions,
    )(yield* Effect.context<ThreadStore | CommandSessions>())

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
  loop: RuntimeLoop = AgentLoop.layer.pipe(Layer.provide(workTools())),
) =>
  closeLostSessionsBeforeRun.pipe(
    Layer.provide(loop),
    Layer.provide([
      AttachmentStore.sqlite(filename).pipe(Layer.provide(BunServices.layer)),
      QuotaLedger.sqlite(filename).pipe(
        Layer.catch(() =>
          QuotaLedger.discard.pipe(Layer.tap(() => Effect.logWarning('Quota ledger unavailable.'))),
        ),
      ),
      Layer.succeed(ModelSettings, configuration),
      ToolWorkingDirectory.layer(cwd),
      DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
    ]),
    Layer.provideMerge(observeRun.pipe(Layer.provide(ThreadStore.sqlite(filename)))),
  )
