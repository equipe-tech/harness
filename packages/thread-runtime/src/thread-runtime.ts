import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop, CommandSessionRecovery } from '@harness/agent-loop/agent-loop'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import {
  batchThreadLookup,
  canonicalDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'
import { lifecycleEvent, ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { workerRolePrompt } from '@harness/agent-loop/worker-role'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import type { WorkerRole } from '@harness/contracts/worker-role'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { closeLostCommandSessions } from '@harness/tools/command-session-closure'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Context, Data, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { observeRun } from './run-observation.ts'
import { runStorage } from './run-storage.ts'
import { workLoop } from './runtime-tools.ts'
import type { RuntimeLoop } from './runtime-tools.ts'
import { storedMemory } from './saved-memory.ts'
import { storedProjects } from './saved-projects.ts'
import type { ProjectHasFailedStart, SavedProject } from './saved-projects.ts'
import { storedTaskWorktrees } from './task-worktrees.ts'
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
import { storedThreadStorage } from './thread-storage.ts'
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
  readOnly: Schema.BooleanFromBit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
}).pipe(
  Schema.encodeKeys({
    systemPrompt: 'system_prompt',
    archivedAt: 'archived_at',
    readOnly: 'read_only',
  }),
)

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
      task?: Parameters<typeof workerColumns>[0],
    ) => Effect.Effect<void, ThreadCatalogError>
    readonly createdBy: (
      origin: InputId,
    ) => Effect.Effect<Option.Option<ThreadId>, ThreadCatalogError>
    readonly addProject: (path: string) => Effect.Effect<string | null, ThreadCatalogError>
    readonly hasProject: (path: string) => Effect.Effect<boolean, ThreadCatalogError>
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
    readonly memory: ReturnType<typeof storedMemory>
    readonly archives: ThreadArchives
    readonly starts: ReturnType<typeof storedThreadStarts>
    readonly storage: ReturnType<typeof storedThreadStorage>
    readonly branches: ThreadBranches
    readonly deletions: ThreadDeletions
    readonly taskWorktrees: ReturnType<typeof storedTaskWorktrees>
    readonly organization: ThreadOrganization
  }
>()('@harness/thread-runtime/ThreadCatalog') {}

type WorkerTask = {
  readonly settings?: ThreadSettings | undefined
  readonly role?: WorkerRole | undefined
}

type WorkerCheckout = {
  readonly cwd: string
  readonly systemPrompt: string
  readonly project: string
}

const checkoutColumns = (checkout: WorkerCheckout | undefined) =>
  checkout ?? { cwd: null, systemPrompt: null, project: null }

const workerColumns = ({
  settings,
  role,
  checkout,
}: WorkerTask & { readonly checkout?: WorkerCheckout | undefined } = {}) => {
  const chosen: Partial<ThreadSettings> = settings ?? {}
  const { model = null, thinking = null, speed = null } = chosen

  return {
    model,
    thinking,
    speed,
    prompt: role ? workerRolePrompt(role) : '',
    readOnly: role?.readOnly ? 1 : 0,
    ...checkoutColumns(checkout),
  }
}

