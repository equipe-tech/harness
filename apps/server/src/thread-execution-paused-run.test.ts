import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import {
  ThreadCatalog,
  threadCatalogLayer,
  ThreadLockError,
  threadRunIsLive,
  trackThreadRun,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Result, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const handle = (messages: ReadonlyArray<ModelMessage>) => {
  const result = messages.findLast((message) => message._tag === 'ToolResult')
  const content = result?.outcome._tag === 'Completed' ? String(result.outcome.content) : ''

  return /cell ID (\S+)/.exec(content)?.[1] ?? ''
}

const cell = [
  '// @exec: {"yield_time_ms":0}',
  'JSON.stringify(await tools.exec_command({',
  '  cmd: "sleep 0.5; printf retained",',
  '  yield_time_ms: 5000',
  '}))',
].join('\n')

const provider = scriptedProvider([
  () => Stream.make(toolCall('exec', 'pending', { code: cell }), responseEnded('ToolUse')),
  () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
  ({ messages }) =>
    Stream.make(
      toolCall('wait', 'collect', { cell_id: handle(messages), yield_time_ms: 10_000 }),
      responseEnded('ToolUse'),
    ),
  () => Stream.make(assistantText('Collected the cell.'), responseEnded()),
])

const settled = (
  database: string,
  id: ThreadId,
  done: (events: Effect.Success<ReturnType<ThreadStore['Service']['read']>>) => boolean,
) =>
  pollUntil(
    Effect.all([
      Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      ),
      threadRunIsLive(database, id),
    ]),
    ([events, live]) => !live && done(events),
  ).pipe(Effect.map(([events]) => events))

const executionThread = (providerLayer: typeof provider.layer, track?: typeof trackThreadRun) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-paused-run-' })
    const database = join(directory, 'threads.sqlite')

    const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd: directory,
        systemPrompt: 'Fixture system prompt.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

    const execution = Context.get(
      yield* Layer.build(
        threadExecutionLayer(
          database,
          () => providerLayer,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          track,
        ).pipe(Layer.provide(BunServices.layer)),
      ),
      ThreadExecution,
    )

    return { database, directory, id, execution }
  })

const scenario = Effect.gen(function* () {
  const vision = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (p) => ({
      ...p,
      models: p.models.map((model) => ({
        ...model,
        imageInput: true,
        imageRequestByteLimit: 1024,
      })),
    })),
  ).pipe(Layer.provide(provider.layer))

  const { database, id, execution } = yield* executionThread(vision)

  yield* execution.submit({ id, inputId: InputId.make('start-cell'), text: 'Start the cell.' })

  const failed = yield* settled(database, id, (events) =>
    events.some((event) => event._tag === 'RunPaused'),
  )

  const terminal = yield* withThreadLock(database, id, Effect.void).pipe(Effect.result)

  const rejected = yield* execution
    .submit({
      id,
      inputId: InputId.make('bad-image'),
      text: 'Collect it with an image.',
      attachmentIds: [AttachmentId.make('0'.repeat(64))],
    })
    .pipe(Effect.result)

  yield* settled(database, id, () => true)

  yield* execution.submit({ id, inputId: InputId.make('collect-cell'), text: 'Collect it.' })

  const finished = yield* settled(database, id, (events) => Option.isNone(activeRun(events)))

  return { failed, terminal, rejected, finished }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

test('keeps a failed browser run and its cells until the next send resumes it', async () => {
  const { failed, terminal, rejected, finished } = await Effect.runPromise(scenario)

  expect(rejected).toMatchObject({ _tag: 'Failure', failure: { reason: 'UnknownAttachment' } })
  expect(Option.isSome(activeRun(failed))).toBe(true)

  expect(Result.isFailure(terminal) ? terminal.failure : undefined).toMatchObject({
    _tag: 'ThreadLockError',
    reason: 'Busy',
  })

  expect(provider.requestAt(2).runId).toBe(provider.requestAt(0).runId)

  expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Completed', content: expect.stringContaining('retained') },
  })

  expect(finished.at(-1)?._tag).toBe('RunEnded')
})

test('rejects a retained run’s next send when activity cannot open and accepts a later send', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Resumed.'), responseEnded()),
  ])

  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { directory, database, id, execution } = yield* executionThread(provider.layer)

    const activity = join(
      directory,
      'thread-locks',
      `${new Bun.CryptoHasher('sha256').update(id).digest('hex')}.lock.active`,
    )

    yield* execution.submit({ id, inputId: InputId.make('pause'), text: 'Pause.' })

    yield* settled(database, id, (events) => events.at(-1)?._tag === 'RunPaused')

    yield* fs.remove(activity)

    yield* fs.makeDirectory(activity)

    const failed = yield* execution
      .submit({ id, inputId: InputId.make('unavailable'), text: 'Resume.' })
      .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))

    yield* pollUntil(
      withThreadLock(database, id, Effect.void).pipe(Effect.result),
      Result.isSuccess,
    )

    yield* fs.remove(activity)

    const receipt = yield* execution
      .submit({ id, inputId: InputId.make('recovered'), text: 'Resume now.' })
      .pipe(Effect.result)

    expect(receipt).toMatchObject({ _tag: 'Success', success: 'recovered' })

    expect(yield* Fiber.join(failed)).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'Unavailable' },
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('rejects buffered input and accepts the next send when a paused run fails to release its activity lock', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Resumed.'), responseEnded()),
  ])

  const registered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const track: typeof trackThreadRun = (database, threadId, run) =>
    trackThreadRun(database, threadId, run).pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          if (yield* Deferred.succeed(registered, undefined)) {
            yield* Deferred.await(release)

            return yield* new ThreadLockError({ threadId, reason: 'Unavailable' })
          }
        }),
      ),
    )

  await Effect.gen(function* () {
    const { database, id, execution } = yield* executionThread(provider.layer, track)

    yield* execution.submit({ id, inputId: InputId.make('pause'), text: 'Pause.' })

    yield* Deferred.await(registered)

    const send = (key: string) =>
      execution
        .submit({ id, inputId: InputId.make(key), text: key })
        .pipe(Effect.result, Effect.forkScoped)

    const first = yield* send('first')
    const second = yield* send('second')
    const competing = yield* Effect.raceFirst(Fiber.join(first), Fiber.join(second))

    expect(competing).toMatchObject({ _tag: 'Failure', failure: { reason: 'Busy' } })

    yield* Deferred.succeed(release, undefined)

    const results = yield* Effect.all([Fiber.join(first), Fiber.join(second)])

    expect(results).toContainEqual(
      expect.objectContaining({
        _tag: 'Failure',
        failure: expect.objectContaining({ reason: 'Unavailable' }),
      }),
    )

    const receipt = yield* execution
      .submit({ id, inputId: InputId.make('resume'), text: 'Resume.' })
      .pipe(Effect.result)

    expect(receipt).toMatchObject({ _tag: 'Success', success: 'resume' })

    const finished = yield* settled(database, id, (events) => Option.isNone(activeRun(events)))

    expect(finished.at(-1)?._tag).toBe('RunEnded')
    expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
