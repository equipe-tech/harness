import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import {
  ReaderPriority,
  serverDatabase,
  threadDatabaseWorkers,
} from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Queue, Stream, Tracer } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'
import { makeThreadWatchReads } from './thread-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const readers = (filename: string) =>
  serverDatabase(filename).pipe(Effect.filterOrFail((db) => db !== undefined))

const response = () => Stream.make(assistantText('Done.'), responseEnded())

test('a burst of session reads larger than the reader queue can resume after cancellation', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const reader = yield* WorkspaceReader

        const resume = reader.GetThreadSession({ id }).pipe(
          Effect.match({
            onFailure: ({ reason }) => reason,
            onSuccess: ({ sequence }) => sequence,
          }),
          Effect.forkChild({ startImmediately: true }),
        )

        const pending = yield* Effect.gen(function* () {
          yield* storage.reader.reserve

          yield* storage.reader.reserve

          const abandoned = yield* resume
          const others = yield* Effect.replicateEffect(resume, 65)

          yield* Fiber.interrupt(abandoned)

          return others
        }).pipe(Effect.scoped)

        const results = yield* Effect.forEach(pending, (fiber) => Fiber.join(fiber))

        expect(results).toHaveLength(65)
        expect(new Set(results)).toEqual(new Set([0]))
      }).pipe(
        Effect.provide(localWorkspace(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('a burst of full thread reads leaves room for a session before the activity probes finish', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const release = yield* Deferred.make<void>()

      const probe = () => Deferred.await(release).pipe(Effect.as(false))

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const reader = yield* WorkspaceReader
        const start = Effect.forkChild({ startImmediately: true })

        const detail = reader.GetThread({ id }).pipe(
          Effect.match({
            onFailure: ({ reason }) => reason,
            onSuccess: ({ sequence }) => sequence,
          }),
        )

        const { details, session } = yield* Effect.gen(function* () {
          yield* storage.reader.reserve

          yield* storage.reader.reserve

          const details = yield* Effect.replicateEffect(start(detail), 65)
          const session = yield* start(reader.GetThreadSession({ id }))

          return { details, session }
        }).pipe(Effect.scoped)

        expect(yield* Fiber.await(session)).toMatchObject({
          _tag: 'Success',
          value: { sequence: 0 },
        })

        yield* Deferred.succeed(release, undefined)

        const results = yield* Fiber.joinAll(details)

        expect(results).toHaveLength(65)
        expect(new Set(results)).toEqual(new Set([0]))
      }).pipe(
        Effect.provide(localWorkspace(database, undefined, undefined, probe)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('new and retained owners use command reads until the submission receipt, then ordinary thread reads', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)

        const provider = scriptedProvider([
          () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Pause.' })),
          response,
        ])

        const execution = yield* serve(database, provider)
        const store = yield* ThreadStore

        const idle = execution.working.pipe(
          Stream.filter((working) => !working),
          Stream.runHead,
        )

        const blocked = yield* Queue.unbounded<void>()
        const waiting: Array<Tracer.Span> = []
        const running: Array<Tracer.Span> = []
        let phase = waiting

        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options)

            if (options.name === 'database.reader.wait') {
              phase.push(span)

              Queue.offerUnsafe(blocked, undefined)
            }

            return span
          },
        })

        yield* storage.subscribeHistory(id, () => {
          phase = running
        })

        yield* Effect.gen(function* () {
          yield* storage.reader.reserve

          yield* storage.reader.reserve.pipe(
            Effect.andThen(Queue.take(blocked)),
            Effect.scoped,
            Effect.forever,
            Effect.forkScoped({ startImmediately: true }),
          )

          const send = (inputId: string) =>
            execution.submit({ id, inputId: InputId.make(inputId), text: inputId }).pipe(
              Effect.withTracer(tracer),
              Effect.tap(() => idle),
            )

          expect(yield* send('first')).toBe(InputId.make('first'))

          yield* store.append(id, {
            _tag: 'InputQueued',
            inputId: InputId.make('retry'),
            text: 'retry',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          })

          phase = waiting

          expect(yield* send('retry')).toBe(InputId.make('retry'))
        }).pipe(Effect.scoped)

        expect(new Set(waiting.map((span) => span.attributes.get('priority')))).toEqual(
          new Set(['Command']),
        )

        expect(new Set(running.map((span) => span.attributes.get('priority')))).toEqual(
          new Set(['Thread']),
        )

        expect(provider.requests).toHaveLength(2)
        expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
      }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('an acknowledged prompt survives a full thread queue and starts exactly once without resubmission', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const provider = scriptedProvider([response])
        const execution = yield* serve(database, provider)
        const store = yield* ThreadStore
        const committed = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const pressure = yield* Deferred.make<string>()

        yield* storage.subscribeHistory(id, () => Deferred.doneUnsafe(committed, Effect.void))

        const pauseAfterCommit: Statement.Transformer = (statement) =>
          Deferred.isDoneUnsafe(committed)
            ? Deferred.await(resume).pipe(Effect.as(statement))
            : Effect.succeed(statement)

        const tracer = Tracer.make({
          span: (options) => {
            if (
              Deferred.isDoneUnsafe(resume) &&
              (options.name === 'database.reader.pressure' ||
                options.name === 'database.reader.wait')
            ) {
              Deferred.doneUnsafe(pressure, Effect.succeed(options.name))
            }

            return new Tracer.NativeSpan(options)
          },
        })

        const request = { id, inputId: InputId.make('acknowledged'), text: 'Process once.' }

        const receipt = yield* execution
          .submit(request)
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, pauseAfterCommit),
            Effect.withTracer(tracer),
          )

        expect(receipt).toBe(InputId.make('acknowledged'))

        const idle = execution.working.pipe(
          Stream.filter((working) => !working),
          Stream.runHead,
        )

        yield* Effect.gen(function* () {
          const reserve = storage.reader.reserve

          yield* reserve

          yield* reserve

          const queued = yield* Effect.replicateEffect(
            Effect.scoped(reserve).pipe(Effect.forkChild({ startImmediately: true })),
            64,
          )

          expect((yield* Effect.flip(Effect.scoped(reserve))).reason._tag).toBe('LockTimeoutError')

          yield* Deferred.succeed(resume, undefined)

          const state = yield* Effect.raceFirst(
            Deferred.await(pressure),
            idle.pipe(Effect.as('stopped')),
          )

          expect(state).toBe('database.reader.pressure')
          expect(provider.requests).toHaveLength(0)

          yield* Fiber.interruptAll(queued)
        }).pipe(Effect.scoped)

        yield* idle

        expect(provider.requests).toHaveLength(1)

        expect((yield* store.read(id)).map((event) => event._tag)).toEqual([
          'InputQueued',
          'InputAccepted',
          'ItemCompleted',
          'ResponseEnded',
          'RunEnded',
        ])
      }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('run and input stops enter a separate queue when the command reader queue is full', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const execution = yield* serve(database, scriptedProvider([]))
        const store = yield* ThreadStore
        const reserve = storage.reader.reserve

        const command = Effect.scoped(reserve).pipe(
          Effect.provideService(ReaderPriority, 'Command'),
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

        const pending = yield* Effect.gen(function* () {
          yield* reserve

          yield* reserve

          const start = Effect.forkChild({ startImmediately: true })
          const waiting = yield* Effect.replicateEffect(start(command), 64)

          expect((yield* Effect.flip(command)).reason._tag).toBe('LockTimeoutError')

          const stop = yield* start(execution.cancel(id, runId))
          const stopInput = yield* start(execution.cancelInput(id, inputId))

          return { stop, stopInput, waiting }
        }).pipe(Effect.scoped)

        yield* Fiber.join(pending.stop)

        yield* Fiber.join(pending.stopInput)

        yield* Fiber.joinAll(pending.waiting)

        expect((yield* store.read(id)).map((event) => event._tag)).toEqual([
          'InputQueued',
          'InputAccepted',
          'RunCancelled',
        ])
      }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('a burst of inputs and replies shares a busy command queue and finishes every thread once', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const writer = storage.writer.sql
        const release = yield* Deferred.make<void>()

        const held = () => Stream.unwrap(Effect.as(Deferred.await(release), response()))

        const provider = scriptedProvider(Array.from({ length: 80 }, () => held))

        const requests = Array.from({ length: 80 }, (_, index) => ({
          id: ThreadId.make(`burst-${index}`),
          inputId: InputId.make(`input-${index}`),
          text: `Read ${index}`,
        }))

        yield* writer`
          INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
          SELECT ids.value, cwd, system_prompt, model, thinking, speed
          FROM threads, json_each(${JSON.stringify(requests.map((request) => request.id))}) AS ids
          WHERE threads.id = ${id}
        `

        const execution = yield* serve(database, provider)
        const store = yield* ThreadStore
        const abandonedId = InputId.make('abandoned')

        const pending = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* storage.reader.reserve

            yield* storage.reader.reserve

            const command = storage.reader.reserve.pipe(
              Effect.provideService(ReaderPriority, 'Command'),
              Effect.scoped,
              Effect.forkChild({ startImmediately: true }),
            )

            yield* Effect.replicateEffect(command, 60)

            const submissions = yield* Effect.forEach(requests, (request, index) => {
              const send =
                index % 2 === 0
                  ? execution.submit(request)
                  : execution
                      .submitReply(request, Effect.void)
                      .pipe(Effect.map(({ inputId }) => inputId))

              return send.pipe(
                Effect.catch((error) => Effect.succeed(error.reason)),
                Effect.forkChild({ startImmediately: true }),
              )
            })

            const queries: Array<string> = []

            const abandoned = yield* execution
              .submit({ id, inputId: abandonedId, text: 'Cancelled' })
              .pipe(
                Effect.provideService(Statement.CurrentTransformer, (statement) => {
                  queries.push(statement.compile()[0])

                  return Effect.succeed(statement)
                }),
                Effect.forkChild({ startImmediately: true }),
              )

            expect(abandoned.pollUnsafe()).toBeUndefined()
            expect(queries).toEqual([])

            yield* Fiber.interrupt(abandoned)

            return submissions
          }),
        )

        expect(yield* Fiber.joinAll(pending)).toEqual(requests.map((request) => request.inputId))

        yield* Deferred.succeed(release, undefined)

        yield* execution.working.pipe(
          Stream.filter((working) => !working),
          Stream.runHead,
        )

        const completed = yield* storage.reader`
          SELECT thread_id FROM thread_events
          GROUP BY thread_id
          HAVING SUM(json_extract(payload, '$._tag') = 'InputAccepted') = 1
             AND SUM(json_extract(payload, '$._tag') = 'RunEnded') = 1
        `

        expect(completed).toHaveLength(80)
        expect(provider.requests).toHaveLength(80)

        expect(
          (yield* store.read(id)).some(
            (event) => 'inputId' in event && event.inputId === abandonedId,
          ),
        ).toBe(false)
      }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('live revisions and details wait for a full reader queue without dropping the watch', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* readers(database)
        const reader = yield* makeThreadWatchReads(yield* WorkspaceReader)
        const state = yield* Queue.unbounded<string>()

        const tracer = Tracer.make({
          span: (options) => {
            if (options.name === 'database.reader.pressure') {
              Queue.offerUnsafe(state, 'Waiting')
            } else if (options.name === 'database.reader.wait') {
              Queue.offerUnsafe(state, 'Bypassed')
            }

            return new Tracer.NativeSpan(options)
          },
        })

        const pending = yield* Effect.gen(function* () {
          const reserve = storage.reader.reserve

          yield* reserve

          yield* reserve

          const queued = yield* Effect.replicateEffect(
            Effect.scoped(reserve).pipe(Effect.forkChild({ startImmediately: true })),
            64,
          )

          const watch = yield* Effect.all([reader.revision(id), reader.readThread(id)], {
            concurrency: 'unbounded',
          }).pipe(
            Effect.withTracer(tracer),
            Effect.ensuring(Queue.offer(state, 'Done')),
            Effect.forkChild({ startImmediately: true }),
          )

          expect(yield* Queue.take(state)).toBe('Waiting')
          expect(yield* Queue.take(state)).toBe('Waiting')
          expect((yield* Effect.flip(Effect.scoped(reserve))).reason._tag).toBe('LockTimeoutError')

          yield* Fiber.interruptAll(queued)

          return watch
        }).pipe(Effect.scoped)

        const [revision, saved] = yield* Fiber.join(pending)

        expect(revision.sequence).toBe(0)
        expect(saved.detail).toMatchObject({ id, sequence: 0 })
      }).pipe(
        Effect.scoped,
        Effect.provide(localWorkspace(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))
