import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ObserverReport, ObserverRequest } from '@harness/contracts/observer-report'
import { ModelUsage } from '@harness/contracts/thread-event'
import type { UsageEntry, UsageReport, UsageRequest } from '@harness/contracts/usage-report'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  Clock,
  Context,
  Effect,
  Fiber,
  FiberHandle,
  FileSystem,
  Layer,
  Option,
  Schema,
  Scope,
} from 'effect'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'

import { indexObservations, readObserverReport } from './observer-usage.ts'
import { addedAmounts, mergedCost } from './usage-amounts.ts'
import { makeUsageIndex } from './usage-index.ts'
import type { OriginalRecord, UsageGroup, UsageIndex } from './usage-index.ts'
import { fetchPrices, promptThresholds, usageCost } from './usage-prices.ts'
import type { PriceTable } from './usage-prices.ts'
import { pendingTranscripts } from './usage-transcript-files.ts'
import type { TranscriptFolder } from './usage-transcript-files.ts'
import { unavailable } from './workspace-unavailable.ts'

const pageSize = 100
const charactersPerToken = 4

const decodeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      responseId: Schema.String,
      model: Schema.NonEmptyString,
      usage: ModelUsage,
      decisionCharacters: Schema.optionalKey(Schema.Natural),
    }),
  ),
)

type SavedThread = {
  readonly id: string
  readonly project: string
  readonly speed: string
  readonly sequence: number
}

const responseRecords = (
  thread: SavedThread,
  rows: ReadonlyArray<{ readonly at: number | null; readonly payload: string }>,
): ReadonlyArray<OriginalRecord> =>
  rows.flatMap(({ at, payload }) => {
    const response = Option.getOrUndefined(decodeResponse(payload))

    if (at === null || response === undefined) {
      return []
    }

    const { usage, model, responseId, decisionCharacters } = response

    return [
      {
        id: `harness:${responseId}`,
        source: 'Harness',
        provider: model.startsWith('claude') ? 'Claude' : 'Codex',
        session: thread.id,
        project: thread.project,
        model,
        speed: thread.speed,
        at,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        cacheWriteHour: usage.cacheWriteOneHour ?? 0,
        ...(decisionCharacters && { guidance: decisionCharacters / charactersPerToken }),
      },
    ]
  })

const savedThreads = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<SavedThread>`
    SELECT id, COALESCE(project, cwd) AS project, speed, COALESCE((
      SELECT sequence FROM thread_events WHERE thread_id = threads.id
      ORDER BY sequence DESC LIMIT 1
    ), 0) AS sequence
    FROM threads
  `,
)

const readThread = Effect.fnUntraced(function* (
  thread: SavedThread,
  after: number,
  save: UsageIndex['saveThread'],
) {
  const sql = yield* SqlClient.SqlClient

  for (let from = after; from < thread.sequence; from += pageSize) {
    const until = Math.min(from + pageSize, thread.sequence)

    const rows = yield* sql<{ readonly at: number | null; readonly payload: string }>`
      SELECT recorded_at AS at, payload FROM thread_events
      WHERE thread_id = ${thread.id} AND sequence > ${from} AND sequence <= ${until}
        AND payload LIKE '{"_tag":"ResponseEnded"%'
    `

    yield* save(thread.id, until, responseRecords(thread, rows))
  }
})

const inside = (project: string, folder: string) =>
  folder === project || folder.startsWith(`${project}/`)

const reportEntries = (
  slot: number,
  groups: ReadonlyArray<UsageGroup>,
  projects: ReadonlyArray<string>,
  prices: PriceTable,
): ReadonlyArray<UsageEntry> => {
  const entries = new Map<string, UsageEntry>()

  for (const group of groups) {
    const { source, provider, model } = group
    const observer = group.observer === 1
    const project = projects.find((folder) => inside(folder, group.project)) ?? group.project
    const key = JSON.stringify([source, provider, model, project, observer])
    const previous = entries.get(key)

    entries.set(key, {
      slot,
      source,
      provider,
      model,
      project,
      ...(observer && { observer: true }),
      responses: group.responses + (previous?.responses ?? 0),
      tokens: addedAmounts(previous?.tokens, group),
      ...mergedCost(previous, usageCost(prices, group)),
    })
  }

  return [...entries.values()]
}

export const readUsageReport = Effect.fnUntraced(function* (
  index: UsageIndex,
  { starts, end }: UsageRequest,
) {
  const saved = yield* index.prices
  const prices = saved?.prices ?? {}
  const thresholds = promptThresholds(prices)

  const projects = (yield* index.harnessProjects).toSorted(
    (left, right) => right.length - left.length,
  )

  const entries = yield* Effect.forEach(starts, (start, slot) =>
    index.groups(start, starts[slot + 1] ?? end, thresholds).pipe(
      Effect.map((groups) => reportEntries(slot, groups, projects, prices)),
      Effect.tap(() => Effect.yieldNow),
    ),
  )

  const sessions = yield* index.sessions(starts[0], end)

  return {
    entries: entries.flat(),
    sessions: sessions.map(({ source, claude, codex, count }) => ({
      source,
      count,
      providers: [...(claude ? (['Claude'] as const) : []), ...(codex ? (['Codex'] as const) : [])],
    })),
    pricedAt: saved?.fetchedAt ?? null,
  } satisfies UsageReport
})

