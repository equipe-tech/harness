import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ThreadOwner, ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { ThreadLockError, makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Result, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  handle,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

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

const executionThread = (
  providerLayer: typeof provider.layer,
  decorate?: (id: ThreadId, owner: ThreadOwner) => ThreadOwner,
) =>
  Effect.gen(function* () {
    const { database, id } = yield* threadProject
    const authority = yield* makeThreadAuthority

    const service: ThreadAuthority = decorate
      ? {
          ...authority,
          get revision() {
            return authority.revision
          },
          withOwnership: (thread, use) =>
            authority.withOwnership(thread, (owner) => use(decorate(thread, owner))),
        }
      : authority

    const execution = Context.get(
      yield* Layer.build(
        threadExecutionLayer(database, service, () => providerLayer).pipe(
          Layer.provide(BunServices.layer),
        ),
      ),
      ThreadExecution,
    )

    const settled = (
      done: (events: Effect.Success<ReturnType<ThreadStore['Service']['read']>>) => boolean,
    ) =>
      pollUntil(
        Effect.all([savedEvents(database, id), authority.isLive(id)]),
        ([events, live]) => !live && done(events),
      ).pipe(Effect.map(([events]) => events))

    return { authority, id, execution, settled }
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

  const { authority, id, execution, settled } = yield* executionThread(vision)

  yield* execution.submit({ id, inputId: InputId.make('start-cell'), text: 'Start the cell.' })

  const failed = yield* settled((events) => events.some((event) => event._tag === 'RunPaused'))

  const terminal = yield* authority.withOwnership(id, () => Effect.void).pipe(Effect.result)

  const rejected = yield* execution
    .submit({
      id,
      inputId: InputId.make('bad-image'),
      text: 'Collect it with an image.',
      attachmentIds: [AttachmentId.make('0'.repeat(64))],
    })
    .pipe(Effect.result)

  yield* settled(() => true)

  yield* execution.submit({ id, inputId: InputId.make('collect-cell'), text: 'Collect it.' })

  const finished = yield* settled((events) => Option.isNone(activeRun(events)))

  return { failed, terminal, rejected, finished }
})

test('keeps a failed browser run and its cells until the next send resumes it', async () => {
  const { failed, terminal, rejected, finished } = await run(scenario)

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

test('rejects a retained run’s next send when tracking fails and accepts a later send', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Resumed.'), responseEnded()),
  ])

  await run(
    Effect.gen(function* () {
      let attempts = 0

      const { authority, id, execution, settled } = yield* executionThread(
        provider.layer,
        (threadId, owner) => ({
          trackRun: (run) =>
            ++attempts === 2
              ? Effect.fail(new ThreadLockError({ threadId, reason: 'Unavailable' }))
              : owner.trackRun(run),
        }),
      )

      yield* execution.submit({ id, inputId: InputId.make('pause'), text: 'Pause.' })

      yield* settled((events) => events.at(-1)?._tag === 'RunPaused')

      const failed = yield* execution
        .submit({ id, inputId: InputId.make('unavailable'), text: 'Resume.' })
        .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))

      yield* pollUntil(
        authority.withOwnership(id, () => Effect.void).pipe(Effect.result),
        Result.isSuccess,
      )

      const receipt = yield* execution
        .submit({ id, inputId: InputId.make('recovered'), text: 'Resume now.' })
        .pipe(Effect.result)

      expect(receipt).toMatchObject({ _tag: 'Success', success: 'recovered' })

      expect(yield* Fiber.join(failed)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'Unavailable' },
      })
    }),
  )
})

test('rejects buffered input and accepts the next send when tracking fails after a pause', async () => {
  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
    () => Stream.make(assistantText('Resumed.'), responseEnded()),
  ])

  const registered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  await run(
    Effect.gen(function* () {
      const { id, execution, settled } = yield* executionThread(
        provider.layer,
        (threadId, owner) => ({
          trackRun: (run) =>
            owner.trackRun(run).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (yield* Deferred.succeed(registered, undefined)) {
                    yield* Deferred.await(release)

                    return yield* new ThreadLockError({ threadId, reason: 'Unavailable' })
                  }
                }),
              ),
            ),
        }),
      )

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

      const finished = yield* settled((events) => Option.isNone(activeRun(events)))

      expect(finished.at(-1)?._tag).toBe('RunEnded')
      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
    }),
  )
})

test('a paused coordinator remains owned but not running until the five-minute hold expires', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      const provider = scriptedProvider([
        () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Pause.' })),
      ])

      const execution = yield* serve(database, provider)
      const { authority } = execution
      const claim = authority.withOwnership(id, () => Effect.void)

      yield* execution.submit({ id, inputId: InputId.make('first'), text: 'Start.' })

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      yield* TestClock.testClockWith((clock) =>
        TestClock.withLive(
          pollUntil(
            Effect.sync(() => clock.stateUnsafe()),
            ({ timestamp, sleeps }) => sleeps.some(([at]) => at === timestamp + 300_000),
          ),
        ),
      )

      yield* TestClock.adjust('299 seconds')

      expect(yield* execution.activeRuns).toBe(0)
      expect(yield* authority.isLive(id)).toBe(false)
      expect(yield* Effect.flip(claim)).toMatchObject({ reason: 'Busy' })

      yield* TestClock.adjust('1 second')

      yield* TestClock.withLive(pollUntil(Effect.result(claim), Result.isSuccess))

      expect((yield* savedEvents(database, id)).at(-1)).toMatchObject({ _tag: 'RunPaused' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))
