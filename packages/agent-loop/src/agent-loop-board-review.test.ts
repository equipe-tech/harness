import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'

import {
  calls,
  delegatePair,
  exec,
  hold,
  loopLayer,
  responseEnded,
  runAndRead,
  runTask,
  runWithDelegation,
  savedRun,
  scriptedProvider,
  stop,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ModelProvider, ProviderError } from './model-provider.ts'
import { roomScenario } from './room-posts.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { outcome } from './thread-events.test-utils.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'

const task = 'Check the import fix.'

const decision = {
  revision: 7,
  generation: 2,
  assessment: 'The empty import regression test passes.',
  report: 'Empty files now import successfully.',
}

const receipt = '{"objective":"imports","revision":7}'
const review = (id = 'review') => toolCall('review_board', id, decision)
const unexpected = () => Effect.die('Unexpected Board operation')

const withRelease = (
  provider: ReturnType<typeof scriptedProvider>,
  releaseSession: NonNullable<ModelProvider['Service']['releaseSession']>,
) =>
  Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (service) => ({ ...service, releaseSession })),
  ).pipe(Layer.provide(provider.layer))

const board = (methods: Partial<ThreadCoordination['Service']>) =>
  Layer.merge(
    TaskDelegation.layer(),
    Layer.succeed(ThreadCoordination, {
      allowed: () => Effect.succeed('Review'),
      execute: unexpected,
      ...methods,
    }),
  )

test('a Review wait and a seal release their sessions and end the same run without another answer, even on restart', () =>
  roomScenario((_, store) => {
    const usage = { input: 17, output: 19, cacheRead: 3, cacheWrite: 2 }
    const actions: Array<string> = []

    const provider = scriptedProvider([
      calls(() => toolCall('wait_board', 'wait', { until: 'Review' })),
      () => Stream.make(review(), { ...responseEnded('ToolUse'), usage }),
    ])

    const layer = withRelease(provider, () =>
      Effect.sync(() => {
        actions.push('release')
      }),
    )

    const coordination = board({
      parkBoard: ({ threadId, runId, toolCallId }, boardWait, end) => {
        actions.push('wait')

        return store
          .appendBatch(threadId, [{ _tag: 'ToolCallStarted', runId, toolCallId, boardWait }, end])
          .pipe(Effect.asVoid, Effect.orDie)
      },
      resumeBoard: ({ threadId, runId, toolCallId }) =>
        store
          .append(threadId, {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome: { _tag: 'Completed', content: 'Review the current evidence.' },
          })
          .pipe(Effect.as(true), Effect.orDie),
      confirmBoardWake: () => Effect.succeed(true),
      reviewBoard: ({ threadId, runId, toolCallId }, input, end) => {
        actions.push('review')

        expect(input).toEqual(decision)

        return store
          .appendBatch(threadId, [
            { _tag: 'ToolCallStarted', runId, toolCallId },
            {
              _tag: 'ToolCallFinished',
              runId,
              toolCallId,
              outcome: { _tag: 'Completed', content: receipt },
            },
            end,
          ])
          .pipe(Effect.asVoid, Effect.orDie)
      },
    })

    return Effect.gen(function* () {
      const parked = yield* submitAndRead(task)
      const { runId } = provider.requestAt(0)

      expect(parked.slice(-2)).toMatchObject([
        { _tag: 'ToolCallStarted', runId, boardWait: { until: 'Review' } },
        { _tag: 'ResponseEnded', runId, decision: 'Continue' },
      ])

      const events = yield* runAndRead
      const { responseId, tools } = provider.requestAt(1)

      expect(tools.map(({ name }) => name)).toContain('review_board')
      expect(actions).toEqual(['release', 'wait', 'release', 'review'])

      expect(events.slice(parked.length)).toMatchObject([
        { _tag: 'ToolCallFinished', runId, toolCallId: 'wait' },
        { _tag: 'ItemCompleted', runId, responseId, item: { name: 'review_board' } },
        { _tag: 'ToolCallStarted', runId, toolCallId: 'review' },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: 'review',
          outcome: { _tag: 'Completed', content: receipt },
        },
        { _tag: 'ResponseEnded', runId, responseId, decision: 'End', usage },
        { _tag: 'RunEnded', runId },
      ])

      const recovered = yield* ThreadStore.use((fresh) =>
        fresh.appendBatch(thread, events.slice(0, -1)).pipe(Effect.andThen(runAndRead)),
      ).pipe(Effect.provide(loopLayer(layer, []).pipe(Layer.provide(coordination), Layer.fresh)))

      expect(recovered.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
      expect(provider.requests).toHaveLength(2)
    }).pipe(
      Effect.provide(
        loopLayer(layer, [], Layer.succeed(ThreadStore, store)).pipe(Layer.provide(coordination)),
      ),
    )
  }))