type HistorySources = {
  readonly database: string
  readonly folders: ReadonlyArray<TranscriptFolder>
}

type Progress = { done: number; total: number }

const priceAge = 24 * 60 * 60_000

const refreshPrices = Effect.fnUntraced(function* (index: UsageIndex) {
  const now = yield* Clock.currentTimeMillis
  const saved = yield* index.prices

  if (saved === undefined || now - saved.fetchedAt > priceAge) {
    yield* index.savePrices(now, yield* fetchPrices)
  }
})

const pendingThreads = Effect.fnUntraced(function* (index: UsageIndex) {
  const read = yield* index.threads

  return (yield* savedThreads)
    .filter(({ id, sequence }) => sequence > (read.get(id) ?? 0))
    .map((thread) => readThread(thread, read.get(thread.id) ?? 0, index.saveThread))
})

const skipped = (error: unknown) => Effect.logWarning('Skipped a usage source', error)

const readSources = Effect.fnUntraced(function* (
  index: UsageIndex,
  { folders }: HistorySources,
  progress: Progress,
) {
  const threads = yield* pendingThreads(index).pipe(
    Effect.catch((error) => Effect.as(skipped(error), [])),
  )

  const transcripts = yield* pendingTranscripts(index, folders)

  progress.total = threads.length + transcripts.length

  const count = Effect.sync(() => {
    progress.done += 1
  })

  yield* Effect.forEach(
    transcripts,
    (read) => read.pipe(Effect.catch(skipped), Effect.andThen(count)),
    { discard: true },
  )

  yield* Effect.forEach(
    threads,
    (read) => read.pipe(Effect.catch(skipped), Effect.andThen(count)),
    { discard: true },
  )

  yield* indexObservations(index).pipe(Effect.catch(skipped))
})

export const refreshUsageIndex = (
  index: UsageIndex,
  sources: HistorySources,
  progress: Progress = { done: 0, total: 0 },
) =>
  readSources(index, sources, progress).pipe(
    Effect.provide(threadDatabaseReader(sources.database)),
    Effect.provideService(ReaderPriority, 'Maintenance'),
  )

const refreshAge = 15_000

export class UsageHistory extends Context.Service<
  UsageHistory,
  {
    readonly report: (request: UsageRequest) => Effect.Effect<UsageReport, WorkspaceError>
    readonly observer: (request: ObserverRequest) => Effect.Effect<ObserverReport, WorkspaceError>
  }
>()('@harness/server/UsageHistory') {
  static readonly readOnly = Layer.succeed(UsageHistory, {
    report: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    observer: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly layer = (sources: HistorySources) =>
    Layer.effect(
      UsageHistory,
      Effect.gen(function* () {
        const scope = yield* Effect.scope
        const http = yield* HttpClient.HttpClient
        const fs = yield* FileSystem.FileSystem
        const refreshing = yield* FiberHandle.make<void, unknown>()

        const opened = yield* Effect.cached(
          makeUsageIndex(`${sources.database}.usage`).pipe(
            Scope.provide(scope),
            Effect.provideService(FileSystem.FileSystem, fs),
          ),
        )

        let progress: Progress | undefined
        let refreshedAt = 0

        const refresh = Effect.fnUntraced(
          function* (index: UsageIndex) {
            const current = { done: 0, total: 0 }

            progress = current

            yield* Effect.all(
              [
                refreshPrices(index).pipe(
                  Effect.provideService(HttpClient.HttpClient, http),
                  Effect.catch((error) =>
                    Effect.logWarning('Could not refresh model prices', error),
                  ),
                ),
                refreshUsageIndex(index, sources, current).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                ),
              ],
              { concurrency: 'unbounded', discard: true },
            )

            refreshedAt = yield* Clock.currentTimeMillis
          },
          Effect.ensuring(
            Effect.sync(() => {
              progress = undefined
            }),
          ),
        )

        const current = Effect.gen(function* () {
          const index = yield* opened
          const now = yield* Clock.currentTimeMillis

          if (progress !== undefined || now - refreshedAt > refreshAge) {
            const fiber = yield* FiberHandle.run(refreshing, refresh(index), {
              onlyIfMissing: true,
            })

            yield* Fiber.await(fiber).pipe(Effect.timeoutOption('1 second'))
          }

          return index
        })

        const report = Effect.fnUntraced(function* (request: UsageRequest) {
          const index = yield* current

          return yield* index.snapshot(
            Effect.gen(function* () {
              const indexing = progress && { ...progress }
              const read = yield* readUsageReport(index, request)

              return indexing === undefined ? read : { ...read, indexing }
            }),
          )
        })

        const observer = Effect.fnUntraced(function* ({ thread }: ObserverRequest) {
          const index = yield* current
          const indexing = progress !== undefined

          const read = yield* readObserverReport(index, thread).pipe(
            Effect.provide(threadDatabaseReader(sources.database)),
          )

          return indexing ? { ...read, indexing } : read
        })

        return {
          report: (request) => report(request).pipe(Effect.mapError(unavailable)),
          observer: (request) => observer(request).pipe(Effect.mapError(unavailable)),
        }
      }),
    )
}
