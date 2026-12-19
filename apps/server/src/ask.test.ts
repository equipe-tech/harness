import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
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
import { projectWork } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('color-run')
const responseId = ResponseId.make('color-response')
const toolCallId = ToolCallId.make('ask-color')
const promptId = InputId.make('prompt')
const answerId = InputId.make('answer')

const questions: ReadonlyArray<Question> = [
  {
    question: 'Which color?',
    field: 'SingleChoice',
    options: [{ label: 'blue' }, { label: 'green' }],
  },
]

const form: ReadonlyArray<Question> = [
  {
    header: 'Color',
    question: 'Which color?',
    field: 'SingleChoice',
    options: [{ label: 'blue', description: 'The calm one.' }, { label: 'green' }],
  },
  {
    header: 'Sizes',
    question: 'Which sizes?',
    field: 'MultipleChoice',
    options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
  },
  { header: 'Name', question: 'What should it be called?', field: 'ShortText', options: [] },
]

const asking = (asked: ReadonlyArray<Question>): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    attachments: [],
    mentions: [],
    inputId: promptId,
    text: 'Ask me for a color.',
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId, inputId: promptId },
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'ask', toolCallId, arguments: { questions: asked } },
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
  { _tag: 'QuestionAsked', runId, toolCallId, questions: asked },
]

const waiting = asking(questions)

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

test('rejects a retry of a typed answer that names a different question call', async () => {
  const reply: QuestionReply = {
    _tag: 'Answered',
    answers: [{ choices: ['blue'] }, { choices: [] }, { choices: [] }],
  }

  const text = replyText(form, reply)

  const error = await Effect.gen(function* () {
    const { id, database } = yield* seed([
      ...asking(form),
      { _tag: 'QuestionAnswered', runId, toolCallId, inputId: answerId, text, reply },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: text },
      },
    ])

    return yield* withThreadLock(
      database,
      id,
      Effect.flatMap(ThreadExecution, (execution) =>
        execution.submit({
          id,
          inputId: answerId,
          text,
          answer: { toolCallId: ToolCallId.make('ask-older'), reply },
        }),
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

test('keeps a skipped question in its place in the timeline answer', () => {
  const reply: QuestionReply = {
    _tag: 'Answered',
    answers: [{ choices: ['green'] }, { choices: [] }, { choices: [], text: 'Bolt' }],
  }

  const events: ReadonlyArray<ThreadEventData> = [
    ...asking(form),
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId: answerId,
      text: replyText(form, reply),
      reply,
    },
  ]

  const history = events.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: null,
  }))

  expect(projectWork(history).timeline.at(-1)).toEqual({
    _tag: 'Answer',
    sequence: history.length,
    inputId: answerId,
    questions: ['Which color?', 'Which sizes?', 'What should it be called?'],
    reply,
  })
})

const answerForm = (reply: QuestionReply, answeredCall = toolCallId) =>
  Effect.gen(function* () {
    const { id, database } = yield* seed(asking(form))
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

      const receipt = yield* execution.submit({
        id,
        inputId: answerId,
        text: replyText(form, reply),
        answer: { toolCallId: answeredCall, reply },
      })

      const request = yield* Deferred.await(requested)

      const history = yield* Effect.flatMap(ThreadStore, (store) => store.read(id))

      return { receipt, messages: request.messages, history }
    }).pipe(
      Effect.provide(threadExecutionLayer(database, () => provider.layer)),
      Effect.provide(ThreadStore.sqlite(database)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('5 seconds'),
    Effect.runPromise,
  )

test('continues the run with every answer of a question form as the tool result', async () => {
  const reply: QuestionReply = {
    _tag: 'Answered',
    answers: [{ choices: [], text: 'teal' }, { choices: ['S', 'L'] }, { choices: [] }],
  }

  const { receipt, messages, history } = await answerForm(reply)

  expect(receipt).toBe(answerId)

  expect(messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: {
      _tag: 'Completed',
      content:
        'Which color?\nOwn answer: "teal"\n\nWhich sizes?\nChosen: "S", "L"\n\nWhat should it be called?\nSkipped.',
    },
  })

  expect(history.find((event) => event._tag === 'QuestionAnswered')).toMatchObject({ reply })
})

test('tells the model that the user dismissed the question form', async () => {
  const { messages } = await answerForm({ _tag: 'Dismissed' })

  expect(messages.at(-1)).toMatchObject({
    outcome: {
      _tag: 'Completed',
      content: 'The user dismissed the questions without answering.',
    },
  })
})

test('rejects a typed answer whose text names a different choice', async () => {
  const { error, before, after } = await Effect.gen(function* () {
    const { id, database } = yield* seed(asking(form))

    return yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const before = yield* store.read(id)

      const error = yield* Effect.flatMap(ThreadExecution, (execution) =>
        execution.submit({
          id,
          inputId: answerId,
          text: replyText(form, {
            _tag: 'Answered',
            answers: [{ choices: ['green'] }, { choices: [] }, { choices: [] }],
          }),
          answer: {
            toolCallId,
            reply: {
              _tag: 'Answered',
              answers: [{ choices: ['blue'] }, { choices: [] }, { choices: [] }],
            },
          },
        }),
      ).pipe(
        Effect.provide(threadExecutionLayer(database, () => scriptedProvider([]).layer)),
        Effect.flip,
      )

      return { error, before, after: yield* store.read(id) }
    }).pipe(Effect.provide(ThreadStore.sqlite(database)))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
  expect(after).toEqual(before)
})

test('rejects an answer that does not fit the pending question form', async () => {
  const error = await answerForm({
    _tag: 'Answered',
    answers: [{ choices: ['blue', 'green'] }, { choices: [] }, { choices: [] }],
  }).then(
    () => undefined,
    (error: unknown) => error,
  )

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
})

test('rejects an answer for a question that is no longer pending', async () => {
  const error = await answerForm(
    { _tag: 'Answered', answers: [{ choices: ['blue'] }, { choices: [] }, { choices: [] }] },
    ToolCallId.make('ask-older'),
  ).then(
    () => undefined,
    (error: unknown) => error,
  )

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidInput' })
})

test('the session cursor includes the last tool result and clears an answered question', () =>
  Effect.gen(function* () {
    const { id, database } = yield* seed(waiting)
    const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))
    const session = reader.GetThreadSession({ id })

    expect(yield* session).toMatchObject({
      sequence: 6,
      runId: 'color-run',
      pendingQuestion: { runId: 'color-run', questions, toolCallId: 'ask-color' },
    })

    yield* Effect.flatMap(ThreadStore, (store) =>
      store.appendBatch(id, answered.slice(waiting.length)),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const resumed = yield* session

    expect(resumed).toMatchObject({ sequence: 8, runId: 'color-run' })
    expect(resumed.pendingQuestion).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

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
    pendingQuestion: { questions, toolCallId: 'ask-color' },
  })

  expect(summary?.status).toBe('Waiting')
  expect(summary?.lastActivityAt).toBe(detail.lastActivityAt)
})

test('shows the question and the typed answer of the user in the timeline', () => {
  const history = answered.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: (index + 1) * 100,
  }))

  expect(projectWork(history).timeline).toEqual([
    {
      _tag: 'Message',
      sequence: 2,
      role: 'User',
      inputId: promptId,
      text: 'Ask me for a color.',
      sentAt: 200,
    },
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
    {
      _tag: 'Answer',
      sequence: 7,
      inputId: answerId,
      questions: ['Which color?'],
      reply: { _tag: 'Text', text: 'green' },
    },
  ])
})