test('a stale review returns a tool failure and continues instead of ending the run', async () => {
  const provider = scriptedProvider([calls(review), stop])
  const attempted: Array<string> = []

  const events = await runWithDelegation(
    provider,
    board({
      reviewBoard: ({ toolCallId }) => {
        attempted.push(toolCallId)

        return Effect.fail(new ToolFailure({ message: 'Stale revision' }))
      },
    }),
    submitAndRead(task),
  )

  expect(attempted).toEqual(['review'])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    toolCallId: 'review',
    outcome: { _tag: 'Failed', message: 'Stale revision' },
  })

  expect(events.filter(({ _tag }) => _tag === 'ResponseEnded')).toMatchObject([
    { decision: 'Continue' },
    { decision: 'End' },
  ])
})

test('malformed, mixed, nested and truncated calls cannot seal or register a task-specific Review wait', async () => {
  const provider = scriptedProvider([
    calls(() => toolCall('review_board', 'forged', { ...decision, objective: 'other' })),
    calls(() => toolCall('wait_board', 'wrong', { until: 'Review', task: 'parser' })),
    calls(
      () => review('early'),
      () => toolCall('delegate', 'worker', { task }),
    ),
    calls(
      () => exec('nested', 'text(typeof tools.review_board)'),
      () => review('late'),
    ),
    () => Stream.make(review('truncated'), responseEnded('Length')),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    board({ reviewBoard: unexpected, parkBoard: unexpected, resumeBoard: unexpected }),
    submitAndRead(task),
    [testTool('review_board', { lockMode: 'none', run: unexpected })],
  )

  expect(outcome(events, 'nested')).toMatchObject({
    _tag: 'Completed',
    content: 'Script completed.\nundefined',
  })

  expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toEqual([])

  for (const id of ['forged', 'wrong', 'early', 'worker', 'late', 'truncated']) {
    expect(outcome(events, id)).toMatchObject({ _tag: 'Failed' })
  }
})

test('a Notices member cannot review even when the Board writer is available', async () => {
  const provider = scriptedProvider([calls(review), stop])

  const events = await runWithDelegation(
    provider,
    board({ reviewBoard: unexpected, canResumeInvitation: () => Effect.succeed(true) }),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const request = InputId.make('invitation')

      yield* loop.submit(thread, task, 'FollowUp', request, [], undefined, undefined, [], {
        kind: 'Request',
        request,
        invitation: ObjectiveId.make('imports'),
        thread: ThreadId.make('peer'),
      })

      yield* loop.run(thread, { agent: [request] })

      return yield* ThreadStore.use((store) => store.read(thread))
    }),
  )

  const names = provider.requestAt(0).tools.map(({ name }) => name)

  expect(names).toContain('board')
  expect(names).not.toContain('review_board')
  expect(outcome(events, 'review')).toMatchObject({ _tag: 'Failed' })
})

