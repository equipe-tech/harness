import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import {
  readInputReceiptEvents,
  readSavedHistory,
  ThreadStore,
} from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { readStoredThread, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { installHistoryRevisions } from '../../../packages/agent-loop/src/history-revisions.ts'
import { makeThreadHistoryCache } from '../../../packages/agent-loop/src/thread-history-cache.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import { turnCommits } from './thread-history-workload.ts'

test('admission counts catalog and receipt lookups even when neither returns a row', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const id = ThreadId.make('missing')
    const counter = makeHistoryStatementCounter()
    const count = Effect.provideService(Statement.CurrentTransformer, counter.transformer)

    yield* Layer.build(threadCatalogLayer(filename))

    yield* readStoredThread(filename, id).pipe(count)

    expect(counter.admissionSnapshot()).toMatchObject({ catalog: 1, receipt: 0 })

    yield* readInputReceiptEvents(filename, id, InputId.make('new')).pipe(count)

    expect(counter.admissionSnapshot()).toEqual({
      catalog: 1,
      receipt: 1,
      receipt_absence_probes: 0,
      receipt_resident_probes: 0,
    })

    expect(counter.snapshot()).toEqual({ load: 0, restore: 0, tail: 0, full: 0 })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a combined receipt probe counts separately from a durable fallback', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const id = ThreadId.make('measured')
    const inputId = InputId.make('retry')
    const counter = makeHistoryStatementCounter()
    const receipt = readInputReceiptEvents(filename, id, inputId)

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* receipt

        yield* store.append(id, {
          _tag: 'InputQueued',
          inputId,
          delivery: 'Interrupt',
          text: 'Start',
          attachments: [],
          mentions: [],
        })

        yield* receipt

        yield* store.readForRun(id)

        yield* receipt
      }),
    ).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
      Effect.provideService(Statement.CurrentTransformer, counter.transformer),
    )

    expect(counter.admissionSnapshot()).toEqual({
      catalog: 0,
      receipt: 1,
      receipt_absence_probes: 2,
      receipt_resident_probes: 1,
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('counts cold loads, checkpoint restores, warm tails and direct reads separately', () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const id = ThreadId.make('measured')
    const counter = makeHistoryStatementCounter()

    const events = [
      ...turnCommits(1).flatMap((commit) => commit.events),
      ...turnCommits(2)
        .flatMap((commit) => commit.events)
        .slice(0, 2),
      {
        _tag: 'HistoryCompacted',
        runId: 'run-2',
        firstKept: 14,
        reason: 'Trigger',
        summary: 'Earlier turn',
        dropped: 0,
        excerpts: [],
      },
    ]

    yield* sql`CREATE TABLE thread_events (
      thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, output_zstd BLOB,
      PRIMARY KEY(thread_id, sequence)
    ) WITHOUT ROWID`

    yield* installHistoryRevisions(sql)

    for (const [index, event] of events.entries()) {
      yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (${id}, ${index + 1}, ${JSON.stringify(event)}, 1)`
    }

    yield* Effect.gen(function* () {
      const first = yield* makeThreadHistoryCache(sql)

      yield* first.readForRun(id)

      expect(counter.snapshot()).toEqual({ load: 1, restore: 0, tail: 0, full: 0 })

      yield* first.checkpoint(sql, id)

      const reopened = yield* makeThreadHistoryCache(sql)

      yield* reopened.readForRun(id)

      expect(counter.snapshot()).toEqual({ load: 2, restore: 1, tail: 0, full: 0 })

      yield* reopened.readForRun(id)

      yield* readSavedHistory(sql)(id)

      expect(counter.snapshot()).toEqual({ load: 2, restore: 1, tail: 1, full: 1 })
    }).pipe(Effect.provideService(Statement.CurrentTransformer, counter.transformer))

    yield* sql`UPDATE thread_history_revisions SET checksum = 'invalid' WHERE thread_id = ${id}`

    const fallback = makeHistoryStatementCounter()
    const recovered = yield* makeThreadHistoryCache(sql)

    yield* recovered
      .readForRun(id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, fallback.transformer))

    expect(fallback.snapshot()).toEqual({ load: 2, restore: 0, tail: 0, full: 0 })
  }).pipe(
    Effect.scoped,
    Effect.provide(SqliteClient.layer({ filename: ':memory:' })),
    Effect.runPromise,
  ))
