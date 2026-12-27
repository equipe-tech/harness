import { join } from 'node:path'

import { ReaderPriority, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ModelUsage } from '@harness/contracts/thread-event'
import type {
  UsageCost,
  UsageEntry,
  UsageReport,
  UsageRequest,
} from '@harness/contracts/usage-report'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  Clock,
  Config,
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

import { makeUsageIndex, unreadFile } from './usage-index.ts'
import type { FileProgress, OriginalRecord, UsageGroup, UsageIndex } from './usage-index.ts'
import { fetchPrices, promptThresholds, usageCost } from './usage-prices.ts'
import type { PriceTable } from './usage-prices.ts'
import { claudeTranscript, codexTranscript } from './usage-transcripts.ts'
import type { TranscriptFormat } from './usage-transcripts.ts'
import { unavailable } from './workspace-unavailable.ts'

type TranscriptFolder = {
  readonly folder: string
  readonly provider: OriginalRecord['provider']
  readonly format: TranscriptFormat
}

const homeFolder = (name: string, fallback: string) =>
  Config.schema(Schema.NonEmptyString, name).pipe(
    Config.option,
    Effect.map(Option.getOrElse(() => fallback)),
    Effect.orElseSucceed(() => fallback),
  )

export const transcriptFolders = Effect.fnUntraced(function* (home: string) {
  const claude = yield* homeFolder('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  const codex = yield* homeFolder('CODEX_HOME', join(home, '.codex'))

  return [
    {
      folder: join(claude, 'projects'),
      provider: 'Claude',
      format: claudeTranscript,
    },
    { folder: join(codex, 'sessions'), provider: 'Codex', format: codexTranscript },
    { folder: join(codex, 'archived_sessions'), provider: 'Codex', format: codexTranscript },
  ] satisfies ReadonlyArray<TranscriptFolder>
})

const listTranscripts = ({ folder }: TranscriptFolder) =>
  Effect.tryPromise(() =>
    Array.fromAsync(new Bun.Glob('**/*.jsonl').scan({ cwd: folder, absolute: true })),
  ).pipe(Effect.orElseSucceed(() => []))

const chunkSize = 4 * 1024 * 1024
const newline = 10

const readTranscript = Effect.fnUntraced(function* (
  path: string,
  { provider, format }: TranscriptFolder,
  progress: FileProgress,
  save: UsageIndex['saveFile'],
) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.open(path)
  const buffer = Buffer.alloc(chunkSize)
  let { offset, state } = progress
  let position = offset
  let rest = Buffer.alloc(0)

  while (true) {
    const bytesRead = yield* file.read(buffer, { position: BigInt(position) })

    if (bytesRead === 0) {
      return
    }

    position += bytesRead

    const chunk = Buffer.concat([rest, buffer.subarray(0, bytesRead)])
    const records: Array<OriginalRecord> = []
    let start = 0

    for (let end = chunk.indexOf(newline); end !== -1; end = chunk.indexOf(newline, start)) {
      const line = chunk.subarray(start, end)

      if (format.markers.some((marker) => line.includes(marker))) {
        const reading = format.read(line.toString(), state)

        state = reading.state

        records.push(
          ...reading.records.map((record) => ({ ...record, provider, source: 'Outside' as const })),
        )
      }

      start = end + 1
    }

    rest = chunk.subarray(start)

    offset = position - rest.length

    yield* save(path, { offset, state }, records)

    yield* Effect.yieldNow
  }
}, Effect.scoped)

const pageSize = 100

const decodeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      responseId: Schema.String,
      model: Schema.NonEmptyString,
      usage: ModelUsage,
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

    const { usage, model, responseId } = response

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

type Amounts = UsageGroup | UsageCost

const added = (left: UsageCost | undefined, right: Amounts): UsageCost => ({
  input: (left?.input ?? 0) + right.input,
  output: (left?.output ?? 0) + right.output,
  cacheRead: (left?.cacheRead ?? 0) + right.cacheRead,
  cacheWrite: (left?.cacheWrite ?? 0) + right.cacheWrite,
})

const reportEntries = (
  slot: number,
  groups: ReadonlyArray<UsageGroup>,
  projects: ReadonlyArray<string>,
  prices: PriceTable,
): ReadonlyArray<UsageEntry> => {
  const entries = new Map<string, UsageEntry>()

  for (const group of groups) {
    const { source, provider, model } = group
    const project = projects.find((folder) => inside(folder, group.project)) ?? group.project
    const key = JSON.stringify([source, provider, model, project])
    const previous = entries.get(key)
    const cost = usageCost(prices, group)

    entries.set(key, {
      slot,
      source,
      provider,
      model,
      project,
      responses: group.responses + (previous?.responses ?? 0),
      tokens: added(previous?.tokens, group),
      ...(cost && { cost: added(previous?.cost, cost) }),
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

const pendingTranscripts = Effect.fnUntraced(function* (
  index: UsageIndex,
  folders: ReadonlyArray<TranscriptFolder>,
) {
  const read = yield* index.files

  const pending = yield* Effect.forEach(folders, (folder) =>
    Effect.map(listTranscripts(folder), (paths) =>
      paths.flatMap((path) => {
        const { size } = Bun.file(path)
        const saved = read.get(path) ?? unreadFile
        const progress = size < saved.offset ? unreadFile : saved

        return size > progress.offset
          ? [readTranscript(path, folder, progress, index.saveFile)]
          : []
      }),
    ),
  )

  return pending.flat()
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
  { readonly report: (request: UsageRequest) => Effect.Effect<UsageReport, WorkspaceError> }
>()('@harness/server/UsageHistory') {
  static readonly readOnly = Layer.succeed(UsageHistory, {
    report: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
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
          makeUsageIndex(`${sources.database}.usage`).pipe(Scope.provide(scope)),
        )

        let progress: Progress | undefined
        let refreshedAt = 0

        const refresh = Effect.fnUntraced(
          function* (index: UsageIndex) {
            const current = { done: 0, total: 0 }

            progress = current

            yield* refreshPrices(index).pipe(
              Effect.provideService(HttpClient.HttpClient, http),
              Effect.catch((error) => Effect.logWarning('Could not refresh model prices', error)),
            )

            yield* refreshUsageIndex(index, sources, current).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
            )

            refreshedAt = yield* Clock.currentTimeMillis
          },
          Effect.ensuring(
            Effect.sync(() => {
              progress = undefined
            }),
          ),
        )

        const report = Effect.fnUntraced(function* (request: UsageRequest) {
          const index = yield* opened
          const now = yield* Clock.currentTimeMillis

          if (progress !== undefined || now - refreshedAt > refreshAge) {
            const fiber = yield* FiberHandle.run(refreshing, refresh(index), {
              onlyIfMissing: true,
            })

            yield* Fiber.await(fiber).pipe(Effect.timeoutOption('1 second'))
          }

          const read = yield* readUsageReport(index, request)

          return progress === undefined ? read : { ...read, indexing: { ...progress } }
        })

        return {
          report: (request) => report(request).pipe(Effect.mapError(unavailable)),
        }
      }),
    )
}
