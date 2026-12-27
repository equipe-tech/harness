import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseReader, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import type { HistoryEntry } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { threadCatalogLayer, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { makeWorkTools, ThreadReferences } from '@harness/tools/work-tools'
import { Console, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { projectRequestInput } from '../../../packages/agent-loop/src/request-attachments.ts'
import { distribution, elapsed, quantile, round } from './thread-history-measures.ts'
import { seedDatabase } from './thread-history-workload.ts'

const markerOnly = Bun.argv.includes('--marker-only')
const searchOnly = Bun.argv.includes('--search-only')
const full = Bun.argv.includes('--full')
const samples = searchOnly || full ? 64 : 32
const runs = [1, 10, 100, 1000]

const oldestRun = (count: number) => RunId.make(`oldest-${count}`)
const project = '/benchmark'
const caller = ThreadId.make('caller')
const runId = RunId.make('current')
const marker = ThreadId.make('marker')
const mentioned = ThreadId.make('mentioned')
const denied = ThreadId.make('denied')
const sizes = [1, 10, 100, 1000, 10_000]

const member = (size: number, index: number) =>
  ThreadId.make(`g${size}-${String(index).padStart(4, '0')}`)

const mentions = Array.from({ length: 100 }, (_, index) => ({
  start: index * 3,
  end: index * 3 + 2,
  target:
    index < sizes.length
      ? { _tag: 'Group' as const, group: `g${sizes[index]}` }
      : {
          _tag: 'Thread' as const,
          thread: index === 99 ? mentioned : ThreadId.make(`other-${index}`),
        },
}))

const message = {
  _tag: 'UserMessage' as const,
  text: '@a '.repeat(100) + '[[thread:marker]]',
  attachments: [],
  mentions,
}

const queued = (inputId: string, text: string) =>
  JSON.stringify({
    _tag: 'InputQueued',
    inputId,
    text,
    delivery: 'FollowUp',
    attachments: [],
    mentions: [],
  })

const accepted = (inputId: string, runId: string) =>
  JSON.stringify({ _tag: 'InputAccepted', inputId, runId })

const history = () => {
  const rows = Array.from({ length: 12_500 }, (_, index) => {
    const id = `prior-${index}`

    return [
      queued(id, 'Review the purchase.'),
      accepted(id, id),
      JSON.stringify({
        _tag: 'ItemCompleted',
        runId: id,
        responseId: id,
        item: { _tag: 'AssistantText', text: 'Done.' },
      }),
      JSON.stringify({ _tag: 'RunEnded', runId: id }),
    ]
  }).flat()

  for (const count of runs) {
    const run = oldestRun(count)
    const inputId = `first-${count}`

    rows.push(
      JSON.stringify({
        _tag: 'InputQueued',
        inputId,
        text: '@Team',
        delivery: 'FollowUp',
        attachments: [],
        mentions: [{ start: 0, end: 5, target: { _tag: 'Group', group: 'g100' } }],
      }),
      accepted(inputId, run),
    )

    for (let index = 1; index < count; index++) {
      const id = `other-${count}-${index}`

      rows.push(queued(id, `Review [[thread:unrelated-${index}]].`), accepted(id, run))
    }

    rows.push(JSON.stringify({ _tag: 'RunEnded', runId: run }))
  }

  for (let index = 1; index < 100; index++) {
    const id = `update-${index}`

    rows.push(queued(id, 'Check the next order.'), accepted(id, runId))
  }

  rows.push(
    JSON.stringify({ ...message, _tag: 'InputQueued', inputId: 'links', delivery: 'FollowUp' }),
    accepted('links', runId),
  )

  return rows
}

const seed = (filename: string, threads: number) => {
  const groups = sizes.filter((size) => size < threads)

  const targets = groups.flatMap((size) =>
    Array.from({ length: size }, (_, index) => ({ id: member(size, index), group: `g${size}` })),
  )

  const extra = Array.from({ length: threads - targets.length - 4 }, (_, index) => ({
    id: `other-${index}`,
    group: `extra-${index}`,
  }))

  const grouped = [...targets, ...extra]
  const payloads = [queued('order', 'Deliver the order.'), accepted('order', 'order')]

  seedDatabase(filename, project, [
    { id: caller, payloads: history() },
    ...[marker, mentioned, denied, ...grouped.map((row) => row.id)].map((id) => ({ id, payloads })),
  ])

  using db = new Database(filename)

  const update = db.prepare(
    "UPDATE threads SET thread_group=json_object('id',?,'name','Orders') WHERE id=?",
  )

  db.transaction(() => {
    for (const { id, group } of grouped) {
      update.run(group, id)
    }
  })()

  return groups
}

const measure = Effect.fnUntraced(function* <A, E, R>(
  operation: string,
  effect: Effect.Effect<A, E, R>,
  threads: number,
  members?: number,
  inputs?: number,
) {
  yield* Effect.replicateEffect(effect, 5)

  for (const readers of inputs || searchOnly ? [1, 32] : [1, 8, 32]) {
    const ms = yield* Effect.replicateEffect(elapsed(effect), samples, { concurrency: readers })

    yield* Console.log(
      JSON.stringify({
        operation,
        unit: 'ms',
        threads,
        members,
        inputs,
        readers,
        ...(Bun.argv.includes('--raw') && { ms }),
        ...distribution(ms),
        p99: round(quantile(ms, 0.99)),
      }),
    )
  }
})

const page = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      sessions: Schema.Array(
        Schema.Struct({
          thread: Schema.String,
          events: Schema.optionalKey(Schema.Array(Schema.Json)),
        }),
      ),
    }),
  ),
)

