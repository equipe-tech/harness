import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'

import {
  assistantText,
  loopScenario,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { taskContinuation, TaskDelegation } from './task-delegation.ts'
import { pendingThreadWaits, ThreadCoordination } from './thread-coordination.ts'
import { projectPendingCalls, projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const delegate = toolCall('delegate', 'audit', { task: 'Check the routes.' })
const wait = toolCall('wait_thread', 'review', { request: 'client' })
const question = toolCall('ask', 'scope', { questions: [{ question: 'Which route?' }] })
const mixed = () => Stream.make(delegate, wait, responseEnded('ToolUse'))
const reply = () => Stream.make(assistantText('Route verified.'), responseEnded())
const outcome = '{"request":"client","status":"completed","answer":"Compatible."}'

const run = Effect.flatMap(AgentLoop, (loop) => loop.run(thread)).pipe(
  Effect.andThen(Effect.flatMap(ThreadStore, (store) => store.read(thread))),
)

const start = Effect.flatMap(AgentLoop, (loop) =>
  loop.submit(thread, 'Check the API.', 'Interrupt'),
).pipe(Effect.andThen(run))

const startWorker = Effect.fnUntraced(function* (events: ReadonlyArray<ThreadEvent>) {
  const loop = yield* AgentLoop
  const [task] = projectPendingCalls(events)

  if (task?._tag !== 'TaskDelegated') {
    throw new Error('Expected a pending delegation')
  }

  yield* loop.submit(task.worker, task.task, 'Interrupt', InputId.make('task:audit'))

  yield* loop.run(task.worker)

  return task.worker
})

const results = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter((event) => event._tag === 'ToolCallFinished')

const coordinate = (read: (call: string) => string) =>
  Effect.provideService(ThreadCoordination, {
    allowed: () => Effect.succeed(true),
    execute: ({ toolCallId }) => Effect.sync(() => read(toolCallId)),
  })

test('answers a worker and reads its completion while a thread wait survives through End', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    mixed,
    () => Stream.make(question, responseEnded('ToolUse')),
    () =>
      Stream.make(
        toolCall('message_worker', 'answer', {
          worker: provider.requestAt(1).threadId,
          text: '/v2',
        }),
        responseEnded('ToolUse'),
      ),
    reply,
    () =>
      Stream.make(
        toolCall('ask', 'publish', { questions: [{ question: 'Publish?' }] }),
        responseEnded('ToolUse'),
      ),
    () => Stream.make(assistantText('Waiting for the client.'), responseEnded()),
    stop,
  ])

  let status = 'pending'

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const worker = yield* startWorker(yield* start)
    const messaged = yield* run

    expect(projectPendingCalls(messaged)).toMatchObject([{ worker, toolCallId: 'answer' }])
    expect(results(messaged)).toMatchObject([{ toolCallId: 'audit' }])

    expect(
      provider.requestAt(2).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('Which route?') } },
      { toolCallId: 'review', outcome: { content: expect.stringContaining('pending') } },
    ])

    yield* loop.submit(worker, '/v2', 'Interrupt', InputId.make('message:answer'))

    yield* loop.run(worker)

    const asked = yield* run

    expect(provider.requestAt(4).messages).toContainEqual(
      expect.objectContaining({
        toolCallId: 'answer',
        outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nRoute verified.` },
      }),
    )

    expect(projectPendingQuestion(asked)).toMatchObject({ toolCallId: 'publish' })
    expect(yield* run).toEqual(asked)

    yield* loop.submit(thread, 'Not yet.', 'Interrupt')

    const parked = yield* run

    expect(provider.requestAt(5).messages).toContainEqual(
      expect.objectContaining({
        toolCallId: 'publish',
        outcome: { _tag: 'Completed', content: 'Not yet.' },
      }),
    )

    expect(parked.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End' })
    expect(pendingThreadWaits(parked)).toMatchObject([{ toolCallId: 'review' }])
    expect(yield* run).toEqual(parked)

    status = outcome

    const finished = yield* run
    const { runId } = provider.requestAt(0)

    expect(provider.requestAt(6).runId).toBe(runId)

    expect(
      provider
        .requestAt(6)
        .messages.filter(
          (message) => message._tag === 'ToolResult' && message.toolCallId === 'review',
        ),
    ).toMatchObject([{ outcome: { content: outcome } }])

    expect(results(finished)).toMatchObject([
      { toolCallId: 'audit' },
      { toolCallId: 'answer' },
      { toolCallId: 'publish' },
      { toolCallId: 'review', outcome: { _tag: 'Completed', content: outcome } },
    ])

    expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
  })

  await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    coordinate(() => status),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('delivers an immediate wait result with the newly delegated worker still pending', async () => {
  const provider = scriptedProvider([mixed, stop, reply, stop])

  const program = Effect.gen(function* () {
    const parked = yield* start

    expect(
      provider.requestAt(1).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('still working') } },
      { toolCallId: 'review', outcome: { content: outcome } },
    ])

    expect(results(parked)).toMatchObject([{ toolCallId: 'review' }])
    expect(yield* run).toEqual(parked)

    yield* startWorker(parked)

    const finished = yield* run

    expect(results(finished)).toMatchObject([
      { toolCallId: 'review' },
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('Route verified.') } },
    ])

    expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: provider.requestAt(0).runId })
  })

  await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    coordinate(() => outcome),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('delivers a new wait after a worker reply without releasing the earlier wait', async () => {
  const provider = scriptedProvider([
    mixed,
    reply,
    () =>
      Stream.make(toolCall('wait_thread', 'docs', { request: 'manual' }), responseEnded('ToolUse')),
    stop,
    stop,
  ])

  let client = 'pending'

  const program = Effect.gen(function* () {
    yield* startWorker(yield* start)

    const parked = yield* run
    const { runId } = provider.requestAt(0)

    expect(provider.requestAt(3).runId).toBe(runId)

    expect(
      provider.requestAt(3).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('Route verified.') } },
      { toolCallId: 'review', outcome: { content: expect.stringContaining('pending') } },
      { toolCallId: 'docs', outcome: { content: 'Published.' } },
    ])

    expect(parked.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End', runId })

    expect(pendingThreadWaits(parked)).toEqual([
      { runId, toolCallId: ToolCallId.make('review'), request: 'client' },
    ])

    expect(yield* run).toEqual(parked)

    client = outcome

    const finished = yield* run

    expect(results(finished)).toMatchObject([
      { toolCallId: 'audit' },
      { toolCallId: 'docs', outcome: { content: 'Published.' } },
      { toolCallId: 'review', outcome: { content: outcome } },
    ])

    expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
  })

  await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    coordinate((call) => (call === 'docs' ? 'Published.' : client)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('recovers the last saved wait result once, not a partial batch, with a pending worker', async () => {
  const provider = scriptedProvider([
    () => Stream.make(delegate, question, responseEnded('ToolUse')),
    () =>
      Stream.make(
        toolCall('wait_thread', 'first', { request: 'docs' }),
        wait,
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const checks: Array<string> = []

  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'run.sqlite')

    const beginWait = Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* start

      yield* loop.submit(thread, '/v2', 'Interrupt')

      return yield* run
    })

    const parked = yield* loopScenario(provider.layer, [], beginWait, database)
    const resume = loopScenario(provider.layer, [], run, database)
    const { runId } = provider.requestAt(0)

    expect(taskContinuation(parked)).toBe('Waiting')
    expect(yield* resume).toEqual(parked)

    const saved = yield* ThreadStore.use((store) =>
      store.append(thread, {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: ToolCallId.make('review'),
        outcome: { _tag: 'Completed', content: outcome },
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    expect(taskContinuation([...parked, saved])).toBe('Ready')

    const resumed = yield* resume

    expect(
      provider.requestAt(2).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('still working') } },
      { toolCallId: 'scope', outcome: { content: '/v2' } },
      { toolCallId: 'first', outcome: { content: 'Published.' } },
      { toolCallId: 'review', outcome: { content: outcome } },
    ])

    expect(resumed.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End', runId })
    expect(yield* resume).toEqual(resumed)
    expect(checks).toEqual(['first', 'review', 'review'])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.provide(TaskDelegation.layer()),
    coordinate((call) => {
      checks.push(call)

      return call === 'first' ? 'Published.' : 'pending'
    }),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('collects a previously pending worker that replies as the coordinator starts a wait', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  const finished = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.make(delegate, question, responseEnded('ToolUse')),
    () =>
      Stream.fromEffectDrain(signal(streaming).pipe(Effect.andThen(Deferred.await(finished)))).pipe(
        Stream.concat(Stream.make(wait, responseEnded('ToolUse'))),
      ),
    reply,
    stop,
  ])

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop
    const parked = yield* start

    yield* loop.submit(thread, '/v2', 'Interrupt')

    const resumed = yield* run.pipe(Effect.forkScoped)

    yield* Deferred.await(streaming)

    yield* startWorker(parked)

    yield* signal(finished)

    const waiting = yield* Fiber.join(resumed)

    expect(
      provider.requestAt(3).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('Route verified.') } },
      { toolCallId: 'scope', outcome: { content: '/v2' } },
      { toolCallId: 'review', outcome: { content: expect.stringContaining('pending') } },
    ])

    expect(waiting.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End' })
    expect(yield* run).toEqual(waiting)
  })

  await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    coordinate(() => 'pending'),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
