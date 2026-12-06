import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, FileSystem, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { projectTimeline } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('color-run')
const responseId = ResponseId.make('color-response')
const toolCallId = ToolCallId.make('ask-color')
const promptId = InputId.make('prompt')
const answerId = InputId.make('answer')
const question = 'Which color?'
const options = ['blue', 'green']

const waiting: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    attachments: [],
    inputId: promptId,
    text: 'Ask me for a color.',
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId, inputId: promptId },
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'ask', toolCallId, arguments: { question, options } },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId },
  {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    model: 'stub',
    usage: { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 411,
  },
  { _tag: 'QuestionAsked', runId, toolCallId, question, options },
]

const answered: ReadonlyArray<ThreadEventData> = [
  ...waiting,
  { _tag: 'QuestionAnswered', runId, toolCallId, inputId: answerId, text: 'green' },
  { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content: 'green' } },
]

const seed = (events: ReadonlyArray<ThreadEventData>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-question-' })
    const database = join(cwd, 'threads.sqlite')

    const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd,
        systemPrompt: 'Fixture prompt',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        toolMode: 'code',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

    yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, events)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    return { id, database }
  })

test('rejects different text for a saved answer input ID while the thread lock is held', async () => {
  const error = await Effect.gen(function* () {
    const { id, database } = yield* seed(answered)

    return yield* withThreadLock(
      database,
      id,
      Effect.flatMap(ThreadExecution, (execution) =>
        execution.submit({ id, inputId: answerId, text: 'blue' }),
      ).pipe(
        Effect.provide(threadExecutionLayer(database, () => scriptedProvider([]).layer)),
        Effect.flip,
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
})

test('retries a saved answer after the original execution exited before resuming', async () => {
  const result = await Effect.gen(function* () {
    const { id, database } = yield* seed(answered)
    const requested = yield* Deferred.make<ModelRequest>()

    const provider = scriptedProvider([
      (request) =>
        Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
          Stream.drain,
          Stream.concat(Stream.make(responseEnded())),
        ),
    ])

    return yield* Effect.gen(function* () {
      const execution = yield* ThreadExecution
      const receipt = yield* execution.submit({ id, inputId: answerId, text: 'green' })

      const request = yield* Deferred.await(requested)

      return { receipt, runId: request.runId, messages: request.messages }
    }).pipe(Effect.provide(threadExecutionLayer(database, () => provider.layer)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('5 seconds'),
    Effect.runPromise,
  )

  expect(result.receipt).toBe(InputId.make('answer'))
  expect(result.runId).toBe(RunId.make('color-run'))

  expect(result.messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('ask-color'),
    outcome: { _tag: 'Completed', content: 'green' },
  })
})

test('reports the same waiting status in the saved thread list and detail', async () => {
  const { detail, summary } = await Effect.gen(function* () {
    const { id, database } = yield* seed(waiting)
    const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))
    const detail = yield* reader.GetThread({ id })
    const workspace = yield* reader.readWorkspace()

    return { detail, summary: workspace.threads.find((thread) => thread.id === id) }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(detail).toMatchObject({
    status: 'Waiting',
    pendingQuestion: {
      question: 'Which color?',
      options: ['blue', 'green'],
      toolCallId: 'ask-color',
    },
  })

  expect(summary?.status).toBe('Waiting')
  expect(summary?.lastActivityAt).toBe(detail.lastActivityAt)
})

test('shows the question with its options and the user answer in the timeline', () => {
  const history = answered.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: (index + 1) * 100,
  }))

  expect(projectTimeline(history)).toEqual([
    { _tag: 'Message', sequence: 2, role: 'User', text: 'Ask me for a color.' },
    {
      _tag: 'Work',
      sequence: 4,
      open: false,
      startedAt: 200,
      finishedAt: 700,
      steps: [
        {
          _tag: 'Tool',
          sequence: 4,
          kind: 'Question',
          name: 'ask',
          target: 'Which color? blue / green',
          status: 'Completed',
          startedAt: 400,
          finishedAt: 800,
        },
      ],
    },
    { _tag: 'Message', sequence: 7, role: 'User', text: 'green' },
  ])
})
