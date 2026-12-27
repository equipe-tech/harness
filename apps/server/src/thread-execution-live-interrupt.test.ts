import { beforeAll, describe, expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import { harnessRuntimeLayer, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { makeWorkTools } from '@harness/tools/work-tools'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { delayedReply } from '../../../packages/agent-loop/src/database-reply.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { durablePrefix } from './thread-execution-external-effect-recovery.fixture.ts'

const steer = InputId.make('steer')

type Boundary = 'ItemCompleted' | 'ToolCallStarted'

const holdReceipt = (held: Boundary, submitted: Deferred.Deferred<void>) =>
  AgentLoop.make().pipe(
    Effect.provideServiceEffect(ToolRegistry, makeWorkTools()),
    Effect.provideServiceEffect(
      ThreadStore,
      Effect.map(ThreadStore, (store) => ({
        ...store,
        append: (id, event, output) => {
          const write = store.append(id, event, output)

          return event._tag === held ? Effect.tap(write, () => Deferred.await(submitted)) : write
        },
      })),
    ),
  )

const interrupt = Effect.fnUntraced(function* (held: Boundary, waitForSubmit: boolean) {
  const { database, cwd, id } = yield* threadProject
  const reply = yield* delayedReply
  const end = yield* Deferred.make<void>()
  const submitted = yield* Deferred.make<void>()
  const holdAfter = held === 'ItemCompleted' ? 'InputAccepted' : 'ItemCompleted'
  const published: Array<ThreadEvent> = []

  const snapshot = () => ({ published: published.slice(), durable: durablePrefix(database, id) })
  const atSubmission: Array<ReturnType<typeof snapshot>> = []
  const atRequest: Array<ReturnType<typeof snapshot>> = []
  let armed = true

  const provider = scriptedProvider([
    () =>
      Stream.make(exec('live', 'text(42)')).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(end).pipe(Effect.as(assistantText('late')))),
        ),
        Stream.concat(Stream.make(responseEnded())),
      ),
    () => {
      atRequest.push(snapshot())

      return stop()
    },
  ])

  const observer = Layer.succeed(RunObserver, (output) => {
    if (output._tag === 'EventAppended') {
      published.push(output.event)

      if (armed && output.event._tag === holdAfter) {
        armed = false

        reply.hold('Append')
      }
    }
  })

  const runtime = harnessRuntimeLayer(
    database,
    cwd,
    { model: 'stub', thinking: 'low', speed: 'standard', systemPrompt: 'Answer.' },
    waitForSubmit ? holdReceipt(held, submitted) : undefined,
  ).pipe(Layer.provide([observer, provider.layer, workToolServices(database)]))

  return yield* Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(id, 'Start.', 'Interrupt', InputId.make('start'))

    const running = yield* Effect.forkScoped(loop.run(id))

    const release = yield* Effect.raceFirst(
      reply.next,
      Fiber.join(running).pipe(Effect.andThen(Effect.die('Run ended before the call.'))),
    )

    const submit = Effect.suspend(() => {
      atSubmission.push(snapshot())

      return loop.submit(id, 'Change.', 'Interrupt', steer)
    })

    const submitting = yield* Effect.forkScoped(submit, { startImmediately: true }).pipe(
      Effect.ensuring(Effect.sync(release)),
    )

    const receipt = yield* Fiber.join(submitting).pipe(Effect.ensuring(signal(submitted)))

    yield* signal(end)

    yield* Fiber.join(running)

    return { receipt, atSubmission, atRequest, provider, events: yield* store.read(id) }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        armed = false

        reply.releaseAll()

        Deferred.doneUnsafe(submitted, Effect.void)
      }),
    ),
    Effect.scoped,
    Effect.provide(runtime),
    Effect.provide(residentDatabaseWorkers(database, reply.start)),
  )
})

const inputs = [
  [1, 'InputQueued'],
  [2, 'InputAccepted'],
]

const item = [3, 'ItemCompleted']
const closed = [...inputs, item]
const start = [4, 'ToolCallStarted']

const delivery = [
  { mode: 'normal delivery', waitForSubmit: false, outcomes: ['Cancelled', 'Completed'] },
  { mode: 'delivery after submit', waitForSubmit: true, outcomes: ['Cancelled'] },
] as const

describe.each([
  { held: 'ItemCompleted', prefix: inputs, receipt: item, notification: { sequence: 3 } },
  {
    held: 'ToolCallStarted',
    prefix: closed,
    receipt: start,
    notification: { sequence: 4, toolCallId: 'live' },
  },
] as const)('Interrupt during the $held reply', ({ held, prefix, receipt, notification }) => {
  describe.each(delivery)('$mode', ({ waitForSubmit, outcomes }) => {
    let observed: Effect.Success<ReturnType<typeof interrupt>>

    beforeAll(async () => {
      observed = await run(interrupt(held, waitForSubmit))
    }, 35_000)

    test('pairs the call before the next live request', () => {
      const { atSubmission, atRequest, provider, events } = observed

      expect(atSubmission).toHaveLength(1)
      expect(atSubmission[0]?.durable).toEqual([...prefix, receipt])

      expect(atSubmission[0]?.published.map((event) => [event.sequence, event._tag])).toMatchObject(
        prefix,
      )

      expect(observed.receipt).toBe(steer)
      expect(provider.requests).toHaveLength(2)

      const { runId, responseId } = provider.requestAt(0)
      const next = provider.requestAt(1)
      const finished = events.filter((event) => event._tag === 'ToolCallFinished')
      const outcome = finished[0]?.outcome

      expect(next.runId).toBe(runId)
      expect(finished).toHaveLength(1)
      expect(finished).toMatchObject([{ runId, toolCallId: 'live' }])
      expect(outcome?._tag).toBeOneOf(outcomes)
      expect(atRequest).toHaveLength(1)

      const before = atRequest[0]?.published ?? []

      expect(before.filter((event) => event._tag === 'ItemCompleted')).toMatchObject([
        { runId, responseId, item: { _tag: 'ToolCall', toolCallId: 'live' } },
      ])

      expect(before.filter((event) => event._tag === held)).toMatchObject([
        { ...notification, runId },
      ])

      expect(before.filter((event) => event._tag === 'ToolCallFinished')).toEqual(finished)

      expect(before.filter((event) => event._tag === 'InputQueued')).toMatchObject([
        { inputId: 'start' },
        { inputId: steer, delivery: 'Interrupt' },
      ])

      expect(before.filter((event) => event._tag === 'InputAccepted')).toMatchObject([
        { inputId: 'start', runId },
        { inputId: steer, runId },
      ])

      expect(atRequest[0]?.durable.filter((row) => row[1] === 'ToolCallFinished')).toEqual(
        finished.map((event) => [event.sequence, 'ToolCallFinished']),
      )

      expect(next.messages.filter((message) => message._tag === 'ToolResult')).toHaveLength(1)

      expect(next.messages).toMatchObject([
        { _tag: 'UserMessage', text: 'Start.' },
        { _tag: 'ModelResponse', responseId, items: [{ _tag: 'ToolCall', toolCallId: 'live' }] },
        { _tag: 'ToolResult', toolCallId: 'live', outcome },
        { _tag: 'UserMessage', text: 'Change.' },
      ])

      expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
    })
  })
})