type Page = Effect.Success<ReturnType<typeof page>>

const validPage = (first: Page, search: Page, size: number) =>
  first.sessions[0]?.thread === member(size, size - 1) && search.sessions[0]?.events?.length

const acceptanceDepth = Effect.fnUntraced(function* (threads: number) {
  const sql = yield* SqlClient.SqlClient
  const references = yield* ThreadReferences
  const tool = Option.getOrThrow((yield* makeWorkTools()).get('recall'))

  for (const count of runs) {
    const run = oldestRun(count)
    const authorize = (id: ThreadId) => sql.withTransaction(references.access(caller, run)(sql, id))

    if (!searchOnly && count > 1) {
      yield* measure('oldest', authorize(member(100, 0)), threads, 100, count)

      yield* measure('denied-depth', Effect.flip(authorize(denied)), threads, 100, count)
    }

    if (count <= 100) {
      const search = tool.prepare({ sessions: { group: 'g100', search: 'order' } }, true).pipe(
        Effect.flatMap((request) =>
          request.run({
            threadId: caller,
            runId: run,
            toolCallId: ToolCallId.make('call'),
            workingDirectory: project,
          }),
        ),
        Effect.flatMap(page),
      )

      if (!(yield* search).sessions[0]?.events?.length) {
        return yield* Effect.die('Missing search results')
      }

      yield* measure('search-depth', search, threads, 100, count)
    }
  }
})

const benchmark = Effect.fnUntraced(function* (threads: number, groups: ReadonlyArray<number>) {
  const sql = yield* SqlClient.SqlClient
  const references = yield* ThreadReferences
  const authorize = (id: ThreadId) => sql.withTransaction(references.access(caller, runId)(sql, id))

  if (!searchOnly) {
    yield* measure('marker', authorize(marker), threads)

    if (markerOnly) {
      return
    }

    yield* measure('mention', authorize(mentioned), threads)

    yield* measure('denied', Effect.flip(authorize(denied)), threads)
  }

  if (threads === 10_000) {
    yield* acceptanceDepth(threads)
  }

  const tool = Option.getOrThrow((yield* makeWorkTools()).get('recall'))

  const call = {
    threadId: caller,
    runId,
    toolCallId: ToolCallId.make('call'),
    workingDirectory: project,
  }

  for (const size of groups) {
    const group = `g${size}`

    const sessions = (options: Schema.Json) =>
      tool.prepare({ sessions: options }, true).pipe(
        Effect.flatMap((request) => request.run(call)),
        Effect.flatMap(page),
      )

    const first = sessions({ group })
    const search = sessions({ group, search: 'order' })

    if (!validPage(yield* first, yield* search, size)) {
      return yield* Effect.die('Unexpected group results')
    }

    if (searchOnly) {
      yield* measure('search', search, threads, size)

      return
    }

    yield* measure('group', authorize(member(size, 0)), threads, size)

    yield* measure('first', first, threads, size)

    if (size > 5) {
      const deep = sessions({ group, before: { at: 1_800_000_000_001, thread: member(size, 5) } })

      if ((yield* deep).sessions[0]?.thread !== member(size, 4)) {
        return yield* Effect.die('Unexpected deep page')
      }

      yield* measure('deep', deep, threads, size)
    }

    yield* measure('search', search, threads, size)
  }
})

const projection = Effect.gen(function* () {
  const tail = Array.from({ length: 10_000 }, (_, index): HistoryEntry => ({
    _tag: 'Message',
    sequence: index + 1,
    runId: index === 9999 ? runId : RunId.make('prior'),
    message: index === 9999 ? message : { ...message, text: 'Review the order.', mentions: [] },
  }))

  const context = { summary: Option.none(), held: [], tail }

  const project = Effect.sync(() => projectRequestInput({ ...context }, { imageInput: false }))

  const ms = yield* Effect.replicateEffect(elapsed(project), samples)

  yield* Console.log(
    JSON.stringify({
      operation: 'projection',
      unit: 'ms',
      messages: tail.length,
      ...(Bun.argv.includes('--raw') && { ms }),
      ...distribution(ms),
      p99: round(quantile(ms, 0.99)),
    }),
  )
})

const scenario = Effect.fnUntraced(function* (threads: number) {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'references.sqlite')

  yield* Layer.build(threadCatalogLayer(filename))

  const groups = seed(filename, threads)

  const selected = threads > 10_000 ? [10_000] : searchOnly || !full ? [100] : groups

  yield* benchmark(threads, selected).pipe(
    Effect.provide([
      ThreadStore.sqlite(filename),
      workToolServices(filename),
      threadDatabaseReader(filename),
    ]),
    Effect.provide(threadDatabaseWorkers(filename)),
  )
})

await Effect.gen(function* () {
  const projects = searchOnly
    ? [10_000]
    : full || markerOnly
      ? [100, 1000, 10_000, 12_000]
      : [10_000, 12_000]

  for (const threads of projects) {
    yield* Effect.scoped(scenario(threads))
  }

  if (!markerOnly && !searchOnly) {
    yield* projection
  }
}).pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)
