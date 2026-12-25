import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ReaderPriority, ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Option, Tracer } from 'effect'
import type { Scope } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { makeThreadRowReads } from './thread-row-reads.ts'
import { workspaceThreadRows } from './workspace-thread-rows.ts'

const a = ThreadId.make('a')
const z = ThreadId.make('z')
const missing = ThreadId.make('missing')
const opening = ThreadId.make('opening')
const broken = ThreadId.make('broken')

const run = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
  program.pipe(
    Effect.provideService(ThreadReadPolicy, () => 'Wait'),
    Effect.scoped,
    Effect.provide(SqliteClient.layer({ filename: ':memory:' })),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  )

test('one snapshot per lookup keeps the requested order, absent rows and starting threads', () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const rows = yield* workspaceThreadRows(sql)

      const request: CreateThread = {
        inputId: InputId.make('first'),
        text: 'Start',
        project: '/project',
        checkout: { _tag: 'NewWorktree', base: 'main', name: 'branch' },
        model: 'model',
        thinking: 'low',
        speed: 'standard',
      }

      yield* sql`CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID`

      yield* sql`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, system_prompt TEXT,
      title TEXT, model TEXT, thinking TEXT, speed TEXT, read_sequence INTEGER,
      project TEXT, coordinator TEXT, account TEXT, archived_at INTEGER, pinned_at INTEGER)`

      yield* sql`CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT, started_at INTEGER, failure TEXT, revision INTEGER)`

      yield* sql`INSERT INTO thread_starts VALUES (${opening}, ${JSON.stringify(request)}, 42, NULL, 0)`

      yield* sql`INSERT INTO threads (id, cwd, system_prompt, title, model, thinking, speed, read_sequence) VALUES
      (${a}, '/a', '', 'First', 'a', 'low', 'standard', 2),
      (${z}, '/z', '', 'Last', 'z', 'high', 'standard', 7),
      (${opening}, '/', '', '', '', '', '', 0),
      (${broken}, '/', '', 'Invalid', 'b', '', '', 0)`

      let snapshots = 0

      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === 'sql.transaction') {
            snapshots++
          }

          return new Tracer.NativeSpan(options)
        },
      })

      const ids = [z, missing, opening, a, z]

      const find = (id: ThreadId) =>
        rows
          .find(id)
          .pipe(
            Effect.map((result) =>
              result.start ? result.start.startedAt : (Option.getOrNull(result.row)?.title ?? null),
            ),
          )

      const details = yield* Effect.forEach(ids, find, { concurrency: 'unbounded' }).pipe(
        Effect.withTracer(tracer),
      )

      expect(details).toEqual(['Last', null, 42, 'First', 'Last'])
      expect(snapshots).toBe(1)

      yield* sql`UPDATE threads SET read_sequence = 10 WHERE id = ${z}`

      const revisions = yield* Effect.forEach(
        ids,
        (id) =>
          rows
            .revision(id)
            .pipe(
              Effect.map((result) =>
                result.start
                  ? result.start.request.text
                  : (Option.getOrNull(result.row)?.readSequence ?? null),
              ),
            ),
        { concurrency: 'unbounded' },
      ).pipe(Effect.withTracer(tracer))

      expect(revisions).toEqual([10, null, 'Start', 2, 10])
      expect(snapshots).toBe(2)

      const isolated = yield* Effect.forEach(
        [z, broken, missing],
        (id) => find(id).pipe(Effect.catch((error) => Effect.succeed(error.reason))),
        { concurrency: 'unbounded' },
      )

      expect(isolated).toEqual(['Last', 'Unavailable', null])
    }),
  ))

test('a batch outlives one watcher, closes with its last and excludes later readers', () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const started = yield* Deferred.make<ReadonlyArray<ThreadId>>()
      const stopped = yield* Deferred.make<void>()

      const read = yield* makeThreadRowReads(sql, (ids) =>
        Effect.gen(function* () {
          if (yield* Deferred.succeed(started, ids)) {
            yield* Effect.never.pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)))
          }

          return () => 'latest'
        }),
      )

      const start = Effect.forkChild({ startImmediately: true })
      const left = yield* start(read(a))
      const abandoned = yield* start(read(missing))
      const right = yield* start(read(z))

      yield* Fiber.interrupt(abandoned)

      expect(yield* Deferred.await(started)).toEqual([a, z])

      yield* Fiber.interrupt(left)

      expect(yield* read(a)).toBe('latest')
      expect(yield* Deferred.isDone(stopped)).toBe(false)

      yield* Fiber.interrupt(right)

      expect(yield* Deferred.isDone(stopped)).toBe(true)
    }),
  ))

test('only ordinary waiting reads outside transactions share a lookup', () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const read = yield* makeThreadRowReads(sql, (ids) => Effect.succeed(() => ids.join(',')))
      const together = Effect.all([read(a), read(z)], { concurrency: 'unbounded' })

      expect(yield* together).toEqual(['a,z', 'a,z'])
      expect(yield* sql.withTransaction(together)).toEqual(['a', 'z'])

      expect(yield* together.pipe(Effect.provideService(ReaderPriority, 'Command'))).toEqual([
        'a',
        'z',
      ])

      expect(yield* together.pipe(Effect.provideService(ThreadReadPolicy, () => 'Reject'))).toEqual(
        ['a', 'z'],
      )

      expect(yield* together.pipe(Effect.provideService(SqlClient.SafeIntegers, true))).toEqual([
        'a',
        'z',
      ])

      expect(
        yield* together.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.succeed(statement),
          ),
        ),
      ).toEqual(['a', 'z'])
    }),
  ))
