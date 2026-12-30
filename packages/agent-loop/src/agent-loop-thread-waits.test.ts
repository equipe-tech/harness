import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Stream } from 'effect'

import {
  assistantText,
  loopScenario,
  parkedRun,
  responseEnded,
  savedRun,
  scriptedProvider,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { TaskDelegation } from './task-delegation.ts'
import { pendingThreadWaits, ThreadCoordination } from './thread-coordination.ts'
import { projectPendingCalls, projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const saved = parkedRun({ review: 'client' }, { audit: 'Check the routes.' })
const question = toolCall('ask', 'scope', { questions: [{ question: 'Which route?' }] })
const reply = () => Stream.make(assistantText('Route verified.'), responseEnded())
const outcome = '{"request":"client","status":"completed","answer":"Compatible."}'

const run = Effect.flatMap(AgentLoop, (loop) => loop.run(thread)).pipe(
  Effect.andThen(Effect.flatMap(ThreadStore, (store) => store.read(thread))),
)

const start = Effect.flatMap(ThreadStore, (store) => store.appendBatch(thread, saved)).pipe(
  Effect.andThen(run),
)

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
    allowed: () => Effect.succeed('Requests'),
    execute: ({ toolCallId }) => Effect.sync(() => read(toolCallId)),
  })

test('answers a worker and reads its completion while a thread wait survives through End', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    () => Stream.make(question, responseEnded('ToolUse')),
    () =>
      Stream.make(
        toolCall('message_worker', 'answer', {
          worker: provider.requestAt(0).threadId,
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
      provider.requestAt(1).messages.filter(({ _tag }) => _tag === 'ToolResult'),
    ).toMatchObject([
      { toolCallId: 'audit', outcome: { content: expect.stringContaining('Which route?') } },
      { toolCallId: 'review', outcome: { content: expect.stringContaining('pending') } },
    ])

    yield* loop.submit(worker, '/v2', 'Interrupt', InputId.make('message:answer'))

    yield* loop.run(worker)

    const asked = yield* run

    expect(provider.requestAt(3).messages).toContainEqual(
      expect.objectContaining({
        toolCallId: 'answer',
        outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nRoute verified.` },
      }),
    )

    expect(projectPendingQuestion(asked)).toMatchObject({ toolCallId: 'publish' })
    expect(yield* run).toEqual(asked)

    yield* loop.submit(thread, 'Not yet.', 'Interrupt')

    const parked = yield* run

    expect(provider.requestAt(4).messages).toContainEqual(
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
    const runId = savedRun

    expect(provider.requestAt(5).runId).toBe(runId)

    expect(
      provider
        .requestAt(5)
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

test('delivers a ready wait result while the delegated worker is still pending', async () => {
  const provider = scriptedProvider([stop, reply, stop])

  const program = Effect.gen(function* () {
    const parked = yield* start

    expect(
      provider.requestAt(0).messages.filter(({ _tag }) => _tag === 'ToolResult'),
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

    expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: savedRun })
  })

  await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    coordinate(() => outcome),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