test('review requires both advertised and current Board access', async () => {
  let access: 'Room' | 'Review' = 'Review'

  const provider = scriptedProvider([
    () => {
      access = 'Room'

      return Stream.make(review('revoked'), responseEnded('ToolUse'))
    },
    () => {
      access = 'Review'

      return Stream.make(review('unadvertised'), responseEnded('ToolUse'))
    },
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    board({ allowed: () => Effect.succeed(access), reviewBoard: unexpected }),
    submitAndRead(task),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('review_board')
  expect(provider.requestAt(1).tools.map(({ name }) => name)).not.toContain('review_board')
  expect(outcome(events, 'revoked')).toMatchObject({ _tag: 'Failed' })
  expect(outcome(events, 'unadvertised')).toMatchObject({ _tag: 'Failed' })
})

test.each([
  {
    missing: 'an active guarantee',
    methods: { allowed: () => Effect.succeed('Board' as const), reviewBoard: unexpected },
  },
  { missing: 'the review writer', methods: {} },
])('Board access does not advertise review without $missing', async ({ methods }) => {
  const provider = scriptedProvider([stop])

  await runWithDelegation(provider, board(methods), submitAndRead(task))

  const names = provider.requestAt(0).tools.map(({ name }) => name)

  expect(names).toContain('board')
  expect(names).not.toContain('review_board')
})

test('review waits for all workers even when one reply already resumed the run', async () => {
  const provider = scriptedProvider([delegatePair, stop, calls(review), stop])

  const events = await runWithDelegation(
    provider,
    board({ reviewBoard: unexpected }),
    Effect.gen(function* () {
      const parked = yield* submitAndRead(task)

      const first = yield* Effect.fromNullishOr(
        parked.find((event) => event._tag === 'TaskDelegated'),
      )

      yield* runTask(first.worker, first.toolCallId, first.task)

      return yield* runAndRead
    }),
  )

  expect(provider.requestAt(2).tools.map(({ name }) => name)).toContain('review_board')
  expect(outcome(events, 'review')).toMatchObject({ _tag: 'Failed' })
  expect(events.filter(({ _tag }) => _tag === 'RunEnded')).toEqual([])
})

test.each([
  {
    pending: 'an open command',
    prepare: Effect.flatMap(ThreadStore, (store) =>
      store.append(thread, { _tag: 'CommandSessionOpened', runId: savedRun, sessionId: 1 }),
    ),
  },
  {
    pending: 'a queued request',
    prepare: Effect.flatMap(AgentLoop, (loop) => {
      const request = InputId.make('request')

      return loop.submit(thread, 'New work.', 'FollowUp', request, [], undefined, undefined, [], {
        kind: 'Request',
        request,
        thread: ThreadId.make('peer'),
      })
    }),
  },
])('review cannot seal with $pending', async ({ prepare }) => {
  const provider = scriptedProvider([calls(review), stop])

  const events = await runWithDelegation(
    provider,
    board({ reviewBoard: unexpected }),
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, task, 'Interrupt')

      yield* prepare

      yield* loop.run(thread, 'NonAgent')

      return yield* ThreadStore.use((store) => store.read(thread))
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('review_board')
  expect(outcome(events, 'review')).toMatchObject({ _tag: 'Failed' })
})

test('an interrupted review cannot seal after its tool item closes', async () => {
  const closed = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([() => Stream.make(review()).pipe(Stream.concat(hold(closed)))])

  const events = await runWithDelegation(
    provider,
    board({ reviewBoard: unexpected }),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const running = yield* Effect.forkChild(submitAndRead(task))

      yield* Deferred.await(closed)

      yield* loop.cancel(thread)

      return yield* Fiber.join(running)
    }),
  )

  expect(outcome(events, 'review')).toMatchObject({ _tag: 'Cancelled' })
  expect(events.filter(({ _tag }) => _tag === 'RunEnded')).toEqual([])
})

const failure = new ProviderError({ reason: 'InvalidRequest', message: 'Rejected' })

test.each([
  {
    phase: 'stream',
    script: () => Stream.make(review()).pipe(Stream.concat(Stream.fail(failure))),
    release: unexpected,
  },
  {
    phase: 'session release',
    script: calls(review),
    release: () => Effect.fail(failure),
  },
])(
  'a provider $phase failure after the review item closes cannot seal the Board',
  async ({ script, release }) => {
    const provider = scriptedProvider([script])

    const events = await runWithDelegation(
      { ...provider, layer: withRelease(provider, release) },
      board({ reviewBoard: unexpected }),
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* Effect.flip(submitAndRead(task))

        return yield* store.read(thread)
      }),
    )

    expect(outcome(events, 'review')).toMatchObject({ _tag: 'Failed' })
    expect(events.at(-1)).toMatchObject({ _tag: 'RunPaused', reason: 'InvalidRequest' })
  },
)
