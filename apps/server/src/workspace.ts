import { BunFileSystem } from '@effect/platform-bun'
import { quotaTableExists, readQuota } from '@harness/agent-loop/quota-ledger'
import { serverDatabase, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { DatabaseStamp } from '@harness/agent-loop/thread-database'
import { projectStopSequence, projectThreadStatus } from '@harness/agent-loop/thread-status'
import { latestThreadAccount } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { AttachmentContent, AttachmentId } from '@harness/contracts/input-attachment'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  CreateThread,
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
import { Context, Effect, Layer, Option, Order, Schema } from 'effect'
import type { FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'

import type { backgroundWatch } from './background-watch.ts'
import { readCheckout } from './git-checkout.ts'
import { machineName } from './project-folders.ts'
import { localProviderUsage } from './provider-usage.ts'
import { savedTables } from './saved-columns.ts'
import { readSentAttachment } from './sent-attachment.ts'
import { projectWork, projectWorkers } from './timeline.ts'
import { contextMeter, metersFor, modelProvider, noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'
import { projectWorkspaceSnapshot } from './workspace-snapshot.ts'
import { EventRow, workspaceThreadRows } from './workspace-thread-rows.ts'
import type { SavedRevision } from './workspace-thread-rows.ts'
import { startingSummary, toSummary } from './workspace-thread-summary.ts'
import type { ThreadRow, ThreadStart } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'

const decodeLifecycle = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(EventRow)))

export type ThreadRevision = SavedRevision & {
  readonly start?: NonNullable<ThreadDetail['startup']> & {
    readonly startedAt: ThreadDetail['lastActivityAt']
  }
  readonly branch: string | null
  readonly live: boolean | null
  readonly quota: Quota | undefined
}

type ThreadRead = {
  readonly detail: ThreadDetail
  readonly events: ReadonlyArray<ThreadEvent>
  readonly live: ThreadRevision['live']
}

type WorkspaceSnapshots<R = never> = {
  readonly readWorkspace: () => Effect.Effect<Workspace, WorkspaceError, R>
  readonly readThread: (id: ThreadId) => Effect.Effect<ThreadRead, WorkspaceError, R>
  readonly revision: (id: ThreadId) => Effect.Effect<ThreadRevision, WorkspaceError, R>
  readonly GetQuotas: () => Effect.Effect<NewChat['quotas'], WorkspaceError, R>
  readonly GetThreadAttachment: (request: {
    readonly id: ThreadId
    readonly attachmentId: AttachmentId
  }) => Effect.Effect<typeof AttachmentContent.Type, WorkspaceError, R>
}

type LocalReader = WorkspaceSnapshots<FileSystem.FileSystem> & {
  readonly summarizeActive: (
    ids: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, ThreadSummary>, WorkspaceError, FileSystem.FileSystem>
}

export class WorkspaceReader extends Context.Service<
  WorkspaceReader,
  WorkspaceSnapshots & {
    readonly background?: ReturnType<typeof backgroundWatch>
    readonly GetThread: (request: {
      readonly id: ThreadId
    }) => Effect.Effect<ThreadDetail, WorkspaceError>
    readonly MarkThreadRead: (request: {
      readonly id: ThreadId
      readonly sequence: number
    }) => Effect.Effect<void, WorkspaceError>
    readonly GetUsage: () => ReturnType<typeof localProviderUsage>
  }
>()('@harness/server/WorkspaceReader') {}

const notFound = () => new WorkspaceError({ reason: 'NotFound' })

const emptyRevision: ThreadRevision = {
  sequence: 0,
  readSequence: 0,
  branch: null,
  model: null,
  thinking: null,
  speed: null,
  account: null,
  archivedAt: null,
  savedTitle: null,
  projectName: null,
  pinnedAt: null,
  live: false,
  quota: undefined,
}

const emptyWorkspace: LocalReader = {
  readWorkspace: () => Effect.succeed({ threads: [], preview: false }),
  summarizeActive: () => Effect.succeed(new Map()),
  readThread: () => Effect.fail(notFound()),
  revision: () => Effect.succeed(emptyRevision),
  GetQuotas: () => Effect.succeed({}),
  GetThreadAttachment: () => Effect.fail(notFound()),
}

const toEvent = ({ sequence, recordedAt, data }: typeof EventRow.Type): ThreadEvent => ({
  ...data,
  sequence,
  recordedAt,
})

const threadOrder = Order.Struct({ project: Order.String, id: Order.String })

const startup = ({
  request,
  revision,
  failure,
}: typeof ThreadStart.Type): NonNullable<ThreadDetail['startup']> => ({
  request,
  revision,
  ...(failure !== null && { failure }),
})

type ThreadSettings = Pick<CreateThread, 'model' | 'thinking' | 'speed'> & {
  readonly account?: string | null
}

const makeReader = Effect.fnUntraced(function* (
  filename: string,
  sources: MeterSources,
  probeActivity: typeof threadRunIsLive,
) {
  const sql = yield* SqlClient.SqlClient
  const threads = workspaceThreadRows(sql)
  const readWindow = readQuota(sql)

  const boundAccount = (id: ThreadId) =>
    sql<{
      readonly account: string | null
    }>`SELECT ${latestThreadAccount(sql, sql`${id}`)} AS account`.pipe(
      Effect.map(([row]) => row?.account),
    )

  const defaultAccount = Effect.fnUntraced(function* (
    provider: ThreadSummary['provider'],
    listed: ReadonlyArray<string>,
  ) {
    for (const account of listed) {
      const observed = yield* readWindow({ provider, account })

      if (observed === undefined || observed.usedPercent < 100) {
        return account
      }
    }

    return listed[0]
  })

  const quotaFor = Effect.fnUntraced(
    function* (provider: ThreadSummary['provider'], id?: ThreadId, preferred?: string | null) {
      if (!(yield* quotaTableExists(sql))) {
        return undefined
      }

      const listed = (yield* sources.accounts)
        .filter((account) => account.provider === provider)
        .map(({ id: account }) => account)

      if (listed.length === 0) {
        return provider === 'Claude' ? yield* readWindow({ provider }) : undefined
      }

      const bound = id ? yield* boundAccount(id) : undefined

      const account =
        [bound, preferred].find(
          (candidate) => typeof candidate === 'string' && listed.includes(candidate),
        ) ?? (yield* defaultAccount(provider, listed))

      return account === undefined ? undefined : yield* readWindow({ provider, account })
    },
    Effect.orElseSucceed(() => undefined),
  )

  const settings = ({ model, thinking, speed, account }: ThreadSettings) => ({
    host: machineName(),
    model,
    imageInput: sources.models.some(({ id, imageInput }) => id === model && imageInput),
    thinking,
    speed,
    ...(typeof account === 'string' && { account }),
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
      return { status, live: liveBefore }
    }

    const liveAfter = yield* isLive(id)

    const live =
      liveBefore || liveAfter || (liveBefore === false && liveAfter === false ? false : null)

    return {
      status: live === liveBefore ? status : projectThreadStatus(history, readSequence, live),
      live,
    }
  })

  type Activity = Effect.Success<typeof threads.list>

  const summarize = (findActivity: Activity['findActivity']) => (row: Activity['rows'][number]) =>
    Effect.gen(function* () {
      const history = (yield* decodeLifecycle(row.lifecycle)).map(toEvent)
      const saved = projectThreadStatus(history, row.readSequence, false)

      if (saved.runId === undefined || saved.status === 'Waiting') {
        return toSummary(sources, row, saved)
      }

      const liveBefore = yield* isLive(row.id)
      const current = yield* findActivity(row.id)
      const latest = (yield* decodeLifecycle(current.lifecycle)).map(toEvent)
      const { status } = yield* statusOf(current, latest, liveBefore)

      return toSummary(sources, current, status)
    }).pipe(
      Effect.orElseSucceed(() => toSummary(sources, row, { status: 'Failed', runStartedAt: null })),
    )

  const summarizeIds = (ids: ReadonlyArray<ThreadId>) =>
    Effect.gen(function* () {
      const { rows, findActivity } = yield* threads.listByIds(ids)

      const summarized = yield* Effect.forEach(rows, summarize(findActivity), { concurrency: 8 })

      return new Map(summarized.map((summary) => [summary.id, summary]))
    })

  return {
    GetQuotas: () =>
      Effect.gen(function* () {
        const tables = yield* savedTables(sql).pipe(Effect.mapError(unavailable))

        if (!tables.threads) {
          return {}
        }

        const Claude = yield* quotaFor('Claude')
        const Codex = yield* quotaFor('Codex')

        return { ...(Claude && { Claude }), ...(Codex && { Codex }) }
      }),
    readWorkspace: () =>
      Effect.gen(function* () {
        const projected = yield* threads.listProjected

        if (projected !== null) {
          const { workspace } = yield* projectWorkspaceSnapshot(sources, projected, summarizeIds)

          return workspace
        }

        const { starts, rows, findActivity } = yield* threads.list
        const saved = yield* Effect.forEach(rows, summarize(findActivity), { concurrency: 8 })
        const pending = starts.map((start) => startingSummary(sources, start))

        return {
          threads: pending.length === 0 ? saved : [...saved, ...pending].sort(threadOrder),
          preview: false,
        }
      }),
    summarizeActive: summarizeIds,
    readThread: (id) =>
      Effect.gen(function* () {
        const result = yield* threads.find(id)

        if (result.start !== undefined) {
          const detail: ThreadDetail = {
            ...startingSummary(sources, result.start),
            startup: startup(result.start),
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

        const history = result.events
          ? (yield* result.events(id).pipe(Effect.mapError(unavailable))).map(toEvent)
          : []

        const last = history.at(-1)
        const sequence = last?.sequence ?? 0
        const { status, live } = yield* statusOf(row, history, liveBefore)
        const { branch } = yield* readCheckout(row.cwd)

        const quota = yield* quotaFor(
          modelProvider(sources, row.model),
          result.events ? id : undefined,
          row.account,
        )

        const context = contextMeter(row, history, sources)

        const detail: ThreadDetail = {
          ...toSummary(sources, { ...row, lastActivityAt: last?.recordedAt ?? null }, status),
          ...status,
          ...projectStopSequence(history, status),
          sequence,
          ...settings(row),
          cwd: row.cwd,
          ...projectWork(history),
          ...projectWorkers(history),
          ...metersFor(context, quota),
        }

        return { detail: branch === null ? detail : { ...detail, branch }, events: history, live }
      }),
    revision: (id) =>
      Effect.gen(function* () {
        const result = yield* threads.revision(id)

        if (result.start !== undefined) {
          const { request, projectName, startedAt } = result.start

          return {
            ...emptyRevision,
            start: { ...startup(result.start), startedAt },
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

        const { cwd, ...saved } = result.row.value

        const fields = yield* Effect.all({
          live: isLive(id),
          branch: Effect.map(readCheckout(cwd), ({ branch }) => branch),
          quota: saved.model
            ? quotaFor(
                modelProvider(sources, saved.model),
                result.events ? id : undefined,
                saved.account,
              )
            : Effect.succeed(undefined),
        })

        return { ...saved, ...fields }
      }),
    GetThreadAttachment: (request) =>
      Effect.gen(function* () {
        const tables = yield* savedTables(sql).pipe(Effect.mapError(unavailable))

        if (!tables.threads || !tables.events) {
          return yield* notFound()
        }

        return yield* readSentAttachment(sql, filename)(request)
      }),
  } satisfies LocalReader
})

export const localWorkspace = (
  filename: string,
  catalog = threadCatalogLayer(filename),
  sources = noMeterSources,
  probeActivity = threadRunIsLive,
) =>
  Layer.effect(
    WorkspaceReader,
    Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      const sqlite = database
        ? Layer.succeed(SqlClient.SqlClient, database.reader)
        : threadDatabaseReader(filename)

      let cachedWorkspace: {
        readonly stamp: DatabaseStamp
        readonly value: Workspace
      } | null = null

      const read = <A>(
        use: (reader: LocalReader) => Effect.Effect<A, WorkspaceError, FileSystem.FileSystem>,
      ) =>
        Effect.gen(function* () {
          if (database === undefined) {
            const exists = yield* Effect.tryPromise(() => Bun.file(filename).exists()).pipe(
              Effect.mapError(unavailable),
            )

            if (!exists) {
              return yield* use(emptyWorkspace)
            }
          }

          return yield* makeReader(filename, sources, probeActivity).pipe(
            Effect.flatMap(use),
            Effect.provide(sqlite),
            Effect.mapError((error) => (error._tag === 'WorkspaceError' ? error : unavailable())),
          )
        }).pipe(Effect.provide(BunFileSystem.layer))

      const readWorkspace = () => {
        if (database === undefined) {
          return read((reader) => reader.readWorkspace())
        }

        return Effect.gen(function* () {
          const before = database.stamp()

          if (
            before !== null &&
            cachedWorkspace !== null &&
            database.sameStamp(before, cachedWorkspace.stamp)
          ) {
            return cachedWorkspace.value
          }

          const snapshot = yield* database.workspaceSnapshot().pipe(Effect.mapError(unavailable))

          if (snapshot === null) {
            return yield* read((reader) => reader.readWorkspace())
          }

          const { workspace, cacheable } = yield* projectWorkspaceSnapshot(
            sources,
            snapshot,
            (ids) => read((reader) => reader.summarizeActive(ids)),
          )

          if (cacheable && before !== null && database.sameStamp(before, database.stamp())) {
            cachedWorkspace = { stamp: before, value: workspace }
          }

          return workspace
        })
      }

      const readThread = (id: ThreadId) => read((reader) => reader.readThread(id))

      return WorkspaceReader.of({
        GetQuotas: () => read((reader) => reader.GetQuotas()),
        GetUsage: () => localProviderUsage(filename, sqlite, sources.accounts),
        revision: (id) => read((reader) => reader.revision(id)),
        readWorkspace,
        readThread,
        GetThread: ({ id }) => Effect.map(readThread(id), ({ detail }) => detail),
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
