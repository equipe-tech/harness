import { BunFileSystem } from '@effect/platform-bun'
import { ReaderPriority } from '@harness/agent-loop/thread-database'
import {
  liveTeamQuestionAction,
  projectStopSequence,
  projectThreadStatus,
  readThreadStatus,
} from '@harness/agent-loop/thread-status'
import type { TeamPlanning } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import type { AttachmentContent, AttachmentId } from '@harness/contracts/input-attachment'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  CreateThread,
  NewChat,
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  ThreadDetail,
  ThreadSessionState,
  Workspace,
} from '@harness/contracts/workspace-rpc'
import { workspaceProof } from '@harness/contracts/workspace-sync'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import {
  parentThreads,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Function, Layer, Option, Semaphore } from 'effect'
import type { FileSystem, Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import type { backgroundWatch } from './background-watch.ts'
import { coordinationAccess } from './board-planning.ts'
import { captureOwnership } from './execution-count.ts'
import type { QuotaCheck } from './idle-thread-meters.ts'
import type { makeIdleThreads } from './idle-threads.ts'
import { machineName } from './project-folders.ts'
import { localProviderUsage } from './provider-usage.ts'
import { resumeDetail } from './quota-resume-store.ts'
import { savedTables } from './saved-columns.ts'
import { savedContextMeter } from './saved-context-meter.ts'
import { readSentAttachment } from './sent-attachment.ts'
import { projectWorkers } from './thread-workers.ts'
import { makeTimelineProjection } from './timeline-projection.ts'
import { workspaceDatabase } from './workspace-database.ts'
import { makeWorkspaceJournalReads } from './workspace-journal-reads.ts'
import { metersFor, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'
import { makeWorkspaceProjectionCache } from './workspace-projection-cache.ts'
import { makeWorkspaceProofs } from './workspace-proofs.ts'
import { decodeLifecycle, resolveActiveRows, threadOrder, toEvent } from './workspace-snapshot.ts'
import type { ActiveThreadActivity, ActiveThreadTarget } from './workspace-snapshot.ts'
import { readThreadHistory } from './workspace-thread-history.ts'
import type { CachedHistory } from './workspace-thread-history.ts'
import { emptyRevision } from './workspace-thread-revision.ts'
import type { ThreadRevision } from './workspace-thread-revision.ts'
import { workspaceThreadRows } from './workspace-thread-rows.ts'
import { sessionSettings, threadSessionReader } from './workspace-thread-session.ts'
import { startingSummary, threadStartup, toSummary } from './workspace-thread-summary.ts'
import type { ThreadRow } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

type ThreadActivity = Pick<ThreadAuthority, 'running' | 'revision' | 'isLive'>

type ThreadRead = {
  readonly teamChanged?: Effect.Effect<boolean, WorkspaceError>
  readonly quotaCheck?: QuotaCheck | undefined
  readonly detail: ThreadDetail
  readonly events: ReadonlyArray<ThreadEvent>
  readonly live: ThreadRevision['live']
}

type WorkspaceSnapshots<R = never> = {
  readonly readWorkspace: () => Effect.Effect<Workspace, WorkspaceError, R>
  readonly readThread: (id: ThreadId) => Effect.Effect<ThreadRead, WorkspaceError, R>
  readonly GetThreadSession: (request: {
    readonly id: ThreadId
  }) => Effect.Effect<ThreadSessionState, WorkspaceError, R>
  readonly revision: (id: ThreadId) => Effect.Effect<ThreadRevision, WorkspaceError, R>
  readonly GetThreadAlertPreviews: (request: {
    readonly keys: ReadonlyArray<ThreadAlertPreviewKey>
  }) => Effect.Effect<ReadonlyArray<ThreadAlertPreview>, WorkspaceError, R>
  readonly GetThreadAttachment: (request: {
    readonly id: ThreadId
    readonly attachmentId: AttachmentId
    readonly sequence?: number
  }) => Effect.Effect<typeof AttachmentContent.Type, WorkspaceError, R>
}

type LocalReader = WorkspaceSnapshots<FileSystem.FileSystem> & {
  readonly planning?: TeamPlanning
  readonly summarizeActive: (
    targets: ReadonlyArray<ActiveThreadTarget>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, ActiveThreadActivity>,
    WorkspaceError,
    FileSystem.FileSystem
  >
}

export class WorkspaceReader extends Context.Service<
  WorkspaceReader,
  WorkspaceSnapshots & {
    readonly idleThread?: Effect.Success<ReturnType<typeof makeIdleThreads>>['subscribe']
    readonly idle?: {
      readonly subscribe: (notify: () => void) => Effect.Effect<void, never, Scope.Scope>
      readonly isSettled: (workspace: Workspace) => boolean
    }
    readonly journal?: {
      readonly checkpoint: (workspace: Workspace) => WorkspaceCheckpoint | undefined
      readonly proof: Effect.Success<ReturnType<typeof makeWorkspaceProofs>>
      readonly read: Effect.Success<ReturnType<typeof makeWorkspaceJournalReads>>
    }
    readonly background?: ReturnType<typeof backgroundWatch>
    readonly GetThread: (request: {
      readonly id: ThreadId
    }) => Effect.Effect<ThreadDetail, WorkspaceError>
    readonly MarkThreadRead: (request: {
      readonly id: ThreadId
      readonly sequence: number
    }) => Effect.Effect<void, WorkspaceError>
    readonly GetQuotas: (accounts: NewChat['accounts']) => ReturnType<typeof localProviderUsage>
    readonly GetUsage: (force?: boolean) => Effect.Effect<ProviderUsage, WorkspaceError>
  }
>()('@harness/server/WorkspaceReader') {}

const notFound = () => new WorkspaceError({ reason: 'NotFound' })

const emptyWorkspace: LocalReader = {
  readWorkspace: () => Effect.succeed({ threads: [], preview: false }),
  summarizeActive: () => Effect.succeed(new Map()),
  readThread: () => Effect.fail(notFound()),
  GetThreadSession: () => Effect.fail(notFound()),
  revision: () => Effect.succeed(emptyRevision),
  GetThreadAlertPreviews: () => Effect.succeed([]),
  GetThreadAttachment: () => Effect.fail(notFound()),
}

type ThreadSettings = Pick<CreateThread, 'model' | 'thinking' | 'speed'> & {
  readonly account?: string | null
}

const makeReader = Effect.fnUntraced(function* (
  filename: string,
  sources: MeterSources,
  activity: ThreadActivity,
  teamPlanning: boolean,
  cachedHistory?: CachedHistory,
) {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* workspaceThreadRows(sql, sources)
  const meter = savedContextMeter(sql, sources, yield* parentThreads(filename))
  const timeline = Function.memoize(makeTimelineProjection())
  const workers = Function.memoize(projectWorkers)

  const settings = (row: ThreadSettings) => ({
    host: machineName(),
    ...sessionSettings(sources, row),
    ...(typeof row.account === 'string' && { account: row.account }),
  })

  const { isLive } = activity
  const planning = teamPlanning ? coordinationAccess(sql, teamPlanning) : undefined

  const statusOf = Effect.fnUntraced(function* (
    { id, readSequence, waits }: Pick<typeof ThreadRow.Type, 'id' | 'readSequence' | 'waits'>,
    history: ReadonlyArray<ThreadEvent>,
    liveBefore: boolean,
  ) {
    const status = yield* readThreadStatus(id, history, planning, readSequence, liveBefore, waits)

    if (status.runId === undefined || status.status === 'Waiting') {
      return { status, live: liveBefore }
    }

    const liveAfter = yield* isLive(id)
    const live = liveBefore || liveAfter

    return {
      status:
        live === liveBefore ? status : projectThreadStatus(history, readSequence, live, waits),
      live,
    }
  })

  type Activity = Effect.Success<typeof threads.list>

  const summarize = (findActivity: Activity['findActivity']) => (row: Activity['rows'][number]) =>
    Effect.gen(function* () {
      const history = (yield* decodeLifecycle(row.runEvents)).map(toEvent)
      const saved = projectThreadStatus(history, row.readSequence, false, row.waits)

      if (saved.runId === undefined || saved.status === 'Waiting') {
        return toSummary(sources, row, saved)
      }

      const liveBefore = yield* isLive(row.id)
      const current = yield* findActivity(row.id)
      const latest = (yield* decodeLifecycle(current.runEvents)).map(toEvent)
      const { status } = yield* statusOf(current, latest, liveBefore)

      return toSummary(sources, current, status)
    }).pipe(
      Effect.orElseSucceed(() =>
        toSummary(sources, row, { status: 'Failed', alert: null, runStartedAt: null }),
      ),
    )

  const summarizeIds = (targets: ReadonlyArray<ActiveThreadTarget>) =>
    Effect.gen(function* () {
      const local = captureOwnership(activity)
      const { rows, findEventActivity } = yield* threads.listByIds(targets.map(({ id }) => id))

      return yield* resolveActiveRows(targets, rows, findEventActivity, isLive, statusOf, local)
    })

  return {
    readWorkspace: () =>
      Effect.gen(function* () {
        const { starts, rows, findActivity } = yield* threads.list
        const saved = yield* Effect.forEach(rows, summarize(findActivity), { concurrency: 8 })
        const pending = starts.map((start) => startingSummary(sources, start))

        return {
          threads: pending.length === 0 ? saved : [...saved, ...pending].sort(threadOrder),
          preview: false,
        }
      }),
    planning,
    summarizeActive: summarizeIds,
    GetThreadSession: threadSessionReader(sources, threads, planning),
    GetThreadAlertPreviews: ({ keys }) => threads.previews(keys),
    readThread: (id) =>
      Effect.gen(function* () {
        const result = yield* threads.find(id)

        if (result.start !== undefined) {
          const detail: ThreadDetail = {
            ...startingSummary(sources, result.start),
            startup: threadStartup(result.start),
            ...settings(result.start.request),
            sequence: 0,
            runStartedAt: null,
            timeline: [],
          }

          return { detail, events: [], live: false }
        }

        if (Option.isNone(result.row)) {
          return yield* notFound()
        }

        const row = result.row.value
        const liveBefore = yield* isLive(id)
        const history = yield* readThreadHistory(id, result, cachedHistory)
        const last = history.at(-1)
        const sequence = last?.sequence ?? 0
        const lastActivityAt = last?.recordedAt ?? null
        const { status, live } = yield* statusOf(row, history, liveBefore)
        const { checkout, quotaFor } = yield* result.view
        const { branch } = yield* checkout(row.cwd)

        const { quota, quotaCheck } = yield* quotaFor(
          modelProvider(sources, row.model),
          result.events ? id : undefined,
          row.account,
          row.model,
        )

        const context = yield* meter.read(id, row, history)

        const detail: ThreadDetail = {
          ...status,
          ...toSummary(sources, { ...row, lastActivityAt, lifecycleSequence: sequence }, status),
          ...projectStopSequence(history, status),
          ...resumeDetail(row, history, live, result.resumes),
          sequence,
          ...settings(row),
          cwd: row.cwd,
          ...timeline(history),
          ...workers(history),
          ...metersFor(context, quota),
        }

        return {
          detail: branch === null ? detail : { ...detail, branch },
          events: history,
          live,
          quotaCheck,
        }
      }),
    revision: (id) =>
      Effect.gen(function* () {
        const result = yield* threads.revision(id)

        if (result.start !== undefined) {
          const { request, projectName, startedAt, threadGroup = null } = result.start

          return {
            ...emptyRevision,
            start: { ...threadStartup(result.start), startedAt, group: threadGroup },
            model: request.model,
            thinking: request.thinking,
            speed: request.speed,
            account: request.account ?? null,
            projectName,
          }
        }

        if (Option.isNone(result.row)) {
          return emptyRevision
        }

        const { id: _, resume, lifecycle, waits, ...saved } = result.row.value

        const { checkout, quotaFor } = yield* result.view

        const { usage, ...fields } = yield* Effect.all({
          live: isLive(id),
          branch: Effect.map(checkout(saved.cwd), ({ branch }) => branch),
          usage: saved.model
            ? quotaFor(
                modelProvider(sources, saved.model),
                result.events ? id : undefined,
                saved.account,
                saved.model,
              )
            : Effect.succeed({ quota: undefined }),
          memory: meter.memory(id, saved),
        })

        return {
          ...saved,
          ...fields,
          ...usage,
          ...(resume && { resume }),
          ...(waits && { waits }),
          ...(lifecycle && { lifecycle }),
        }
      }),
    GetThreadAttachment: (request) =>
      Effect.gen(function* () {
        const tables = yield* savedTables(sql).pipe(Effect.mapError(unavailable))

        if (!tables.threads || !tables.events) {
          return yield* notFound()
        }

        return yield* readSentAttachment(sql, filename, tables.receiptIndex)(request)
      }),
  } satisfies LocalReader
})

export const localWorkspace = (
  filename: string,
  activity: ThreadActivity,
  catalog = threadCatalogLayer(filename),
  sources: MeterSources & {
    readonly usage?: WorkspaceReader['Service']['GetUsage']
  } = noMeterSources,
  teamPlanning: boolean = false,
) =>
  Layer.effect(
    WorkspaceReader,
    Effect.gen(function* () {
      const { database, sqlite, watch } = yield* workspaceDatabase(
        filename,
        sources,
        activity.running,
      )

      const persistentReader = database
        ? yield* makeReader(
            filename,
            sources,
            activity,
            teamPlanning,
            database.history.detail,
          ).pipe(Effect.provideService(SqlClient.SqlClient, database.reader))
        : undefined

      const read = <A>(
        run: (reader: LocalReader) => Effect.Effect<A, WorkspaceError, FileSystem.FileSystem>,
      ) =>
        (persistentReader !== undefined
          ? run(persistentReader)
          : Effect.gen(function* () {
              const exists = yield* Effect.tryPromise(() => Bun.file(filename).exists()).pipe(
                Effect.mapError(unavailable),
              )

              if (!exists) {
                return yield* run(emptyWorkspace)
              }

              return yield* makeReader(filename, sources, activity, teamPlanning).pipe(
                Effect.flatMap(run),
                Effect.provide(sqlite),
                Effect.scoped,
                Effect.mapError((error) =>
                  error._tag === 'WorkspaceError' ? error : unavailable(),
                ),
              )
            })
        ).pipe(Effect.provide(BunFileSystem.layer))

      const projections = makeWorkspaceProjectionCache(
        sources,
        (ids) => read((reader) => reader.summarizeActive(ids)),
        8 * 1024 * 1024,
        activity,
      )

      const readWorkspace = () => {
        if (database === undefined) {
          return read((reader) => reader.readWorkspace())
        }

        return Effect.gen(function* () {
          const snapshot = yield* database.workspaceSnapshot().pipe(Effect.mapError(unavailable))

          if (snapshot === null) {
            return yield* read((reader) => reader.readWorkspace())
          }

          return yield* projections.project(snapshot)
        })
      }

      const readThread = (id: ThreadId) =>
        read((reader) => reader.readThread(id)).pipe(
          Effect.map((saved) => {
            const question = saved.detail.pendingQuestion

            if (!teamPlanning || !question?.team) {
              return saved
            }

            const teamChanged = read((reader) =>
              liveTeamQuestionAction(id, question, reader.planning),
            ).pipe(Effect.map((team) => team !== question.team))

            return { ...saved, teamChanged }
          }),
        )

      const sessionReads = yield* Semaphore.make(2)
      const detailReads = yield* Semaphore.make(2)

      return WorkspaceReader.of({
        ...(watch && { idleThread: watch.subscribe }),
        ...(database && {
          idle: {
            subscribe: (notify) => database.monitor('workspace', notify),
            isSettled: projections.isSettled,
          },
          journal: {
            checkpoint: projections.checkpoint,
            proof: yield* makeWorkspaceProofs(workspaceProof),
            read: yield* makeWorkspaceJournalReads(database.workspaceChanges),
          },
        }),
        GetQuotas: (accounts) => localProviderUsage(filename, sqlite, Effect.succeed(accounts)),
        GetUsage: sources.usage ?? (() => localProviderUsage(filename, sqlite, sources.accounts)),
        revision: (id) => read((reader) => reader.revision(id)),
        readWorkspace: () =>
          readWorkspace().pipe(Effect.provideService(ReaderPriority, 'Workspace')),
        readThread,
        GetThread: ({ id }) =>
          detailReads.withPermit(Effect.map(readThread(id), ({ detail }) => detail)),
        GetThreadSession: (request) =>
          sessionReads.withPermit(read((reader) => reader.GetThreadSession(request))),
        GetThreadAlertPreviews: (request) =>
          read((reader) => reader.GetThreadAlertPreviews(request)),
        GetThreadAttachment: (request) => read((reader) => reader.GetThreadAttachment(request)),
        MarkThreadRead: ({ id, sequence }) =>
          Effect.flatMap(ThreadCatalog, (threads) => threads.markRead(id, sequence)).pipe(
            Effect.provide(catalog),
            Effect.mapError(unavailable),
            Effect.flatMap((found) => (found ? Effect.void : Effect.fail(notFound()))),
          ),
      })
    }),
  )