const findStoredThread = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedThread,
    execute: (id) => sql`SELECT * FROM threads WHERE id = ${id}`,
  })

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id).pipe(batchThreadLookup)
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
  const output = yield* ToolOutputSpill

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
    starts: storedThreadStarts(sql, savedProjects.includes),
    storage: storedThreadStorage(sql),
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
    prepareWorker: (id, coordinator, task) => {
      const { cwd, systemPrompt, project, ...columns } = workerColumns(task)
      const { model, thinking, speed, prompt, readOnly } = columns

      return sql`
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project, coordinator, read_only)
        SELECT ${id}, COALESCE(${cwd}, cwd), COALESCE(${systemPrompt}, system_prompt) || ${prompt},
          COALESCE(${model}, model), COALESCE(${thinking}, thinking), COALESCE(${speed}, speed),
          account, COALESCE(${project}, project), ${coordinator}, ${readOnly}
        FROM threads WHERE id = ${coordinator}
        ON CONFLICT (id) DO NOTHING
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      )
    },
    createdBy: (origin) =>
      byOrigin(origin).pipe(
        Effect.map(Option.map(({ id }) => id)),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
    projects: savedProjects.list.pipe(Effect.map((rows) => rows.map(({ path }) => path))),
    hasProject: savedProjects.includes,
    savedProjects: savedProjects.list,
    renameProject: savedProjects.rename,
    removeProject: savedProjects.remove,
    restoreThreadProject: savedProjects.restoreThreadProject,
    defaultFolder: workspaceSettings.defaultFolder,
    saveDefaultFolder: workspaceSettings.saveDefaultFolder,
    worktrees: (project) =>
      sql<{ readonly cwd: string }>`
        SELECT cwd FROM threads WHERE project = ${project} AND cwd <> ${project}
          AND coordinator IS NULL AND cwd NOT IN (SELECT path FROM reclaimed_worktrees)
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
    memory: storedMemory(sql, savedProjects.includes),
    archives: storedThreadArchives(sql),
    branches,
    deletions: storedThreadDeletions(sql, output.purge),
    taskWorktrees: storedTaskWorktrees(sql),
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
        Layer.provide(ToolOutputSpill.forDatabase(filename)),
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

const threadLocksDirectory = (filename: string) =>
  canonicalDatabase(filename).pipe(
    Effect.map((database) => join(dirname(database), 'thread-locks')),
  )

const threadLockPath = (directory: string, threadId: ThreadId) => {
  const key = new Bun.CryptoHasher('sha256').update(threadId).digest('hex')

  return join(directory, `${key}.lock`)
}

const threadActivityPath = (directory: string, threadId: ThreadId) =>
  `${threadLockPath(directory, threadId)}.active`

const threadLock =
  (mode: 'Immediate' | 'Exclusive', hold = SqliteFileLock.hold) =>
  <A, E, R>(filename: string, threadId: ThreadId, run: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const directory = yield* threadLocksDirectory(filename)

      const path =
        mode === 'Immediate'
          ? threadLockPath(directory, threadId)
          : threadActivityPath(directory, threadId)

      const result = yield* hold(path, mode, Effect.result(run)).pipe(
        Effect.mapError(
          ({ reason }) =>
            new ThreadLockError({
              threadId,
              reason: reason === 'Timeout' && mode === 'Immediate' ? 'Busy' : 'Unavailable',
            }),
        ),
      )

      return yield* Effect.fromResult(result)
    })

export const withThreadLock = threadLock('Immediate')
export const trackThreadRun = threadLock('Exclusive')

export const makeThreadLocks = () => {
  const hold = SqliteFileLock.makeReservations()

  return {
    withThreadLock: threadLock('Immediate', hold),
    trackThreadRun: threadLock('Exclusive', hold),
  }
}

const checkRun = (directory: string) => (threadId: ThreadId) =>
  SqliteFileLock.isActive(threadActivityPath(directory, threadId))

export const threadRunIsLive = (filename: string, threadId: ThreadId) =>
  threadLocksDirectory(filename).pipe(Effect.flatMap((directory) => checkRun(directory)(threadId)))

export const threadRunProbe = Effect.fnUntraced(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* threadLocksDirectory(filename)
  const exists = yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => true))

  return exists ? checkRun(directory) : undefined
})

export { readThreadMemory } from './memory-reader.ts'

export { runtimeToolDefinitions, workToolServices } from './runtime-tools.ts'

export type { RuntimeLoop } from './runtime-tools.ts'

export const runtimeConfiguration = (
  thread: Omit<typeof ModelSettings.Service, 'preferredAccount' | 'readOnlyTools'> & {
    readonly account?: string | null | undefined
    readonly readOnly?: boolean | undefined
  },
): typeof ModelSettings.Service => ({
  model: thread.model,
  thinking: thread.thinking,
  speed: thread.speed,
  systemPrompt: thread.systemPrompt,
  ...(typeof thread.account === 'string' && { preferredAccount: thread.account }),
  ...(thread.readOnly && { readOnlyTools: true }),
})

export const makeThreadRuntime = (filename: string, loop: RuntimeLoop = workLoop) => {
  const observe = Layer.build(observeRun.pipe(Layer.provide(ThreadStore.sqlite(filename))))
  const spill = Layer.build(ToolOutputSpill.forDatabase(filename))
  const storage = Layer.build(runStorage(filename))

  return Effect.fnUntraced(function* (cwd: string, configuration: typeof ModelSettings.Service) {
    const observed = yield* observe

    const sessions = Context.make(ThreadStore, Context.get(observed, ThreadStore)).pipe(
      Context.add(CommandSessions, yield* CommandSessions),
    )

    const services = Context.mergeAll(observed, yield* storage, yield* spill).pipe(
      Context.add(CommandSessionRecovery, (threadId, open) =>
        Effect.provideContext(closeLostCommandSessions(threadId, open), sessions),
      ),
      Context.add(ModelSettings, configuration),
      Context.add(ToolWorkingDirectory, ToolWorkingDirectory.fixed(cwd)),
    )

    return Context.add(observed, AgentLoop, yield* Effect.provideContext(loop, services))
  })
}

export const harnessRuntimeLayer = (
  filename: string,
  cwd: string,
  configuration: typeof ModelSettings.Service,
  loop?: RuntimeLoop,
) => Layer.effectContext(makeThreadRuntime(filename, loop)(cwd, configuration))
