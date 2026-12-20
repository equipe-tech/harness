import { expect, test } from 'bun:test'

import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'

test('an open thread can start a submission while 64 replies wait for worktree restoration', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const archived = ThreadId.make('archived')

        const storage = yield* serverDatabase(database).pipe(
          Effect.filterOrFail((db) => db !== undefined),
        )

        yield* storage.writer.sql`
          INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, archived_at)
          SELECT ${archived}, cwd, system_prompt, model, thinking, speed, 1 FROM threads WHERE id = ${id}
        `

        const provider = scriptedProvider([
          () => Stream.make(assistantText('Done.'), responseEnded()),
        ])

        const execution = yield* serve(database, provider)
        const entered = yield* Queue.unbounded<void>()
        const reopen = Queue.offer(entered, undefined).pipe(Effect.andThen(Effect.never))
        const start = Effect.forkChild({ startImmediately: true })

        const waiting = yield* Effect.forEach(Array.from({ length: 64 }), (_, index) =>
          start(
            execution.submitReply(
              { id: archived, inputId: InputId.make(`held-${index}`), text: 'Wait' },
              reopen,
            ),
          ),
        )

        yield* Queue.takeN(entered, 64)

        const inputId = InputId.make('open')
        const queries: Array<string> = []

        const fresh = yield* execution.submit({ id, inputId, text: 'Start' }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            queries.push(statement.compile()[0])

            return Effect.succeed(statement)
          }),
          start,
        )

        expect(queries.length).toBeGreaterThan(0)
        expect(yield* Fiber.join(fresh)).toBe(inputId)

        yield* Fiber.interruptAll(waiting)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))
