import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadOutput } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import type { Scope } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const fixture = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-follow-' })
    const database = join(directory, 'threads.sqlite')
    const cwd = join(directory, 'project')

    yield* fs.makeDirectory(cwd)

    const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd,
        systemPrompt: 'Fixture system prompt.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        toolMode: 'direct',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

    const execution = Context.get(
      yield* Layer.build(
        threadExecutionLayer(database, () => provider.layer).pipe(Layer.provide(BunServices.layer)),
      ),
      ThreadExecution,
    )

    yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

    return { id, cwd, database, execution }
  })

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

const tags = (outputs: ReadonlyArray<ThreadOutput>) =>
  outputs.map((output) => (output._tag === 'TextDelta' ? output.text : output.event._tag))

const delegate = () =>
  Stream.make(toolCall('delegate', 'summarize', { task: 'Summarize.' }), responseEnded('ToolUse'))

test('follows a coordinator through its delegated task until its run ends', async () => {
  const provider = scriptedProvider([
    delegate,
    () => Stream.make(assistantText('A summary.'), responseEnded()),
    () => Stream.make(assistantText('Done.'), responseEnded()),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      return tags(yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false })))
    }),
  )

  expect(followed.slice(0, 2)).toEqual(['InputQueued', 'InputAccepted'])
  expect(followed.indexOf('TaskFinished')).toBeGreaterThan(followed.indexOf('TaskDelegated'))
  expect(followed.at(-1)).toBe('RunEnded')
})

test('ends for a follower when a run without an owner is cancelled from saved history', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    delegate,
    () => Stream.fromEffect(signal(entered).pipe(Effect.andThen(Effect.never))),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      const following = yield* execution
        .follow({ id, after: 0, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(entered)

      yield* execution.cancel(id, provider.requestAt(0).runId)

      return tags(yield* Fiber.join(following))
    }),
  )

  expect(followed).toContain('TaskDelegated')
  expect(followed.at(-1)).toBe('RunCancelled')
})

test('continues a saved run for a follower that asks to resume and refuses a missing directory', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Recovered.'), responseEnded()),
  ])

  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { id, cwd, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))
      const after = idle.length

      yield* fs.remove(cwd, { recursive: true })

      const refused = yield* Effect.flip(
        Stream.runCollect(execution.follow({ id, after, resume: true })),
      )

      yield* fs.makeDirectory(cwd)

      const resumed = yield* Stream.runCollect(execution.follow({ id, after, resume: true }))

      return { idle: tags(idle), refused: refused.reason, resumed: tags(resumed) }
    }),
  )

  expect(result.idle.at(-1)).toBe('RunPaused')
  expect(result.refused).toBe('InvalidSettings')
  expect(result.resumed.at(-1)).toBe('RunEnded')
  expect(result.resumed).not.toContain('InputQueued')
})

test('finishes a resumed run after the follower that resumed it disconnects', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () =>
      Stream.unwrap(
        signal(entered).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(Stream.make(assistantText('Recovered.'), responseEnded())),
        ),
      ),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))
      const after = idle.length

      const first = yield* execution
        .follow({ id, after, resume: true })
        .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(entered)

      yield* Fiber.interrupt(first)

      const second = yield* execution
        .follow({ id, after, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.succeed(release, undefined)

      return tags(yield* Fiber.join(second))
    }),
  )

  expect(followed).toContain('ItemCompleted')
  expect(followed.at(-1)).toBe('RunEnded')
})

test('a late follower keeps the open item text after a later item commits first', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        { _tag: 'TextDelta', itemIndex: 0, text: 'First ' },
        { _tag: 'TextDelta', itemIndex: 1, text: 'Second.' },
        { _tag: 'ItemClosed', itemIndex: 1, item: { _tag: 'AssistantText', text: 'Second.' } },
      ).pipe(
        Stream.concat(
          Stream.unwrap(
            signal(entered).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(
                Stream.make(
                  { _tag: 'TextDelta', itemIndex: 0, text: 'draft.' },
                  {
                    _tag: 'ItemClosed',
                    itemIndex: 0,
                    item: { _tag: 'AssistantText', text: 'First draft.' },
                  },
                  responseEnded(),
                ),
              ),
            ),
          ),
        ),
      ),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { id, execution } = yield* fixture(provider)

      yield* Deferred.await(entered)

      const following = yield* execution
        .follow({ id, after: 0, resume: false })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.succeed(release, undefined)

      return tags(yield* Fiber.join(following))
    }),
  )

  expect(followed).toEqual([
    'InputQueued',
    'InputAccepted',
    'ItemCompleted',
    'First ',
    'draft.',
    'ItemCompleted',
    'ResponseEnded',
    'RunEnded',
  ])
})

test('reports a busy thread to a follower whose resume cannot take the thread lock', async () => {
  const provider = scriptedProvider([() => Stream.make(assistantText('Done.'), responseEnded())])

  const refused = await run(
    Effect.gen(function* () {
      const { id, database, execution } = yield* fixture(provider)
      const idle = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))

      return yield* withThreadLock(
        database,
        id,
        Effect.flip(Stream.runCollect(execution.follow({ id, after: idle.length, resume: true }))),
      )
    }),
  )

  expect(refused.reason).toBe('Busy')
})
