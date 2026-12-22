import { join } from 'node:path'

import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import {
  contextMessages,
  modelContext,
  openCommandSessions,
  pendingInput,
  recoverCells,
  recoveryEvents,
} from '@harness/agent-loop/thread-projections'
import {
  projectThreadRun,
  projectPendingCalls,
  projectPendingQuestion,
} from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, FileSystem, Layer, Predicate } from 'effect'

import { makeThreadHistoryCache } from '../../../packages/agent-loop/src/thread-history-cache.ts'
import { storageWorkload } from './event-storage-workload.ts'
import type { histories } from './event-storage-workload.ts'
import { checkpoint, openStorage, thread } from './event-storage.ts'
import { round } from './thread-history-measures.ts'

type History = (typeof histories)[number]

const workload = (history: History, turns: number, suffix: number, keep: number) => {
  if (keep >= turns) {
    throw new Error('Keep fewer turns than the length of the history')
  }

  const batches = storageWorkload(history, turns + suffix + 1)
  const next = batches.find(({ turn }) => turn === turns + suffix + 1)
  const opening = batches.find(({ turn }) => turn === turns - keep + 1)
  const input = opening?.events[1]

  if (!next || !opening || input?._tag !== 'InputAccepted') {
    throw new Error('Expected a user input')
  }

  const cut: ThreadEventData = {
    _tag: 'HistoryCompacted',
    runId: input.runId,
    firstKept: opening.first,
    reason: 'Trigger',
    summary: 'Earlier work is complete',
    dropped: 0,
    excerpts: [],
  }

  return {
    initial: batches
      .filter(({ turn }) => turn <= turns)
      .map((batch) => (batch === opening ? [...batch.events, cut] : batch.events)),
    tail: batches
      .filter((batch) => batch.turn > turns && (batch.turn <= turns + suffix || batch === next))
      .map((batch) => batch.events),
  }
}

const bytes = (filename: string) => Bun.file(filename).size
const space = (filename: string) => ({ database: bytes(filename), wal: bytes(filename + '-wal') })

export const fingerprint = (value: unknown) =>
  Bun.hash
    .xxHash64(
      JSON.stringify(value, (_key, entry: unknown) =>
        Predicate.isMap(entry) ? Array.from(entry) : entry,
      ),
    )
    .toString(16)

const millis = (start: number) => performance.now() - start

export const project = (events: ReadonlyArray<ThreadEvent>) => {
  const context = modelContext(events)

  return {
    context,
    messages: contextMessages(context),
    run: projectThreadRun(events),
    pending: pendingInput(events),
    questions: projectPendingQuestion(events),
    calls: projectPendingCalls(events),
    recovery: recoveryEvents(events),
    sessions: openCommandSessions(events),
    cells: recoverCells(events),
  }
}

export const openFixture = Effect.fnUntraced(function* (filename: string) {
  const services = yield* Layer.build(
    ThreadStore.sqlite(filename).pipe(Layer.provideMerge(threadDatabaseWorkers(filename))),
  )

  const server = yield* serverDatabase(filename).pipe(Effect.provide(services))

  if (!server) {
    throw new Error('Expected database workers')
  }

  return { store: Context.get(services, ThreadStore), ...server }
})

const flush = (filename: string) => {
  const wal = space(filename).wal
  using db = openStorage(filename, false)

  checkpoint(db)

  return { database: bytes(filename), wal }
}

const populate = Effect.fnUntraced(function* (
  filename: string,
  history: History,
  turns: number,
  suffix: number,
  keep: number,
) {
  const { initial, tail } = workload(history, turns, suffix, keep)
  const { reader, writer, store } = yield* openFixture(filename)
  const start = performance.now()

  for (const events of initial) {
    yield* store.appendBatch(thread, events)
  }

  const fixtureWriteMs = round(millis(start))
  const historyBytes = flush(filename)
  const cache = yield* makeThreadHistoryCache(reader)
  const before = project(yield* cache.readForRun(thread))
  const built = performance.now()

  yield* cache.checkpoint(writer.sql, thread)

  const snapshotMs = round(millis(built))
  const snapshotBytes = flush(filename)

  const [header] =
    yield* reader`SELECT octet_length(checkpoint) AS bytes FROM thread_history_revisions WHERE thread_id=${thread}`

  for (const events of tail) {
    yield* store.appendBatch(thread, events)
  }

  const after = performance.now()
  const complete = yield* cache.readForRun(thread)
  const projection = project(complete)
  const suffixMs = round(millis(after))

  if (projection.messages.length !== before.messages.length + 1 + 4 * suffix) {
    throw new Error('Missing the new user message')
  }

  const accepted = complete.filter((event) => event._tag === 'InputAccepted').length

  if (accepted !== keep + suffix + 1) {
    throw new Error(`Expected ${keep} retained turns, read ${accepted - suffix - 1}`)
  }

  return {
    history,
    turns,
    suffix,
    keep,
    total: complete.at(-1)?.sequence,
    count: complete.length,
    messages: projection.messages.length,
    fixtureWriteMs,
    historyBytes,
    snapshotMs,
    snapshotBytes,
    header,
    suffixMs,
    finalBytes: flush(filename),
    expected: fingerprint(projection),
    events: fingerprint(complete),
  }
})

export const pairedFixtures = Effect.fnUntraced(function* (
  history: History,
  turns: number,
  suffix: number,
  keep: number,
) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-memory-replay-' })
  const paths = { snapshot: join(root, 'snapshot.sqlite'), replay: join(root, 'replay.sqlite') }
  const fixture = yield* Effect.scoped(populate(paths.snapshot, history, turns, suffix, keep))

  flush(paths.snapshot)

  yield* fs.copyFile(paths.snapshot, paths.replay)

  using baseline = openStorage(paths.replay, false)

  baseline.exec('UPDATE thread_history_revisions SET checkpoint=NULL, checksum=NULL')

  checkpoint(baseline)

  return { paths, fixture }
})
