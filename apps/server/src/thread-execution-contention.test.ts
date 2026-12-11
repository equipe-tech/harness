import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Scheduler, Stream, Tracer } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  signal,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'

test('both threads finish on their original inputs when their history writes overlap', async () => {
  const histories = await run(
    Effect.gen(function* () {
      const { database, cwd, id: first } = yield* threadProject

      const second = yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          cwd,
          systemPrompt: 'Fixture',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      const streaming = yield* Deferred.make<void>()
      const holding = yield* Deferred.make<void>()
      const writeAttempted = Promise.withResolvers<void>()

      const provider = scriptedProvider([
        () =>
          Stream.fromEffect(
            signal(streaming).pipe(
              Effect.andThen(Deferred.await(holding)),
              Effect.as(assistantText('First result')),
            ),
          ).pipe(Stream.concat(Stream.make(responseEnded()))),
        () => Stream.make(assistantText('Second result'), responseEnded()),
      ])

      const execution = yield* serve(database, provider)

      const observeContender = Tracer.make({
        span: (options) => {
          if (options.name === 'sql.transaction' && Deferred.isDoneUnsafe(holding)) {
            writeAttempted.resolve()
          }

          return new Tracer.NativeSpan(options)
        },
      })

      yield* execution
        .submit({ id: first, inputId: InputId.make('first'), text: 'First input' })
        .pipe(
          Effect.withTracer(observeContender),
          Effect.provideService(Scheduler.PreventSchedulerYield, true),
        )

      yield* Deferred.await(streaming)

      const holdInsert: Statement.Transformer = (statement) =>
        statement.compile()[0].includes('INSERT INTO thread_events')
          ? signal(holding).pipe(
              Effect.andThen(Effect.promise(() => writeAttempted.promise)),
              Effect.as(statement),
            )
          : Effect.succeed(statement)

      yield* execution
        .submit({ id: second, inputId: InputId.make('second'), text: 'Second input' })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, holdInsert),
          Effect.onError(() => Effect.sync(() => writeAttempted.resolve())),
        )

      yield* execution.working.pipe(
        Stream.filter((working) => !working),
        Stream.runHead,
      )

      return yield* ThreadStore.use((store) => Effect.forEach([first, second], store.read)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )
    }),
  )

  expect(histories.map((events) => events.at(-1)?._tag)).toEqual(['RunEnded', 'RunEnded'])

  expect(
    histories.map((events) =>
      events.flatMap((event) => (event._tag === 'ItemCompleted' ? [event.item] : [])),
    ),
  ).toEqual([
    [{ _tag: 'AssistantText', text: 'First result' }],
    [{ _tag: 'AssistantText', text: 'Second result' }],
  ])
})
