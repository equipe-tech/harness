import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { trackThreadRun } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber } from 'effect'
import { Statement } from 'effect/sql'

import { makeExecutionCount } from './execution-count.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test.each([
  { replacement: false, status: 'Failed' },
  { replacement: true, status: 'Running' },
])(
  'an owner exit during the lifecycle query rechecks the $status summary',
  ({ replacement, status }) =>
    run(
      Effect.gen(function* () {
        const { database, id } = yield* threadProject

        yield* Effect.gen(function* () {
          const storage = yield* serverDatabase(database).pipe(
            Effect.filterOrFail((db) => db !== undefined),
          )

          const { counted } = yield* makeExecutionCount(storage)
          const reader = yield* WorkspaceReader
          const store = yield* ThreadStore
          const inputId = InputId.make('live')

          yield* store.appendBatch(id, [
            {
              _tag: 'InputQueued',
              inputId,
              text: 'Start',
              delivery: 'Interrupt',
              attachments: [],
              mentions: [],
            },
            { _tag: 'InputAccepted', inputId, runId: RunId.make('active') },
          ])

          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let lookups = 0

          const observe: Statement.Transformer = (statement) => {
            if (!statement.compile()[0].includes('AS lifecycle')) {
              return Effect.succeed(statement)
            }

            lookups++

            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(statement),
            )
          }

          const begin = reader.readWorkspace().pipe(
            Effect.provideService(Statement.CurrentTransformer, observe),
            Effect.forkChild({ startImmediately: true }),
            Effect.tap(() => Deferred.await(entered)),
          )

          const reading = yield* trackThreadRun(database, id, counted(id)(begin))

          const finish = Deferred.succeed(release, undefined).pipe(
            Effect.andThen(Fiber.join(reading)),
          )

          const workspace = yield* replacement
            ? trackThreadRun(database, id, counted(id)(finish))
            : finish

          expect(workspace.threads).toMatchObject([{ id, status }])
          expect(lookups).toBe(2)
        }).pipe(
          Effect.provide(localWorkspace(database)),
          Effect.provide(ThreadStore.sqlite(database)),
          Effect.provide(threadDatabaseWorkers(database)),
        )
      }),
    ),
)

test('a local run refreshes after a counter reset and after its owner exits without a write', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* serverDatabase(database)

        if (!storage) {
          return yield* Effect.die('Missing server database')
        }

        const { counted } = yield* makeExecutionCount(storage)
        const reader = yield* WorkspaceReader
        const list = reader.readWorkspace()
        const store = yield* ThreadStore
        const inputId = InputId.make('live')

        yield* store.appendBatch(id, [
          {
            _tag: 'InputQueued',
            inputId,
            text: 'Start',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputAccepted', inputId, runId: RunId.make('active') },
        ])

        yield* storage.reader.reserve

        const inspect = Effect.gen(function* () {
          const first = yield* list

          expect(first.threads).toMatchObject([{ id, status: 'Running' }])
          expect(yield* list).toBe(first)
          expect(reader.idle?.isSettled(first)).toBe(false)

          using other = new Database(database)

          other.exec(`
            BEGIN;
            CREATE TEMP TABLE prior AS
              SELECT epoch, (SELECT max(sequence) FROM workspace_changes) AS sequence FROM workspace_change_cursor;
            UPDATE thread_events SET recorded_at = 42 WHERE sequence = 2;
            DELETE FROM workspace_changes WHERE sequence > (SELECT sequence FROM prior);
            UPDATE workspace_change_cursor SET epoch = (SELECT epoch FROM prior);
            COMMIT;
          `)

          const changed = yield* list

          expect(changed.threads).toMatchObject([{ id, status: 'Running', lastActivityAt: 42 }])
          expect(yield* list).toBe(changed)
        })

        yield* trackThreadRun(database, id, counted(id)(inspect))

        expect((yield* list).threads).toMatchObject([{ id, status: 'Failed', lastActivityAt: 42 }])
      }).pipe(
        Effect.scoped,
        Effect.provide(localWorkspace(database)),
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))
