import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Fiber, Layer, Queue, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'
import { wiredProject } from './thread-admission.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

test('cancellation is saved while every submission permit is held by a reply', () =>
  run(
    Effect.gen(function* () {
      const project = yield* threadProject
      const { database, id } = project

      yield* Effect.gen(function* () {
        const { directory, fs } = project
        const store = yield* ThreadStore
        const entered = yield* Queue.unbounded<string>()

        const storage = yield* serverDatabase(database).pipe(
          Effect.filterOrFail((db) => db !== undefined),
        )

        const execution = Context.get(
          yield* Layer.build(
            threadExecutionLayer(database, (cwd) =>
              Layer.effect(
                ModelProvider,
                Queue.offer(entered, cwd).pipe(Effect.andThen(Effect.never)),
              ),
            ).pipe(Layer.provide(BunServices.layer)),
          ),
          ThreadExecution,
        )

        const inputId = InputId.make('first')
        const runId = RunId.make('running')

        yield* store.appendBatch(id, [
          {
            _tag: 'InputQueued',
            inputId,
            text: 'First',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputAccepted', inputId, runId },
        ])

        const start = Effect.forkChild({ startImmediately: true })

        const waiting = yield* Effect.forEach(
          Array.from({ length: 65 }),
          Effect.fnUntraced(function* (_, index) {
            const other = ThreadId.make(`reply-${index}`)
            const cwd = join(directory, other)

            yield* fs.makeDirectory(cwd)

            yield* storage.writer.sql`
              INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
              SELECT ${other}, ${cwd}, system_prompt, model, thinking, speed
              FROM threads WHERE id = ${id}
            `

            return yield* execution
              .submitReply({ id: other, inputId: InputId.make(other), text: 'Wait' }, Effect.void)
              .pipe(start)
          }),
        )

        yield* Queue.takeN(entered, 64)

        const cancelling = yield* Deferred.make<void>()

        const stop = yield* execution.cancel(id, runId).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Deferred.succeed(cancelling, undefined).pipe(Effect.as(statement)),
          ),
          start,
        )

        expect(yield* Deferred.isDone(cancelling)).toBe(true)

        yield* Fiber.join(stop)

        expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })
        expect(waiting.every((fiber) => fiber.pollUnsafe() === undefined)).toBe(true)
        expect(yield* Queue.size(entered)).toBe(0)

        yield* Fiber.interruptAll(waiting)
      }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('an open thread can start a submission while 64 replies wait for worktree restoration', () =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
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
      const posted: Array<string> = []

      wire.before = ({ message }) => posted.push(message._tag)

      const fresh = yield* start(execution.submit({ id, inputId, text: 'Start' }))

      expect(posted).toEqual(['ThreadAdmission'])
      expect(yield* Fiber.join(fresh)).toBe(inputId)

      yield* Fiber.interruptAll(waiting)
    }),
  ))
