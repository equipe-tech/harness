import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelRequest, ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Stream } from 'effect'

import {
  assistantText,
  delegatePair,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  capture,
  pollUntil,
  run,
  serve,
  submitWhenParked,
  threadProject,
} from './scenario.test-utils.ts'

type Reply = () => Stream.Stream<ProviderEvent, ProviderError>

const lastText = (request: ModelRequest) =>
  request.messages.findLast((message) => message._tag === 'UserMessage')?.text ?? ''

const teamProvider = (
  coordinator: ReadonlyArray<(request: ModelRequest) => ReturnType<Reply>>,
  workers: Readonly<Record<string, Reply>>,
) => {
  const turns: Array<ModelRequest> = []
  const workerThreads = new Map<string, ThreadId>()

  const route = (request: ModelRequest) => {
    if (request.tools.some(({ name }) => name === 'delegate')) {
      const script = coordinator[turns.length]

      turns.push(request)

      return script?.(request) ?? Stream.never
    }

    workerThreads.set(lastText(request), request.threadId)

    return workers[lastText(request)]?.() ?? Stream.never
  }

  const worker = (task: string) => workerThreads.get(task) ?? ThreadId.make('unknown')

  return { ...scriptedProvider(Array.from({ length: 16 }, () => route)), turns, worker }
}

const events = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

const resultOf = (request: ModelRequest, toolCallId: string) =>
  request.messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === toolCallId,
  )

const tags = (history: ReadonlyArray<ThreadEvent>, tag: ThreadEvent['_tag']) =>
  history.filter(({ _tag }) => _tag === tag)

const finished = (text: string) => () => Stream.make(assistantText(text), responseEnded())

test('stops only the named worker and runs its new task while the sibling keeps working', async () => {
  const files = Deferred.makeUnsafe<void>()
  const tests = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      delegatePair,
      () => {
        const worker = provider.worker('Count the files.')

        return Stream.make(
          toolCall('stop_worker', 'stop', { worker }),
          toolCall('message_worker', 'redirect', { worker, text: 'Count the lines.' }),
          responseEnded('ToolUse'),
        )
      },
      capture(continued),
    ],
    {
      'Count the files.': () => hold(files),
      'Count the tests.': () => hold(tests),
      'Count the lines.': finished('Nine lines.'),
    },
  )

  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

      yield* Deferred.await(files)

      yield* Deferred.await(tests)

      yield* submitWhenParked(execution, {
        id,
        inputId: InputId.make('steer'),
        text: 'Count the lines, not the files.',
      })

      const last = yield* Deferred.await(continued)

      return {
        last,
        files: yield* events(database, provider.worker('Count the files.')),
        tests: yield* events(database, provider.worker('Count the tests.')),
      }
    }),
  )

  const worker = provider.worker('Count the lines.')

  expect(worker).toBe(provider.worker('Count the files.'))

  expect(resultOf(result.last, 'redirect')).toMatchObject({
    outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nNine lines.` },
  })

  expect(resultOf(result.last, 'task-tests')).toMatchObject({
    outcome: { content: expect.stringContaining('is still working.') },
  })

  expect(tags(result.files, 'RunCancelled')).toHaveLength(1)
  expect(result.files.at(-1)).toMatchObject({ _tag: 'RunEnded' })
  expect(tags(result.tests, 'RunCancelled')).toEqual([])
})

test('cancels the run of a stopped worker that waits for an answer', async () => {
  const tests = Deferred.makeUnsafe<void>()

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      delegatePair,
      () =>
        Stream.make(
          toolCall('stop_worker', 'stop', { worker: provider.worker('Count the files.') }),
          responseEnded('ToolUse'),
        ),
      finished('Waiting for the tests.'),
    ],
    {
      'Count the files.': () =>
        Stream.make(
          toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
          responseEnded('ToolUse'),
        ),
      'Count the tests.': () => hold(tests),
    },
  )

  const history = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

      yield* Deferred.await(tests)

      return yield* pollUntil(
        Effect.suspend(() => events(database, provider.worker('Count the files.'))),
        (saved) => saved.at(-1)?._tag === 'RunCancelled',
      )
    }),
  )

  expect(tags(history, 'RunCancelled')).toHaveLength(1)
  expect(tags(history, 'QuestionAsked')).toHaveLength(1)
})

test('resumes a parked coordinator with input that was queued before a restart', async () => {
  const working = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = teamProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'task-files', { task: 'Count the files.' }),
          responseEnded('ToolUse'),
        ),
      capture(continued),
    ],
    { 'Count the files.': () => hold(working) },
  )

  const last = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.scoped(
        Effect.gen(function* () {
          const execution = yield* serve(database, provider)

          yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

          yield* Deferred.await(working)

          yield* pollUntil(execution.activeRuns, (count) => count === 1)
        }),
      )

      yield* Effect.flatMap(AgentLoop, (loop) =>
        loop.submit(id, 'How far are you?', 'Interrupt'),
      ).pipe(Effect.scoped, Effect.provide(loopLayer(provider.layer, [], database)))

      expect(provider.turns).toHaveLength(1)

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(provider.requestAt(0).runId)

  expect(last.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: 'How far are you?' })

  expect(resultOf(last, 'task-files')).toMatchObject({
    outcome: { content: expect.stringContaining('is still working.') },
  })
})
