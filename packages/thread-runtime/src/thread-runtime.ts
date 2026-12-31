import { dirname } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop, CommandSessionRecovery } from '@harness/agent-loop/agent-loop'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import { ParentThreads } from '@harness/agent-loop/parent-threads'
import type { Inheritance } from '@harness/agent-loop/parent-threads'
import { StandingOrders } from '@harness/agent-loop/standing-orders'
import {
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'
import { lifecycleEvent, ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { workerPrompt } from '@harness/agent-loop/worker-role'
import type { CaptainRole } from '@harness/contracts/captain'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import type { WorkerRole } from '@harness/contracts/worker-role'
import { closeLostCommandSessions } from '@harness/tools/command-session-closure'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Context, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { storedCaptainAppointment } from './captain-appointment.ts'
import { storedStandingOrders, threadStandingOrders } from './captain-orders.ts'
import { storedCaptainWork } from './captain-work.ts'
import { parentThreads } from './parent-threads.ts'
import { makeResidentThreads } from './resident-threads.ts'
import { observeRun } from './run-observation.ts'
import { attachmentStorage, onDemand, quotaStorage } from './run-storage.ts'
import { workLoop } from './runtime-tools.ts'
import type { RuntimeLoop } from './runtime-tools.ts'
import { storedMemory } from './saved-memory.ts'
import { storedProjects } from './saved-projects.ts'
import type { ProjectHasFailedStart, SavedProject } from './saved-projects.ts'
import { findStoredThread, isWorker, readStoredThread } from './saved-thread.ts'
import type { SavedThread } from './saved-thread.ts'
import { storedSideChats } from './side-chats.ts'
import type { SideChats } from './side-chats.ts'
import { startDate } from './start-date.ts'
import { storedTaskWorktrees } from './task-worktrees.ts'
import { storedThreadArchives } from './thread-archives.ts'
import type { ThreadArchives } from './thread-archives.ts'
import { storedThreadBranches } from './thread-branches.ts'
import type { ThreadBranches } from './thread-branches.ts'
import { onFindError, onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { migrateThreadCatalog } from './thread-catalog-schema.ts'
import { storedThreadDeletions } from './thread-deletions.ts'
import type { ThreadDeletions } from './thread-deletions.ts'
import { storedThreadOrganization } from './thread-organization.ts'
import type { ThreadOrganization } from './thread-organization.ts'
import { storedThreadPlacement } from './thread-placement.ts'
import { markSavedThreadRead } from './thread-read-sequence.ts'
import { workerRow } from './thread-relation.ts'
import { storedThreadSettings } from './thread-settings.ts'
import type { ThreadSettingsOpenRun } from './thread-settings.ts'
import { storedThreadStarts } from './thread-starts.ts'
import { storedThreadStorage } from './thread-storage.ts'
import { storedWorkspaceSettings } from './workspace-settings.ts'
import { storedWorktreeRemovals } from './worktree-removals.ts'
import type { WorktreeRemovals } from './worktree-removals.ts'

export { projectListing } from './saved-projects.ts'

export { isWorker, readStoredThread }

export type { SavedThread }

type SettingsError = Effect.Error<ReturnType<ReturnType<typeof storedThreadSettings>['update']>>

const onSettingsError = (cause: SettingsError) =>
  cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause)

export class ThreadCatalog extends Context.Service<
  ThreadCatalog,
  {
    readonly create: ReturnType<typeof storedThreadPlacement>
    readonly captain: ReturnType<typeof storedCaptainAppointment>
    readonly captainWork: ReturnType<typeof storedCaptainWork>
    readonly standingOrders: ReturnType<typeof storedStandingOrders>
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
    readonly read: (id: ThreadId) => ReturnType<typeof readStoredThread>
    readonly openRunDirectories: Effect.Effect<ReadonlyArray<string>, ThreadCatalogError>
    readonly openRun: (id: ThreadId) => Effect.Effect<RunId | undefined, ThreadCatalogError>
    readonly ensureSettingsEditable: (
      id: ThreadId,
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly updateSettings: (
      id: ThreadId,
      settings: ThreadSettings & { readonly account?: string | null | undefined },
    ) => Effect.Effect<void, ThreadCatalogError | ThreadSettingsOpenRun>
    readonly memory: ReturnType<typeof storedMemory>
    readonly archives: ThreadArchives
    readonly sideChats: SideChats
    readonly starts: ReturnType<typeof storedThreadStarts>
    readonly storage: ReturnType<typeof storedThreadStorage>
    readonly branches: ThreadBranches
    readonly deletions: ThreadDeletions
    readonly removals: WorktreeRemovals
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
    prompt: workerPrompt(role),
    readOnly: role?.readOnly ? 1 : 0,
    ...(checkout ?? { cwd: null, systemPrompt: null, project: null }),
  }
}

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

    const marked = yield* sql`
      SELECT 1 FROM pragma_table_info('threads') WHERE name = 'side_access'
    `

    const worker = marked.length > 0 ? workerRow(sql) : sql`t.coordinator IS NOT NULL`
    const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`

    return yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: OpenWorker,
      execute: () => sql`
        SELECT t.id AS worker, t.coordinator FROM threads t
        WHERE ${worker} AND ((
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

const makeThreadCatalog = Effect.fnUntraced(function* (filename: string, resident: boolean) {
  const sql = yield* SqlClient.SqlClient
  const output = yield* ToolOutputSpill

  yield* migrateThreadCatalog(sql)

  const byOrigin = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({ id: ThreadId }),
    execute: (origin) => sql`SELECT id FROM threads WHERE origin_input = ${origin}`,
  })

  const database = resident ? yield* serverDatabase(filename) : undefined

  const residents = database
    ? yield* makeResidentThreads({ reader: database.reader, writer: sql })
    : undefined

  const lookup = residents?.find ?? ((_id, load) => load)
  const change = residents?.change ?? ((write) => write)
  const find = findStoredThread(sql)

  const settings = storedThreadSettings(sql)
  const workspaceSettings = storedWorkspaceSettings(sql)
  const savedProjects = storedProjects(sql)
  const { record, branches } = storedThreadBranches(sql)
  const storage = storedThreadStorage(sql)
  const archives = storedThreadArchives(sql)
  const sideChats = storedSideChats(sql)
  const deletions = storedThreadDeletions(sql, output.purge)

  const captain = storedCaptainAppointment(sql, filename, savedProjects.includes)

  return ThreadCatalog.of({
    captain: {
      ...captain,
      appoint: (request) => change(captain.appoint(request), request.replaces),
    },
    captainWork: storedCaptainWork(sql, filename),
    standingOrders: storedStandingOrders(sql, savedProjects.includes),
    starts: storedThreadStarts(sql, savedProjects.includes, filename),
    storage: {
      ...storage,
      reconnect: (request, register) => change(storage.reconnect(request, register), request.id),
    },
    create: storedThreadPlacement(sql, record),
    prepareWorker: (id, coordinator, task) => {
      const { cwd, systemPrompt, project, ...columns } = workerColumns(task)
      const { model, thinking, speed, prompt, readOnly } = columns

      return Effect.flatMap(
        startDate,
        (date) => sql`
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project, coordinator, read_only)
        SELECT ${id}, COALESCE(${cwd}, cwd), COALESCE(${systemPrompt}, system_prompt) || ${`${prompt}\n\nThis worker started on ${date}. An earlier start date above belongs to your coordinator.`},
          COALESCE(${model}, model), COALESCE(${thinking}, thinking), COALESCE(${speed}, speed),
          account, COALESCE(${project}, project), ${coordinator}, ${readOnly}
        FROM threads WHERE id = ${coordinator}
        ON CONFLICT (id) DO NOTHING
      `,
      ).pipe(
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
        Effect.mapError(onFindError),
      ),
    addProject: savedProjects.add,
    markRead: (id, sequence) =>
      markSavedThreadRead(sql, id, sequence).pipe(Effect.mapError(onUpdateError)),
    find: (id) => lookup(id, find(id).pipe(Effect.mapError(onFindError)), true),
    read: (id) => lookup(id, readStoredThread(filename, id)),
    openRunDirectories: settings.openRunDirectories.pipe(Effect.mapError(onFindError)),
    openRun: (id) =>
      settings.readRun(id).pipe(
        Effect.map(({ runId }) => runId),
        Effect.mapError(onFindError),
      ),
    ensureSettingsEditable: (id) =>
      settings.ensureEditable(id).pipe(Effect.mapError(onSettingsError)),
    updateSettings: (id, next) =>
      change(settings.update(id, next).pipe(Effect.mapError(onSettingsError)), id),
    memory: storedMemory(sql, savedProjects.includes),
    archives: {
      ...archives,
      archive: (id, at, checkout, condition) =>
        change(archives.archive(id, at, checkout, condition), id),
      unarchive: (id) => change(archives.unarchive(id), id),
      commitRestore: (saved, remember, activate) =>
        change(archives.commitRestore(saved, remember, activate)),
    },
    branches,
    sideChats: {
      ...sideChats,
      create: (request) => change(sideChats.create(request), request.id),
      finish: (id, at) => change(sideChats.finish(id, at), id),
      reopen: (id) => change(sideChats.reopen(id), id),
      setAccess: (id, access) => change(sideChats.setAccess(id, access), id),
      openAsThread: (id) => change(sideChats.openAsThread(id), id),
    },
    deletions: {
      ...deletions,
      remove: (id, ...rest) => change(deletions.remove(id, ...rest), id),
    },
    removals: storedWorktreeRemovals(sql),
    taskWorktrees: storedTaskWorktrees(sql),
    organization: storedThreadOrganization(sql),
  })
})

export const threadCatalogLayer = (filename: string, mode: 'Durable' | 'Resident' = 'Durable') =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = dirname(filename)

      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

      yield* fs.chmod(directory, 0o700)

      return Layer.effect(ThreadCatalog, makeThreadCatalog(filename, mode === 'Resident')).pipe(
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

export { makeThreadAuthority, ThreadLockError } from './thread-authority.ts'

export type { ThreadAuthority, ThreadOwner } from './thread-authority.ts'

export type { ArchiveCondition } from './thread-archives.ts'

export { SideChatRefused } from './side-chats.ts'

export { summarizeInheritance } from './inheritance-summary.ts'

export type { InheritanceSummary } from './inheritance-summary.ts'

export { parentThreads }

export { readThreadMemory } from './memory-reader.ts'

export { runtimeToolDefinitions, workToolServices } from './runtime-tools.ts'

export type { RuntimeLoop } from './runtime-tools.ts'

export const runtimeConfiguration = (
  thread: Omit<
    typeof ModelSettings.Service,
    'preferredAccount' | 'readOnlyTools' | 'inherited' | 'sideChat' | 'captain'
  > & {
    readonly account?: string | null | undefined
    readonly readOnly?: boolean | undefined
    readonly inherited?: Inheritance | null | undefined
    readonly captain?: CaptainRole | null | undefined
    readonly sideChat?:
      | { readonly access: SideChatAccess; readonly captain?: CaptainRole | null | undefined }
      | null
      | undefined
  },
): typeof ModelSettings.Service => {
  const captain = thread.captain ?? thread.sideChat?.captain

  return {
    model: thread.model,
    thinking: thread.thinking,
    speed: thread.speed,
    systemPrompt: thread.systemPrompt,
    ...(typeof thread.account === 'string' && { preferredAccount: thread.account }),
    ...(thread.readOnly && { readOnlyTools: true }),
    ...(thread.inherited && { inherited: thread.inherited }),
    ...(thread.sideChat && { sideChat: thread.sideChat.access }),
    ...(captain && { captain }),
  }
}

export const makeThreadRuntime = Effect.fnUntraced(function* (
  filename: string,
  loop: RuntimeLoop = workLoop,
) {
  const store = yield* onDemand(ThreadStore, ThreadStore.sqlite(filename))
  const attachments = yield* Layer.build(attachmentStorage(filename))
  const quota = yield* Layer.build(quotaStorage(filename))
  const spill = yield* onDemand(ToolOutputSpill, ToolOutputSpill.forDatabase(filename))
  const parents = yield* parentThreads(filename)
  const orders = yield* Layer.build(threadStandingOrders(filename)).pipe(Effect.orDie)

  return Effect.fnUntraced(function* (cwd: string, configuration: typeof ModelSettings.Service) {
    const observed = yield* Layer.build(observeRun).pipe(
      Effect.provideService(ThreadStore, yield* store),
    )

    const sessions = Context.make(ThreadStore, Context.get(observed, ThreadStore)).pipe(
      Context.add(CommandSessions, yield* CommandSessions),
    )

    const services = Context.mergeAll(observed, quota, attachments).pipe(
      Context.add(ToolOutputSpill, yield* spill),
      Context.add(ParentThreads, parents),
      Context.add(StandingOrders, Context.get(orders, StandingOrders)),
      Context.add(CommandSessionRecovery, (threadId, open) =>
        Effect.provideContext(closeLostCommandSessions(threadId, open), sessions),
      ),
      Context.add(ModelSettings, configuration),
      Context.add(ToolWorkingDirectory, ToolWorkingDirectory.fixed(cwd)),
    )

    return Context.add(
      Context.merge(observed, orders),
      AgentLoop,
      yield* Effect.provideContext(loop, services),
    )
  })
})

export const harnessRuntimeLayer = (
  filename: string,
  cwd: string,
  configuration: typeof ModelSettings.Service,
  loop?: RuntimeLoop,
) =>
  Layer.effectContext(
    Effect.flatMap(makeThreadRuntime(filename, loop), (build) => build(cwd, configuration)),
  )
